/* Canonical file rendering + real preview IPC in an isolated, offline window. */
const {app, BrowserWindow, ipcMain} = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {createOutputPreviews} = require('../src/main/output-preview');
const {renderContentSync, stopContentRenderer} = require('../src/main/content-renderer');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-file-layout-'));
app.setPath('userData', path.join(scratch, 'profile'));
app.setPath('sessionData', path.join(scratch, 'session'));
app.commandLine.appendSwitch('disable-background-networking');
app.on('window-all-closed', () => {});
let win;
const page = code => win.webContents.executeJavaScript(code, true);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(code) {
  const end = Date.now() + 10000;
  while (!await page(code)) { if (Date.now() > end) throw new Error('Preview did not settle'); await pause(25); }
}
function clean() {
  if (win && !win.isDestroyed()) win.destroy();
  stopContentRenderer();
  fs.rmSync(scratch, {recursive:true, force:true});
}
app.whenReady().then(async () => {
  const project = path.join(scratch, 'project'); fs.mkdirSync(project);
  const source = path.join(scratch, 'synthetic-file.cjs'); fs.writeFileSync(source, '// Synthetic only');
  const load = createOutputPreviews({getProjectRoot:() => project});
  ipcMain.handle('output:preview', (_event, file, options) => load(file, options));
  const renderer = path.resolve(__dirname, '../src/renderer');
  const entry = path.join(scratch, 'fixture.html');
  fs.writeFileSync(entry, `<!doctype html><html><head><base href="${pathToFileURL(renderer + path.sep)}"><link rel="stylesheet" href="styles.css"><style>body{margin:0;padding:12px}#chat-thread{padding:0;display:block}.chat-message-body{width:100%;max-width:100%}</style></head><body><main id="chat-thread"><div class="chat-msg chat-msg--assistant"><div class="chat-message-body"><div class="chat-bubble chat-bubble-assistant"><div id="surface" class="markdown-body"></div></div></div></div></main><script src="js/output-preview.js"></script></body></html>`);
  win = new BrowserWindow({show:false, width:800, height:900, webPreferences:{preload:path.resolve(__dirname, '../src/main/preload.js'), contextIsolation:true, nodeIntegration:false, sandbox:true, backgroundThrottling:false}});
  await win.loadFile(entry);
  let passed = 0;
  for (const theme of ['light', 'dark']) for (const width of [320, 700, 1600]) {
    win.setSize(width, 900);
    await page(`document.documentElement.dataset.theme=${JSON.stringify(theme)}`);
    for (const text of [
      `Added [synthetic-file.cjs](${source}).`,
      `Aggiunto [synthetic-file.cjs](${source}), con protocolli simulati che verificano tutti i casi.`,
    ]) {
      const result = renderContentSync({op:'markdown', source:text}); assert.equal(result.ok, true);
      await page(`document.getElementById('surface').innerHTML=${JSON.stringify(result.value)}`);
      const state = await page(`(() => {const surface=document.getElementById('surface');return {paragraphs:[...surface.querySelectorAll('p')].map(p=>p.textContent),links:surface.querySelectorAll('[data-output-link]').length,figures:surface.querySelectorAll('figure').length,overflow:document.documentElement.scrollWidth>innerWidth};})()`);
      assert.equal(state.paragraphs.length, 1, 'The whole sentence stays in one paragraph');
      assert.equal(state.links, 1); assert.equal(state.figures, 0);
      assert.match(state.paragraphs[0], /(?:\.|tutti i casi\.)$/);
      assert.equal(state.overflow, false); passed++;
    }
    const label = 'long-name-'.repeat(20) + '.cjs';
    const result = renderContentSync({op:'markdown', source:`[${label}](${source})`}); assert.equal(result.ok, true);
    await page(`document.getElementById('surface').innerHTML=${JSON.stringify(result.value)}`);
    await until(`document.querySelector('.markdown-artifact-preview')?.getAttribute('aria-busy')==='false'`);
    const dimensions = await page(`(() => {
      const figure=document.querySelector('figure'), notice=figure.querySelector('.markdown-preview-status');
      const range=document.createRange();range.selectNodeContents(notice);const text=range.getBoundingClientRect(), box=figure.getBoundingClientRect();
      const caption=figure.querySelector('figcaption'), style=getComputedStyle(notice);
      return {text:notice.textContent,left:text.left-box.left,right:box.right-text.right,padding:parseFloat(style.paddingTop),
        overflow:figure.scrollWidth>figure.clientWidth||document.documentElement.scrollWidth>innerWidth,
        captionClipped:caption.scrollHeight>caption.clientHeight||caption.scrollWidth>caption.clientWidth,
        retries:figure.querySelectorAll('[data-preview-retry]').length,path:figure.querySelector('.markdown-preview-path').textContent};
    })()`);
    assert.equal(dimensions.text, 'Preview is only available for project files or this chat’s authorized attachments.');
    assert.ok(dimensions.left >= 10 && dimensions.right >= 10 && dimensions.padding >= 10, JSON.stringify(dimensions));
    assert.equal(dimensions.overflow, false); assert.equal(dimensions.captionClipped, false);
    assert.equal(dimensions.retries, 0); assert.ok(dimensions.path.includes(source)); passed++;
  }
  process.stdout.write(`PASS ${passed} file-reference and preview layout checks (light/dark, 320/700/1600px)\n`);
  clean();app.exit(0);
}).catch(error => {process.stderr.write(error.stack+'\n');clean();app.exit(1);});
