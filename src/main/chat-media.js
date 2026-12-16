const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { pathToFileURL, fileURLToPath } = require("node:url");

const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const service = require("./engine-service");

async function readImage(source, fetchImage) {
  if (!fetchImage || typeof source !== "string" || source.slice(0, 5).toLowerCase() === "data:") {
    return service.call("media.read", {source});
  }
  let url = await service.call("media.url", {source});
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);
  try {
    for (let hop = 0; hop <= 5; hop++) {
      const response = await fetchImage(url, {redirect: "manual", signal: controller.signal});
      if ([301,302,303,307,308].includes(response.status)) {
        await response.body?.cancel();
        if (hop === 5) throw new Error("Invalid image redirect");
        url = await service.call("media.url", {source: response.headers.get("location"), base: url});
        continue;
      }
      if (!response.ok || !response.body) throw new Error("Could not download image");
      if (Number(response.headers.get("content-length")) > MAX_IMAGE_BYTES) {
        await response.body.cancel();
        throw new Error("Image is too large");
      }
      const parts = [];
      let length = 0;
      for await (const chunk of response.body) {
        length += chunk.length;
        if (length > MAX_IMAGE_BYTES) throw new Error("Image is too large");
        parts.push(Buffer.from(chunk));
      }
      if (!length) throw new Error("Invalid image size");
      const bytes = Buffer.concat(parts, length);
      const extension = await service.call("media.format", {header: bytes.subarray(0, 40).toString("hex")});
      return {bytes, extension};
    }
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
}

const imageName = (value, extension) => service.repeatedSync("media.name", {value: value || "image", extension});
const imageNameAsync = (value, extension) => service.call("media.name", {value: value || "image", extension});

function diskPath(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 32768 || /[\u0000-\u001f\u007f]/.test(value)) {
    return "";
  }
  const text = value.trim();
  if (/^file:/i.test(text)) {
    try { return path.resolve(fileURLToPath(text)); } catch { return ""; }
  }
  return path.isAbsolute(text) ? path.resolve(text) : "";
}

function containedBy(target, root) {
  if (!root) return false;
  const resolved = path.resolve(target);
  const base = path.resolve(root);
  if (process.platform === "win32") {
    return resolved.toLowerCase() === base.toLowerCase()
      || resolved.toLowerCase().startsWith(base.toLowerCase() + path.sep);
  }
  return resolved === base || resolved.startsWith(base + path.sep);
}

const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp|avif|bmp)$/i;

function createChatMedia({ dialog, clipboard, ClipboardItem, nativeImage, fetch: fetchImage, translate = (key) => key, defaultDirectory = () => "", writeFile = fs.writeFile, tmpdir = os.tmpdir, makeId = randomUUID, fileURL = pathToFileURL, showItemInFolder, projectRoot = () => "", homeDirectory = () => os.homedir(), fileSystem = fs } = {}) {
  return {
    async saveImage(owner, payload) {
      try {
        const { bytes, extension } = await readImage(payload?.src, fetchImage);
        const selected = await dialog.showSaveDialog(owner, {
          title: translate("Save image"), buttonLabel: translate("Save"),
          defaultPath: path.join(defaultDirectory(), await imageNameAsync(payload?.name, extension)),
          filters: [{ name: extension.toUpperCase(), extensions: [extension] }],
          properties: ["createDirectory", "showOverwriteConfirmation"],
        });
        if (selected.canceled || !selected.filePath) return { ok: true, cancelled: true };
        await writeFile(selected.filePath, bytes);
        return { ok: true };
      } catch {
        return { ok: false, errorKey: "Could not save the image." };
      }
    },
    async copyImage(payload) {
      try {
        const { bytes, extension } = await readImage(payload?.src, fetchImage);
        const image = nativeImage.createFromBuffer(bytes);
        if (image.isEmpty()) throw new Error("Could not decode image");
        // Current Electron uses the asynchronous ClipboardItem API. Supply a
        // standard PNG bitmap so pasting works across Windows, Linux and macOS.
        if (typeof clipboard.write === "function" && typeof ClipboardItem === "function") {
          const png = image.toPNG();
          if (!png.length) throw new Error("Could not encode image");
          // Finder, Explorer and Linux file managers paste files from
          // text/uri-list, not from a bitmap. Keep the PNG for documents.
          const id = String(makeId());
          if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw new Error("Could not copy the image.");
          const filePath = path.join(tmpdir(), `YAAM-${id}-${await imageNameAsync(payload?.name, extension)}`);
          await writeFile(filePath, bytes);
          await clipboard.write([new ClipboardItem({
            "image/png": new Blob([png], { type: "image/png" }),
            "text/uri-list": `${fileURL(filePath).href}\r\n`,
          })]);
        } else {
          // Keep compatibility with older Electron runtimes.
          await clipboard.writeImage(image);
        }
        return { ok: true };
      } catch {
        return { ok: false, errorKey: "Could not copy the image." };
      }
    },
    async showImage(payload) {
      try {
        const target = diskPath(payload?.path);
        if (!target || !IMAGE_FILE.test(target) || typeof showItemInFolder !== "function") {
          return { ok: false, errorKey: "Could not show the image." };
        }
        const real = await fileSystem.realpath(target);
        const stat = await fileSystem.stat(real);
        if (!stat.isFile()) return { ok: false, errorKey: "Could not show the image." };
        const roots = [];
        for (const root of [homeDirectory?.(), projectRoot?.(), tmpdir?.()].filter(Boolean)) {
          try { roots.push(await fileSystem.realpath(root)); } catch { roots.push(path.resolve(root)); }
        }
        if (!roots.some((root) => containedBy(real, root))) {
          return { ok: false, errorKey: "Could not show the image." };
        }
        await showItemInFolder(real);
        return { ok: true };
      } catch {
        return { ok: false, errorKey: "Could not show the image." };
      }
    },
    copyLatex(source) {
      if (typeof source !== "string" || !source.trim() || source.length > 1024 * 1024) return { ok: false };
      clipboard.writeText(source);
      return { ok: true };
    },
    copyCode(source) {
      try {
        if (typeof source !== "string" || source.length > 8 * 1024 * 1024) throw new Error("Invalid code");
        clipboard.writeText(source);
        return { ok: true };
      } catch { return { ok: false, errorKey: "Could not copy the code." }; }
    },
  };
}

module.exports = { createChatMedia, readImage, imageName, imageNameAsync };
