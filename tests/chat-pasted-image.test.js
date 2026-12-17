const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { pathToFileURL } = require("node:url");
const sharp = require("sharp");
const { createChatPastedImages, registerChatPastedImageIpc, MAX_IMAGE_BYTES, MAX_PENDING_IMAGES } = require("../src/main/chat-pasted-image");
const failure = { ok: false, errorKey: "Could not attach the pasted image." };
const pixel = sharp({ create: { width: 1, height: 1, channels: 4, background: { r: 12, g: 34, b: 56, alpha: 0.5 } } }).png().toBuffer();
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-pasted-image-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const directory = path.join(root, "project", "YAAM-data", ".attachments");
  return { root, directory };
}

test("pasted screenshots become persistent PNG attachments without reducing dimensions or alpha", async t => {
  const { directory } = await fixture(t);
  const bytes = await sharp({ create: { width: 4200, height: 4, channels: 4, background: { r: 12, g: 34, b: 56, alpha: 0.5 } } }).png().toBuffer();
  const images = createChatPastedImages({ getDirectory: () => directory });
  const result = await images.store({ bytes: new Uint8Array(bytes), name: "..\\folder\\Screenshot.jpeg" });
  assert.equal(result.ok, true);
  assert.equal(result.file.name, "Screenshot.png");
  assert.equal(path.dirname(result.file.path), directory);
  assert.match(path.basename(result.file.path), /^[a-f0-9-]+\.png$/);
  const metadata = await sharp(result.file.path).metadata();
  assert.equal(metadata.format, "png");
  assert.equal(metadata.width, 4200, "storage must not use the preview's 2048px size cap");
  assert.equal(metadata.height, 4);
  assert.equal(metadata.hasAlpha, true);
  const actual = await sharp(result.file.path).raw().toBuffer();
  assert.equal(actual[3], 128);
  if (process.platform !== "win32") assert.equal((await fs.stat(result.file.path)).mode & 0o777, 0o600);
  createChatPastedImages({ getDirectory: () => directory });
  assert.equal((await fs.stat(result.file.path)).isFile(), true, "a restarted service retains saved chat attachments");
});

test("raster clipboard formats normalize orientation and use a localized safe default name", async t => {
  const { directory } = await fixture(t);
  const bytes = await sharp({ create: { width: 20, height: 10, channels: 3, background: "red" } }).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const images = createChatPastedImages({ getDirectory: () => directory, translate: key => key === "Pasted image" ? "Immagine incollata" : key });
  const first = await images.store({ bytes }), second = await images.store({ bytes });
  assert.equal(first.ok, true); assert.equal(second.ok, true);
  assert.equal(first.file.name, "Immagine incollata.png");
  assert.notEqual(first.file.path, second.file.path);
  const metadata = await sharp(first.file.path).metadata();
  assert.equal(metadata.width, 10); assert.equal(metadata.height, 20);
  assert.equal(metadata.orientation, undefined);
  assert.equal(metadata.exif, undefined, "clipboard metadata is not retained in the attachment");
});

test("invalid clipboard payloads, active content and oversized buffers fail before decoding or creating files", async t => {
  const { directory } = await fixture(t);
  const images = createChatPastedImages({ getDirectory: () => directory, decoder: () => assert.fail("invalid input must never decode") });
  for (const payload of [null, {}, { bytes: [] }, { bytes: "data:image/png;base64,AA==" }, { bytes: new ArrayBuffer(10) },
    { bytes: new Uint8Array() }, { bytes: Buffer.from("<svg onload='alert(1)'/>") }, { bytes: Buffer.from("%PDF-1.7") },
    { bytes: await pixel, name: {} }, { bytes: await pixel, name: "x".repeat(32769) }]) {
    assert.deepEqual(await images.store(payload), failure);
  }
  assert.deepEqual(await images.store({ bytes: new Uint8Array(MAX_IMAGE_BYTES + 1) }), { ok: false, errorKey: "The pasted image is too large." });
  await assert.rejects(fs.stat(directory), { code: "ENOENT" });
});

test("a PNG signature alone cannot save corrupt image bytes", async t => {
  const { directory } = await fixture(t);
  const images = createChatPastedImages({ getDirectory: () => directory });
  assert.deepEqual(await images.store({ bytes: (await pixel).subarray(0, 24) }), failure);
  await assert.rejects(fs.stat(directory), { code: "ENOENT" });
});

test("storage validates decoded PNG size and pixel limits before writing", async t => {
  const { directory } = await fixture(t);
  const tooManyPixels = Buffer.from(await pixel); tooManyPixels.writeUInt32BE(40000001, 16);
  const tooManyBytes = Buffer.concat([await pixel, Buffer.alloc(MAX_IMAGE_BYTES)]);
  for (const output of [Buffer.alloc(0), Buffer.from("<svg/>"), tooManyPixels, tooManyBytes]) {
    const images = createChatPastedImages({ getDirectory: () => directory, decoder: async () => output });
    assert.deepEqual(await images.store({ bytes: await pixel }), output === tooManyBytes
      ? { ok: false, errorKey: "The pasted image is too large." } : failure);
  }
  await assert.rejects(fs.stat(directory), { code: "ENOENT" });
});

test("a paste snapshots bytes and its project directory before async decoding, with bounded concurrent work", async t => {
  const { root, directory } = await fixture(t), ready = deferred(), release = deferred();
  let destination = directory, decoded = 0;
  const original = await pixel;
  const images = createChatPastedImages({ getDirectory: () => destination, decoder: async payload => {
    decoded++; if (decoded === MAX_PENDING_IMAGES) ready.resolve();
    await release.promise;
    assert.deepEqual(payload.bytes, original);
    assert.equal(payload.preserveDimensions, true);
    return original;
  } });
  const source = Buffer.from(original);
  const pending = Array.from({ length: MAX_PENDING_IMAGES }, () => images.store({ bytes: source }));
  await ready.promise;
  source.fill(0); destination = path.join(root, "new-project", "YAAM-data", ".attachments");
  assert.deepEqual(await images.store({ bytes: original }), failure);
  release.resolve();
  const results = await Promise.all(pending);
  assert.ok(results.every(result => result.ok && path.dirname(result.file.path) === directory));
  await assert.rejects(fs.stat(destination), { code: "ENOENT" });
});

test("write failures remove only the newly created partial file and never overwrite an existing attachment", async t => {
  const { directory } = await fixture(t);
  const images = createChatPastedImages({ getDirectory: () => directory, decoder: async () => pixel, makeId: () => "fixed",
    fileSystem: { ...fs, open: async (...args) => {
      const handle = await fs.open(...args);
      return { writeFile: async () => { await handle.writeFile("partial"); throw Error("disk write failed"); }, close: () => handle.close() };
    } } });
  assert.deepEqual(await images.store({ bytes: await pixel }), failure);
  assert.deepEqual(await fs.readdir(directory), []);
  const existing = path.join(directory, "fixed.png"); await fs.writeFile(existing, "existing attachment");
  assert.deepEqual(await images.store({ bytes: await pixel }), failure);
  assert.equal(await fs.readFile(existing, "utf8"), "existing attachment");
});

test("owner cancellation after writing removes the unreferenced attachment", async t => {
  const { directory } = await fixture(t), controller = new AbortController();
  const images = createChatPastedImages({ getDirectory: () => directory, decoder: async () => pixel,
    fileSystem: { ...fs, open: async (...args) => {
      const handle = await fs.open(...args);
      return { writeFile: async bytes => { await handle.writeFile(bytes); controller.abort(); }, close: () => handle.close() };
    } } });
  assert.deepEqual(await images.store({ bytes: await pixel }, { signal: controller.signal }), failure);
  assert.deepEqual(await fs.readdir(directory), []);
});

test("native paste IPC accepts only the owning project page, forwards bytes and grants its saved preview", async t => {
  const { root, directory } = await fixture(t), handlers = new Map(), grants = [];
  const projectPage = path.join(root, "project.html");
  const sender = Object.assign(new EventEmitter(), { mainFrame: { url: pathToFileURL(projectPage).href }, isDestroyed: () => false });
  const event = { sender, senderFrame: sender.mainFrame };
  const images = createChatPastedImages({ getDirectory: () => directory, decoder: async () => pixel });
  registerChatPastedImageIpc({ ipcMain: { handle: (name, handler) => handlers.set(name, handler) }, images,
    previews: { allowFiles: (owner, files) => grants.push({ owner, files }) }, projectPage });
  const handler = handlers.get("chat:paste-image");
  for (const denied of [{ ...event, senderFrame: { ...sender.mainFrame } },
    { sender: { mainFrame: { url: "https://example.com/" } }, senderFrame: { url: "https://example.com/" } }]) {
    assert.deepEqual(await handler(denied, { bytes: await pixel }), failure);
  }
  const originalPage = sender.mainFrame.url; sender.mainFrame.url = pathToFileURL(path.join(root, "preview.html")).href;
  assert.deepEqual(await handler(event, { bytes: await pixel }), failure); sender.mainFrame.url = originalPage;
  const result = await handler(event, { bytes: new Uint8Array(await pixel), name: "Clipboard.png" });
  assert.equal(result.ok, true);
  assert.equal(grants.length, 1); assert.equal(grants[0].owner, sender); assert.deepEqual(grants[0].files, [result.file]);
  assert.equal(sender.listenerCount("did-start-navigation"), 0);
});

test("navigation cancels paste decoding and never grants a preview to the replacement page", async t => {
  const { root, directory } = await fixture(t), started = deferred(), handlers = new Map();
  const projectPage = path.join(root, "project.html");
  const sender = Object.assign(new EventEmitter(), { mainFrame: { url: pathToFileURL(projectPage).href }, isDestroyed: () => false });
  const images = createChatPastedImages({ getDirectory: () => directory, decoder: (_payload, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(Error("aborted")), { once: true }); started.resolve();
  }) });
  registerChatPastedImageIpc({ ipcMain: { handle: (name, handler) => handlers.set(name, handler) }, images,
    previews: { allowFiles: () => assert.fail("cancelled images cannot be granted") }, projectPage });
  const pending = handlers.get("chat:paste-image")({ sender, senderFrame: sender.mainFrame }, { bytes: await pixel });
  await started.promise; sender.emit("did-start-navigation", {}, "file:///other.html", false, true);
  assert.deepEqual(await pending, failure);
  await assert.rejects(fs.stat(directory), { code: "ENOENT" });
  assert.equal(sender.listenerCount("destroyed"), 0);
});

test("preload forwards pasted image bytes without reading the system clipboard", async () => {
  let api; const calls = [];
  vm.runInNewContext(await fs.readFile(path.join(__dirname, "../src/main/preload.js"), "utf8"), {
    process: { platform: process.platform },
    require: () => ({ contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } },
      ipcRenderer: { on: () => {}, invoke: (...args) => { calls.push(args); return Promise.resolve({ ok: true }); } } }),
  });
  const payload = { bytes: new Uint8Array(await pixel), name: "screenshot.png" };
  await api.storeChatPastedImage(payload);
  assert.deepEqual(calls, [["chat:paste-image", payload]]);
});
