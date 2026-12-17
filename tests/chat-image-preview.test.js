const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const sharp = require("sharp");
const { createChatImagePreviews, imageFormat, MAX_IMAGE_BYTES, MAX_PDF_BYTES, THUMBNAIL_SIZE, PREVIEW_SIZE } = require("../src/main/chat-image-preview");
const { decodeImageInWorker, MAX_PIXELS } = require("../src/main/image-preview-decoder");
const failure = { ok: false, errorKey: "Could not preview the image." };
const missingFailure = { ok: false, errorKey: "File not found. It may have been deleted, renamed or moved." };
const pdfFailure = { ok: false, errorKey: "Could not preview the file." };
const samplePdf = Buffer.from("%PDF-1.7\n1 0 obj<<>>endobj\ntrailer\n%%EOF\n");
const pixel = sharp({ create: { width: 1, height: 1, channels: 3, background: "green" } }).png().toBuffer();
const tick = () => new Promise(resolve => setImmediate(resolve));

async function fixture(t, bytes, name = "image.png") {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-preview-"));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const target = path.join(folder, name);
  await fs.writeFile(target, bytes || await pixel);
  return { folder, target };
}

test("generated images under trusted roots can preview without a prior grant", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-home-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const target = path.join(home, ".grok", "sessions", "thread", "images", "1.png");
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, await pixel);
  const owner = {};
  const previews = createChatImagePreviews({
    decoder: async () => pixel,
    trustedRoots: () => [path.join(home, ".grok", "sessions")],
  });
  assert.equal((await previews.preview(owner, target)).ok, true);
  const outside = path.join(home, "secret.png");
  await fs.writeFile(outside, await pixel);
  assert.deepEqual(await previews.preview(owner, outside), failure);
});

test("a generated image that vanished from a trusted root or chat temp dir reports the missing-file error", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-home-"));
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-tmp-"));
  t.after(() => Promise.all([fs.rm(home, { recursive: true, force: true }), fs.rm(tmp, { recursive: true, force: true })]));
  const project = path.join(home, "project");
  const previews = createChatImagePreviews({ decoder: async () => pixel, trustedRoots: () => [project], tmpdir: () => tmp });
  const owner = {};
  // The provider's per-turn directory under the project or the host temp dir was deleted.
  for (const gone of [
    path.join(project, "tmp", "chats", "chat-1", "provider-abc", "codex", "generated_images", "thread", "exec.png"),
    path.join(project, "YAAM-data", "chats", "chat-1", "media", "fox-0123456789abcdef.jpg"),
    path.join(tmp, "YAAM-chat-xyz", "provider-antigravity-1", "brain", "session", "probe.jpg"),
  ]) assert.deepEqual(await previews.preview(owner, gone), missingFailure, gone);
  // Paths outside the trusted stores stay opaque, whether or not they exist.
  for (const outside of [path.join(home, "secret", "gone.png"), path.join(tmp, "other-app", "gone.png"), path.join(project, "notes.txt")]) {
    assert.deepEqual(await previews.preview(owner, outside), failure, outside);
  }
  const restored = path.join(project, "YAAM-data", "chats", "chat-1", "media", "fox-0123456789abcdef.jpg");
  await fs.mkdir(path.dirname(restored), { recursive: true });
  await fs.writeFile(restored, await pixel);
  assert.equal((await previews.preview(owner, restored)).ok, true);
});

test("a request naming a conversation still reaches the generated-image route when the attachment scope declines", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-home-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const project = path.join(home, "project");
  const generated = path.join(project, "YAAM-data", "chats", "chat-1", "media", "fox-0123456789abcdef.jpg");
  await fs.mkdir(path.dirname(generated), { recursive: true });
  await fs.writeFile(generated, await pixel);
  const outside = path.join(home, "elsewhere.png");
  await fs.writeFile(outside, await pixel);
  const requests = [];
  const previews = createChatImagePreviews({ decoder: async () => pixel, trustedRoots: () => [project],
    authorizeFile: async (_owner, source, options) => { requests.push({ source, conversationId: options.conversationId }); return options.conversationId === "missing" ? missingFailure : { ok: false }; } });
  const owner = {};
  assert.equal((await previews.preview(owner, generated, { conversationId: "chat-1" })).ok, true);
  assert.deepEqual(await previews.preview(owner, outside, { conversationId: "chat-1" }), failure);
  // A window that never obtained the grant learns that the saved attachment is gone.
  assert.deepEqual(await previews.preview({}, generated, { conversationId: "missing" }), missingFailure);
  assert.deepEqual(await previews.preview({}, generated, { conversationId: "chat-1", thumbnail: false }).then(result => result.ok), true);
  assert.ok(requests.every(request => request.conversationId), "the attachment scope is consulted first");
  assert.deepEqual(await previews.previewDocument(owner, path.join(project, "YAAM-data", "chats", "chat-1", "media", "notes.txt"), { conversationId: "chat-1" }), pdfFailure);
});

test("preview grants belong to the selected window and never authorize arbitrary requests", async t => {
  const { target } = await fixture(t);
  const owner = {}, other = {};
  let opened = 0;
  const previews = createChatImagePreviews({ decoder: async () => pixel, fileSystem: { ...fs, open: async (...args) => { opened++; return fs.open(...args); } } });
  assert.deepEqual(await previews.preview(owner, target), failure);
  previews.allowFiles(owner, [target]);
  for (const source of [null, {}, "relative.png", `file://${target}`, "https://example.test/image.png", target + String.fromCharCode(0), target + ".other"]) assert.deepEqual(await previews.preview(owner, source), failure);
  assert.deepEqual(await previews.preview(other, target), failure);
  assert.equal(opened, 0);
  assert.equal((await previews.preview(owner, target)).ok, true);
  assert.equal(opened, 1);
});

test("all platforms pass bounded pinned bytes to the same decoder and return transient PNG only", async t => {
  const { target } = await fixture(t);
  for (const platform of ["darwin", "linux", "win32"]) {
    const owner = {}, calls = [];
    const previews = createChatImagePreviews({ platform, nativeImage: new Proxy({}, { get() { assert.fail("OS decoder must not be used"); } }), decoder: async (payload, options) => {
      calls.push(payload); assert.ok(options.signal instanceof AbortSignal); return pixel;
    } });
    const attachment = { name: "image.png", path: target };
    previews.allowFiles(owner, [attachment]);
    for (const thumbnail of [true, false]) {
      const result = await previews.preview(owner, target, { thumbnail, width: 900000 });
      assert.deepEqual(Object.keys(result), ["ok", "src", "path"]);
      assert.deepEqual(Buffer.from(result.src.split(",")[1], "base64"), await pixel);
    }
    assert.deepEqual(calls.map(call => call.size), [THUMBNAIL_SIZE, PREVIEW_SIZE]);
    assert.ok(calls.every(call => call.format === "png" && call.bytes.equals(awaitedPixel)));
    assert.deepEqual(attachment, { name: "image.png", path: target });
  }
});
let awaitedPixel;
test.before(async () => { awaitedPixel = await pixel; });

test("file bytes determine format despite opaque/misleading filenames; SVG and documents are rejected", async t => {
  const { folder, target } = await fixture(t, await pixel, "image.heic");
  const owner = {};
  let decoded = 0;
  const previews = createChatImagePreviews({ decoder: async payload => { decoded++; assert.equal(payload.format, "png"); return pixel; } });
  previews.allowFiles(owner, [target]);
  assert.equal((await previews.preview(owner, target)).ok, true);
  for (const [name, text] of [["fake.png", "<svg onload='alert(1)'/>"], ["document.png", "%PDF-1.7"], ["secret.jpg", "plain text"]]) {
    const file = path.join(folder, name); await fs.writeFile(file, text); previews.allowFiles(owner, [file]);
    assert.deepEqual(await previews.preview(owner, file), { ...failure, unsupported: true });
  }
  assert.equal(decoded, 1);
});

test("missing, oversized, empty and nonregular files cannot reach the decoder", async t => {
  const { folder } = await fixture(t);
  const owner = {};
  const large = path.join(folder, "large.png"), empty = path.join(folder, "empty.png"), missing = path.join(folder, "missing.png");
  const handle = await fs.open(large, "w"); await handle.truncate(MAX_IMAGE_BYTES + 1); await handle.close(); await fs.writeFile(empty, "");
  const previews = createChatImagePreviews({ decoder: () => assert.fail("Must reject before decoding") });
  previews.allowFiles(owner, [folder, large, empty, missing]);
  for (const source of [folder, large, empty, missing]) assert.deepEqual(await previews.preview(owner, source), source === missing ? missingFailure : failure);
});

test("decoder failures always close the pinned file descriptor", async t => {
  const { target } = await fixture(t);
  const owner = {}; let closes = 0;
  const previews = createChatImagePreviews({ decoder: async () => { throw Error("bad pixels"); }, fileSystem: { ...fs, open: async (...args) => {
    const handle = await fs.open(...args);
    return { stat: () => handle.stat(), read: (...args) => handle.read(...args), close: async () => { closes++; await handle.close(); } };
  } } });
  previews.allowFiles(owner, [target]);
  assert.deepEqual(await previews.preview(owner, target), failure); assert.equal(closes, 1);
});

test("decoder output must be a bounded PNG with valid pixel dimensions", async t => {
  const { target } = await fixture(t);
  const oversized = Buffer.from(await pixel); oversized.writeUInt32BE(THUMBNAIL_SIZE + 1, 16);
  for (const output of [Buffer.alloc(0), Buffer.from("<svg/>"), Buffer.concat([await pixel, Buffer.alloc(129 * 1024)]), oversized]) {
    const owner = {}; const previews = createChatImagePreviews({ decoder: async () => output }); previews.allowFiles(owner, [target]);
    assert.deepEqual(await previews.preview(owner, target), failure);
  }
});

test("twelve full previews use at most two decode slots and preserve all queued requests", async t => {
  const { target } = await fixture(t); const owner = {};
  let active = 0, maximum = 0, count = 0, release;
  const together = new Promise(resolve => { release = resolve; });
  const previews = createChatImagePreviews({ decoder: async () => {
    active++; maximum = Math.max(maximum, active); count++;
    // Hold the first slot until the second decoder starts, independently of
    // filesystem scheduling, so the assertion actually exercises both slots.
    if (count === 2) release();
    await together; await tick(); active--; return pixel;
  } });
  previews.allowFiles(owner, [target]);
  const results = await Promise.all(Array.from({ length: 12 }, () => previews.preview(owner, target, { thumbnail: false })));
  assert.equal(maximum, 2); assert.equal(count, 12); assert.ok(results.every(result => result.ok));
});

test("navigation cancels active/queued previews, revokes grants and leaves decode slots reusable", async t => {
  const { target } = await fixture(t); const owner = new EventEmitter(); let count = 0, release;
  const started = new Promise(resolve => { release = resolve; });
  let block = true;
  const previews = createChatImagePreviews({ decoder: async (_payload, { signal }) => {
    if (!block) return pixel;
    count++; if (count === 2) release();
    await new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(Error("Cancelled")), { once: true }));
  } });
  previews.allowFiles(owner, [target]);
  const pending = Array.from({ length: 8 }, () => previews.preview(owner, target));
  await started; owner.emit("did-start-navigation", {}, "file:///new.html", false, true);
  assert.ok((await Promise.all(pending)).every(result => !result.ok)); assert.equal(count, 2);
  assert.deepEqual(await previews.preview(owner, target), failure);
  block = false; previews.allowFiles(owner, [target]); assert.equal((await previews.preview(owner, target)).ok, true);
  owner.emit("destroyed"); assert.deepEqual(await previews.preview(owner, target), failure);
});

test("a grant cannot follow a later symlink destination change", async t => {
  const { folder, target } = await fixture(t);
  const other = path.join(folder, "other.png"); await fs.writeFile(other, await pixel);
  let canonical = await fs.realpath(target), granted;
  const grantRead = new Promise(resolve => { granted = resolve; });
  const previews = createChatImagePreviews({ decoder: () => assert.fail("Changed target must not decode"), fileSystem: { ...fs, realpath: async () => { const selected = canonical; granted(); return selected; } } });
  const owner = {}; previews.allowFiles(owner, [target]); await grantRead; canonical = await fs.realpath(other);
  assert.deepEqual(await previews.preview(owner, target), failure);
});

test("file replacement during decoding rejects the stale result", async t => {
  const { target } = await fixture(t); const owner = {};
  const previews = createChatImagePreviews({ decoder: async () => { await fs.writeFile(target, Buffer.concat([await pixel, Buffer.from("changed")])); return pixel; } });
  previews.allowFiles(owner, [target]); assert.deepEqual(await previews.preview(owner, target), failure);
});

test("thumbnail reuse revalidates its file and never caches enlarged previews or crosses windows", async t => {
  const { target } = await fixture(t);
  const owner = {}, other = {};
  const sizes = [];
  let opens = 0;
  const previews = createChatImagePreviews({ decoder: async ({ size }) => { sizes.push(size); return pixel; },
    fileSystem: { ...fs, open: async (...args) => { opens++; return fs.open(...args); } } });
  previews.allowFiles(owner, [target]);
  const first = await previews.preview(owner, target);
  assert.equal(first.ok, true);
  assert.deepEqual(await previews.preview(owner, target), first);
  assert.deepEqual(sizes, [THUMBNAIL_SIZE], "an unchanged thumbnail avoids decoding twice");
  assert.equal(opens, 2, "a cache hit still checks the current pinned source file");
  for (let index = 0; index < 2; index++) assert.equal((await previews.preview(owner, target, { thumbnail: false })).ok, true);
  assert.deepEqual(sizes, [THUMBNAIL_SIZE, PREVIEW_SIZE, PREVIEW_SIZE]);
  assert.deepEqual(await previews.preview(other, target), failure);
  previews.allowFiles(other, [target]);
  assert.equal((await previews.preview(other, target)).ok, true);
  assert.equal(sizes.length, 4, "another authorized window owns a separate cache");
  previews.revoke(owner);
  assert.deepEqual(await previews.preview(owner, target), failure);
  previews.allowFiles(owner, [target]);
  assert.equal((await previews.preview(owner, target)).ok, true);
  assert.equal(sizes.length, 5, "navigation/revocation clears the previous thumbnail cache");
});

test("cached thumbnails disappear after deletion, rename or move of the original attachment", async t => {
  for (const operation of ["delete", "rename", "move"]) {
    const { folder, target } = await fixture(t);
    const owner = {};
    let decodes = 0;
    const previews = createChatImagePreviews({ decoder: async () => { decodes++; return pixel; } });
    previews.allowFiles(owner, [target]);
    assert.equal((await previews.preview(owner, target)).ok, true);
    assert.equal((await previews.preview(owner, target)).ok, true);
    if (operation === "delete") await fs.unlink(target);
    else {
      const destination = operation === "move" ? path.join(folder, "elsewhere", "image.png") : path.join(folder, "renamed.png");
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.rename(target, destination);
    }
    assert.deepEqual(await previews.preview(owner, target), missingFailure, operation);
    assert.equal(decodes, 1, "a missing source never returns its old cached pixels or reaches the decoder");
  }
});

test("modified or replaced image bytes invalidate cached thumbnails, including replacement with matching size and time", async t => {
  const { target, folder } = await fixture(t);
  const owner = {};
  const red = await sharp({ create: { width: 1, height: 1, channels: 3, background: "red" } }).png().toBuffer();
  const blue = await sharp({ create: { width: 1, height: 1, channels: 3, background: "blue" } }).png().toBuffer();
  assert.equal(red.length, blue.length);
  let decodes = 0;
  const previews = createChatImagePreviews({ decoder: async ({ bytes }) => { decodes++; return bytes; } });
  previews.allowFiles(owner, [target]);
  const first = await previews.preview(owner, target);
  const originalStat = await fs.stat(target);
  await fs.writeFile(target, red);
  await fs.utimes(target, originalStat.atime, new Date(originalStat.mtimeMs + 10000));
  const changed = await previews.preview(owner, target);
  assert.equal(changed.ok, true);
  assert.notEqual(changed.src, first.src);
  const replacement = path.join(folder, "replacement.png");
  const date = new Date(1700000000000);
  await fs.utimes(target, date, date);
  await previews.preview(owner, target); // Cache this exact timestamp.
  await fs.writeFile(replacement, blue);
  await fs.utimes(replacement, date, date);
  await fs.rename(replacement, target);
  const replaced = await previews.preview(owner, target);
  assert.equal(replaced.ok, true);
  assert.notEqual(replaced.src, changed.src, "inode changes invalidate even matching mtime and byte length");
  assert.equal(decodes, 4);
});

test("thumbnail cache is limited to 64 paths and retains recently accessed entries", async t => {
  const { folder } = await fixture(t);
  const paths = Array.from({ length: 65 }, (_, index) => path.join(folder, `${index}.png`));
  await Promise.all(paths.map(target => fs.writeFile(target, awaitedPixel)));
  let decodes = 0;
  const previews = createChatImagePreviews({ decoder: async () => { decodes++; return pixel; } });
  const owner = {};
  previews.allowFiles(owner, paths);
  for (const target of paths.slice(0, 64)) assert.equal((await previews.preview(owner, target)).ok, true);
  await previews.preview(owner, paths[0]); // Keep this entry newer than path 1.
  await previews.preview(owner, paths[64]);
  assert.equal(decodes, 65);
  await previews.preview(owner, paths[0]);
  assert.equal(decodes, 65, "recently accessed entry remains cached");
  await previews.preview(owner, paths[1]);
  assert.equal(decodes, 66, "least recently used entry is decoded again after eviction");
});

test("real bundled workers preserve aspect/orientation and reject corrupt images and pixel bombs", async () => {
  const bytes = await sharp({ create: { width: 600, height: 300, channels: 3, background: "green" } }).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const result = await decodeImageInWorker({ bytes, size: 96 }); const info = await sharp(result).metadata();
  assert.equal(info.width, 48); assert.equal(info.height, 96); assert.equal(info.orientation, undefined);
  const bomb = Buffer.alloc(54); bomb.write("BM"); bomb.writeUInt32LE(40, 14); bomb.writeInt32LE(MAX_PIXELS, 18); bomb.writeInt32LE(2, 22);
  for (const input of [(await pixel).subarray(0, 24), Buffer.from([255, 216, 255, 0, 0]), bomb]) await assert.rejects(decodeImageInWorker({ bytes: input, size: 96 }));
  await assert.rejects(decodeImageInWorker({ bytes: await pixel, format: "jpeg", size: 96 }));
});

test("worker success, crash, cancellation and timeout all terminate before settling", async () => {
  const workers = [];
  class FakeWorker extends EventEmitter {
    constructor(_path, options) { super(); this.options = options; workers.push(this); }
    terminate() { this.terminations = (this.terminations || 0) + 1; return this.delay || Promise.resolve(0); }
  }
  let finishTermination;
  const pending = decodeImageInWorker({ bytes: await pixel, size: 96 }, { WorkerClass: FakeWorker });
  const first = workers.at(-1); first.delay = new Promise(resolve => { finishTermination = resolve; });
  assert.equal(first.options.resourceLimits.maxOldGenerationSizeMb, 256);
  let settled = false; pending.then(() => { settled = true; }); first.emit("message", { ok: true, bytes: Uint8Array.from(await pixel) }); await tick();
  assert.equal(settled, false); assert.equal(first.terminations, 1); finishTermination(); assert.deepEqual(await pending, await pixel);
  const crash = decodeImageInWorker({}, { WorkerClass: FakeWorker }); workers.at(-1).emit("error", Error("Crash")); await assert.rejects(crash, /Crash/); assert.equal(workers.at(-1).terminations, 1);
  const controller = new AbortController(); const cancelled = decodeImageInWorker({}, { WorkerClass: FakeWorker, signal: controller.signal }); controller.abort(); await assert.rejects(cancelled, /cancelled/); assert.equal(workers.at(-1).terminations, 1);
  const timeout = decodeImageInWorker({}, { WorkerClass: FakeWorker, timeoutMs: 5 }); await assert.rejects(timeout, /timed out/); assert.equal(workers.at(-1).terminations, 1);
  const count = workers.length; await assert.rejects(decodeImageInWorker({}, { WorkerClass: FakeWorker, signal: controller.signal }), /cancelled/); assert.equal(workers.length, count);
});

test("file previews preserve GIF/WebP playback while thumbnails remain bounded PNG", async () => {
  const pixels = Buffer.alloc(64 * 64 * 3);
  pixels.fill(180, 0, 64 * 32 * 3);
  pixels.fill(40, 64 * 32 * 3);
  for (const format of ["gif", "webp"]) {
    const bytes = await sharp(pixels, {raw:{width:64, height:64, channels:3, pageHeight:32}})
      .toFormat(format, {loop:0, delay:[100, 100]}).toBuffer();
    assert.equal((await sharp(bytes, {animated:true}).metadata()).pages, 2);
    const playback = await decodeImageInWorker({bytes, size:1600, preserveAnimation:true});
    assert.deepEqual(playback, bytes);
    assert.equal(imageFormat(playback), format);
    const thumbnail = await decodeImageInWorker({bytes, size:32});
    assert.equal(imageFormat(thumbnail), "png");
    assert.equal((await sharp(thumbnail).metadata()).width, 32);
    await assert.rejects(decodeImageInWorker({bytes:bytes.subarray(0, 16), size:1600, preserveAnimation:true}));
  }
});

test("real BMP decoding makes RGB pixels opaque and preserves an explicit alpha mask", async () => {
  const bmp = require("bmp-ts");
  for (const bitPP of [16, 24, 32]) {
    const bytes = bmp.encode({ data: Buffer.from([0, 40, 180, 30]), width: 1, height: 1, bitPP }).data;
    const output = await decodeImageInWorker({ bytes, size: 96 });
    const rgba = await sharp(output).ensureAlpha().raw().toBuffer();
    assert.equal(rgba[3], 255, `BMP${bitPP} without alpha must be opaque`);
    assert.ok(rgba[1] > rgba[0] + 50 && rgba[1] > rgba[2] + 50, `BMP${bitPP} retains the green image`);
  }
  // Two pixels in a BITMAPV4HEADER with explicit RGBA masks. Unlike RGB BMP,
  // this format expresses genuine transparency that must not be overwritten.
  const bytes = Buffer.alloc(14 + 108 + 8);
  bytes.write("BM"); bytes.writeUInt32LE(bytes.length, 2); bytes.writeUInt32LE(122, 10);
  bytes.writeUInt32LE(108, 14); bytes.writeInt32LE(2, 18); bytes.writeInt32LE(1, 22);
  bytes.writeUInt16LE(1, 26); bytes.writeUInt16LE(32, 28); bytes.writeUInt32LE(3, 30);
  bytes.writeUInt32LE(0x00ff0000, 54); bytes.writeUInt32LE(0x0000ff00, 58); bytes.writeUInt32LE(0x000000ff, 62); bytes.writeUInt32LE(0xff000000, 66);
  Buffer.from([40, 180, 30, 128, 40, 180, 30, 0]).copy(bytes, 122);
  const rgba = await sharp(await decodeImageInWorker({ bytes, size: 96 })).ensureAlpha().raw().toBuffer();
  assert.deepEqual([...rgba.subarray(0, 4)], [30, 180, 40, 128]);
  assert.equal(rgba[7], 0, "explicit transparent pixel remains transparent");
});

test("raster detection rejects nonimage ISOBMFF and SVG bytes", () => {
  assert.equal(imageFormat(Buffer.from("<svg/>")), "");
  assert.equal(imageFormat(Buffer.from("000000186674797069736f6d", "hex")), "");
  assert.equal(imageFormat(Buffer.from("000000186674797068656963000000006d696631", "hex")), "heic");
  assert.equal(imageFormat(Buffer.from("000000186674797061766966000000006d696631", "hex")), "avif");
});

test("readPdf grants belong to the selected window and require PDF magic", async t => {
  const { target } = await fixture(t, samplePdf, "notes.pdf");
  const owner = {}, other = {};
  let opened = 0;
  const previews = createChatImagePreviews({ decoder: () => assert.fail("PDF preview must not use the image decoder"),
    fileSystem: { ...fs, open: async (...args) => { opened++; return fs.open(...args); } } });
  assert.deepEqual(await previews.readPdf(owner, target), pdfFailure);
  previews.allowFiles(owner, [target]);
  for (const source of [null, {}, "relative.pdf", `file://${target}`, "https://example.test/notes.pdf", target + String.fromCharCode(0), target + ".other"]) {
    assert.deepEqual(await previews.readPdf(owner, source), pdfFailure);
  }
  assert.deepEqual(await previews.readPdf(other, target), pdfFailure);
  assert.equal(opened, 0);
  const result = await previews.readPdf(owner, target);
  assert.equal(result.ok, true);
  assert.equal(result.kind, "pdf");
  assert.equal(result.name, "notes.pdf");
  assert.deepEqual(Object.keys(result).sort(), ["bytes", "kind", "name", "ok", "path"]);
  assert.deepEqual(result.bytes, samplePdf);
  assert.equal(opened, 1);
});

test("readPdf rejects empty, oversized, missing, nonregular and non-PDF files", async t => {
  const { folder } = await fixture(t, samplePdf, "ok.pdf");
  const owner = {};
  const large = path.join(folder, "large.pdf"), empty = path.join(folder, "empty.pdf");
  const missing = path.join(folder, "missing.pdf"), spoofed = path.join(folder, "spoofed.pdf");
  const handle = await fs.open(large, "w"); await handle.truncate(MAX_PDF_BYTES + 1); await handle.close();
  await fs.writeFile(empty, "");
  await fs.writeFile(spoofed, "not a pdf");
  const previews = createChatImagePreviews({ decoder: () => assert.fail("Must reject before decoding") });
  previews.allowFiles(owner, [folder, large, empty, missing, spoofed, path.join(folder, "ok.pdf")]);
  for (const source of [folder, large, empty, missing, spoofed]) assert.deepEqual(await previews.readPdf(owner, source), source === missing ? missingFailure : pdfFailure);
  assert.equal((await previews.readPdf(owner, path.join(folder, "ok.pdf"))).ok, true);
});

test("readPdf cannot follow a later symlink destination change", async t => {
  const { folder, target } = await fixture(t, samplePdf, "notes.pdf");
  const other = path.join(folder, "other.pdf"); await fs.writeFile(other, samplePdf);
  let canonical = await fs.realpath(target), granted;
  const grantRead = new Promise(resolve => { granted = resolve; });
  const previews = createChatImagePreviews({ fileSystem: { ...fs, realpath: async () => { const selected = canonical; granted(); return selected; } } });
  const owner = {}; previews.allowFiles(owner, [target]); await grantRead; canonical = await fs.realpath(other);
  assert.deepEqual(await previews.readPdf(owner, target), pdfFailure);
});

test("file replacement during a PDF read rejects the stale result", async t => {
  const { target } = await fixture(t, samplePdf, "notes.pdf");
  const owner = {};
  const previews = createChatImagePreviews({ fileSystem: { ...fs, open: async (...args) => {
    const handle = await fs.open(...args);
    return { stat: () => handle.stat(), read: async (...readArgs) => {
      const result = await handle.read(...readArgs);
      await fs.writeFile(target, Buffer.concat([samplePdf, Buffer.from("changed")]));
      return result;
    }, close: () => handle.close() };
  } } });
  previews.allowFiles(owner, [target]);
  assert.deepEqual(await previews.readPdf(owner, target), pdfFailure);
});

test("previewDocument reads text, svg and media attachments and rejects binary or unauthorized files", async t => {
  const { folder } = await fixture(t);
  const owner = {}, other = {};
  const notes = path.join(folder, "notes.py");
  const svg = path.join(folder, "icon.svg");
  const entity = path.join(folder, "bad.svg");
  const song = path.join(folder, "clip.mp3");
  const binary = path.join(folder, "notes.txt");
  const slides = path.join(folder, "deck.pptx");
  const noteRtf = path.join(folder, "note.rtf");
  const page = path.join(folder, "page.odt");
  await fs.writeFile(notes, "print('hello')\n");
  await fs.writeFile(svg, '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>');
  await fs.writeFile(entity, '<!ENTITY x SYSTEM "file:///etc/passwd"><svg/>');
  await fs.writeFile(song, Buffer.from("ID3fake"));
  await fs.writeFile(binary, Buffer.from([0, 1, 2, 3, 4]));
  await fs.writeFile(slides, "not office");
  await fs.writeFile(noteRtf, "{\\rtf1 hi}");
  await fs.writeFile(page, "odt-bytes");
  const parsed = [];
  const previews = createChatImagePreviews({
    decoder: () => assert.fail("document preview must not use the image decoder"),
    parseDocument: async payload => { parsed.push(payload.extension); return { kind: "html", html: "<p>Letter</p>" }; },
  });
  const letter = path.join(folder, "letter.docx");
  await fs.writeFile(letter, "PK\x03\x04not-a-real-docx-but-parse-is-mocked");
  assert.deepEqual(await previews.previewDocument(owner, notes), pdfFailure);
  previews.allowFiles(owner, [notes, svg, entity, song, binary, slides, noteRtf, page, letter]);
  const python = await previews.previewDocument(owner, notes);
  assert.equal(python.ok, true);
  assert.equal(python.kind, "text");
  assert.equal(python.language, "python");
  assert.match(python.text, /print\('hello'\)/);
  const picture = await previews.previewDocument(owner, svg);
  assert.equal(picture.ok, true);
  assert.equal(picture.kind, "svg");
  assert.match(picture.text, /<svg/);
  assert.deepEqual(await previews.previewDocument(owner, entity), pdfFailure);
  const audio = await previews.previewDocument(owner, song);
  assert.equal(audio.ok, true);
  assert.equal(audio.kind, "media");
  assert.equal(audio.mime, "audio/mpeg");
  assert.deepEqual(audio.bytes, Buffer.from("ID3fake"));
  assert.deepEqual(await previews.previewDocument(owner, binary), pdfFailure);
  const deck = await previews.previewDocument(owner, slides);
  assert.equal(deck.ok, true);
  assert.equal(deck.kind, "html");
  assert.equal((await previews.previewDocument(owner, noteRtf)).kind, "html");
  assert.equal((await previews.previewDocument(owner, page)).kind, "html");
  const office = await previews.previewDocument(owner, letter);
  assert.equal(office.ok, true);
  assert.equal(office.kind, "html");
  assert.deepEqual(parsed, ["pptx", "rtf", "odt", "docx"]);
  assert.deepEqual(await previews.previewDocument(other, notes), pdfFailure);
  const archive = path.join(folder, "ZIP.zip");
  await fs.writeFile(archive, Buffer.alloc(0));
  previews.allowFiles(owner, [archive]);
  const zip = await previews.previewDocument(owner, archive);
  assert.equal(zip.ok, true);
  assert.equal(zip.kind, "fallback");
  assert.equal(zip.extension, "zip");
  assert.equal(zip.name, "ZIP.zip");
  assert.equal(zip.path, await fs.realpath(archive));
  assert.equal((await previews.previewDocument(other, archive)).ok, false);
});

test("csv and tsv attachment previews are tables instead of raw text", async t => {
  const { folder } = await fixture(t);
  const table = path.join(folder, "dati.csv");
  const tabs = path.join(folder, "dati.tsv");
  await fs.writeFile(table, 'Nome,"Valore, extra"\nCaffè,42\n');
  await fs.writeFile(tabs, "A\tB\n1\t2\n");
  const owner = {};
  const previews = createChatImagePreviews({ decoder: () => assert.fail("csv preview must not decode an image") });
  previews.allowFiles(owner, [table, tabs]);
  const csv = await previews.previewDocument(owner, table);
  assert.equal(csv.ok, true);
  assert.equal(csv.kind, "spreadsheet");
  assert.deepEqual(csv.sheets[0].rows, [["Nome", "Valore, extra"], ["Caffè", "42"]]);
  const tsv = await previews.previewDocument(owner, tabs);
  assert.deepEqual(tsv.sheets[0].rows, [["A", "B"], ["1", "2"]]);
});

test("html, mermaid and extended media attachments preview like LLM files", async t => {
  const { folder } = await fixture(t);
  const page = path.join(folder, "grafico.html");
  const diagram = path.join(folder, "flusso.mmd");
  const voice = path.join(folder, "voce.wav");
  const movie = path.join(folder, "clip.MOV");
  await fs.writeFile(page, "<!doctype html><html><head><title>Grafico</title></head><body><p>Delfini</p></body></html>");
  await fs.writeFile(diagram, "flowchart TD\n  A-->B\n");
  await fs.copyFile(path.join(__dirname, "fixtures/chat-pcm.wav"), voice);
  await fs.copyFile(path.join(__dirname, "fixtures/chat-green.mov"), movie);
  const owner = {};
  const previews = createChatImagePreviews({ decoder: () => assert.fail("these previews must not decode an image") });
  previews.allowFiles(owner, [page, diagram, voice, movie]);
  const html = await previews.previewDocument(owner, page);
  assert.equal(html.ok, true);
  assert.equal(html.kind, "page");
  assert.match(html.html, /Delfini/);
  const mermaid = await previews.previewDocument(owner, diagram);
  assert.equal(mermaid.ok, true);
  assert.equal(mermaid.kind, "mermaid");
  assert.match(mermaid.text, /flowchart/);
  const audio = await previews.previewDocument(owner, voice);
  assert.equal(audio.kind, "media");
  assert.equal(audio.mime, "audio/wav");
  const video = await previews.previewDocument(owner, movie);
  assert.equal(video.kind, "media");
  assert.equal(video.mime, "video/mp4");
});
