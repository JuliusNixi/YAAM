/* Portable offline integration: real preload, guarded loader/worker and viewer.
 * Synthetic documents only. No office application, codec service or user data.
 * Run: node_modules/.bin/electron tests/document-preview.electron.cjs
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const XLSX = require('xlsx');
const { createOutputFiles } = require('../src/main/output-files');
const { createChatImagePreviews } = require('../src/main/chat-image-preview');
const { guardOutputPreviewNavigation } = require('../src/main/output-preview');
const { renderContentSync } = require('../src/main/content-renderer');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-documents-native-'));
const project = path.join(scratch, 'project');
const renderer = path.resolve(__dirname, '../src/renderer');
const screenshotRoot = scratch;
fs.mkdirSync(project);
app.setPath('userData', path.join(scratch, 'user-data'));
app.setPath('sessionData', path.join(scratch, 'session-data'));
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
app.on('window-all-closed', () => {});
const requests = [], network = [], opened = [], saved = [], attachmentRequests = [];
const copied = [], links = [];
let win, files, chatPreviews, releaseDelayed;
const page = code => win.webContents.executeJavaScript(code, true);
const pause = () => new Promise(resolve => setTimeout(resolve, 20));
async function until(check, label = 'document state') {
  const end = Date.now() + 20000;
  while (!await check()) { if (Date.now() > end) throw new Error('Timed out: ' + label); await pause(); }
}
const button = action => `[data-document-preview-action="${action}"]`;
async function click(action) { await page(`document.querySelector(${JSON.stringify(button(action))}).click()`); }
async function settle() { await page('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))'); }
async function officeDOM() {
  // Script execution is intentionally disabled in this iframe. Inspect its DOM
  // through the browser debugging protocol rather than relaxing the sandbox.
  const { root } = await win.webContents.debugger.sendCommand('DOM.getDocument', { depth: -1, pierce: true });
  const descendants = [];
  const visit = node => { descendants.push(node); for (const child of node.children || []) visit(child); if (node.contentDocument) visit(node.contentDocument); };
  visit(root);
  const frame = descendants.find(node => node.localName === 'iframe' && (node.attributes || []).includes('document-preview-frame'));
  let document = frame?.contentDocument;
  if (!document) {
    const { targetInfos } = await win.webContents.debugger.sendCommand('Target.getTargets');
    const target = targetInfos.find(target => target.type === 'iframe' && target.url === 'about:srcdoc');
    assert.ok(target, 'The isolated document target must be inspectable');
    const { sessionId } = await win.webContents.debugger.sendCommand('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    try { document = (await win.webContents.debugger.sendCommand('DOM.getDocument', { depth: -1, pierce: true }, sessionId)).root; }
    finally { await win.webContents.debugger.sendCommand('Target.detachFromTarget', { sessionId }); }
  }
  const nodes = [];
  const collect = node => { nodes.push(node); (node.children || []).forEach(collect); };
  collect(document);
  return { text: nodes.filter(node => node.nodeType === 3).map(node => node.nodeValue).join(''), nodes };
}

function makePdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 595] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 595] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  for (const text of ['Pagina uno: la baia dei delfini', 'Pagina due: ricavi e souvenir']) {
    const stream = `0.15 0.35 0.7 rg 32 420 356 80 re f\nBT /F1 17 Tf 32 540 Td (${text}) Tj ET\n`;
    objects.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`);
  }
  let pdf = '%PDF-1.4\n', offsets = [0];
  for (const [index, object] of objects.entries()) { offsets.push(Buffer.byteLength(pdf)); pdf += `${index + 1} 0 obj\n${object}\nendobj\n`; }
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}

function makeDocx() {
  const zip = XLSX.CFB.utils.cfb_new();
  const parts = {
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml': '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Rapporto della baia</w:t></w:r></w:p><w:p><w:r><w:t>Word portabile: delfini e ricavi.</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Souvenir</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>25</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>',
  };
  for (const [name, content] of Object.entries(parts)) XLSX.CFB.utils.cfb_add(zip, name, Buffer.from(content));
  return XLSX.CFB.write(zip, { type: 'buffer', fileType: 'zip' });
}

function makeWorkbook(bookType) {
  const book = XLSX.utils.book_new();
  const rows = [['Prodotto', 'Ricavo'], ...Array.from({ length: 105 }, (_, index) => ['Souvenir ' + (index + 1), index + 0.25])];
  const sales = XLSX.utils.aoa_to_sheet(rows); sales.B2.z = '0.00';
  XLSX.utils.book_append_sheet(book, sales, 'Ricavi');
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['Categoria', 'Totale'], ['Delfini', 42]]), 'Riepilogo');
  return XLSX.write(book, { type: 'buffer', bookType });
}

function makeDoc() {
  const text = 'Documento Word portabile: caffè, città e 日本語.\rSecondo paragrafo.\r';
  const word = Buffer.alloc(1024 + text.length * 2);
  word.writeUInt16LE(0xa5ec, 0); word.writeUInt16LE(0x00c1, 2);
  word.writeUInt32LE(1024, 0x18); word.writeUInt32LE(word.length, 0x1c);
  word.writeUInt32LE(text.length, 0x4c); word.write(text, 1024, 'utf16le');
  const table = Buffer.alloc(21); table[0] = 2;
  table.writeUInt32LE(16, 1); table.writeUInt32LE(text.length, 9); table.writeUInt32LE(1024, 15);
  const cfb = XLSX.CFB.utils.cfb_new();
  XLSX.CFB.utils.cfb_add(cfb, 'WordDocument', word); XLSX.CFB.utils.cfb_add(cfb, '0Table', table);
  return XLSX.CFB.write(cfb, { type: 'buffer' });
}

app.whenReady().then(async () => {
  const markdown = '---\ntitle: Metadata hidden in preview\n---\n\n# Anteprima Markdown\n\n**Testo importante** e *corsivo*.\n\n- Primo\n- Secondo\n\n| Nome | Valore |\n| --- | --- |\n| Esempio | 42 |\n\n```javascript\nconst answer = 42;\n```\n\nFormula: $x^2$.\n\n[Guida](https://example.test/guide)\n\n<script>window.markdownIntruded = true</script>\n';
  const fixtures = { pdf: makePdf(), docx: makeDocx(), doc: makeDoc(), xlsx: makeWorkbook('xlsx'), xls: makeWorkbook('biff8'), md: markdown, MARKDOWN: markdown, txt: '# Plain text\n\n**Keep the source**', js: 'const answer = 42;' };
  for (const [extension, bytes] of Object.entries(fixtures)) fs.writeFileSync(path.join(project, `baia.${extension}`), bytes);
  fs.writeFileSync(path.join(project, 'invalid.pdf'), '%PDF-1.4\nnot a PDF document');
  fs.writeFileSync(path.join(project, 'delayed.docx'), fixtures.docx);
  fs.writeFileSync(path.join(project, 'hostile.docx'), fixtures.docx);
  files = createOutputFiles({ getProjectRoot: () => project, openPath: async source => { opened.push(source); return ''; }, dialog: { showSaveDialog: async (_owner, options) => { saved.push(options); return { canceled: true }; } } });
  chatPreviews = createChatImagePreviews();
  ipcMain.on('engine:parse-transcript-sync', (event, source) => {
    event.returnValue = typeof source === 'string' && source.startsWith('\u001eYAAM_RENDER:')
      ? renderContentSync(JSON.parse(source.slice('\u001eYAAM_RENDER:'.length))) : { chunks: null };
  });
  ipcMain.handle('output:preview-file', async (event, source) => {
    assert.equal(event.senderFrame, event.sender.mainFrame);
    requests.push(source);
    const result = await files.previewFile(win, source);
    if (source.endsWith('delayed.docx')) await new Promise(resolve => { releaseDelayed = resolve; });
    // Challenge the renderer's independent boundary, after the real parser has
    // already returned safe content. These bytes never enter a source fixture.
    if (result.ok && source.endsWith('hostile.docx')) result.html += '<script>parent.document.body.dataset.intruded="yes"</script><iframe src="https://example.test/frame"></iframe><img src="https://example.test/pixel" onerror="alert(1)"><a href="file:///private/secret">Visible link text</a><p style="background-image:url(https://example.test/style)">Safe paragraph</p>';
    return result;
  });
  ipcMain.handle('output:cancel-preview-file', () => { files.closePreview(win); return { ok: true }; });
  ipcMain.handle('chat:preview-document', (event, source) => {
    assert.equal(event.senderFrame, event.sender.mainFrame);
    attachmentRequests.push(source);
    return chatPreviews.readPdf(event.sender, source);
  });
  ipcMain.handle('output:open-file', (_event, source) => files.openFile(source));
  ipcMain.handle('output:save-file', (_event, source) => files.saveFile(win, source));
  ipcMain.handle('output:copy-code', (_event, source) => { copied.push(source); return { ok: true }; });
  ipcMain.handle('output:open-link', (_event, source) => { links.push(source); return { ok: true }; });
  const labels = { Open: 'Apri', Save: 'Salva', Close: 'Chiudi', 'Zoom in': 'Ingrandisci', 'Zoom out': 'Riduci', ...require('./flat-translations.cjs').it };
  const html = `<!doctype html><html data-theme="light"><head><meta charset="utf-8"><base href="${pathToFileURL(renderer + path.sep)}"><link rel="stylesheet" href="styles.css"><script>window.labels=${JSON.stringify(labels)};window.t=(key,vars={})=>Object.entries(vars).reduce((value,[name,replacement])=>value.split('{{'+name+'}}').join(replacement),window.labels[key]||key);window.errors=[];addEventListener('error',event=>errors.push(event.message));addEventListener('unhandledrejection',event=>errors.push(String(event.reason)));</script><style>body{margin:0;padding:20px;font:14px system-ui}.surface{max-width:280px}</style></head><body><div id="chat-thread" class="surface markdown-body"></div><div id="execution-output" class="surface markdown-body"></div><link rel="stylesheet" href="../../node_modules/katex/dist/katex.min.css"><script src="../../node_modules/katex/dist/katex.min.js"></script><script src="../../node_modules/@highlightjs/cdn-assets/highlight.min.js"></script><script src="js/markdown.js"></script><script src="js/llm-output.js"></script><script src="js/document-preview.js"></script><script src="js/output-actions.js"></script></body></html>`;
  const fixturePage = path.join(scratch, 'preview.html'); fs.writeFileSync(fixturePage, html);
  win = new BrowserWindow({ show: false, width: 960, height: 740, useContentSize: true, webPreferences: { preload: path.resolve(__dirname, '../src/main/preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  guardOutputPreviewNavigation(win.webContents);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (details, callback) => { network.push(details.url); callback({ cancel: true }); });
  await win.loadFile(fixturePage);
  win.webContents.debugger.attach('1.3');
  assert.equal(await page('window.YAAM.canPreviewOutputFiles'), true);
  for (const surface of ['chat-thread', 'execution-output']) for (const theme of ['light', 'dark']) {
    await page(`document.documentElement.dataset.theme=${JSON.stringify(theme)}`);
    for (const extension of Object.keys(fixtures)) {
      const target = path.join(project, `baia.${extension}`), before = requests.length;
      // File citations now hydrate inline. The document dialog still owns the
      // explicit Preview action on a fallback card; exercise its actual parser.
      await page(`document.querySelectorAll('.surface').forEach(node=>node.replaceChildren());document.getElementById(${JSON.stringify(surface)}).innerHTML=YAAMRenderRequest('fallback', ${JSON.stringify(target)});`);
      await settle(); assert.equal(requests.length, before);
      assert.equal(await page(`(()=>{const card=document.querySelector('.markdown-output-file');return card.scrollWidth>card.clientWidth+1})()`), false);
      await page(`document.querySelector('[data-output-file-action="preview"]').focus();document.querySelector('[data-output-file-action="preview"]').click()`);
      await until(async () => await page(`document.getElementById('document-preview')?.open && !document.querySelector('[data-output-file-action="preview"]').disabled`), extension + ' loaded');
      assert.equal(requests.length, before + 1);
      assert.equal(await page(`document.getElementById('document-preview-title').textContent`), `baia.${extension}`);
      if (extension === 'pdf') {
        const state = () => page(`(()=>{const canvas=document.querySelector('.document-preview-canvas');const pixels=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;let painted=0;for(let i=0;i<pixels.length;i+=4)if(pixels[i]<220||pixels[i+1]<220||pixels[i+2]<220)painted++;return {width:canvas.width,height:canvas.height,painted,text:document.querySelector('.document-preview-page-text').textContent}})()`);
        const first = await state(); assert.ok(first.painted > 1000); assert.match(first.text, /Pagina uno/);
        await click('next-page'); await until(async () => (await state()).text.includes('Pagina due'), 'PDF next page');
        await click('zoom-in'); await until(async () => (await state()).width > first.width, 'PDF zoom');
        await click('fit-width'); await click('previous-page'); await until(async () => (await state()).text.includes('Pagina uno'), 'PDF previous page');
      } else if (extension === 'docx') {
        await until(async () => win.webContents.mainFrame.frames.some(frame => frame.url === 'about:srcdoc'), 'Word frame');
        assert.equal(await page(`document.querySelector('.document-preview-frame').getAttribute('sandbox')`), '');
        assert.equal(await page(`document.querySelector('.document-preview-frame').contentDocument===null`), true);
        const dom = await officeDOM();
        assert.match(dom.text, /Rapporto della baia/);
        assert.equal(dom.nodes.filter(node => node.localName === 'table').length, 1);
        assert.equal(dom.nodes.filter(node => node.localName === 'script').length, 0);
      } else if (extension === 'doc') {
        assert.match(await page(`document.getElementById('document-preview').textContent`), /Documento Word portabile/);
      } else if (['md', 'MARKDOWN'].includes(extension)) {
        const state = await page(`(()=>{const stage=document.querySelector('.document-preview-stage');return {markdown:stage.classList.contains('markdown-body'),code:stage.classList.contains('is-code'),heading:stage.querySelector('h1')?.textContent,strong:stage.querySelector('strong')?.textContent,list:stage.querySelectorAll('li').length,table:stage.querySelectorAll('tbody tr').length,highlighted:stage.querySelectorAll('code.language-javascript .hljs-keyword').length,math:stage.querySelectorAll('.katex').length,source:stage.querySelector('pre code')?.textContent,frontmatter:stage.textContent.includes('Metadata hidden in preview'),unsafe:window.markdownIntruded===true,scripts:stage.querySelectorAll('script').length}})()`);
        assert.equal(state.markdown, true); assert.equal(state.code, false);
        assert.equal(state.heading, 'Anteprima Markdown'); assert.equal(state.strong, 'Testo importante');
        assert.equal(state.list, 2); assert.equal(state.table, 1); assert.ok(state.highlighted > 0); assert.equal(state.math, 1);
        assert.equal(state.source.trim(), 'const answer = 42;'); assert.equal(state.frontmatter, false); assert.equal(state.unsafe, false); assert.equal(state.scripts, 0);
        const copiesBefore = copied.length, linksBefore = links.length;
        await page(`document.querySelector('.document-preview-stage .markdown-code-copy').click();document.querySelector('.document-preview-stage a').click()`);
        await until(() => copied.length === copiesBefore + 1 && links.length === linksBefore + 1, 'shared Markdown actions');
        assert.equal(copied.at(-1).trim(), 'const answer = 42;'); assert.equal(links.at(-1), 'https://example.test/guide');
      } else if (['txt', 'js'].includes(extension)) {
        const state = await page(`(()=>{const stage=document.querySelector('.document-preview-stage');return {markdown:stage.classList.contains('markdown-body'),heading:stage.querySelectorAll('h1').length,source:stage.querySelector('pre code, pre')?.textContent}})()`);
        assert.equal(state.markdown, false); assert.equal(state.heading, 0); assert.equal(state.source, fixtures[extension]);
      } else {
        assert.equal(await page(`document.querySelectorAll('.document-preview-sheet-tab').length`), 2);
        assert.match(await page(`document.querySelector('.document-preview-table').textContent`), /Souvenir 1/);
        await click('next-rows'); await until(async () => await page(`document.querySelector('.document-preview-table').textContent.includes('Souvenir 105')`), 'spreadsheet next rows');
        await page(`document.querySelectorAll('.document-preview-sheet-tab')[1].click()`);
        assert.match(await page(`document.querySelector('.document-preview-table').textContent`), /Delfini.*42/);
      }
      win.setContentSize(360, 620); await settle();
      if (extension === 'pdf') await until(async () => await page(`(()=>{const canvas=document.querySelector('.document-preview-canvas'),stage=document.querySelector('.document-preview-stage');return canvas&&canvas.getBoundingClientRect().width<=stage.clientWidth&&stage.getAttribute('aria-busy')==='false'})()`), 'PDF narrow fit');
      assert.equal(await page(`(()=>{const dialog=document.getElementById('document-preview'),rect=dialog.getBoundingClientRect();return rect.left>=0&&rect.right<=innerWidth&&rect.top>=0&&rect.bottom<=innerHeight&&dialog.scrollWidth<=dialog.clientWidth+1})()`), true);
      if (surface === 'chat-thread') fs.writeFileSync(path.join(screenshotRoot, `YAAM-document-${extension}-${theme}.png`), (await win.webContents.capturePage()).toPNG());
      await click('close'); await settle();
      assert.equal(await page(`document.getElementById('document-preview').open`), false);
      assert.equal(await page(`document.activeElement===document.querySelector('[data-output-file-action="preview"]')`), true);
      win.setContentSize(960, 740);
      process.stdout.write(`PASS ${surface} ${extension} ${theme}: portable content, controls, narrow dialog, isolation and focus\n`);
    }
  }
  assert.deepEqual(opened, []); assert.deepEqual(saved, []);
  const outsidePdf = path.join(scratch, 'allegato-esterno.pdf');
  fs.writeFileSync(outsidePdf, fixtures.pdf);
  chatPreviews.allowFiles(win.webContents, [outsidePdf]);
  const beforeAttachment = requests.length;
  const attachment = await page(`(async () => {
    const opened = await YAAMDocumentPreview.open(${JSON.stringify(outsidePdf)}, { attachment: true });
    const dialog = document.getElementById('document-preview');
    const canvas = document.querySelector('.document-preview-canvas');
    const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    let painted = 0;
    for (let i = 0; i < pixels.length; i += 4) if (pixels[i] < 220 || pixels[i + 1] < 220 || pixels[i + 2] < 220) painted++;
    return {
      opened,
      title: document.getElementById('document-preview-title').textContent,
      fileActions: document.querySelector('.document-preview-file-actions')?.hidden === true,
      pdfToolbar: document.querySelector('.document-preview-pdf-toolbar')?.hidden === false,
      painted,
      text: document.querySelector('.document-preview-page-text')?.textContent || '',
      modal: dialog.matches(':modal'),
    };
  })()`);
  assert.equal(attachment.opened.ok, true);
  assert.equal(attachment.title, 'allegato-esterno.pdf');
  assert.equal(attachment.fileActions, true);
  assert.equal(attachment.pdfToolbar, true);
  assert.ok(attachment.painted > 1000);
  assert.match(attachment.text, /Pagina uno/);
  assert.equal(attachment.modal, true);
  assert.equal(requests.length, beforeAttachment);
  assert.deepEqual(attachmentRequests, [outsidePdf]);
  await click('close');
  await settle();
  process.stdout.write('PASS attachment PDF outside the project uses chat preview bytes, hides Open/Save and still paints page one\n');
  await page(`window.testOpen=YAAMDocumentPreview.open(${JSON.stringify(path.join(project, 'invalid.pdf'))})`);
  const invalid = await page('window.testOpen'); assert.equal(invalid.ok, false);
  assert.match(await page(`document.getElementById('document-preview-status').textContent`), /anteprima|preview/i);
  await click('close');
  assert.equal((await page(`YAAMDocumentPreview.open(${JSON.stringify(path.join(project, 'hostile.docx'))})`)).ok, true);
  const hostileDOM = await officeDOM();
  assert.equal(hostileDOM.nodes.filter(node => ['script', 'iframe'].includes(node.localName) || (node.attributes || []).some(value => value === 'href' || value === 'onerror' || /^https?:/.test(value))).length, 0);
  assert.equal(await page('document.body.dataset.intruded'), undefined);
  await click('close');
  await page(`void YAAMDocumentPreview.open(${JSON.stringify(path.join(project, 'delayed.docx'))})`);
  await until(() => Boolean(releaseDelayed), 'delayed response');
  await page('YAAMDocumentPreview.close()'); releaseDelayed(); await settle(); await pause();
  assert.equal(await page(`document.getElementById('document-preview').open`), false);
  await page(`YAAMDocumentPreview.open(${JSON.stringify(path.join(project, 'baia.xlsx'))})`);
  await click('open'); await until(() => opened.length === 1);
  await click('save'); await until(() => saved.length === 1);
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'ESC' }); win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'ESC' });
  await until(async () => !(await page(`document.getElementById('document-preview').open`)), 'Escape closes');
  assert.deepEqual(network, []); assert.deepEqual(await page('errors'), []);
  for (const [extension, bytes] of Object.entries(fixtures)) assert.deepEqual(fs.readFileSync(path.join(project, `baia.${extension}`)), Buffer.from(bytes));
  process.stdout.write(`PASS errors, delayed-close race, explicit Open/Save, Escape, unchanged fixtures and zero network (native OS: ${process.platform})\n`);
  files.closePreviews(); win.destroy(); fs.rmSync(scratch, { recursive: true, force: true }); app.exit(0);
}).catch(async error => {
  console.error(error.stack || error);
  if (win && !win.isDestroyed()) {
    try { fs.writeFileSync(path.join(screenshotRoot, 'YAAM-document-failure.png'), (await win.webContents.capturePage()).toPNG()); } catch {}
    win.destroy();
  }
  files?.closePreviews(); fs.rmSync(scratch, { recursive: true, force: true }); app.exit(1);
});
