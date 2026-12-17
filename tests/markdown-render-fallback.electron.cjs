/* Real narrow chat layout with an unavailable canonical rendering service. */
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-render-fallback-'));
app.setPath('userData', path.join(scratch, 'profile'));
app.setPath('sessionData', path.join(scratch, 'session'));
app.commandLine.appendSwitch('disable-background-networking');
app.on('window-all-closed', () => {});
let win;
function clean() {
  if (win && !win.isDestroyed()) win.destroy();
  fs.rmSync(scratch, { recursive: true, force: true });
}

app.whenReady().then(async () => {
  const renderer = path.resolve(__dirname, '../src/renderer');
  const entry = path.join(scratch, 'fixture.html');
  fs.writeFileSync(entry, `<!doctype html><html><head><base href="${pathToFileURL(renderer + path.sep)}"><link rel="stylesheet" href="styles.css"><style>body{margin:0;padding:12px;display:block}#chat-thread{padding:0;display:block}.chat-message-body{width:100%;max-width:100%}</style></head><body><main id="chat-thread"><div class="chat-msg chat-msg--assistant"><div class="chat-message-body"><div class="chat-bubble chat-bubble-assistant"></div></div></div></main><script>window.YAAM={renderContentSync:()=>({ok:false,detail:"No module named 'quickjs'"})};</script><script src="js/markdown.js"></script><script src="js/llm-output.js"></script></body></html>`);
  win = new BrowserWindow({ show: false, width: 320, height: 600, useContentSize: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
  await win.loadFile(entry);
  const source = '<<<YAAM_THINK>>>\n' + 'x'.repeat(2000) + '\n' + 'Long spaced text '.repeat(100) + '\n<<<END_YAAM_THINK>>>\n<img src="x" onerror="window.fallbackExecuted=true">\n**Answer**';
  const result = await win.webContents.executeJavaScript(`(() => {
    const bubble=document.querySelector('.chat-bubble');
    bubble.innerHTML=YAAMLlmOutput.formatHtml(${JSON.stringify(source)});
    const fallback=bubble.querySelector('.markdown-render-fallback'), style=getComputedStyle(fallback);
    return {text:fallback.textContent, whiteSpace:style.whiteSpace, overflowWrap:style.overflowWrap,
      fallbackOverflow:fallback.scrollWidth>fallback.clientWidth+1, bubbleOverflow:bubble.scrollWidth>bubble.clientWidth+1,
      pageOverflow:document.documentElement.scrollWidth>innerWidth+1, width:innerWidth,
      activeMarkup:bubble.querySelectorAll('img,script').length, executed:window.fallbackExecuted===true};
  })()`, true);
  assert.equal(result.width, 320);
  assert.equal(result.text, source);
  assert.equal(result.whiteSpace, 'pre-wrap');
  assert.equal(result.overflowWrap, 'anywhere');
  assert.equal(result.fallbackOverflow, false);
  assert.equal(result.bubbleOverflow, false);
  assert.equal(result.pageOverflow, false);
  assert.equal(result.activeMarkup, 0);
  assert.equal(result.executed, false);
  process.stdout.write('PASS escaped rendering fallback stays within the chat bubble at 320px\n');
  clean(); app.exit(0);
}).catch(error => { process.stderr.write(error.stack + '\n'); clean(); app.exit(1); });
