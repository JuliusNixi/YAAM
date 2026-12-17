/* Portable offline verification of the shared image decoder and real preload.
 * Run: node_modules/.bin/electron tests/chat-image-preview.electron.cjs
 * Generated fixtures, bundled HEIC sample, isolated hidden Electron window.
 * No operating-system thumbnail service, image converter or user data.
 */
const { app, BrowserWindow, ipcMain } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const sharp = require("sharp");
const bmp = require("bmp-ts");
const { createChatImagePreviews } = require("../src/main/chat-image-preview");

const scratch = fsSync.mkdtempSync(path.join(os.tmpdir(), "YAAM-native-preview-"));
app.setPath("userData", path.join(scratch, "user-data"));
app.setPath("sessionData", path.join(scratch, "session-data"));
app.commandLine.appendSwitch("disable-background-networking");
app.commandLine.appendSwitch("disable-component-update");
app.on("window-all-closed", () => {});
const network = [];
let win;

app.whenReady().then(async () => {
  const fixtures = [], width = 2400, height = 1200;
  async function fixture(name, bytes, dimensions = [width, height]) {
    const source = path.join(scratch, name);
    await fs.writeFile(source, bytes);
    fixtures.push({ source, bytes: Buffer.from(bytes), dimensions });
    return source;
  }
  // Input dimensions exceed both preview sizes so every shared decoder must
  // actually resize, preserving aspect ratio and source pixels.
  for (const format of ["png", "jpeg", "webp", "gif", "avif", "tiff"]) {
    const image = sharp({ create: { width, height, channels: 4, background: { r: 30, g: 180, b: 40, alpha: 1 } } });
    const bytes = await image.toFormat(format).toBuffer();
    await fixture(`delfino.${format}`, bytes);
  }
  const bmpPixels = Buffer.alloc(width * height * 4);
  // bmp-ts encoder expects ABGR; its decoder returns canonical RGBA.
  for (let offset = 0; offset < bmpPixels.length; offset += 4) {
    bmpPixels[offset] = 255; bmpPixels[offset + 1] = 40; bmpPixels[offset + 2] = 180; bmpPixels[offset + 3] = 30;
  }
  await fixture("delfino.bmp", bmp.encode({ data: bmpPixels, width, height, bitPP: 24 }).data);
  await fixture("opaque-attachment", fixtures[0].bytes);
  const portrait = await sharp({ create: { width: height, height: width, channels: 4, background: { r: 30, g: 180, b: 40, alpha: 1 } } }).png().toBuffer();
  await fixture("portrait.png", portrait, [height, width]);
  await fixture("delfino.heic", await fs.readFile(path.join(__dirname, "fixtures/solid-green.heic")), [128, 64]);
  await fs.writeFile(path.join(scratch, "index.html"), "<!doctype html><html><body>Isolated image preview test</body></html>");
  const previews = createChatImagePreviews({});
  let requests = 0;
  ipcMain.handle("chat:preview-image", (event, source, options) => {
    assert.equal(event.senderFrame, event.sender.mainFrame);
    requests += 1;
    return previews.preview(event.sender, source, options);
  });
  ipcMain.handle("chat:preview-document", (event, source) => {
    assert.equal(event.senderFrame, event.sender.mainFrame);
    return previews.readPdf(event.sender, source);
  });
  win = new BrowserWindow({ show: false, webPreferences: {
    preload: path.resolve(__dirname, "../src/main/preload.js"), contextIsolation: true, nodeIntegration: false, sandbox: true,
  } });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] }, (details, callback) => { network.push(details.url); callback({ cancel: true }); });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  await win.loadFile(path.join(scratch, "index.html"));
  assert.equal(await win.webContents.executeJavaScript("typeof require"), "undefined");
  // Authorization stays separate from asking the bridge to preview a path.
  assert.equal((await win.webContents.executeJavaScript(`window.YAAM.previewChatImage(${JSON.stringify(fixtures[0].source)})`)).ok, false);
  previews.allowFiles(win.webContents, fixtures.map(item => item.source));
  for (const { source, dimensions } of fixtures) {
    for (const thumbnail of [true, false]) {
      const result = await win.webContents.executeJavaScript(`(async () => {
        const result = await window.YAAM.previewChatImage(${JSON.stringify(source)}, { thumbnail: ${thumbnail} });
        if (!result.ok) return result;
        const image = new Image(); image.src = result.src; await image.decode();
        const canvas = document.createElement('canvas'); canvas.width = 1; canvas.height = 1;
        const context = canvas.getContext('2d');
        const samples = [0.2, 0.5, 0.8].map(position => {
          context.clearRect(0,0,1,1);
          context.drawImage(image,Math.floor(image.naturalWidth*position),Math.floor(image.naturalHeight*position),1,1,0,0,1,1);
          return [...context.getImageData(0,0,1,1).data];
        });
        return { ok:true, keys:Object.keys(result), png:result.src.startsWith('data:image/png;base64,'), width:image.naturalWidth, height:image.naturalHeight, samples };
      })()`);
      assert.equal(result.ok, true, `${path.basename(source)} ${thumbnail ? "thumbnail" : "enlarged"}: ${JSON.stringify(result)}`);
      assert.deepEqual(result.keys, ["ok", "src", "path"]);
      assert.equal(result.png, true);
      const limit = thumbnail ? 96 : 1600;
      const scale = Math.min(1, limit / Math.max(...dimensions));
      assert.deepEqual([result.width, result.height], dimensions.map(size => Math.round(size * scale)), path.basename(source));
      for (const [red, green, blue, alpha] of result.samples) {
        assert.ok(Math.abs(red - 30) <= 20 && Math.abs(green - 180) <= 20 && Math.abs(blue - 40) <= 20 && alpha === 255,
          `Preview must display source green pixels, not a generic icon: ${path.basename(source)} ${JSON.stringify(result.samples)}`);
      }
    }
    process.stdout.write(`PASS ${path.basename(source)}: shared worker, 96px/1600px bounds, aspect ratio and original pixels through preload IPC\n`);
  }
  assert.equal(requests, fixtures.length * 2 + 1);
  const svg = path.join(scratch, "not-an-image.png");
  await fs.writeFile(svg, '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>');
  previews.allowFiles(win.webContents, [svg]);
  const unsupported = await win.webContents.executeJavaScript(`window.YAAM.previewChatImage(${JSON.stringify(svg)}, {thumbnail:true})`);
  assert.equal(unsupported.ok, false); assert.equal(unsupported.unsupported, true);
  process.stdout.write("PASS spoofed SVG rejected without rendering\n");
  for (const format of ["png", "jpeg"]) {
    const source = path.join(scratch, `corrupt.${format}`);
    const original = fixtures.find(item => item.source.endsWith('.' + format));
    await fs.writeFile(source, original.bytes.subarray(0, 32));
    previews.allowFiles(win.webContents, [source]);
    for (const thumbnail of [true, false]) {
      const invalid = await win.webContents.executeJavaScript(`window.YAAM.previewChatImage(${JSON.stringify(source)}, {thumbnail:${thumbnail}})`);
      assert.equal(invalid.ok, false, "Corrupt images must not display a generic file icon");
    }
    process.stdout.write(`PASS truncated ${format.toUpperCase()} with valid signature rejected\n`);
  }
  const pdfSource = path.join(scratch, "notes.pdf");
  const pdfBytes = Buffer.from("%PDF-1.7\n1 0 obj<<>>endobj\ntrailer\n%%EOF\n");
  await fs.writeFile(pdfSource, pdfBytes);
  assert.equal((await win.webContents.executeJavaScript(`(async () => (await window.YAAM.previewChatDocument(${JSON.stringify(pdfSource)})).ok)()`)), false);
  previews.allowFiles(win.webContents, [pdfSource]);
  const pdf = await win.webContents.executeJavaScript(`(async () => {
    const result = await window.YAAM.previewChatDocument(${JSON.stringify(pdfSource)});
    if (!result.ok) return result;
    const bytes = result.bytes instanceof Uint8Array ? result.bytes : Uint8Array.from(result.bytes?.data || []);
    return { ok: true, kind: result.kind, name: result.name, keys: Object.keys(result).sort(), length: bytes.byteLength, magic: String.fromCharCode(...bytes.subarray(0, 5)) };
  })()`);
  assert.deepEqual(pdf, { ok: true, kind: "pdf", name: "notes.pdf", keys: ["bytes", "kind", "name", "ok", "path"], length: pdfBytes.length, magic: "%PDF-" });
  const spoofedPdf = path.join(scratch, "spoofed.pdf");
  await fs.writeFile(spoofedPdf, "not a pdf");
  previews.allowFiles(win.webContents, [spoofedPdf]);
  const rejected = await win.webContents.executeJavaScript(`window.YAAM.previewChatDocument(${JSON.stringify(spoofedPdf)})`);
  assert.equal(rejected.ok, false);
  process.stdout.write("PASS authorized PDF bytes cross preload IPC; spoofed PDF rejected\n");
  for (const { source, bytes } of fixtures) assert.deepEqual(await fs.readFile(source), bytes);
  assert.deepEqual(network, []);
  process.stdout.write(`PASS unchanged fixture bytes and zero network; native runtime ${process.platform}/${process.arch}, same fixtures and decoder on every OS\n`);
  win.destroy();
  await fs.rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  app.exit(0);
}).catch(async error => {
  process.stderr.write(`${error.stack || error}\n`);
  if (win && !win.isDestroyed()) win.destroy();
  await fs.rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  app.exit(1);
});
