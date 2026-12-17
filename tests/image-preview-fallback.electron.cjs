// Real show_file image previews without Pillow, using isolated app/session data.
// YAAM_TEST_IMAGES optionally verifies existing files read-only (JSON paths).
const {app, BrowserWindow, ipcMain} = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const {pathToFileURL} = require('node:url');
const sharp = require('sharp');
const childProcess = require('node:child_process');
const spawn = childProcess.spawn;
childProcess.spawn = (command, args, options) => spawn(command,
  args?.[0] === '-m' && args[1] === 'engine.rendering'
    ? ['-c', "import sys,runpy;sys.modules['PIL']=None;runpy.run_module('engine.rendering',run_name='__main__')"]
    : args, options);
const {createOutputPreviews, guardOutputPreviewNavigation} = require('../src/main/output-preview');
const {renderContentSync, stopContentRenderer} = require('../src/main/content-renderer');
const root = path.resolve(__dirname, '..');
const renderer = path.join(root, 'src/renderer');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-image-fallback-'));
app.setPath('userData', path.join(scratch, 'user'));
app.setPath('sessionData', path.join(scratch, 'session'));
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
app.on('window-all-closed', () => {});
let win, simulateFailure = true;
const network = [], requests = [], verified = [];
const page = code => win.webContents.executeJavaScript(code, true);
async function until(check) {
  const deadline = Date.now() + 30000;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error('Image preview timed out');
    await new Promise(resolve => setTimeout(resolve, 30));
  }
}
app.whenReady().then(async () => {
  const targets = [];
  if (process.env.YAAM_TEST_IMAGES) {
    for (const source of JSON.parse(process.env.YAAM_TEST_IMAGES)) targets.push({source});
  } else {
    for (const format of ['png', 'jpeg', 'webp', 'gif', 'avif', 'tiff']) {
      const source = path.join(scratch, 'immagine generata.' + format);
      const bytes = await sharp({create:{width:2400, height:1200, channels:4,
        background:{r:30, g:180, b:40, alpha:format === 'png' ? 0.5 : 1}}}).toFormat(format).toBuffer();
      fs.writeFileSync(source, bytes);
      targets.push({source, width:1600, height:800, green:true});
    }
    const heic = path.join(scratch, 'immagine.heic');
    fs.copyFileSync(path.join(__dirname, 'fixtures/solid-green.heic'), heic);
    targets.push({source:heic, width:128, height:64, green:true});
    const bmp = path.join(scratch, 'immagine.bmp');
    fs.writeFileSync(bmp, require('bmp-ts').encode({width:1, height:1, bitPP:24, data:Buffer.from([255, 40, 180, 30])}).data);
    targets.push({source:bmp, width:1, height:1, green:true});
    for (const format of ['gif', 'webp']) {
      const source = path.join(scratch, 'animazione.' + format);
      const pixels = Buffer.alloc(64 * 64 * 3);
      pixels.fill(180, 0, 64 * 32 * 3); pixels.fill(40, 64 * 32 * 3);
      const bytes = await sharp(pixels, {raw:{width:64, height:64, channels:3, pageHeight:32}})
        .toFormat(format, {loop:0, delay:[100,100]}).toBuffer();
      fs.writeFileSync(source, bytes);
      targets.push({source, width:64, height:32, animated:format});
    }
  }
  for (const target of targets) target.original = fs.readFileSync(target.source);
  const project = process.env.YAAM_TEST_PROJECT || scratch;
  const options = process.env.YAAM_TEST_CONVERSATION ? {conversationId:process.env.YAAM_TEST_CONVERSATION} : {};
  const load = createOutputPreviews({getProjectRoot:() => project});
  ipcMain.on('engine:parse-transcript-sync', (event, source) => {
    event.returnValue = renderContentSync(JSON.parse(source.slice('\u001eYAAM_RENDER:'.length)));
  });
  ipcMain.handle('output:preview', async (event, source) => {
    assert.equal(event.senderFrame, event.sender.mainFrame);
    const result = simulateFailure ? {ok:false, errorKey:'Could not load the preview.', detail:"No module named 'PIL'"}
      : await load(source, options);
    requests.push({source, ok:result.ok, detail:result.detail});
    return result;
  });
  const html = `<!doctype html><html><head><base href="${pathToFileURL(renderer + path.sep)}"><link rel="stylesheet" href="styles.css"><style>body{padding:20px}.surface{max-width:780px;margin:auto}</style></head><body><div id="chat-thread" class="surface"></div><div id="execution-output" class="surface"></div><script>window.t=k=>k;window.errors=[];addEventListener('error',e=>errors.push(e.message));addEventListener('unhandledrejection',e=>errors.push(String(e.reason)));</script><script src="js/markdown.js"></script><script src="js/llm-output.js"></script><script src="js/output-preview.js"></script></body></html>`;
  const appFile = path.join(scratch, 'app.html'); fs.writeFileSync(appFile, html);
  win = new BrowserWindow({show:false, width:1000, height:850, webPreferences:{preload:path.join(root, 'src/main/preload.js'),
    contextIsolation:true, sandbox:true, backgroundThrottling:false}});
  guardOutputPreviewNavigation(win.webContents);
  win.webContents.setWindowOpenHandler(() => ({action:'deny'}));
  win.webContents.session.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*','ws://*/*','wss://*/*']}, (details, callback) => {
    network.push(details.url); callback({cancel:true});
  });
  await win.loadFile(appFile);
  const marker = source => `:codex-file-citation{path="${source}" purpose="output"}`;
  const mount = (surface, sources) => page(`document.getElementById(${JSON.stringify(surface)}).innerHTML=YAAMLlmOutput.formatHtml(${JSON.stringify(sources.map(marker).join('\n\n'))});`);
  // Reproduce a retained failed card, then recover through its real Retry UI.
  await mount('chat-thread', [targets[0].source]);
  await until(() => page(`document.querySelector('[data-preview-retry]')!==null`));
  assert.ok(requests.every(item => item.ok === false));
  simulateFailure = false;
  await page(`document.querySelector('[data-preview-retry]').click()`);
  await until(() => page(`document.querySelector('.markdown-artifact-stage img')?.naturalWidth>0`));
  assert.equal(await page(`document.querySelector('.is-error')!==null`), false);
  await page(`document.getElementById('chat-thread').replaceChildren()`);
  for (const surface of ['chat-thread', 'execution-output']) {
    for (const target of targets) {
      await mount(surface, [target.source]);
      await until(() => page(`document.querySelector('#${surface} .markdown-artifact-stage img')?.naturalWidth>0`));
      const state = await page(`(()=>{const figure=document.querySelector('#${surface} .markdown-artifact-preview');const img=figure.querySelector('img');const canvas=document.createElement('canvas');canvas.width=img.naturalWidth;canvas.height=img.naturalHeight;const ctx=canvas.getContext('2d');ctx.drawImage(img,0,0);return {width:img.naturalWidth,height:img.naturalHeight,pixel:[...ctx.getImageData(0,0,1,1).data],mime:img.src.split(';')[0],path:img.getAttribute('data-YAAM-file'),footer:figure.querySelector('.markdown-preview-path').textContent,busy:figure.getAttribute('aria-busy'),cards:document.querySelectorAll('#${surface} .markdown-artifact-preview').length,errors:document.querySelectorAll('#${surface} .is-error').length}})()`);
      assert.equal(state.path, target.source); assert.equal(state.footer, target.source);
      assert.equal(state.cards, 1); assert.equal(state.errors, 0); assert.equal(state.busy, 'false');
      assert.ok(state.width > 0 && state.height > 0);
      assert.ok(Math.max(state.width, state.height) <= 1600);
      if (target.width) assert.deepEqual([state.width, state.height], [target.width, target.height]);
      if (target.green) assert.ok(state.pixel[1] > state.pixel[0] + 80 && state.pixel[1] > state.pixel[2] + 80,
        JSON.stringify({source:target.source, pixel:state.pixel}));
      assert.equal(state.mime, 'data:image/' + (target.animated || 'png'));
      if (target.animated) {
        const src = await page(`document.querySelector('#${surface} .markdown-artifact-stage img').src`);
        assert.deepEqual(Buffer.from(src.split(',')[1], 'base64'), target.original);
      }
      verified.push({surface, source:target.source, width:state.width, height:state.height, mime:state.mime});
    }
    await page(`document.getElementById('${surface}').replaceChildren()`);
  }
  // The existing publications remount together, with exactly one preview each.
  await mount('chat-thread', targets.map(item => item.source));
  // The real UI loads offscreen publications lazily. Scroll each into view.
  for (let index = 0; index < targets.length; index++) {
    await page(`document.querySelectorAll('#chat-thread .markdown-artifact-preview')[${index}].scrollIntoView()`);
    await until(() => page(`document.querySelectorAll('#chat-thread .markdown-artifact-preview')[${index}].querySelector('img')?.naturalWidth>0`));
  }
  await until(() => page(`document.querySelectorAll('#chat-thread .markdown-artifact-stage img').length===${targets.length} && [...document.querySelectorAll('#chat-thread .markdown-artifact-stage img')].every(img=>img.naturalWidth>0)`));
  assert.equal(await page(`document.querySelectorAll('#chat-thread .markdown-artifact-preview:not([hidden])').length`), targets.length);
  for (const target of targets) assert.deepEqual(fs.readFileSync(target.source), target.original);
  assert.deepEqual(network, []); assert.deepEqual(await page('errors'), []);
  assert.equal(await page('typeof require'), 'undefined');
  if (process.env.YAAM_TEST_IMAGE_REPORT) fs.writeFileSync(process.env.YAAM_TEST_IMAGE_REPORT, JSON.stringify({verified, requests, network}, null, 2));
  console.log(`PASS: ${targets.length} image files without Pillow, Chat/Test Execution, Retry, remount, decoded pixels, paths, offline IPC, original bytes unchanged.`);
}).then(() => {stopContentRenderer(); win?.destroy(); fs.rmSync(scratch, {recursive:true, force:true}); app.exit(0);})
.catch(error => {console.error(error); stopContentRenderer(); win?.destroy(); fs.rmSync(scratch, {recursive:true, force:true}); app.exit(1);});
