/* Offline Claude publication -> shared Python transcript -> real Electron preview.
 * Synthetic project only; no CLI inference, live chat, network or OS clipboard.
 * Run: node_modules/.bin/electron tests/claude-preview.electron.cjs
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const XLSX = require('xlsx');
const { createOutputPreviews, guardOutputPreviewNavigation } = require('../src/main/output-preview');
const { createOutputFiles } = require('../src/main/output-files');
const { renderContentSync } = require('../src/main/content-renderer');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-claude-preview-'));
const project = path.join(scratch, 'project');
const repository = path.resolve(__dirname, '..');
const renderer = path.join(repository, 'src/renderer');
const screenshotRoot = process.env.YAAM_TEST_SCREENSHOTS || (process.platform === 'darwin' ? '/private/tmp' : os.tmpdir());
fs.mkdirSync(project);
app.setPath('userData', path.join(scratch, 'user-data'));
app.setPath('sessionData', path.join(scratch, 'session-data'));
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
app.on('window-all-closed', () => {});
const previewRequests = [], documentRequests = [], network = [];
let win, files;
const page = code => win.webContents.executeJavaScript(code, true);
// The sandboxed frame of the inline preview whose published path ends with *suffix*.
const figureFor = suffix => `[...document.querySelectorAll('.markdown-artifact-preview')].find(figure=>figure.dataset.previewPath.endsWith(${JSON.stringify(suffix)}))`;
async function previewFrame(suffix) {
  const name = await page(`${figureFor(suffix)}?.querySelector('.markdown-artifact-frame')?.name||''`);
  return name ? win.webContents.mainFrame.frames.find(frame => frame.name === name) : null;
}
const htmlFrame = () => previewFrame('.html');
const pause = () => new Promise(resolve => setTimeout(resolve, 20));
async function until(check, label) {
  const deadline = Date.now() + 15000;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error('Timed out: ' + label);
    await pause();
  }
}
function cleanup() {
  files?.closePreviews();
  if (win && !win.isDestroyed()) win.destroy();
  for (const name of ['output:preview', 'output:preview-file', 'output:cancel-preview-file']) ipcMain.removeHandler(name);
  fs.rmSync(scratch, { recursive: true, force: true });
}

// Minimal valid documents exercise the shared inline previews. The dedicated
// document suite owns format fidelity, pagination and office quirks.
function makePdf() {
  const stream = 'BT /F1 18 Tf 30 150 Td (Claude PDF preview) Tj ET\n';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}
function makeDocx() {
  const zip = XLSX.CFB.utils.cfb_new();
  const parts = {
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml': '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Claude Word preview</w:t></w:r></w:p></w:body></w:document>',
  };
  for (const [name, content] of Object.entries(parts)) XLSX.CFB.utils.cfb_add(zip, name, Buffer.from(content));
  return XLSX.CFB.write(zip, { type: 'buffer', fileType: 'zip' });
}
function makeWorkbook() {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['Claude Excel preview', 'Valore'], ['Delfini', 42]]), 'Dati');
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' });
}

function makeClaudeTranscript() {
  // Run the actual publication helper, then replay Claude's stream events,
  // assistant snapshots and duplicate MCP results through the shared parser.
  const script = String.raw`
import json, sys
from pathlib import Path
from engine.chat_preview_mcp import publish_html, publish_file
from engine.stream import Transcript, apply_claude_event
root = Path(sys.argv[1]).resolve()
html = '''<!doctype html><html><head><meta charset="utf-8"><title>Delfini con Claude</title></head>
<body><h2>Delfini con Claude</h2><p>Anteprima interattiva</p><button id="add">Aggiungi un delfino</button>
<output id="count">0</output><canvas width="280" height="80"></canvas>
<script>let count=0;document.querySelector('#add').onclick=()=>document.querySelector('#count').textContent=++count;
const c=document.querySelector('canvas').getContext('2d');c.fillStyle='#2563eb';c.fillRect(15,15,180,45);</script></body></html>'''
payloads = [publish_html(root, html, 'Delfini con Claude')]
html_path = payloads[0]['YAAM_chat_preview']['path']
payloads += [publish_file(root, 'claude.' + ext) for ext in ('pdf', 'docx', 'xlsx')]
payloads += [publish_file(root, html_path)]  # Same HTML, another tool call: one preview.
out, state, stages = Transcript(), {}, []
def apply(event):
    apply_claude_event(out, event, state, cwd=str(root))
apply({'type':'assistant','message':{'id':'thought','content':[{'type':'thinking','thinking':'Preparo una preview HTML e tre documenti.'}]}})
for index, payload in enumerate(payloads):
    identity, message_id = 'tool-' + str(index), 'message-' + str(index)
    name = 'mcp__YAAM_html_chat_render_sys__show_html' if index == 0 else 'mcp__YAAM_file_preview_chat_sys__show_file'
    args = {'html':html,'title':'Delfini con Claude'} if index == 0 else {'path':payload['YAAM_chat_preview']['path']}
    use = {'type':'tool_use','id':identity,'name':name,'input':args}
    for inner in [
        {'type':'message_start','message':{'id':message_id}},
        {'type':'content_block_start','index':0,'content_block':{**use,'input':{}}},
        {'type':'content_block_delta','index':0,'delta':{'type':'input_json_delta','partial_json':json.dumps(args)}},
        {'type':'content_block_stop','index':0},
    ]:
        apply({'type':'stream_event','event':inner})
    apply({'type':'assistant','message':{'id':message_id,'content':[use]}})
    # Cover Claude's flattened content, complete serialized MCP envelope and
    # preserved structured content, without inventing a second publication API.
    envelope = {'content':[{'type':'text','text':json.dumps(payload)}],'structuredContent':payload,'isError':False}
    content = envelope['content'] if index % 3 == 0 else ([{'type':'text','text':json.dumps(envelope)}] if index % 3 == 1 else [])
    block = {'type':'tool_result','tool_use_id':identity,'content':content}
    if index % 3 == 2:
        block['structured_content'] = payload
    event = {'type':'user','message':{'content':[block]}}
    apply(event)
    apply(event)
    stages.append(out.text())
final = 'Ecco la preview interattiva e i tre documenti.'
apply({'type':'assistant','message':{'id':'final','content':[{'type':'text','text':final}]}})
apply({'type':'result','result':final,'is_error':False})
out.close()
print(json.dumps({'stages':stages,'content':out.text(),'answerText':out.answer_text(),'htmlPath':html_path,'sourceHtml':html}))
`;
  const python = process.env.YAAM_TEST_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  return JSON.parse(execFileSync(python, ['-c', script, project], { cwd: repository, encoding: 'utf8', timeout: 15000 }));
}

app.whenReady().then(async () => {
  const documents = { pdf: makePdf(), docx: makeDocx(), xlsx: makeWorkbook() };
  for (const [extension, bytes] of Object.entries(documents)) fs.writeFileSync(path.join(project, `claude.${extension}`), bytes);
  const fixture = makeClaudeTranscript();
  assert.equal(fs.readFileSync(fixture.htmlPath, 'utf8'), fixture.sourceHtml);
  assert.equal((fixture.answerText.match(/visualize/g) || []).length, 1);
  assert.equal((fixture.answerText.match(/:codex-file-citation\{/g) || []).length, 3);
  assert.doesNotMatch(fixture.answerText, /YAAM_chat_preview|<canvas|<script|"structuredContent"/);
  const saved = path.join(scratch, 'saved-chat.json');
  fs.writeFileSync(saved, JSON.stringify({ messages: [{ role: 'assistant', content: fixture.content }] }));

  // The renderer page projects the shared Python renderer through this sync channel.
  ipcMain.on('engine:parse-transcript-sync', (event, source) => {
    event.returnValue = typeof source === 'string' && source.startsWith('\u001eYAAM_RENDER:')
      ? renderContentSync(JSON.parse(source.slice('\u001eYAAM_RENDER:'.length))) : { chunks: null };
  });
  const load = createOutputPreviews({ getProjectRoot: () => project });
  files = createOutputFiles({ getProjectRoot: () => project });
  ipcMain.handle('output:preview', (event, source) => {
    assert.equal(event.senderFrame, event.sender.mainFrame);
    previewRequests.push(source);
    return load(source);
  });
  ipcMain.handle('output:preview-file', (event, source) => {
    assert.equal(event.senderFrame, event.sender.mainFrame);
    documentRequests.push(source);
    return files.previewFile(win, source);
  });
  ipcMain.handle('output:cancel-preview-file', () => { files.closePreview(win); return { ok: true }; });
  const labels = require('./flat-translations.cjs').it;
  const html = `<!doctype html><html lang="it" data-theme="light"><head><meta charset="utf-8">
    <base href="${pathToFileURL(renderer + path.sep)}"><link rel="stylesheet" href="styles.css">
    <script>window.t=key=>(${JSON.stringify(labels)})[key]||key;window.errors=[];
    addEventListener('error',event=>{if(event.message)errors.push(event.message)});
    addEventListener('unhandledrejection',event=>errors.push(String(event.reason)));</script>
    <style>body{margin:0;padding:20px;font:14px system-ui}main{max-width:720px;margin:auto}
    .chat-thread{display:block;padding:0}.chat-bubble{max-width:100%;width:100%;box-sizing:border-box}</style>
    </head><body><main><h1>Claude · Anteprime in chat</h1><div id="chat-thread" class="chat-thread">
    <div class="chat-msg chat-msg--assistant"><div id="answer" class="chat-bubble chat-bubble-assistant"></div></div>
    </div></main><script src="../../node_modules/@highlightjs/cdn-assets/highlight.min.js"></script>
    <script src="js/markdown.js"></script><script src="js/llm-output.js"></script>
    <script src="js/output-preview.js"></script><script src="js/document-preview.js"></script>
    <script src="js/output-actions.js"></script></body></html>`;
  const fixturePage = path.join(scratch, 'preview.html');
  fs.writeFileSync(fixturePage, html);
  win = new BrowserWindow({ show: false, width: 820, height: 940, useContentSize: true,
    webPreferences: { preload: path.join(repository, 'src/main/preload.js'), sandbox: true,
      contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
      partition: 'claude-preview-regression-' + process.pid } });
  guardOutputPreviewNavigation(win.webContents);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.session.webRequest.onBeforeRequest(
    { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
    (details, callback) => { network.push(details.url); callback({ cancel: true }); });
  await win.loadFile(fixturePage);

  const stageStates = await page(`(${JSON.stringify(fixture.stages)}).map(source=>{
    const holder=document.createElement('div');holder.innerHTML=YAAMLlmOutput.formatHtml(source,{groupActivity:true});
    const result=holder.cloneNode(true);result.querySelectorAll('.execution-fold').forEach(node=>node.remove());
    return {html:holder.querySelectorAll('.markdown-artifact-preview').length,
      files:holder.querySelectorAll('.markdown-output-file').length,
      hiddenOutput:[...holder.querySelectorAll('.markdown-artifact-preview,.markdown-output-file')].some(node=>node.closest('.execution-fold')),
      open:holder.querySelectorAll('details[open]').length,rawJson:result.textContent.includes('YAAM_chat_preview')};
  })`);
  // Every published file becomes an inline preview; the repeated HTML does not.
  assert.deepEqual(stageStates.map(state => state.html), [1, 2, 3, 4, 4]);
  assert.deepEqual(stageStates.map(state => state.files), [0, 0, 0, 0, 0]);
  for (const state of stageStates) assert.deepEqual([state.hiddenOutput, state.open, state.rawJson], [false, 0, false]);
  process.stdout.write('PASS real Claude streaming/snapshot events: immediate output, duplicate suppression, collapsed tools, no raw result JSON in answer\n');

  async function renderAndCheck(source, phase, count) {
    await page(`document.getElementById('answer').innerHTML=YAAMLlmOutput.formatHtml(${JSON.stringify(source)},{groupActivity:true})`);
    await until(async () => await page(`${figureFor('.html')}?.getAttribute('aria-busy')==='false'`), phase + ' HTML hydration');
    const frame = await htmlFrame();
    assert.ok(frame, phase + ': HTML frame exists');
    const state = await frame.executeJavaScript(`(()=>{const canvas=document.querySelector('canvas');return {
      title:document.querySelector('h2').textContent,count:document.querySelector('#count').textContent,
      pixel:[...canvas.getContext('2d').getImageData(20,20,1,1).data],native:typeof window.YAAM,node:typeof require,
      overflow:document.documentElement.scrollWidth>innerWidth+1};})()`);
    assert.equal(state.title, 'Delfini con Claude');
    assert.equal(state.count, '0');
    assert.deepEqual(state.pixel, [37, 99, 235, 255]);
    assert.equal(state.native, 'undefined'); assert.equal(state.node, 'undefined');
    assert.equal(state.overflow, false);
    await frame.executeJavaScript(`document.querySelector('#add').click()`, true);
    assert.equal(await frame.executeJavaScript(`document.querySelector('#count').textContent`), '1');
    assert.deepEqual(await page(`(()=>{const parent=${figureFor('.html')},frame=parent.querySelector('.markdown-artifact-frame');return {
        opaque:frame.contentDocument===null,sandbox:frame.getAttribute('sandbox'),outside:!parent.closest('.execution-fold'),
        visible:frame.getBoundingClientRect().height>0,foldsOpen:document.querySelectorAll('details[open]').length,
        count:document.querySelectorAll('.markdown-artifact-preview').length};})()`),
    { opaque: true, sandbox: 'allow-scripts allow-forms', outside: true, visible: true, foldsOpen: 0, count });
    assert.deepEqual(await page('errors'), []);
    process.stdout.write(`PASS ${phase}: visible interactive canvas/HTML outside collapsed activity, shared loader and opaque sandbox\n`);
  }
  await renderAndCheck(fixture.stages[0], 'during Claude response', 1);
  await renderAndCheck(fixture.content, 'completed Claude response', 4);

  for (const extension of Object.keys(documents)) {
    const figure = figureFor(`/claude.${extension}`);
    await until(async () => await page(`(()=>{const figure=${figure};figure?.scrollIntoView({block:'center'});
      return figure?.getAttribute('aria-busy')==='false'&&Boolean(figure.querySelector('.markdown-artifact-frame'));})()`), extension + ' inline preview');
    assert.deepEqual(await page(`(()=>{const figure=${figure},frame=figure.querySelector('.markdown-artifact-frame');return {
      outside:!figure.closest('.execution-fold'),opaque:frame.contentDocument===null,sandbox:frame.getAttribute('sandbox'),
      visible:frame.getBoundingClientRect().height>0,fallback:Boolean(figure.querySelector('.markdown-output-file'))};})()`),
    { outside: true, opaque: true, sandbox: 'allow-scripts allow-forms', visible: true, fallback: false });
    const frame = await previewFrame(`/claude.${extension}`);
    if (extension === 'pdf') {
      await until(async () => await frame.executeJavaScript(`document.getElementById('pdf-page')?.naturalWidth>0`), 'PDF page image');
      assert.match(await frame.executeJavaScript(`document.getElementById('pdf-text').textContent`), /Claude PDF preview/);
    } else if (extension === 'docx') assert.match(await frame.executeJavaScript('document.body.textContent'), /Claude Word preview/);
    else assert.match(await frame.executeJavaScript('document.body.textContent'), /Claude Excel preview[\s\S]*Delfini[\s\S]*42/);
    assert.equal(await frame.executeJavaScript('typeof window.YAAM'), 'undefined');
    process.stdout.write(`PASS Claude ${extension}: inline preview outside collapsed activity, opaque sandbox and document content\n`);
  }
  const restored = JSON.parse(fs.readFileSync(saved, 'utf8')).messages[0].content;
  await win.loadFile(fixturePage);
  await renderAndCheck(restored, 'saved chat after reload', 4);
  assert.equal(await page(`document.querySelectorAll('.markdown-output-file').length`), 0);
  await (await htmlFrame()).executeJavaScript('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  await page('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  fs.writeFileSync(path.join(screenshotRoot, 'YAAM-claude-preview.png'), (await win.webContents.capturePage()).toPNG());
  win.setContentSize(360, 800);
  await until(async () => await (await htmlFrame()).executeJavaScript('innerWidth<320'), 'narrow HTML preview');
  assert.equal(await page(`document.documentElement.scrollWidth>innerWidth+1`), false);
  assert.equal(await (await htmlFrame()).executeJavaScript('document.documentElement.scrollWidth>innerWidth+1'), false);
  assert.deepEqual(network, []);
  assert.deepEqual(await page('errors'), []);
  assert.deepEqual([...new Set(previewRequests.map(item => path.basename(item)))].sort(),
    [path.basename(fixture.htmlPath), 'claude.docx', 'claude.pdf', 'claude.xlsx'].sort());
  assert.deepEqual(documentRequests, []);
  assert.equal(fs.readFileSync(fixture.htmlPath, 'utf8'), fixture.sourceHtml);
  for (const [extension, bytes] of Object.entries(documents)) assert.deepEqual(fs.readFileSync(path.join(project, `claude.${extension}`)), Buffer.from(bytes));
  process.stdout.write(`PASS saved transcript, narrow chat, unchanged files and zero network (native OS: ${process.platform})\nSCREENSHOT ${path.join(screenshotRoot, 'YAAM-claude-preview.png')}\n`);
  cleanup(); app.exit(0);
}).catch(async error => {
  process.stderr.write(String(error.stack || error) + '\n');
  try { cleanup(); } catch (cleanupError) { process.stderr.write(String(cleanupError) + '\n'); }
  app.exit(1);
});
