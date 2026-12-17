/* Isolated real IPC regression for paged source previews. No user files. */
const {app, BrowserWindow, ipcMain} = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {pathToFileURL} = require('node:url');
const {createOutputPreviews} = require('../src/main/output-preview');
const {createOutputFiles} = require('../src/main/output-files');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-large-preview-'));
app.setPath('userData', path.join(scratch, 'user-data'));
app.setPath('sessionData', path.join(scratch, 'session-data'));
app.commandLine.appendSwitch('disable-background-networking');
app.on('window-all-closed', () => {});
let win;
const page = source => win.webContents.executeJavaScript(source, true);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, name) { const end = Date.now()+10000; while (!await check()) { if(Date.now()>end) throw new Error(name); await pause(25); } }
app.whenReady().then(async () => {
  const project = path.join(scratch, 'project'); fs.mkdirSync(project);
  const source = path.join(project, 'large.json');
  fs.writeFileSync(source, 'line 🧠\n'.repeat(150000));
  const external = path.join(scratch, 'external.cjs'); fs.writeFileSync(external, 'private source');
  const load = createOutputPreviews({getProjectRoot:() => project});
  const files = createOutputFiles({getProjectRoot:() => project});
  let requests = [];
  ipcMain.handle('output:preview', async (_event, source, options) => { requests.push(options?.offset || 0); return load(source, options); });
  ipcMain.handle('output:preview-file', (event, source, options) => files.previewFile(event.sender, source, options));
  ipcMain.handle('output:cancel-preview-file', event => { files.closePreview(event.sender); return {ok:true}; });
  const renderer = path.resolve(__dirname, '../src/renderer');
  const entry = path.join(scratch, 'page.html');
  fs.writeFileSync(entry, `<!doctype html><html><head><base href="${pathToFileURL(renderer + path.sep)}"><link rel="stylesheet" href="styles.css"></head><body><main id="surface"></main><script src="js/document-preview.js"></script><script src="js/output-preview.js"></script></body></html>`);
  win = new BrowserWindow({show:false, width:800, height:800, webPreferences:{preload:path.resolve(__dirname,'../src/main/preload.js'), contextIsolation:true, nodeIntegration:false, sandbox:false, backgroundThrottling:false}});
  await win.loadFile(entry);
  async function show(source) { await page(`document.getElementById('surface').innerHTML='<figure class="markdown-artifact-preview" data-preview-path="${source}"><div class="markdown-artifact-stage"><p class="markdown-preview-status">Loading...</p></div><div class="markdown-preview-path">Source</div></figure>'`); }
  for (const theme of ['light','dark']) {
    await page(`document.documentElement.dataset.theme='${theme}'`);
    requests=[];
    await show(source);
    await until(() => page(`Boolean(document.querySelector('.markdown-paged-text'))`), 'initial text page');
    assert.equal(requests.length, 1, 'Only initial bytes are fetched');
    for (let i=0; i<5; i++) {
      const previous = requests.length;
      await page(`document.querySelector('.markdown-paged-text').scrollTop=1e9`);
      await until(() => requests.length > previous, 'next chunk requested');
      await until(() => page(`!document.querySelector('.markdown-paged-text > button:last-child').disabled`), 'chunk rendered');
      assert.ok(await page(`document.querySelectorAll('.markdown-paged-text pre').length<=3`));
      assert.ok(await page(`document.querySelector('.markdown-paged-text').textContent.length<200000`));
    }
    const previous = requests.length;
    await page(`document.querySelector('.markdown-paged-text').scrollTop=0`);
    await until(() => requests.length > previous, 'evicted chunk reloaded');
    await until(() => page(`!document.querySelector('.markdown-paged-text > button:first-child').disabled`), 'previous chunk rendered');
    assert.ok(requests.at(-1) < requests.at(-2));
    process.stdout.write(`PASS ${theme}: on-scroll loading, backward reads and bounded DOM\n`);
    const opened = await page(`window.YAAMDocumentPreview.open(${JSON.stringify(source)})`);
    assert.equal(opened.ok, true);
    assert.ok(await page(`Boolean(document.querySelector('.document-preview .markdown-paged-text'))`));
    await page('window.YAAMDocumentPreview.close()');
  }
  fs.appendFileSync(source, 'Changed');
  await page(`document.querySelector('.markdown-paged-text > button:last-child').click()`);
  await until(() => page(`document.querySelector('.markdown-artifact-stage').textContent.includes('Could not load the preview.')`), 'stale version must not mix text');
  await show(external);
  await until(() => page(`document.querySelector('.markdown-artifact-stage').textContent.includes('only available for project files')`), 'external file reference');
  assert.equal(await page(`document.querySelectorAll('[data-preview-retry]').length`), 0);
  process.stdout.write('PASS modified files are rejected; external citations remain references without retry\n');
  win.destroy(); fs.rmSync(scratch,{recursive:true,force:true}); app.exit(0);
}).catch(error => { console.error(error); win?.destroy(); app.exit(1); });
