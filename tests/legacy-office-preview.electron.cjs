/* Binary Office files and legacy names with HTML/XML or OOXML: real parser and IPC.
 * Only synthetic files, isolated profile and blocked network; no running app.
 * Run: TMPDIR=<chat temp> electron tests/legacy-office-preview.electron.cjs
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const XLSX = require('xlsx');
const { makeDoc, makeFormattedDoc, makePpt } = require('./fixtures/office-binary.cjs');
const { createOutputPreviews, guardOutputPreviewNavigation } = require('../src/main/output-preview');
const { createOutputFiles } = require('../src/main/output-files');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-legacy-office-'));
const project = path.join(scratch, 'project');
fs.mkdirSync(project);
app.setPath('userData', path.join(scratch, 'user-data'));
app.setPath('sessionData', path.join(scratch, 'session-data'));
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
app.on('window-all-closed', () => {});
let win;
const requests = [], network = [];
const page = code => win.webContents.executeJavaScript(code, true);
const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
async function until(check, label, timeout = 15000) {
  const end = Date.now() + timeout;
  while (!await check()) { if (Date.now() > end) throw new Error(`Timed out: ${label}`); await pause(25); }
}

function docxBytes() {
  const zip = XLSX.CFB.utils.cfb_new();
  const parts = {
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="office" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml': '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Originale DOCX con nome DOC</w:t></w:r></w:p></w:body></w:document>',
  };
  for (const [name, text] of Object.entries(parts)) XLSX.CFB.utils.cfb_add(zip, name, Buffer.from(text));
  return XLSX.CFB.write(zip, { type: 'buffer', fileType: 'zip' });
}

function workbookBytes(bookType = 'xlsx') {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['Originale XLSX con nome XLS', 'Valore'], ['Contenuto', 42]]), 'Dati');
  return XLSX.write(book, { type: 'buffer', bookType });
}

async function viewerDOM() {
  // The document viewer deliberately disables script execution in its frame.
  // Inspect its DOM over CDP without relaxing that sandbox.
  const { root } = await win.webContents.debugger.sendCommand('DOM.getDocument', { depth: -1, pierce: true });
  const nodes = [];
  const collect = node => { nodes.push(node); (node.children || []).forEach(collect); if (node.contentDocument) collect(node.contentDocument); };
  collect(root);
  const frame = nodes.find(node => node.localName === 'iframe' && (node.attributes || []).includes('document-preview-frame'));
  if (!frame) return { text: await page("document.querySelector('.document-preview-stage').textContent"), nodes: [] };
  let document = frame.contentDocument;
  if (!document) {
    const { targetInfos } = await win.webContents.debugger.sendCommand('Target.getTargets');
    const target = targetInfos.find(item => item.type === 'iframe' && item.url === 'about:srcdoc');
    assert.ok(target, 'The isolated document target must be inspectable');
    const { sessionId } = await win.webContents.debugger.sendCommand('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    try { document = (await win.webContents.debugger.sendCommand('DOM.getDocument', { depth: -1, pierce: true }, sessionId)).root; }
    finally { await win.webContents.debugger.sendCommand('Target.detachFromTarget', { sessionId }); }
  }
  nodes.length = 0;
  collect(document);
  return { text: nodes.filter(node => node.nodeType === 3).map(node => node.nodeValue).join(''), nodes };
}

app.whenReady().then(async () => {
  const dangerous = '<script>parent.document.body.dataset.officeIntruded="yes"</script><iframe src="https://example.test/frame"></iframe><img src="https://example.test/pixel" onerror="alert(1)"><a href="file:///private/secret">Testo link</a>';
  const fixtures = [
    { name: 'word-binary.doc', text: 'Titolo Word 東京', bytes: makeDoc('Titolo Word 東京\rSeconda riga\r') },
    ...(process.platform === 'darwin' ? [{ name: 'word-formatted.doc', text: 'Titolo campione', bytes: makeFormattedDoc() }] : []),
    { name: 'excel-binary.xls', text: 'Contenuto', bytes: workbookBytes('biff8') },
    { name: 'slides-binary.ppt', text: 'Prima diapositiva: caffè', bytes: makePpt() },
    { name: 'word-html.doc', text: 'Documento HTML con nome DOC', bytes: Buffer.from(`<!doctype html><html><body><h1>Documento HTML con nome DOC</h1><p>Caffè e città</p>${dangerous}</body></html>`) },
    { name: 'excel-xml.xls', text: 'Documento SpreadsheetML', bytes: Buffer.from('<?xml version="1.0"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Worksheet ss:Name="Dati"><Table><Row><Cell><Data ss:Type="String">Documento SpreadsheetML</Data></Cell><Cell><Data ss:Type="Number">42</Data></Cell></Row><Row><Cell><Data ss:Type="String">&lt;script&gt;testo inerte&lt;/script&gt;</Data></Cell></Row></Table></Worksheet></Workbook>') },
    { name: 'excel-html.xls', text: 'Tabella HTML con nome XLS', bytes: Buffer.from(`<!doctype html><html><body><table><tr><th>Tabella HTML con nome XLS</th><th>Valore</th></tr><tr><td>Contenuto</td><td>42</td></tr></table>${dangerous}</body></html>`) },
    { name: 'word-ooxml.doc', text: 'Originale DOCX con nome DOC', bytes: docxBytes() },
    { name: 'excel-ooxml.xls', text: 'Originale XLSX con nome XLS', bytes: workbookBytes() },
  ];
  const corrupted = ['broken.doc', 'broken.xls', 'broken.ppt'].map(name => ({ name, bytes: Buffer.from('This is not an Office document.\0\xff\x00') }));
  for (const item of [...fixtures, ...corrupted]) { item.source = path.join(project, item.name); fs.writeFileSync(item.source, item.bytes); }
  const load = createOutputPreviews({ getProjectRoot: () => project });
  const firstSlide = await load(path.join(project, 'slides-binary.ppt'), { thumbnail: true });
  assert.equal(firstSlide.ok, true);
  assert.equal((firstSlide.html.match(/<section /g) || []).length, 1);
  assert.ok(firstSlide.html.includes('Prima diapositiva: caffè'));
  assert.doesNotMatch(firstSlide.html, /Seconda|Testo cancellato|Note private/);
  const files = createOutputFiles({ getProjectRoot: () => project });
  ipcMain.handle('output:preview', async (event, source, options) => {
    assert.equal(event.senderFrame, event.sender.mainFrame);
    requests.push({ surface: 'inline', source });
    return load(source, options);
  });
  ipcMain.handle('output:preview-file', async (event, source, options) => {
    assert.equal(event.senderFrame, event.sender.mainFrame);
    requests.push({ surface: 'viewer', source });
    return files.previewFile(win, source, options);
  });
  ipcMain.handle('output:cancel-preview-file', () => { files.closePreview(win); return { ok: true }; });
  const renderer = path.resolve(__dirname, '../src/renderer');
  const fixturePage = path.join(scratch, 'preview.html');
  fs.writeFileSync(fixturePage, `<!doctype html><html data-theme="light"><head><meta charset="utf-8"><base href="${pathToFileURL(renderer + path.sep)}"><link rel="stylesheet" href="styles.css"><script>window.errors=[];addEventListener('error',e=>errors.push(e.message));addEventListener('unhandledrejection',e=>errors.push(String(e.reason)));</script></head><body><main id="surface" class="markdown-body"></main><script src="../shared/preview-style.js"></script><script src="js/output-preview.js"></script><script src="js/document-preview.js"></script></body></html>`);
  win = new BrowserWindow({ show: false, width: 900, height: 740, webPreferences: {
    preload: path.resolve(__dirname, '../src/main/preload.js'), contextIsolation: true,
    nodeIntegration: false, sandbox: true, backgroundThrottling: false,
  } });
  guardOutputPreviewNavigation(win.webContents);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (details, callback) => { network.push(details.url); callback({ cancel: true }); });
  await win.loadFile(fixturePage);
  win.webContents.debugger.attach('1.3');

  async function showInline(source) {
    await page(`(() => {
      const figure=document.createElement('figure'); figure.className='markdown-artifact-preview'; figure.dataset.previewPath=${JSON.stringify(source)};
      figure.innerHTML='<figcaption>Office fixture</figcaption><div class="markdown-artifact-stage"><p class="markdown-preview-status" role="status">Loading...</p></div><div class="markdown-preview-path"><code></code></div>';
      figure.querySelector('code').textContent=figure.dataset.previewPath; document.getElementById('surface').replaceChildren(figure);
    })()`);
  }
  for (const theme of ['light', 'dark']) {
    await page(`document.documentElement.dataset.theme=${JSON.stringify(theme)}`);
    for (const item of fixtures) {
      await showInline(item.source);
      await until(() => page(`Boolean(document.querySelector('.markdown-preview-status.is-error') || (document.querySelector('.markdown-artifact-frame') && document.querySelector('.markdown-preview-status').hidden))`), `inline ${item.name}`);
      assert.equal(await page(`Boolean(document.querySelector('.markdown-preview-status.is-error'))`), false, `${item.name} must load inline (${theme})`);
      const frame = win.webContents.mainFrame.frames.find(item => item.name.startsWith('YAAM-output-preview-'));
      assert.ok(frame, `${item.name} inline frame`);
      assert.ok((await frame.executeJavaScript('document.body.textContent')).includes(item.text), `${item.name} inline content`);
      if (item.name === 'slides-binary.ppt') {
        const colors = await frame.executeJavaScript(`(() => {
          const [slide, second] = document.querySelectorAll('section');
          const rect = slide.querySelector('div[style*="background-color"]');
          const word = second.querySelector('span');
          return [getComputedStyle(slide).backgroundColor, getComputedStyle(rect).backgroundColor,
            rect.getBoundingClientRect().width > 0, getComputedStyle(word).fontWeight, getComputedStyle(word).color];
        })()`);
        assert.deepEqual(colors, ['rgb(250, 240, 220)', 'rgb(192, 96, 64)', true, '700', 'rgb(153, 51, 102)']);
      }
      // Inline wrappers own scripts for height and interaction. The injected
      // document script must be absent regardless of wrapper implementation.
      assert.equal(await frame.executeJavaScript(`Array.from(document.scripts).some(script=>script.textContent.includes('officeIntruded'))`), false);
      assert.equal(await frame.executeJavaScript(`Boolean(document.querySelector('iframe, [onerror], [onclick], a[href], img[src^="http"]'))`), false);
      assert.equal(await page(`document.querySelector('.markdown-preview-path code').textContent`), item.source);
      assert.equal(requests.at(-1).source, item.source);
      assert.equal(await page(`document.querySelector('.markdown-artifact-frame').contentDocument === null`), true);
      await page(`document.getElementById('surface').replaceChildren()`);
      process.stdout.write(`PASS inline ${item.name} ${theme}: content, original path and inert markup\n`);

      const opened = await page(`YAAMDocumentPreview.open(${JSON.stringify(item.source)})`);
      assert.equal(opened.ok, true, `${item.name} must load in document viewer (${theme})`);
      assert.equal(await page(`document.getElementById('document-preview-title').textContent`), item.name);
      assert.equal(requests.at(-1).source, item.source);
      const dom = await viewerDOM();
      assert.ok(dom.text.includes(item.text), `${item.name} viewer content`);
      if (item.name === 'word-formatted.doc') {
        assert.ok(dom.nodes.some(node => node.localName === 'b' && node.children?.some(child => child.nodeValue === 'grassetto')));
        assert.equal(dom.nodes.filter(node => node.localName === 'td').length, 2);
      }
      if (item.name === 'slides-binary.ppt') {
        assert.equal(dom.nodes.filter(node => node.localName === 'section').length, 2);
        assert.ok(dom.nodes.some(node => node.localName === 'div' && node.attributes.some(value => value.includes('background-color:#c06040'))));
        assert.ok(dom.nodes.some(node => node.localName === 'img' && node.attributes.some(value => value.startsWith('data:image/png;base64,'))));
        assert.ok(dom.text.includes('Seconda diapositiva 東京'));
        assert.doesNotMatch(dom.text, /Testo cancellato|Note private/);
      }
      assert.equal(dom.nodes.some(node => ['script', 'iframe'].includes(node.localName) || (node.attributes || []).some(value => /^(?:onerror|onclick|href)$/.test(value) || /^https?:/.test(value))), false);
      assert.equal(await page(`(() => { const frame=document.querySelector('.document-preview-frame'); return !frame || (frame.getAttribute('sandbox') === '' && frame.contentDocument === null); })()`), true);
      await page('YAAMDocumentPreview.close()');
      process.stdout.write(`PASS viewer ${item.name} ${theme}: content, original title and isolated markup\n`);
    }
    for (const item of corrupted) {
      await showInline(item.source);
      await until(() => page(`Boolean(document.querySelector('.markdown-preview-status.is-error'))`), `corrupt inline ${item.name}`);
      assert.equal(await page(`document.querySelectorAll('.markdown-artifact-frame').length`), 0);
      assert.equal(await page(`document.querySelector('.markdown-preview-path code').textContent`), item.source);
      await page(`document.getElementById('surface').replaceChildren()`);
      assert.equal((await page(`YAAMDocumentPreview.open(${JSON.stringify(item.source)})`)).ok, false);
      assert.match(await page(`document.getElementById('document-preview-status').textContent`), /preview/i);
      await page('YAAMDocumentPreview.close()');
      process.stdout.write(`PASS corrupt ${item.name} ${theme}: visible errors on both surfaces\n`);
    }
  }
  assert.deepEqual(network, [], 'Office preview content must make no network requests');
  assert.equal(await page('document.body.dataset.officeIntruded'), undefined);
  assert.deepEqual(await page('errors'), []);
  for (const item of [...fixtures, ...corrupted]) assert.ok(fs.readFileSync(item.source).equals(item.bytes), `Original bytes changed: ${item.name}`);
  win.destroy();
  await fsp.rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  app.exit(0);
}).catch(async error => {
  process.stderr.write(`${error.stack || error}\n`);
  if (win && !win.isDestroyed()) win.destroy();
  await fsp.rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  app.exit(1);
});
