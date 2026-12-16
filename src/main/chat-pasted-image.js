const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { fileURLToPath } = require("node:url");
const { types } = require("node:util");
const { decodeImageInWorker, imageFormat, MAX_IMAGE_BYTES, MAX_PIXELS } = require("./image-preview-decoder");
const engine = require("./engine-service");
const { imageNameAsync } = require("./chat-media");

const MAX_PENDING_IMAGES = 2;
const failure = () => ({ ok: false, errorKey: "Could not attach the pasted image." });
const tooLarge = () => ({ ok: false, errorKey: "The pasted image is too large." });

function createChatPastedImages({ getDirectory, translate = key => key, fileSystem = fs,
  decoder = decodeImageInWorker, makeId = randomUUID } = {}) {
  let active = 0;
  async function store(payload, { signal } = {}) {
    if (!payload || !types.isUint8Array(payload.bytes) || !payload.bytes.byteLength || signal?.aborted) return failure();
    if (payload.bytes.byteLength > MAX_IMAGE_BYTES) return tooLarge();
    if (active >= MAX_PENDING_IMAGES || (payload.name !== undefined && (typeof payload.name !== "string" || payload.name.length > 32768))) return failure();
    let filename, owned = false;
    active += 1;
    try {
      // Capture the originating project before decoding or any filesystem IO.
      const directory = getDirectory?.(payload.conversationId);
      if (typeof directory !== "string" || !path.isAbsolute(directory)) return failure();
      const bytes = Buffer.from(payload.bytes);
      const format = imageFormat(bytes);
      if (!format) return failure();
      const label = payload.name || translate("Pasted image");
      const output = await decoder({ bytes, format, preserveDimensions: true }, { signal });
      if (signal?.aborted) return failure();
      if (!Buffer.isBuffer(output) || output.length < 24 || imageFormat(output) !== "png") return failure();
      if (output.length > MAX_IMAGE_BYTES) return tooLarge();
      const width = output.readUInt32BE(16), height = output.readUInt32BE(20);
      if (width < 1 || height < 1 || width * height > MAX_PIXELS) return failure();
      const id = makeId();
      if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(id)) return failure();
      if (fileSystem === fs) {
        const result = await engine.call("media.storePng", {directory, id, name: label, data: output});
        if (!result.ok) return result;
        if (signal?.aborted) {
          await engine.call("media.discardPng", {directory, id, expectedRevision: result.revision});
          return failure();
        }
        return {ok: true, file: result.file};
      }
      const name = await imageNameAsync(label, "png");
      filename = path.join(directory, `${id}.png`);
      await fileSystem.mkdir(directory, { recursive: true, mode: 0o700 });
      if (signal?.aborted) return failure();
      // A unique, exclusive file cannot overwrite another attachment. It is
      // returned to the renderer only after its complete PNG has been closed.
      const handle = await fileSystem.open(filename, "wx", 0o600);
      owned = true;
      try { await handle.writeFile(output); }
      finally { await handle.close(); }
      if (signal?.aborted) throw new Error("Paste cancelled");
      return { ok: true, file: { name, path: filename } };
    } catch {
      if (owned) await fileSystem.unlink(filename).catch(() => {});
      return failure();
    } finally { active -= 1; }
  }
  return { store };
}

function registerChatPastedImageIpc({ ipcMain, images, previews, projectPage, canStore = () => true }) {
  const trusted = event => {
    try {
      return !event.sender.isDestroyed?.() && event.senderFrame === event.sender.mainFrame &&
        path.resolve(fileURLToPath(event.senderFrame.url)) === path.resolve(projectPage);
    } catch { return false; }
  };
  ipcMain.handle("chat:paste-image", async (event, payload) => {
    if (!trusted(event) || !canStore()) return failure();
    const controller = new AbortController();
    const abort = () => controller.abort();
    const navigation = (_event, _url, inPlace, mainFrame) => { if (mainFrame && !inPlace) abort(); };
    event.sender.once?.("destroyed", abort);
    event.sender.once?.("render-process-gone", abort);
    event.sender.on?.("did-start-navigation", navigation);
    try {
      const result = await images.store(payload, { signal: controller.signal });
      if (!controller.signal.aborted && trusted(event) && result?.ok) previews.allowFiles(event.sender, [result.file], { picked: true });
      return controller.signal.aborted || !trusted(event) ? failure() : result;
    } finally {
      event.sender.removeListener?.("destroyed", abort);
      event.sender.removeListener?.("render-process-gone", abort);
      event.sender.removeListener?.("did-start-navigation", navigation);
    }
  });
}

module.exports = { createChatPastedImages, registerChatPastedImageIpc, MAX_IMAGE_BYTES, MAX_PENDING_IMAGES };
