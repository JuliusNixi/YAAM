// Public, unauthenticated GitHub releases. No URL, file path or command is
// supplied by the renderer. The same names are used by packaging/checksums.cjs.
const { createHash } = require("node:crypto");
const { createWriteStream } = require("node:fs");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");

const REPO = "JuliusNixi/YAAM";
const RELEASES = "https://api.github.com/repos/" + REPO + "/releases";
const TARGETS = new Map([
  ["darwin-arm64", "macOS-arm64.dmg"], ["darwin-x64", "macOS-x64.dmg"],
  ["win32-x64", "Windows-x64-Setup.exe"],
  ["linux-x64", "Linux-amd64.deb"], ["linux-arm64", "Linux-arm64.deb"],
]);
const DOWNLOAD_HOSTS = new Set(["release-assets.githubusercontent.com", "objects.githubusercontent.com",
  "github-releases.githubusercontent.com"]);
const VERSION = /^v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/;
const LIMIT = 2 * 1024 ** 3;

class UpdateError extends Error {}

function versionNumber(tag) {
  if (typeof tag !== "string" || tag.length > 64) return null;
  const version = VERSION.exec(tag)?.[1];
  return version && version.split(".").every(n => Number.isSafeInteger(Number(n))) ? version : null;
}

function newer(candidate, current) {
  const a = candidate.split(".").map(Number), b = current.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

// GitHub redirects the public download to a short-lived URL on its CDN.
// Never forward credentials or follow a redirect from the releases API.
async function request(url, { fetch, signal }, asset = false) {
  const headers = { "User-Agent": "YAAM-Update", Accept: asset ? "application/octet-stream" : "application/vnd.github+json" };
  for (let hop = 0; ; hop++) {
    const response = await fetch(url, { headers, signal, redirect: "manual", credentials: "omit", cache: "no-store" });
    if (response.status === 200 && response.body) return response;
    await response.body?.cancel();
    if (response.status === 429 || (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0")) {
      throw new UpdateError("rate-limit");
    }
    if (!asset || ![301, 302, 303, 307, 308].includes(response.status) || hop >= 3) {
      throw new UpdateError(asset ? "download" : "network");
    }
    const location = response.headers.get("location");
    if (!location || !URL.canParse(location, url)) throw new UpdateError("integrity");
    const next = new URL(location, url);
    if (next.protocol !== "https:" || !DOWNLOAD_HOSTS.has(next.hostname) || next.port || next.username || next.password) {
      throw new UpdateError("integrity");
    }
    url = next.href;
  }
}

async function smallBody(response, limit) {
  const parts = [];
  let size = 0;
  for await (const part of response.body) {
    size += part.length;
    if (size > limit) throw new UpdateError("metadata");
    parts.push(part);
  }
  return Buffer.concat(parts);
}

async function findRelease(current, { fetch = globalThis.fetch, signal } = {}) {
  const installed = versionNumber(current);
  if (!installed) throw new UpdateError("metadata");
  const timeout = AbortSignal.timeout(30000);
  const options = { fetch, signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
  // "Latest" can point at an older maintenance branch. Compare numeric
  // versions across public pages without trusting the order or the Link URL.
  let best = null;
  for (let page = 1; page <= 50; page++) {
    const response = await request(RELEASES + "?per_page=100&page=" + page, options);
    const data = await smallBody(response, 8 * 1024 * 1024);
    let list;
    try { list = JSON.parse(data); } catch { throw new UpdateError("metadata"); }
    if (!Array.isArray(list)) throw new UpdateError("metadata");
    for (const release of list) {
      if (typeof release?.tag_name !== "string" || typeof release.draft !== "boolean" ||
          typeof release.prerelease !== "boolean") throw new UpdateError("metadata");
      if (release.draft || release.prerelease) continue;
      const version = versionNumber(release.tag_name);
      if (version && newer(version, best?.version || installed)) {
        best = { version, tag: release.tag_name, assets: release.assets };
      }
    }
    if (!/;\s*rel="next"/.test(response.headers.get("link") || "")) return best;
  }
  throw new UpdateError("metadata");
}

function releaseFiles(release, platform = process.platform, arch = process.arch) {
  const suffix = TARGETS.get(platform + "-" + arch);
  if (!suffix) throw new UpdateError("unsupported");
  const { tag, version, assets } = release;
  if (!version || versionNumber(tag) !== version || !Array.isArray(assets)) throw new UpdateError("metadata");
  function file(name, limit) {
    const url = "https://github.com/" + REPO + "/releases/download/" + tag + "/" + name;
    const matches = assets.filter(item => item?.name === name);
    if (!matches.length) throw new UpdateError(name === "SHA256SUMS" ? "integrity" : "unavailable");
    const [item] = matches;
    if (matches.length !== 1 || item.state !== "uploaded" || item.browser_download_url !== url ||
        !Number.isSafeInteger(item.size) || item.size < 1 || item.size > limit ||
        typeof item.digest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(item.digest)) throw new UpdateError("integrity");
    return { name, url, size: item.size, hash: item.digest.slice(7) };
  }
  return { installer: file("YAAM-" + version + "-" + suffix, LIMIT), sums: file("SHA256SUMS", 65536) };
}

// Stream directly to a private, exclusive file. Do not retain hundreds of
// megabytes in Chromium or send data across IPC. Report at most once per %.
async function downloadRelease({ installer, sums }, folder, {
  fetch = globalThis.fetch, signal, progress = () => {},
} = {}) {
  const controller = new AbortController();
  const options = { fetch, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(3600000), ...(signal ? [signal] : [])]) };
  let timer;
  function heartbeat() {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), 45000);
  }
  try {
    heartbeat();
    const manifest = await smallBody(await request(sums.url, options, true), sums.size);
    const lines = manifest.toString("utf8").split(/\r?\n/).filter(line => line.endsWith("  " + installer.name));
    if (manifest.length !== sums.size || createHash("sha256").update(manifest).digest("hex") !== sums.hash ||
        lines.length !== 1 || lines[0] !== installer.hash + "  " + installer.name) throw new UpdateError("integrity");

    const destination = path.join(folder, installer.name);
    const response = await request(installer.url, options, true);
    const hash = createHash("sha256");
    let received = 0, percent = 0;
    async function* chunks() {
      for await (const chunk of response.body) {
        heartbeat();
        received += chunk.length;
        if (received > installer.size) throw new UpdateError("integrity");
        hash.update(chunk);
        const value = Math.floor(received * 100 / installer.size);
        if (value !== percent) progress(percent = value);
        yield chunk;
      }
    }
    await pipeline(chunks(), createWriteStream(destination, { flags: "wx", mode: 0o600 }), { signal: options.signal });
    if (received !== installer.size || hash.digest("hex") !== installer.hash) throw new UpdateError("integrity");
    return destination;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

module.exports = { findRelease, releaseFiles, downloadRelease, UpdateError };
