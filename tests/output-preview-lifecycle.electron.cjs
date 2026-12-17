/* Inline preview lifecycle with real IPC and synthetic project files only. */
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const JSZip = require(require.resolve('jszip', { paths: [require.resolve('mammoth')] }));
const { createOutputPreviews, guardOutputPreviewNavigation } = require('../src/main/output-preview');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-preview-lifecycle-'));
app.setPath('userData', path.join(scratch, 'user-data'));
app.setPath('sessionData', path.join(scratch, 'session-data'));
app.commandLine.appendSwitch('disable-background-networking');
app.on('window-all-closed', () => {});
let win;
const page = code => win.webContents.executeJavaScript(code, true);
const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
async function until(check, message, timeout = 10000) {
  const end = Date.now() + timeout;
  while (!await check()) {
    if (Date.now() > end) throw new Error(message);
    await pause(25);
  }
}

async function docx() {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file('_rels/.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="office" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  zip.file('word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Synthetic document preview</w:t></w:r></w:p></w:body></w:document>');
  return zip.generateAsync({ type: 'nodebuffer' });
}

app.whenReady().then(async () => {
  const project = path.join(scratch, 'project');
  fs.mkdirSync(project);
  const load = createOutputPreviews({ getProjectRoot: () => project });
  const bytes = await docx();
  const later = path.join(project, 'later.docx');
  const missing = path.join(project, 'missing.docx');
  const parked = path.join(project, 'parked.docx');
  const rejected = path.join(project, 'rejected.docx');
  const pending = path.join(project, 'pending.docx');
  const suspended = path.join(project, 'suspended.html');
  const broken = path.join(project, 'broken.html');
  fs.writeFileSync(suspended, '<p>Ready before the next paint</p>');
  fs.writeFileSync(broken, '<script>throw new Error("Synthetic preview failure")</script>');
  const attempts = new Map();
  const transientIpcError = new Error('Synthetic transient IPC failure');
  let releasePending;
  ipcMain.handle('output:preview', async (event, source) => {
    assert.equal(event.senderFrame, event.sender.mainFrame);
    const count = (attempts.get(source) || 0) + 1;
    attempts.set(source, count);
    if (source === pending && count === 1) {
      return new Promise(resolve => { releasePending = () => resolve({ ok: true, html: '<p>Stale result</p>', d3: '', name: 'stale', kind: 'html' }); });
    }
    if (source === rejected && count === 1) throw transientIpcError;
    const result = await load(source);
    // Simulate a file reference arriving before its writer has finished.
    if (source === later && count === 1) { assert.equal(result.ok, false); fs.writeFileSync(later, bytes); }
    // Hidden documents need not receive any animation frames. Readiness must
    // still settle; sizing may wait until Chromium paints the frame again.
    if (source === suspended) result.d3 = 'window.requestAnimationFrame = () => 0;';
    return result;
  });
  const renderer = path.resolve(__dirname, '../src/renderer');
  fs.writeFileSync(path.join(scratch, 'preview.html'), `<!doctype html><html><head><base href="${pathToFileURL(renderer + path.sep)}"><link rel="stylesheet" href="styles.css"></head><body><main id="surface" class="markdown-body"></main><script src="js/output-preview.js"></script></body></html>`);
  win = new BrowserWindow({ show: false, width: 700, height: 700, webPreferences: {
    preload: path.resolve(__dirname, '../src/main/preload.js'), contextIsolation: true,
    nodeIntegration: false, sandbox: true, backgroundThrottling: false,
  } });
  guardOutputPreviewNavigation(win.webContents);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  await win.loadFile(path.join(scratch, 'preview.html'));
  async function show(source) {
    await page(`(() => {
      const figure = document.createElement('figure');
      figure.className = 'markdown-artifact-preview'; figure.dataset.previewPath = ${JSON.stringify(source)};
      figure.innerHTML = '<figcaption>Fixture</figcaption><div class="markdown-artifact-stage"><p class="markdown-preview-status" role="status">Loading...</p></div><div class="markdown-preview-path"><code></code></div>';
      figure.querySelector('code').textContent = figure.dataset.previewPath;
      document.getElementById('surface').replaceChildren(figure);
    })()`);
  }
  const ready = () => page(`Boolean(document.querySelector('.markdown-artifact-frame') && document.querySelector('.markdown-artifact-preview').getAttribute('aria-busy') === 'false' && document.querySelector('.markdown-preview-status').hidden)`);
  const frame = () => win.webContents.mainFrame.frames.find(item => item.name.startsWith('YAAM-output-preview-'));

  await show(later);
  await until(ready, 'A DOCX created after the first preview request must recover without switching chats');
  assert.equal(attempts.get(later), 2);
  assert.match(await frame().executeJavaScript('document.body.textContent'), /Synthetic document preview/);
  assert.equal(await page(`document.querySelector('.markdown-preview-path code').textContent`), later);
  assert.equal(await page(`document.querySelector('iframe').contentDocument === null`), true);
  process.stdout.write('PASS a newly written DOCX recovers automatically through the real converter and IPC\n');

  // Electron logs rejected invoke handlers. Record only this deliberately
  // injected error; unexpected IPC errors must still reach the console.
  const originalConsoleError = console.error;
  let expectedIpcErrors = 0;
  console.error = (...args) => {
    if (args.length === 2 && args[0] === "Error occurred in handler for 'output:preview':" && args[1] === transientIpcError) {
      expectedIpcErrors++;
      return;
    }
    originalConsoleError.apply(console, args);
  };
  try {
    fs.writeFileSync(rejected, bytes);
    await show(rejected);
    await until(ready, 'A transient IPC rejection must recover');
    assert.equal(attempts.get(rejected), 2);
    assert.equal(expectedIpcErrors, 1, 'The real IPC handler must reject exactly once');
    assert.match(await frame().executeJavaScript('document.body.textContent'), /Synthetic document preview/);
  } finally {
    console.error = originalConsoleError;
  }
  process.stdout.write('PASS one expected IPC rejection recovers through the real converter and IPC\n');

  await show(missing);
  await until(() => page(`Boolean(document.querySelector('.markdown-preview-status.is-error'))`), 'A permanently missing file must settle');
  const finalAttempts = attempts.get(missing);
  assert.ok(finalAttempts >= 2 && finalAttempts <= 4);
  await pause(1500);
  assert.equal(attempts.get(missing), finalAttempts, 'Automatic retries must be bounded');
  assert.equal(await page(`document.querySelectorAll('.markdown-artifact-frame').length`), 0);
  fs.writeFileSync(missing, bytes);
  await page(`(() => { const retry = document.querySelector('[data-preview-retry]'); retry.click(); retry.click(); })()`);
  await until(ready, 'Retry must reopen the same preview after its file becomes available');
  assert.equal(attempts.get(missing), finalAttempts + 1, 'Repeated Retry clicks must not duplicate requests');
  assert.equal(await page(`document.querySelectorAll('[data-preview-retry]').length`), 0);
  process.stdout.write('PASS missing files stop retrying and the localized Retry action recovers in place\n');

  await show(parked);
  await until(() => attempts.has(parked), 'Parked request did not start');
  await page(`window.parkedFigure = document.querySelector('figure'); window.parkedFigure.remove()`);
  const parkedAttempts = attempts.get(parked);
  await pause(1500);
  assert.equal(attempts.get(parked), parkedAttempts, 'Detaching a pane must cancel its pending retry');
  fs.writeFileSync(parked, bytes);
  await page(`document.getElementById('surface').append(window.parkedFigure)`);
  await until(ready, 'A retained pane must hydrate after it is reattached');

  fs.writeFileSync(pending, bytes);
  await show(pending);
  await until(() => Boolean(releasePending), 'Pending request did not start');
  await page(`window.pendingFigure = document.querySelector('figure'); window.pendingFigure.remove()`);
  await pause(50);
  await page(`document.getElementById('surface').append(window.pendingFigure)`);
  await until(ready, 'A reattached figure must not wait for an obsolete request');
  releasePending();
  await pause(100);
  assert.equal(await page(`document.querySelectorAll('.markdown-artifact-frame').length`), 1);
  assert.match(await frame().executeJavaScript('document.body.textContent'), /Synthetic document preview/);
  process.stdout.write('PASS pane retirement cancels retry work and ignores obsolete IPC results\n');

  await show(suspended);
  await until(ready, 'Preview readiness must not depend on animation frames', 4000);
  assert.match(await frame().executeJavaScript('document.body.textContent'), /Ready before the next paint/);
  process.stdout.write('PASS readiness settles while animation frames are suspended\n');

  await show(broken);
  await until(() => page(`Boolean(document.querySelector('.markdown-preview-status.is-error'))`), 'Script errors must remain visible');
  await pause(1500);
  assert.equal(attempts.get(broken), 1, 'A script error must not rerun an artifact automatically');
  assert.equal(await page(`document.querySelectorAll('.markdown-artifact-frame').length`), 0);
  process.stdout.write('PASS genuine script errors remain fatal without an automatic replay\n');

  win.destroy();
  await fsp.rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  app.exit(0);
}).catch(async error => {
  process.stderr.write(`${error.stack || error}\n`);
  if (win && !win.isDestroyed()) win.destroy();
  await fsp.rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  app.exit(1);
});
