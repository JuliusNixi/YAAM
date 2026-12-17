const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createChatMedia, readImage, imageName } = require("../src/main/chat-media");

const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=", "base64");
const dataUrl = `data:image/png;base64,${pixel.toString("base64")}`;

test("Save uses the localized native dialog destination and preserves original bytes", async () => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-save-image-"));
  const destination = path.join(folder, "immagine scelta.png");
  const dialogs = [];
  const media = createChatMedia({
    dialog: { showSaveDialog: async (owner, options) => { dialogs.push({ owner, options }); return { filePath: destination }; } },
    translate: (key) => ({ Save: "Salva", "Save image": "Salva immagine" }[key] || key),
    defaultDirectory: () => folder,
    fetch: () => { throw Error("Inline images must not use the network"); },
  });
  try {
    assert.deepEqual(await media.saveImage("window", { src: dataUrl, name: "delfino.png", path: "/ignored/path.png" }), { ok: true });
    assert.deepEqual(await fs.readFile(destination), pixel);
    assert.equal(dialogs[0].owner, "window");
    assert.equal(dialogs[0].options.title, "Salva immagine");
    assert.equal(dialogs[0].options.buttonLabel, "Salva");
    assert.equal(dialogs[0].options.defaultPath, path.join(folder, "delfino.png"));
    assert.deepEqual(dialogs[0].options.filters, [{ name: "PNG", extensions: ["png"] }]);
  } finally { await fs.rm(folder, { recursive: true, force: true }); }
});

test("cancelling Save never writes a file", async () => {
  let writes = 0;
  const media = createChatMedia({ dialog: { showSaveDialog: async () => ({ canceled: true, filePath: "/must-not-write" }) }, writeFile: async () => { writes += 1; } });
  assert.deepEqual(await media.saveImage(null, { src: dataUrl }), { ok: true, cancelled: true });
  assert.equal(writes, 0);
});

test("invalid image formats, data and local file protocols cannot reach the save dialog", async () => {
  let dialogs = 0;
  let requests = 0;
  const media = createChatMedia({ dialog: { showSaveDialog: async () => { dialogs += 1; } }, fetch: async () => { requests += 1; } });
  for (const src of ["file:///etc/passwd", "javascript:alert(1)", "https://user:secret@example.com/a.png", "http://example.com/a.png",
    "data:image/svg+xml;base64,PHN2Zz4=", "data:image/png;base64,aGVsbG8=", "data:image/png;base64,a!", "data:image/png;base64,==", null]) {
    assert.deepEqual(await media.saveImage(null, { src }), { ok: false, errorKey: "Could not save the image." });
  }
  assert.equal(dialogs, 0);
  assert.equal(requests, 0);
});

test("remote image downloads preserve original bytes and validate every redirect", async () => {
  const urls = [];
  const image = await readImage("https://images.example.test/image", async (url, options) => {
    urls.push(url);
    assert.equal(options.redirect, "manual");
    return urls.length === 1 ? new Response(null, { status: 302, headers: { location: "/original.png" } })
      : new Response(pixel, { headers: { "content-type": "image/png" } });
  });
  assert.deepEqual(urls, ["https://images.example.test/image", "https://images.example.test/original.png"]);
  assert.deepEqual(image.bytes, pixel);
  assert.equal(image.extension, "png");
  let requests = 0;
  await assert.rejects(readImage("https://images.example.test/image", async () => {
    requests += 1;
    return new Response(null, { status: 302, headers: { location: "file:///etc/passwd" } });
  }), /Unsupported image URL/);
  assert.equal(requests, 1);
});

test("oversized and nonimage remote responses are rejected", async () => {
  await assert.rejects(readImage("https://images.example.test/image", async () => new Response(pixel, { headers: { "content-length": String(33 * 1024 * 1024) } })), /too large/);
  await assert.rejects(readImage("https://images.example.test/image", async () => new Response("<html>Not an image</html>")), /Unsupported image format/);
});

test("file suggestions remain a basename and use the actual image extension", () => {
  assert.equal(imageName("../../image.jpg", "png"), "image.png");
  assert.equal(imageName("C:\\private\\delfino.jpg", "png"), "delfino.png");
  assert.equal(imageName("..", "png"), "image.png");
  assert.equal(imageName('x:<script>', "png"), "x__script_.png");
});

test("case-insensitive data URI headers preserve the source bytes", async () => {
  const image = await readImage(dataUrl.replace("data:image/png;base64,", "DATA:IMAGE/PNG;BASE64,"));
  assert.deepEqual(image.bytes, pixel);
  assert.equal(image.extension, "png");
});

test("Copy LaTeX writes the literal source to the clipboard without altering it", () => {
  const writes = [];
  const media = createChatMedia({ clipboard: { writeText: (source) => writes.push(source) } });
  const source = String.raw`\frac{a_1}{b^2} + \text{"caffè"} < x`;
  assert.deepEqual(media.copyLatex(source), { ok: true });
  assert.deepEqual(writes, [source]);
  assert.deepEqual(media.copyLatex(null), { ok: false });
  assert.deepEqual(media.copyLatex(" "), { ok: false });
  assert.deepEqual(writes, [source]);
});

test("Copy image decodes the original bytes and writes a bitmap instead of its URL or text", async () => {
  const decodes = [];
  const writes = [];
  const bitmap = { isEmpty: () => false };
  const media = createChatMedia({
    nativeImage: { createFromBuffer: (bytes) => { decodes.push(bytes); return bitmap; } },
    clipboard: { writeImage: (image) => writes.push(image), writeText: () => assert.fail("Image copy must not write text") },
    dialog: { showSaveDialog: () => assert.fail("Image copy must not open a save dialog") },
    fetch: () => assert.fail("Inline images must not use the network"),
  });
  assert.deepEqual(await media.copyImage({ src: dataUrl }), { ok: true });
  assert.deepEqual(decodes, [pixel]);
  assert.deepEqual(writes, [bitmap]);
});

test("Copy image uses the same validated remote download as Save", async () => {
  const urls = [];
  const writes = [];
  const bitmap = { isEmpty: () => false };
  const media = createChatMedia({
    nativeImage: { createFromBuffer: (bytes) => { assert.deepEqual(bytes, pixel); return bitmap; } },
    clipboard: { writeImage: (image) => writes.push(image) },
    fetch: async (url) => {
      urls.push(url);
      return urls.length === 1 ? new Response(null, { status: 302, headers: { location: "/image.png" } }) : new Response(pixel);
    },
  });
  assert.deepEqual(await media.copyImage({ src: "https://images.example.test/original" }), { ok: true });
  assert.deepEqual(urls, ["https://images.example.test/original", "https://images.example.test/image.png"]);
  assert.deepEqual(writes, [bitmap]);
});

test("invalid or undecodable image copies leave the clipboard unchanged", async () => {
  let decodes = 0;
  const media = createChatMedia({
    nativeImage: { createFromBuffer: () => { decodes += 1; return { isEmpty: () => true }; } },
    clipboard: { writeImage: () => assert.fail("Invalid images must not overwrite the clipboard") },
    fetch: () => assert.fail("Invalid URLs must not use the network"),
  });
  for (const src of ["file:///etc/passwd", "javascript:alert(1)", "data:image/svg+xml;base64,PHN2Zz4=", "data:image/png;base64,aGVsbG8=", null, dataUrl]) {
    assert.deepEqual(await media.copyImage({ src }), { ok: false, errorKey: "Could not copy the image." });
  }
  assert.equal(decodes, 1);
});

test("clipboard errors are returned through the localized image error key", async () => {
  const media = createChatMedia({
    nativeImage: { createFromBuffer: () => ({ isEmpty: () => false }) },
    clipboard: { writeImage: () => { throw Error("Clipboard unavailable"); } },
  });
  assert.deepEqual(await media.copyImage({ src: dataUrl }), { ok: false, errorKey: "Could not copy the image." });
});

test("Copy image uses PNG ClipboardItems and waits for the current Electron asynchronous write", async () => {
  const writes = [];
  let commit, entered;
  const writing = new Promise(resolve => { entered = resolve; });
  const pending = new Promise(resolve => { commit = resolve; });
  class ClipboardItem {
    constructor(items) { this.items = items; }
  }
  const media = createChatMedia({
    ClipboardItem,
    nativeImage: { createFromBuffer: bytes => {
      assert.deepEqual(bytes, pixel);
      return { isEmpty: () => false, toPNG: () => pixel };
    } },
    clipboard: {
      write: async items => { writes.push(items); entered(); await pending; },
      writeImage: () => assert.fail("Prefer ClipboardItem over the legacy API"),
    },
    writeFile: async () => {},
    tmpdir: () => path.join(os.tmpdir(), "YAAM-copy-unused"),
    makeId: () => "id",
  });
  let settled = false;
  const result = media.copyImage({ src: dataUrl }).then(value => { settled = true; return value; });
  await writing;
  assert.equal(settled, false);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].length, 1);
  const item = writes[0][0];
  assert.ok(item instanceof ClipboardItem);
  assert.deepEqual(Object.keys(item.items).sort(), ["image/png", "text/uri-list"]);
  assert.equal(item.items["image/png"].type, "image/png");
  assert.deepEqual(Buffer.from(await item.items["image/png"].arrayBuffer()), pixel);
  commit();
  assert.deepEqual(await result, { ok: true });
});

test("Copy image also places a file URI so Finder, Explorer and file managers can paste", async () => {
  const writes = [];
  const files = [];
  class ClipboardItem { constructor(items) { this.items = items; } }
  const folder = path.join(os.tmpdir(), "YAAM-copy-files");
  const media = createChatMedia({
    ClipboardItem,
    nativeImage: { createFromBuffer: () => ({ isEmpty: () => false, toPNG: () => pixel }) },
    clipboard: { write: async items => writes.push(items) },
    writeFile: async (filePath, data) => { files.push({ filePath, data }); },
    tmpdir: () => folder,
    makeId: () => "copy1",
  });
  assert.deepEqual(await media.copyImage({ src: dataUrl, name: "delfino.png" }), { ok: true });
  assert.equal(files.length, 1);
  assert.equal(files[0].filePath, path.join(folder, "YAAM-copy1-delfino.png"));
  assert.deepEqual(files[0].data, pixel);
  const item = writes[0][0];
  const { pathToFileURL } = require("node:url");
  assert.equal(item.items["text/uri-list"], `${pathToFileURL(files[0].filePath).href}\r\n`);
  assert.equal(item.items["image/png"].type, "image/png");
});

test("asynchronous clipboard rejection is handled without success or legacy retry", async () => {
  let rejectWrite, entered;
  const writing = new Promise(resolve => { entered = resolve; });
  const pending = new Promise((_resolve, reject) => { rejectWrite = reject; });
  const media = createChatMedia({
    ClipboardItem: class { constructor(items) { this.items = items; } },
    nativeImage: { createFromBuffer: () => ({ isEmpty: () => false, toPNG: () => pixel }) },
    clipboard: {
      write: () => { entered(); return pending; },
      writeImage: () => assert.fail("A failed write must not retry through a different API"),
    },
    writeFile: async () => {},
    tmpdir: () => os.tmpdir(),
    makeId: () => "id",
  });
  const result = media.copyImage({ src: dataUrl });
  await writing;
  rejectWrite(new Error("Clipboard unavailable"));
  assert.deepEqual(await result, { ok: false, errorKey: "Could not copy the image." });
});

test("empty PNG encoding never overwrites the clipboard", async () => {
  const media = createChatMedia({
    ClipboardItem: class {},
    nativeImage: { createFromBuffer: () => ({ isEmpty: () => false, toPNG: () => Buffer.alloc(0) }) },
    clipboard: { write: () => assert.fail("An empty image must not reach the clipboard") },
  });
  assert.deepEqual(await media.copyImage({ src: dataUrl }), { ok: false, errorKey: "Could not copy the image." });
});

test("Copy code preserves whitespace, Unicode and literal markup as clipboard text", () => {
  const copied = [];
  const media = createChatMedia({ clipboard: { writeText: text => copied.push(text) } });
  const code = '\tpublic class Main {\n  // caffè ☕\n  String text = "<div> & **literal**";\n}\n';
  assert.deepEqual(media.copyCode(code), { ok: true });
  assert.deepEqual(copied, [code]);
  assert.deepEqual(media.copyCode({ text: code }), { ok: false, errorKey: "Could not copy the code." });
  assert.deepEqual(copied, [code]);
});

test("clipboard write failures return the code copy error", () => {
  const media = createChatMedia({ clipboard: { writeText() { throw Error('Clipboard unavailable'); } } });
  assert.deepEqual(media.copyCode('int x = 1;'), { ok: false, errorKey: "Could not copy the code." });
});

test("Show in explorer reveals an image through the system file manager", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-show-image-"));
  const project = path.join(root, "project");
  const home = path.join(root, "home");
  const tmp = path.join(root, "tmp");
  await fs.mkdir(project);
  await fs.mkdir(home);
  await fs.mkdir(tmp);
  const files = [
    path.join(project, "dolphin.png"),
    path.join(home, "generated.png"),
    path.join(tmp, "scratch.jpg"),
  ];
  for (const file of files) await fs.writeFile(file, pixel);
  const revealed = [];
  const media = createChatMedia({
    showItemInFolder: async (target) => { revealed.push(target); },
    projectRoot: () => project,
    homeDirectory: () => home,
    tmpdir: () => tmp,
  });
  try {
    const { pathToFileURL } = require("node:url");
    for (const file of files) {
      assert.deepEqual(await media.showImage({ path: file }), { ok: true });
    }
    assert.deepEqual(await media.showImage({ path: pathToFileURL(files[0]).href }), { ok: true });
    const reals = await Promise.all(files.map((file) => fs.realpath(file)));
    assert.deepEqual(revealed, [...reals, reals[0]]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("Show in explorer rejects missing, relative, non-image and out-of-tree paths", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-show-image-deny-"));
  const project = path.join(root, "project");
  const home = path.join(root, "home");
  const tmp = path.join(root, "tmp");
  const outside = path.join(root, "outside.png");
  await fs.mkdir(project);
  await fs.mkdir(home);
  await fs.mkdir(tmp);
  await fs.writeFile(outside, pixel);
  await fs.writeFile(path.join(project, "notes.txt"), "not an image");
  await fs.mkdir(path.join(project, "album.png"));
  const revealed = [];
  const media = createChatMedia({
    showItemInFolder: async (target) => { revealed.push(target); },
    projectRoot: () => project,
    homeDirectory: () => home,
    tmpdir: () => tmp,
  });
  try {
    for (const payload of [
      { path: outside },
      { path: path.join(project, "notes.txt") },
      { path: path.join(project, "album.png") },
      { path: path.join(project, "missing.png") },
      { path: "dolphin.png" },
      { path: "../outside.png" },
      { path: "" },
      { path: null },
      {},
    ]) {
      assert.deepEqual(await media.showImage(payload), { ok: false, errorKey: "Could not show the image." });
    }
    assert.deepEqual(revealed, []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("Show in explorer does not follow a symlink out of the allowed roots", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-show-image-link-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const project = path.join(root, "project");
  const home = path.join(root, "home");
  const tmp = path.join(root, "tmp");
  await fs.mkdir(project);
  await fs.mkdir(home);
  await fs.mkdir(tmp);
  const secret = path.join(root, "secret.png");
  await fs.writeFile(secret, pixel);
  const linked = path.join(project, "dolphin.png");
  try {
    await fs.symlink(secret, linked);
  } catch {
    t.skip("symlinks are unavailable");
    return;
  }
  const revealed = [];
  const media = createChatMedia({
    showItemInFolder: async (target) => { revealed.push(target); },
    projectRoot: () => project,
    homeDirectory: () => home,
    tmpdir: () => tmp,
  });
  assert.deepEqual(await media.showImage({ path: linked }), { ok: false, errorKey: "Could not show the image." });
  assert.deepEqual(revealed, []);
});
