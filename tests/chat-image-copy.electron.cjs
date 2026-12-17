/* Offline image-copy regression through the real renderer, sandboxed preload,
 * IPC and Electron ClipboardItem. The writer is simulated: never touch the
 * operating-system clipboard or real user chats.
 * Run: node_modules/.bin/electron tests/chat-image-copy.electron.cjs
 */
const { app, BrowserWindow, ipcMain, nativeImage, clipboard, ClipboardItem } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { randomBytes } = require("node:crypto");
const sharp = require("sharp");
const { createChatMedia } = require("../src/main/chat-media");
const { renderContent, stopContentRenderer } = require("../src/main/content-renderer");

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "YAAM-image-copy-"));
app.setPath("userData", path.join(scratch, "user-data"));
app.setPath("sessionData", path.join(scratch, "session-data"));
app.commandLine.appendSwitch("disable-background-networking");
app.commandLine.appendSwitch("disable-component-update");
app.on("window-all-closed", () => {});
let win;
const network = [], writes = [], received = [];
let failWrite = false;
const media = createChatMedia({
  nativeImage, ClipboardItem,
  clipboard: {
    async write(items) {
      assert.equal(items.length, 1);
      assert.ok(items[0] instanceof ClipboardItem);
      assert.ok(items[0].types.includes("image/png"));
      assert.ok(items[0].types.includes("text/uri-list"));
      const list = await items[0].getType("text/uri-list");
      const uris = (await list.text()).split(/\r?\n/).filter(Boolean);
      assert.equal(uris.length, 1);
      assert.match(uris[0], /^file:\/\//);
      const blob = await items[0].getType("image/png");
      assert.equal(blob.type, "image/png");
      const png = Buffer.from(await blob.arrayBuffer());
      const bitmap = nativeImage.createFromBuffer(png);
      assert.equal(bitmap.isEmpty(), false);
      if (failWrite) throw Error("Simulated asynchronous clipboard rejection");
      writes.push({ png, size: bitmap.getSize() });
    },
  },
  fetch: () => assert.fail("Inline images must not use the network"),
});
ipcMain.handle("chat:copy-image", async (event, payload) => {
  assert.equal(event.senderFrame, event.sender.mainFrame);
  const result = await media.copyImage(payload);
  received.push({ src: payload.src, result });
  return result;
});
ipcMain.handle("dialog:error", (_event, payload) => assert.fail(JSON.stringify(payload)));
// The real preload renders Markdown through the main process, as in main.js.
ipcMain.on("engine:parse-transcript-sync", async (event, source) => {
  event.returnValue = typeof source === "string" && source.startsWith("\u001eYAAM_RENDER:")
    ? await renderContent(JSON.parse(source.slice(13))) : { ok: false, chunks: [], answer: "" };
});

app.whenReady().then(async () => {
  assert.equal(typeof clipboard.write, "function", "Exercise the API provided by the installed Electron");
  assert.equal(typeof ClipboardItem, "function");
  // The canonical renderer shows inline data: images only up to 120000
  // characters; larger generated images are files, and the chat hydrates their
  // <img> with the PNG data URI returned by chat:preview-image. Cover both paths.
  const fixtures = [];
  const small = { width: 160, height: 90 }, large = { width: 1672, height: 941 };
  const smallPixels = randomBytes(small.width * small.height * 3);
  const smallBytes = await sharp(smallPixels, { raw: { ...small, channels: 3 } }).png().toBuffer();
  fixtures.push({ label: "inline png", ...small, pixels: smallPixels, markdown: `data:image/png;base64,${smallBytes.toString("base64")}` });
  assert.ok(fixtures[0].markdown.length <= 120000, "The inline fixture stays within the renderer's data URI limit");
  const largePixels = randomBytes(large.width * large.height * 3);
  const previews = new Map();
  for (const format of ["png", "jpeg"]) {
    const file = path.join(scratch, `generated image.${format}`);
    fs.writeFileSync(file, await sharp(largePixels, { raw: { ...large, channels: 3 } }).toFormat(format).toBuffer());
    previews.set(file, `data:image/png;base64,${(await sharp(file).png().toBuffer()).toString("base64")}`);
    fixtures.push({ label: `generated ${format} file`, ...large, pixels: format === "png" ? largePixels : null, markdown: `<${file}>`, file });
  }
  assert.ok(previews.get(fixtures[1].file).length > 2_664_318, "Exercise a payload at least as large as the reported generated image");
  ipcMain.handle("chat:preview-image", (_event, source) => previews.has(source) ? { ok: true, src: previews.get(source) } : { ok: false });
  const renderer = relative => pathToFileURL(path.resolve(__dirname, "../src/renderer", relative)).href;
  fs.writeFileSync(path.join(scratch, "index.html"), `<!doctype html><html><head><meta charset="utf-8">
    <link rel="stylesheet" href="${renderer("styles.css")}"></head><body>
    <main class="chat-thread" style="height:700px;overflow:auto"><article class="chat-msg">
    <section id="output" class="chat-bubble markdown-body"></section></article></main>
    <script>window.t=key=>key;window.copyErrors=[];window.YAAMChat={showError:key=>copyErrors.push(key)};
    window.addEventListener('error',event=>copyErrors.push(event.message));
    window.addEventListener('unhandledrejection',event=>copyErrors.push(String(event.reason)));</script>
    <script src="${renderer("js/markdown.js")}"></script>
    <script src="${renderer("js/chat-media-menu.js")}"></script></body></html>`);
  win = new BrowserWindow({ show: false, width: 1100, height: 800, webPreferences: {
    preload: path.resolve(__dirname, "../src/main/preload.js"), contextIsolation: true, nodeIntegration: false, sandbox: true,
  } });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*"] }, (details, callback) => {
    network.push(details.url); callback({ cancel: true });
  });
  await win.loadFile(path.join(scratch, "index.html"));
  assert.equal(await win.webContents.executeJavaScript("typeof require"), "undefined");
  const content = fixtures.map(item => `![${item.label}](${item.markdown})`).join("\n\n");
  // Hydrate file images as chat-attachment-preview does: preview IPC, then src.
  const sources = await win.webContents.executeJavaScript(`(async()=>{
    document.getElementById('output').innerHTML=renderMarkdown(${JSON.stringify(content)});
    const images=[...document.querySelectorAll('img.markdown-image')];
    for(const image of images){const file=image.getAttribute('data-YAAM-file');if(!file)continue;
      const result=await YAAM.previewChatImage(file,{thumbnail:false});if(!result?.ok)throw Error('Missing preview for '+file);
      image.src=result.src;image.classList.remove('markdown-image-pending');}
    return images.map(image=>image.getAttribute('src'));
  })()`);
  assert.deepEqual(sources, [fixtures[0].markdown, previews.get(fixtures[1].file), previews.get(fixtures[2].file)]);
  async function copy(index) {
    const state = await win.webContents.executeJavaScript(`(async()=>{
      const image=document.querySelectorAll('img.markdown-image')[${index}];image.loading='eager';await image.decode();
      image.scrollIntoView({block:'center'});await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
      const rect=image.getBoundingClientRect();
      image.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2,
        clientX:Math.max(10,Math.min(innerWidth-10,rect.left+10)),clientY:Math.max(10,Math.min(innerHeight-10,rect.top+10))}));
      const menu=document.getElementById('chat-media-menu'),button=menu.querySelector('[aria-label="Copy image"]');
      if(!button)throw Error('Missing copy menu');
      const state={width:image.naturalWidth,height:image.naturalHeight,menuHidden:menu.classList.contains('hidden')};
      button.click();return state;
    })()`);
    assert.deepEqual(state, { width: fixtures[index].width, height: fixtures[index].height, menuHidden: false });
  }
  async function waitForCopies(count) {
    for (let attempt = 0; attempt < 150 && received.length < count; attempt++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(received.length, count);
  }
  for (let index = 0; index < fixtures.length; index++) {
    const fixture = fixtures[index];
    await copy(index); await waitForCopies(index + 1);
    assert.equal(received[index].src, sources[index], "Preserve the complete data URI through the context menu and IPC");
    assert.deepEqual(received[index].result, { ok: true });
    assert.deepEqual(writes[index].size, { width: fixture.width, height: fixture.height });
    // PNG copy retains the exact bitmap, not a thumbnail or its encoded text.
    if (fixture.pixels) {
      const copiedPixels = await sharp(writes[index].png).removeAlpha().raw().toBuffer();
      assert.deepEqual(copiedPixels, fixture.pixels);
    }
    process.stdout.write(`PASS ${fixture.label}: actual menu/preload/IPC/ClipboardItem, full dimensions${fixture.pixels ? " and PNG bitmap" : ""}\n`);
  }
  assert.deepEqual(await win.webContents.executeJavaScript("copyErrors"), []);
  failWrite = true;
  await copy(0); await waitForCopies(fixtures.length + 1);
  assert.deepEqual(received[fixtures.length].result, { ok: false, errorKey: "Could not copy the image." });
  for (let attempt = 0; attempt < 100; attempt++) {
    if ((await win.webContents.executeJavaScript("copyErrors.length")) > 0) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.deepEqual(await win.webContents.executeJavaScript("copyErrors"), ["Could not copy the image."]);
  assert.equal(writes.length, fixtures.length);
  assert.deepEqual(network, []);
  process.stdout.write("PASS asynchronous write rejection reaches the chat error handler; no real clipboard writes or network\n");
  win.destroy(); stopContentRenderer(); fs.rmSync(scratch, { recursive: true, force: true }); app.exit(0);
}).catch(error => {
  console.error(error); win?.destroy(); stopContentRenderer(); fs.rmSync(scratch, { recursive: true, force: true }); app.exit(1);
});
