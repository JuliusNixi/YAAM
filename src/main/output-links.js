const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { fileURLToPath } = require("node:url");

const ERROR_KEY = "Could not open the link.";
// Unknown files and runnable formats are revealed, not launched. In particular,
// .js/.py/.sh can be executable associations on some supported platforms.
const OPEN_EXTENSIONS = new Set([
  ".pdf", ".doc", ".docx", ".rtf", ".xls", ".xlsx", ".ppt", ".pptx", ".ods", ".odt", ".odp",
  ".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".jsonl", ".yaml", ".yml", ".toml", ".xml", ".log",
  ".html", ".htm", ".svg", ".css", ".scss", ".sass", ".less", ".tex", ".bib",
  ".c", ".h", ".cc", ".cpp", ".hpp", ".java", ".rs", ".go", ".ts", ".tsx", ".jsx", ".vue", ".svelte",
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".bmp", ".tif", ".tiff", ".heic", ".ico",
  ".mp3", ".wav", ".ogg", ".flac", ".m4a", ".aac", ".mp4", ".mov", ".webm", ".mkv", ".avi",
]);
const APPLICATION_DIRECTORIES = new Set([".app", ".bundle", ".plugin", ".prefpane"]);
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;

function validateOutputLink(source) {
  if (typeof source !== "string" || !source || source.length > 16384
      || /[\u0000-\u0020\u007f-\u009f\\]/.test(source)
      || /%(?![0-9a-f]{2})|%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(source)) {
    throw new Error("Invalid output link");
  }
  const url = new URL(source);
  if (url.protocol === "http:" || url.protocol === "https:") {
    if (!/^https?:\/\/[^/]/i.test(source) || !url.hostname || url.username || url.password) {
      throw new Error("Invalid web link");
    }
  } else if (url.protocol === "mailto:") {
    if (!url.pathname || /^mailto:\/\//i.test(source)) throw new Error("Invalid mail link");
    // Only standard composition fields, never client-specific attachment or
    // command parameters from generated text.
    for (const key of url.searchParams.keys()) {
      if (!["subject", "body", "cc", "bcc", "to", "in-reply-to"].includes(key.toLowerCase())) {
        throw new Error("Unsupported mail field");
      }
    }
  } else throw new Error("Unsupported output link");
  return url.href;
}

function localOutputPaths(source, { root, home, platform }) {
  if (typeof source !== "string" || !source.trim() || source.length > 32768 || CONTROL_CHARACTERS.test(source)) {
    throw new Error("Invalid file path");
  }
  const paths = platform === "win32" ? path.win32 : path.posix;
  let target = source;
  let fileUrl = false;
  if (/^sandbox:\/(?!\/)/i.test(target)) target = target.slice(8);
  if (/^file:/i.test(target)) {
    const url = new URL(target);
    if (url.search || url.username || url.password || (url.hostname && url.hostname !== "localhost")
        || (url.hash && !/^#L\d+(?::\d+)?(?:-L?\d+)?$/i.test(url.hash))) throw new Error("Invalid file URL");
    target = fileURLToPath(url, { windows: platform === "win32" });
    fileUrl = true;
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(target)
      && !(platform === "win32" && /^[a-z]:[\\/]/i.test(target))
      && !/^[^/\\:]+\.[^/\\:]+:\d+(?::\d+)?$/.test(target)) {
    throw new Error("Unsupported file scheme");
  }
  // Preserve literal filenames containing percent signs or line-like suffixes.
  // Markdown-encoded paths and source citations are fallback candidates only.
  const variants = [target];
  if (!fileUrl && /%[0-9a-f]{2}/i.test(target)) {
    try { variants.push(decodeURIComponent(target)); } catch { /* Literal percent signs are valid filenames. */ }
  }
  const candidates = [];
  for (const variant of variants) {
    const withoutLine = variant.replace(/(?::\d+(?::\d+)?|#L\d+(?::\d+)?(?:-L?\d+)?)$/i, "");
    for (let candidate of [variant, withoutLine]) {
      const lineCandidate = candidate === variant && withoutLine !== variant;
      if (!candidate || CONTROL_CHARACTERS.test(candidate) || candidate.startsWith("#")) throw new Error("Invalid local path");
      if (/^~[\\/]/.test(candidate)) {
        if (!home) throw new Error("Home directory unavailable");
        candidate = paths.join(home, candidate.slice(2));
      }
      if (/^[\\/]{2}/.test(candidate)) throw new Error("Remote file path is not supported");
      if (platform === "win32") {
        if (/^\/[a-z]:[\\/]/i.test(candidate)) candidate = candidate.slice(1);
        // Reject UNC/device paths and alternate data streams.
        if (/:/.test(candidate.slice(/^[a-z]:/i.test(candidate) ? 2 : 0))) {
          // A :line citation cannot itself be a Windows filename; its stripped
          // variant is still eligible for opening.
          if (lineCandidate) continue;
          throw new Error("Invalid local Windows path");
        }
      } else if (/^[a-z]:[\\/]/i.test(candidate) || candidate.startsWith("\\")) throw new Error("Non-local file path");
      if (!paths.isAbsolute(candidate) && !root) throw new Error("No open project");
      const resolved = paths.resolve(root || paths.parse(candidate).root, candidate);
      if (!candidates.includes(resolved)) candidates.push(resolved);
    }
  }
  return candidates;
}

function createOutputLinks({ openExternal, openPath, showItemInFolder, getProjectRoot = () => "",
  getHomeDirectory = () => os.homedir(), platform = process.platform, fileSystem = fs }) {
  return async function openOutputLink(source) {
    try {
      if (typeof source === "string" && /^(?:https?|mailto):/i.test(source)) {
        await openExternal(validateOutputLink(source));
      } else {
        const candidates = localOutputPaths(source, { root: getProjectRoot(), home: getHomeDirectory(), platform });
        let selected;
        for (const candidate of candidates) {
          try {
            const target = await fileSystem.realpath(candidate);
            const stat = await fileSystem.stat(target);
            if (!stat.isFile() && !stat.isDirectory()) throw new Error("Not a regular file or folder");
            selected = { target, stat };
            break;
          } catch (error) {
            if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
          }
        }
        if (!selected) throw new Error("File does not exist");
        const paths = platform === "win32" ? path.win32 : path.posix;
        const extension = paths.extname(selected.target).toLowerCase();
        const opens = selected.stat.isDirectory() ? !APPLICATION_DIRECTORIES.has(extension) : OPEN_EXTENSIONS.has(extension);
        if (opens) {
          const error = await openPath(selected.target);
          if (error) throw new Error("Native file opening failed");
        } else await showItemInFolder(selected.target);
      }
      return { ok: true };
    } catch {
      return { ok: false, errorKey: ERROR_KEY };
    }
  };
}

module.exports = { createOutputLinks, validateOutputLink };
