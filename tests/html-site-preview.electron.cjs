/* Real Chromium + preload + scoped native protocol, isolated profile/project.
 * YAAM_TEST_SITE optionally exercises an existing site after copying it. */
const {app, BrowserWindow, ipcMain, protocol} = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const assert = require('node:assert/strict');
const {pathToFileURL} = require('node:url');
const {createOutputPreviews, guardOutputPreviewNavigation} = require('../src/main/output-preview');
const {authorizePreview, stopContentRenderer} = require('../src/main/content-renderer');
const {SCHEME, PRIVILEGES, createHtmlPreviewProtocol} = require('../src/main/html-preview-protocol');
protocol.registerSchemesAsPrivileged([{scheme:SCHEME, privileges:PRIVILEGES}]);
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-site-preview-'));
const project = path.join(scratch, 'project'); fs.mkdirSync(project);
app.setPath('userData', path.join(scratch, 'profile')); app.setPath('sessionData', path.join(scratch, 'session'));
app.commandLine.appendSwitch('disable-background-networking');
app.on('window-all-closed', () => {});
let win, reference, server, previews;
const pause = () => new Promise(resolve => setTimeout(resolve, 30));
async function until(check, label) { const deadline = Date.now()+25000; while (!await check()) { if (Date.now()>deadline) throw new Error('Timed out: '+label); await pause(); } }
const page = code => win.webContents.executeJavaScript(code, true);
const frame = () => win.webContents.mainFrame.frames.find(item => item.name.startsWith('YAAM-output-preview-'));
const write = (name, content) => {const target=path.join(project,name);fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,content);return target;};
const browserOptions = {show:false, width:1200, height:900, useContentSize:true, webPreferences:{preload:path.resolve(__dirname,'../src/main/preload.js'),contextIsolation:true,nodeIntegration:false,sandbox:true,backgroundThrottling:false}};
app.whenReady().then(async () => {
  const requests = [];
  server = http.createServer((req,res) => {requests.push(req.url);res.writeHead(200,{'Content-Type':'text/javascript','Access-Control-Allow-Origin':'*'});res.end('window.remoteLoaded = true;');});
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  const remote = `http://127.0.0.1:${server.address().port}/library.js`;
  write('site/css/theme.css', ':root{--site-color:rgb(12, 88, 44)}');
  write('site/css/style.css', '@import "theme.css";body{margin:0;background:rgb(240,245,242);font:16px Arial}#layout{display:grid;grid-template-columns:1fr 1fr;color:var(--site-color)}#picture{width:40px;height:40px;background:url("../img/logo.svg?v=1")}');
  write('site/img/logo.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="green"/></svg>');
  write('site/data.json', '{"value":42}');
  write('site/js/lazy.mjs', 'export const value = 8;');
  write('site/js/worker.js', 'postMessage(17);');
  write('site/js/app.mjs', `const data=await (await fetch(new URL('../data.json',import.meta.url), {cache:'no-store'})).json();
    const mod=await import('./lazy.mjs');window.moduleValue=data.value+mod.value;
    const worker=new Worker(new URL('./worker.js',import.meta.url));worker.onmessage=e=>{window.workerValue=e.data;worker.terminate()};
    localStorage.setItem('probe','ok');document.querySelector('form').onsubmit=e=>{e.preventDefault();document.querySelector('output').textContent=String(window.moduleValue)};
    const db=indexedDB.open('preview-test',1);db.onsuccess=()=>{window.databaseReady=true;db.result.close()};`);
  const site = write('site/index.html', `<!DOCTYPE html><html lang="it" data-owned="yes"><head><title>Independent site</title><link rel="stylesheet" href="css/style.css"><script src="${remote}"></script><script type="module" src="js/app.mjs"></script></head><body><main id="layout"><div id="picture"></div><form><button>Calculate</button><output></output></form></main></body></html>`);
  const load = createOutputPreviews({getProjectRoot:()=>project});
  previews = createHtmlPreviewProtocol({getProjectRoot:()=>project, authorizeFile:(_owner,source,options)=>authorizePreview({root:project,source,...options})});
  ipcMain.handle('output:preview', async (event,source) => previews.decorate(event.sender, await load(source)));
  ipcMain.handle('output:preview-file', async (event,source) => previews.decorate(event.sender, {...await load(source),kind:'page'}));
  ipcMain.handle('output:mount-html-preview', (event,id,doc)=>previews.mount(event.sender,id,doc));
  ipcMain.on('output:release-html-preview',(event,id)=>previews.release(event.sender,id));
  ipcMain.handle('output:cancel-preview-file',()=>({ok:true}));
  const renderer=path.resolve(__dirname,'../src/renderer');
  const host=path.join(scratch,'host.html');
  fs.writeFileSync(host,`<!DOCTYPE html><html data-theme="dark"><head><style>html,body{margin:0;overflow:hidden}.markdown-artifact-preview{margin:0}iframe{display:block;width:100%;border:0}</style></head><body><main id="surface"></main><script src="${pathToFileURL(path.join(renderer,'js/output-preview.js'))}"></script><script src="${pathToFileURL(path.join(renderer,'js/document-preview.js'))}"></script></body></html>`);
  win=new BrowserWindow(browserOptions);
  guardOutputPreviewNavigation(win.webContents,url=>previews.valid(win.webContents,url));
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  win.webContents.on('console-message', event => {if(event.level==='error') process.stdout.write('BROWSER '+event.message+'\n');});
  await win.loadFile(host);
  async function show(source) {
    await page(`(()=>{const figure=document.createElement('figure');figure.className='markdown-artifact-preview';figure.dataset.previewPath=${JSON.stringify(source)};figure.innerHTML='<div class="markdown-artifact-stage"><p class="markdown-preview-status">Loading...</p></div>';document.querySelector('#surface').replaceChildren(figure)})()`);
    await until(async()=>await page(`document.querySelector('.markdown-artifact-preview')?.getAttribute('aria-busy')==='false'`),'ready');
    assert.ok(frame(),'native preview frame');
  }
  await show(site);
  await until(()=>frame().executeJavaScript('window.moduleValue===50 && window.workerValue===17 && window.databaseReady && window.remoteLoaded'), 'modules/fetch/worker/IndexedDB/remote');
  const state=await frame().executeJavaScript(`(()=>({display:getComputedStyle(document.querySelector('#layout')).display,color:getComputedStyle(document.querySelector('#layout')).color,margin:getComputedStyle(document.body).margin,padding:getComputedStyle(document.body).padding,language:document.documentElement.lang,owned:document.documentElement.dataset.owned,storage:localStorage.getItem('probe'),api:typeof window.YAAM,node:typeof require,blocked:(()=>{try{return !parent.document.body}catch{return true}})()}))()`);
  assert.deepEqual(state,{display:'grid',color:'rgb(12, 88, 44)',margin:'0px',padding:'0px',language:'it',owned:'yes',storage:'ok',api:'undefined',node:'undefined',blocked:true});
  assert.equal(await frame().executeJavaScript(`(async()=>{const image=new Image();image.src=new URL('img/logo.svg?v=1',location.href);await image.decode();return image.naturalWidth})()`),40);
  assert.equal(await page('document.querySelector("iframe").contentDocument===null'),true);
  await frame().executeJavaScript('document.querySelector("button").click()',true);
  assert.equal(await frame().executeJavaScript('document.querySelector("output").textContent'),'50');
  assert.ok(requests.includes('/library.js'));
  const previous=frame().url;
  await show(write('next.html','<!doctype html><p id="next">Next</p>'));
  assert.equal((await previews.handle(new Request(previous))).status,410);
  process.stdout.write('PASS CSS imports/images, ESM/dynamic imports, fetch, worker, IndexedDB, remote script, forms, original DOM/styles, isolation and release\n');
  // Failed dependencies must be visible without discarding the working page.
  await show(write('missing.html','<!doctype html><link rel="stylesheet" href="missing.css"><h1 id="kept">Still usable</h1>'));
  assert.equal(await frame().executeJavaScript('document.querySelector("#kept").textContent'),'Still usable');
  assert.equal(await page('document.querySelector(".markdown-preview-status").hidden'),false);
  process.stdout.write('PASS missing resource reports a visible warning and preserves the page\n');
  const full=await page(`window.YAAMDocumentPreview.open(${JSON.stringify(site)})`);assert.equal(full.ok,true);
  await until(()=>Promise.resolve(win.webContents.mainFrame.frames.find(item=>item.url.includes('/site/index.html'))), 'full-screen');
  const fullFrame=win.webContents.mainFrame.frames.find(item=>item.url.includes('/site/index.html'));
  await until(()=>fullFrame.executeJavaScript('window.moduleValue===50'), 'full-screen modules');
  await page('window.YAAMDocumentPreview.close()');
  process.stdout.write('PASS full-screen uses the same native website renderer\n');
  if(process.env.YAAM_TEST_SITE) {
    const target=path.join(project,'real-site');fs.mkdirSync(target);
    for(const name of ['index.html','style.css','app.js'])fs.copyFileSync(path.join(process.env.YAAM_TEST_SITE,name),path.join(target,name));
    const source=path.join(target,'index.html');
    await show(source);
    await until(()=>frame().executeJavaScript('document.querySelectorAll("#mov-tbody tr").length===432'),'432 transactions');
    const snapshot=`(()=>({header:getComputedStyle(document.querySelector('.app-header')).backgroundImage,grid:getComputedStyle(document.querySelector('.kpi-grid')).display,columns:getComputedStyle(document.querySelector('.kpi-grid')).gridTemplateColumns,body:getComputedStyle(document.body).backgroundColor,rows:document.querySelectorAll('#mov-tbody tr').length,income:document.querySelector('#kpi-entrate').textContent,outcome:document.querySelector('#kpi-uscite').textContent,width:document.querySelector('.container').getBoundingClientRect().width}))()`;
    const actual=await frame().executeJavaScript(snapshot);
    reference=new BrowserWindow({...browserOptions,webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true}});
    reference.setContentSize(await frame().executeJavaScript('innerWidth'),900);
    await reference.loadFile(source);
    const expected=await reference.webContents.executeJavaScript(snapshot);
    assert.deepEqual(actual,expected);
    await frame().executeJavaScript(`const input=document.querySelector('#f-search');input.value='Comune di Lucca';input.dispatchEvent(new Event('input',{bubbles:true}));`);
    await until(()=>frame().executeJavaScript('document.querySelectorAll("#mov-tbody tr").length<432'),'search filter');
    const filtered=await frame().executeJavaScript('document.querySelectorAll("#mov-tbody tr").length');assert.ok(filtered>0);
    process.stdout.write('PASS actual @comet site: 432 rows; browser-identical layout/KPIs; working search ('+filtered+' rows)\n');
  }
}).then(()=>finish(0),error=>{console.error(error);finish(1)});
function finish(code) {previews?.clear();stopContentRenderer();reference?.destroy();win?.destroy();server?.close();console.log('Isolated artifacts: '+scratch);app.exit(code);}
