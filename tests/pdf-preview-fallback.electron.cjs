// Real preview transport and opaque frames with both MuPDF imports unavailable.
// Optional YAAM_TEST_PDF exercises an existing generated file, read-only.
const {app, BrowserWindow, ipcMain} = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const {pathToFileURL} = require('node:url');
const childProcess = require('node:child_process');
const spawn = childProcess.spawn;
// Keep the production interpreter, IPC and codec subprocess. Only make the
// optional imports unavailable, as in a new/minimal application environment.
childProcess.spawn = (command, args, options) => spawn(command,
  args?.[0] === '-m' && args[1] === 'engine.rendering'
    ? ['-c', "import sys,runpy;sys.modules['pymupdf']=None;sys.modules['fitz']=None;runpy.run_module('engine.rendering',run_name='__main__')"]
    : args, options);
const {createOutputPreviews, guardOutputPreviewNavigation} = require('../src/main/output-preview');
const {renderContentSync, stopContentRenderer} = require('../src/main/content-renderer');
const {makePdf} = require('./fixtures/pdf.cjs');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-pdf-fallback-'));
const root = path.resolve(__dirname, '..');
const renderer = path.join(root, 'src/renderer');
const fixture = path.join(scratch, 'slide generate con spazi.pdf');
fs.writeFileSync(fixture, makePdf());
app.setPath('userData', path.join(scratch, 'user'));
app.setPath('sessionData', path.join(scratch, 'session'));
app.commandLine.appendSwitch('disable-background-networking');
app.on('window-all-closed', () => {});
let win;
const requests = [], network = [];
const page = code => win.webContents.executeJavaScript(code, true);
async function until(check) {
  const end = Date.now() + 25000;
  while (!await check()) {
    if (Date.now() > end) throw new Error('PDF preview timed out');
    await new Promise(resolve => setTimeout(resolve, 30));
  }
}
app.whenReady().then(async () => {
  const target = process.env.YAAM_TEST_PDF || fixture;
  const project = process.env.YAAM_TEST_PROJECT || scratch;
  const original = fs.readFileSync(target);
  const load = createOutputPreviews({getProjectRoot:() => project});
  ipcMain.on('engine:parse-transcript-sync', (event, source) => {
    event.returnValue = renderContentSync(JSON.parse(source.slice('\u001eYAAM_RENDER:'.length)));
  });
  ipcMain.handle('output:preview', async (event, source, options) => {
    assert.equal(event.senderFrame, event.sender.mainFrame);
    const result = await load(source, options);
    requests.push({source, page:result.pdf?.page, pages:result.pdf?.pages, text:result.pdf?.text, ok:result.ok});
    return result;
  });
  const html = `<!doctype html><html><head><base href="${pathToFileURL(renderer + path.sep)}"><link rel="stylesheet" href="styles.css"><style>body{padding:20px}.surface{max-width:780px;margin:auto}</style></head><body><div id="chat-thread" class="surface"></div><script>window.t=k=>k;window.errors=[];addEventListener('error',e=>errors.push(e.message));addEventListener('unhandledrejection',e=>errors.push(String(e.reason)));</script><script src="js/markdown.js"></script><script src="js/llm-output.js"></script><script src="js/output-preview.js"></script></body></html>`;
  const appFile = path.join(scratch, 'app.html');
  fs.writeFileSync(appFile, html);
  win = new BrowserWindow({show:false, width:960, height:800, webPreferences:{preload:path.join(root, 'src/main/preload.js'), contextIsolation:true, sandbox:true, backgroundThrottling:false}});
  guardOutputPreviewNavigation(win.webContents);
  win.webContents.setWindowOpenHandler(() => ({action:'deny'}));
  win.webContents.session.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*','ws://*/*','wss://*/*']}, (details, callback) => {network.push(details.url); callback({cancel:true});});
  await win.loadFile(appFile);
  const marker = `:codex-file-citation{path="${target}" purpose="output"}`;
  const mount = () => page(`document.getElementById('chat-thread').innerHTML=YAAMLlmOutput.formatHtml(${JSON.stringify(marker)});`);
  await mount();
  await until(() => page(`document.querySelector('.markdown-artifact-preview')?.getAttribute('aria-busy')==='false'`));
  assert.equal(await page(`document.querySelector('.is-error')!==null`), false);
  assert.equal(await page(`document.querySelectorAll('.markdown-artifact-preview').length`), 1);
  assert.equal(await page(`document.querySelector('.markdown-preview-path').textContent`), target);
  const name = await page(`document.querySelector('.markdown-artifact-frame').name`);
  const frame = win.webContents.mainFrame.frames.find(item => item.name === name);
  assert.ok(frame);
  await until(() => frame.executeJavaScript(`document.getElementById('pdf-page').naturalWidth>0`));
  const state = await frame.executeJavaScript(`(()=>{const img=document.getElementById('pdf-page');const canvas=document.createElement('canvas');canvas.width=img.naturalWidth;canvas.height=img.naturalHeight;const context=canvas.getContext('2d');context.drawImage(img,0,0);const pixels=context.getImageData(0,0,canvas.width,canvas.height).data;let painted=0;for(let i=0;i<pixels.length;i+=4)if(pixels[i]<220||pixels[i+1]<220||pixels[i+2]<220)painted++;return {painted,width:img.naturalWidth,height:img.naturalHeight,label:document.getElementById('page').textContent,native:typeof window.YAAM,node:typeof require}})()`);
  assert.ok(state.painted > 1000);
  assert.ok(Math.max(state.width, state.height) <= 1600);
  assert.equal(state.native, 'undefined');
  assert.equal(state.node, 'undefined');
  const total = requests[0].pages;
  assert.ok(total >= 2);
  assert.equal(state.label, `1 / ${total}`);
  await frame.executeJavaScript(`document.getElementById('next').click()`);
  await until(() => frame.executeJavaScript(`document.getElementById('page').textContent==='2 / ${total}'`));
  await frame.executeJavaScript(`parent.postMessage({type:'YAAM-artifact-page',page:${total}},'*')`);
  await until(() => frame.executeJavaScript(`document.getElementById('page').textContent==='${total} / ${total}'`));
  assert.equal(await frame.executeJavaScript(`document.getElementById('next').disabled`), true);
  const last = requests.findLast(item => item.page === total);
  if (process.env.YAAM_TEST_PDF) {
    assert.equal(total, 49);
    assert.match(requests[0].text, /e la ricorsione/);
    assert.match(last.text, /lambda calcolo tipato/);
  } else assert.match(last.text, /Seconda pagina/);
  // A chat remount must recover an earlier failed/parked preview automatically.
  await page(`document.getElementById('chat-thread').replaceChildren()`);
  await mount();
  await until(() => page(`document.querySelector('.markdown-artifact-preview')?.getAttribute('aria-busy')==='false'`));
  assert.equal(await page(`document.querySelector('.is-error')!==null`), false);
  assert.deepEqual(fs.readFileSync(target), original);
  assert.deepEqual(network, []);
  assert.deepEqual(await page('errors'), []);
  console.log(`PASS: PDF preview without PyMuPDF, ${total} pages, painted image, next/last page, source footer, remount, offline sandbox, original file unchanged.`);
}).then(() => {stopContentRenderer(); win?.destroy(); fs.rmSync(scratch, {recursive:true, force:true}); app.exit(0);})
.catch(error => {console.error(error); stopContentRenderer(); win?.destroy(); fs.rmSync(scratch, {recursive:true, force:true}); app.exit(1);});
