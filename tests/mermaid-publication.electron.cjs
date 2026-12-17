/* Real Mermaid publications end to end: the Python preview helpers publish a
 * .mmd file and a CDN-backed Mermaid page, the shared stream parser turns the
 * Claude, Codex and Grok tool results into markers, and the real preload,
 * Python renderer and preview frames draw the diagrams offline. Synthetic
 * project only; no CLI inference, live chat, network or user data.
 * Run: node_modules/.bin/electron tests/mermaid-publication.electron.cjs */
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createOutputPreviews, guardOutputPreviewNavigation } = require('../src/main/output-preview');
const { createOutputFiles } = require('../src/main/output-files');
const { renderContentSync } = require('../src/main/content-renderer');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-mermaid-publication-'));
const project = path.join(scratch, 'project');
const repository = path.resolve(__dirname, '..');
const renderer = path.join(repository, 'src/renderer');
const screenshotRoot = process.env.YAAM_TEST_SCREENSHOTS || (process.platform === 'darwin' ? '/private/tmp' : os.tmpdir());
fs.mkdirSync(project);
app.setPath('userData', path.join(scratch, 'user-data'));
app.setPath('sessionData', path.join(scratch, 'session-data'));
app.commandLine.appendSwitch('disable-background-networking');
app.on('window-all-closed', () => {});
const network = [], previewRequests = [], copied = [];
let win;
const page = code => win.webContents.executeJavaScript(code, true);
const previewFrame = () => win.webContents.mainFrame.frames.find(frame => frame.name.startsWith('YAAM-output-preview-'));
const pause = () => new Promise(resolve => setTimeout(resolve, 20));
async function until(check, label) {
  const deadline = Date.now() + 20000;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error('Timed out: ' + label);
    await pause();
  }
}
function cleanup() {
  if (win && !win.isDestroyed()) win.destroy();
  for (const name of ['output:preview', 'output:preview-file', 'output:cancel-preview-file', 'output:copy-code']) ipcMain.removeHandler(name);
  fs.rmSync(scratch, { recursive: true, force: true });
}

const diagram = 'flowchart TD\n    S(["Inizio"]) --> Q{"Piove?"}\n    Q -->|"Sì"| A["Prendi l\'ombrello"]\n    Q -->|"No"| B["Esci a piedi"]\n    A --> F(["Fine"])\n    B --> F';
const cdnPage = '<!doctype html><html lang="it"><head><meta charset="utf-8"><title>Flusso via CDN</title>'
  + '<script src="https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js"></script></head>'
  + '<body><h2>Flusso via CDN</h2><pre class="mermaid">sequenceDiagram\n  Volpe->>Gatto: Andiamo al lago?\n  Gatto-->>Volpe: Solo se non piove!</pre>'
  + '<script>mermaid.initialize({startOnLoad:true,securityLevel:"strict"});</script></body></html>';

function publishThroughProviders() {
  // Run the real publication helpers and the real stream adapters of Claude,
  // Codex and Grok, exactly as the engine does for a chat turn.
  const script = String.raw`
import json, sys
from pathlib import Path
from engine.chat_preview_mcp import publish_file, publish_html
from engine.stream import Transcript, apply_claude_event, apply_codex_event, apply_grok_event
root = Path(sys.argv[1]).resolve()
diagram = sys.argv[2]
page = sys.argv[3]
(root / 'flusso-casuale.mmd').write_text(diagram, encoding='utf-8')
publications = [
    ('show_file', {'path': str(root / 'flusso-casuale.mmd'), 'title': 'Flusso casuale'}, publish_file(root, 'flusso-casuale.mmd', 'Flusso casuale')),
    ('show_html', {'html': page, 'title': 'Flusso via CDN'}, publish_html(root, page, 'Flusso via CDN')),
]
results = {}
for provider in ('claude', 'codex', 'grok'):
    out, state, cwd = Transcript(), {}, str(root)
    for index, (tool, arguments, payload) in enumerate(publications):
        identity = f'{provider}-{index}'
        wrapped = {'content': [{'type': 'text', 'text': json.dumps(payload)}], 'structuredContent': payload, 'isError': False}
        if provider == 'claude':
            apply_claude_event(out, {'type': 'assistant', 'message': {'id': identity, 'content': [
                {'type': 'tool_use', 'id': identity, 'name': 'mcp__YAAM_chat__' + tool, 'input': arguments}]}}, state, cwd=cwd)
            event = {'type': 'user', 'message': {'content': [
                {'type': 'tool_result', 'tool_use_id': identity, 'content': wrapped['content'], 'is_error': False}]}}
            apply_claude_event(out, event, state, cwd=cwd)
            apply_claude_event(out, event, state, cwd=cwd)
        elif provider == 'codex':
            event = {'type': 'item.completed', 'item': {'id': identity, 'type': 'mcp_tool_call', 'server': 'YAAM_chat',
                     'tool': tool, 'arguments': arguments, 'result': wrapped}}
            apply_codex_event(out, event, state, cwd=cwd)
            apply_codex_event(out, event, state, cwd=cwd)
        else:
            apply_grok_event(out, {'type': 'tool_call', 'toolCallId': identity, 'toolName': 'use_tool',
                'rawInput': {'tool_name': 'YAAM_chat__' + tool, 'tool_input': arguments}}, state=state, cwd=cwd)
            update = {'type': 'tool_call_update', 'toolCallId': identity, 'toolName': 'use_tool', 'status': 'completed', 'rawOutput': wrapped}
            apply_grok_event(out, update, state=state, cwd=cwd)
            apply_grok_event(out, update, state=state, cwd=cwd)
    final = 'Ecco il flusso casuale, disegnato da YAAM.'
    if provider == 'claude':
        apply_claude_event(out, {'type': 'assistant', 'message': {'id': 'final', 'content': [{'type': 'text', 'text': final}]}}, state, cwd=cwd)
        apply_claude_event(out, {'type': 'result', 'result': final, 'is_error': False}, state, cwd=cwd)
    elif provider == 'codex':
        apply_codex_event(out, {'type': 'item.completed', 'item': {'id': 'final', 'type': 'agent_message', 'text': final}}, state, cwd=cwd)
    else:
        apply_grok_event(out, {'type': 'text', 'data': final}, state=state, cwd=cwd)
    out.close()
    results[provider] = {'content': out.text(), 'answerText': out.answer_text()}
print(json.dumps({'results': results, 'mmdPath': publications[0][2]['YAAM_chat_preview']['path'],
    'htmlPath': publications[1][2]['YAAM_chat_preview']['path'],
    'notes': [payload['rendering'] for _tool, _arguments, payload in publications]}))
`;
  const venv = path.join(repository, 'engine/.venv/bin/python');
  const python = process.env.YAAM_TEST_PYTHON || (fs.existsSync(venv) ? venv : (process.platform === 'win32' ? 'python' : 'python3'));
  return JSON.parse(execFileSync(python, ['-c', script, project, diagram, cdnPage], { cwd: repository, encoding: 'utf8', timeout: 30000 }));
}

app.whenReady().then(async () => {
  const fixture = publishThroughProviders();
  assert.equal(fs.readFileSync(fixture.mmdPath, 'utf8'), diagram);
  assert.equal(fs.readFileSync(fixture.htmlPath, 'utf8'), cdnPage);
  assert.match(fixture.notes[0], /as a rendered diagram/);
  assert.match(fixture.notes[1], /isolated, offline frame/);
  const citation = `:codex-file-citation{path=${JSON.stringify(fixture.mmdPath)} purpose="output"}`;
  for (const [provider, result] of Object.entries(fixture.results)) {
    assert.equal(result.answerText.split(citation).length - 1, 1, provider + ' cites the .mmd file once');
    assert.equal((result.answerText.match(/\ue200visualize\ue202\{/g) || []).length, 1, provider + ' visualizes the HTML once');
    assert.match(result.answerText, /Ecco il flusso casuale/);
    assert.doesNotMatch(result.answerText, /YAAM_chat_preview|rendering|<script|flowchart TD/);
    assert.match(result.content, /as a rendered diagram/);
  }
  process.stdout.write('PASS Claude, Codex and Grok publications of a .mmd file and a CDN Mermaid page reach the answer as markers, with the rendering note kept in the tool log\n');

  ipcMain.on('engine:parse-transcript-sync', (event, source) => {
    event.returnValue = typeof source === 'string' && source.startsWith('YAAM_RENDER:')
      ? renderContentSync(JSON.parse(source.slice('YAAM_RENDER:'.length))) : { chunks: null };
  });
  const load = createOutputPreviews({ getProjectRoot: () => project });
  const files = createOutputFiles({ getProjectRoot: () => project });
  ipcMain.handle('output:preview-file', (_event, source) => files.previewFile(win, source));
  ipcMain.handle('output:cancel-preview-file', () => files.closePreview(win));
  ipcMain.handle('output:preview', (event, source) => {
    assert.equal(event.senderFrame, event.sender.mainFrame);
    previewRequests.push(source);
    return load(source);
  });
  ipcMain.handle('output:copy-code', (_event, source) => { copied.push(source); return { ok: true }; });
  const labels = require('./flat-translations.cjs').it;
  const html = `<!doctype html><html lang="it" data-theme="light"><head><meta charset="utf-8">
    <base href="${pathToFileURL(renderer + path.sep)}"><link rel="stylesheet" href="styles.css">
    <script>window.t=key=>(${JSON.stringify(labels)})[key]||key;window.errors=[];
    addEventListener('error',event=>{if(event.message)errors.push(event.message)});
    addEventListener('unhandledrejection',event=>errors.push(String(event.reason)));</script>
    <style>body{margin:0;padding:20px;font:14px system-ui}main{max-width:720px;margin:auto}
    .chat-thread{display:block;padding:0}.chat-bubble{max-width:100%;width:100%;box-sizing:border-box}</style>
    </head><body><main><h1>Mermaid · Pubblicazioni in chat</h1><div id="chat-thread" class="chat-thread">
    <div class="chat-msg chat-msg--assistant"><div id="answer" class="chat-bubble chat-bubble-assistant"></div></div>
    </div></main><script src="../../node_modules/@highlightjs/cdn-assets/highlight.min.js"></script>
    <script src="js/markdown.js"></script><script src="js/llm-output.js"></script>
    <script src="js/output-preview.js"></script><script src="js/mermaid-preview.js"></script>
    <script src="js/document-preview.js"></script><script src="js/output-actions.js"></script></body></html>`;
  const fixturePage = path.join(scratch, 'preview.html');
  fs.writeFileSync(fixturePage, html);
  win = new BrowserWindow({ show: false, width: 820, height: 1200, useContentSize: true,
    webPreferences: { preload: path.join(repository, 'src/main/preload.js'), sandbox: true,
      contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
      partition: 'mermaid-publication-' + process.pid } });
  guardOutputPreviewNavigation(win.webContents);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.session.webRequest.onBeforeRequest(
    { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
    (details, callback) => { network.push(details.url); callback({ cancel: true }); });
  await win.loadFile(fixturePage);

  for (const [provider, result] of Object.entries(fixture.results)) {
    await page(`document.getElementById('answer').innerHTML=YAAMLlmOutput.formatHtml(${JSON.stringify(result.content)},{groupActivity:true})`);
    await until(async () => await page(`[...document.querySelectorAll('.markdown-artifact-preview')].length===2&&[...document.querySelectorAll('.markdown-artifact-preview')].every(f=>f.getAttribute('aria-busy')==='false')`), provider + ' previews hydrate');
    await until(async () => await page(`Boolean(document.querySelector('.markdown-artifact-preview img.markdown-mermaid-image')?.complete&&document.querySelector('.markdown-artifact-preview img.markdown-mermaid-image')?.naturalWidth)`), provider + ' .mmd diagram');
    const state = await page(`(()=>{const figures=[...document.querySelectorAll('.markdown-artifact-preview')];
      const file=figures.find(f=>f.dataset.previewPath.endsWith('.mmd'));const image=file.querySelector('img.markdown-mermaid-image');
      const block=file.querySelector('.markdown-code-block');block.querySelector('.markdown-code-copy').click();
      const labels=[...new DOMParser().parseFromString(decodeURIComponent(image.src.slice(image.src.indexOf(',')+1)),'image/svg+xml').querySelectorAll('text')].map(n=>n.textContent).join(' ');
      const answer=document.getElementById('answer');const visible=answer.cloneNode(true);visible.querySelectorAll('.execution-fold, details').forEach(n=>n.remove());
      return {size:[image.naturalWidth,image.naturalHeight],source:block.querySelector('code').textContent,labels,
        captions:[...file.querySelectorAll('figcaption')].map(n=>{
          const caption=n.cloneNode(true);caption.querySelector('.chat-file-preview-open')?.remove();return caption.textContent;
        }),outside:figures.every(f=>!f.closest('.execution-fold')),
        active:file.querySelectorAll('svg,iframe,script').length,errors:document.querySelectorAll('.markdown-preview-status.is-error').length,
        noteInLog:answer.textContent.includes('as a rendered diagram'),noteVisible:visible.textContent.includes('as a rendered diagram'),
        overflow:document.body.scrollWidth>innerWidth+1};})()`);
    assert.equal(state.source, diagram, provider + ' exact source');
    assert.ok(state.size.every(size => size > 100), provider + ' ' + JSON.stringify(state.size));
    assert.match(state.labels, /ombrello/); assert.match(state.labels.replace(/\s/g, ''), /Piove\?/);
    assert.deepEqual(state.captions, ['flusso-casuale.mmd']); // File citations name the file; the tool title stays in the tool log.
    assert.equal(state.outside, true); assert.equal(state.active, 0); assert.equal(state.errors, 0); assert.equal(state.overflow, false);
    assert.equal(state.noteInLog, true, provider + ' keeps the rendering note in the collapsed tool log');
    assert.equal(state.noteVisible, false, provider + ' never shows the rendering note as answer text');
    await until(() => copied.at(-1) === diagram, provider + ' copy');
    const frame = previewFrame();
    assert.ok(frame, provider + ' HTML frame');
    await until(async () => await frame.executeJavaScript(`document.querySelectorAll('svg').length>0&&document.querySelector('svg').getBoundingClientRect().width>100`), provider + ' CDN Mermaid page renders');
    const drawn = await frame.executeJavaScript(`(()=>{const svg=document.querySelector('svg');return {text:svg.textContent,width:svg.getBoundingClientRect().width,global:typeof window.mermaid,native:typeof window.YAAM,node:typeof require,cdn:[...document.scripts].some(s=>/jsdelivr|unpkg|cdnjs|esm\\.sh/.test(s.src))}})()`);
    assert.match(drawn.text, /Andiamo al lago\?/); assert.ok(drawn.width > 100);
    assert.equal(drawn.global, 'object'); assert.equal(drawn.native, 'undefined'); assert.equal(drawn.node, 'undefined'); assert.equal(drawn.cdn, false);
    assert.deepEqual(network, []);
    assert.deepEqual(await page('errors'), []);
    if (provider === 'claude') {
      await page(`document.querySelector('.markdown-artifact-preview[data-preview-path$=".mmd"] .chat-file-preview-open').click()`);
      await until(() => page(`document.querySelector('#document-preview[open] .markdown-mermaid-image')?.naturalWidth > 0`), 'expanded diagram');
      const themes = await page(`(() => {
        function inspect(root) {
          const block = root.querySelector('.markdown-code-block[data-code-language="mermaid"]');
          if (!block) return null;
          const code = block.querySelector('pre code');
          return {
            label: block.querySelector('.markdown-code-language').textContent,
            markup: code.innerHTML, source: code.textContent, whitespace: getComputedStyle(code).whiteSpace,
            colors: ['.hljs-keyword', '.hljs-symbol', '.hljs-string'].map(s => getComputedStyle(code.querySelector(s)).color)
          };
        }
        const chat = document.querySelector('.markdown-artifact-preview[data-preview-path$=".mmd"]');
        const modal = document.querySelector('#document-preview');
        return ['dark', 'light'].map(theme => {
          document.documentElement.dataset.theme = theme;
          return [inspect(chat), inspect(modal)];
        });
      })()`);
      for (const [chat, modal] of themes) {
        assert.ok(modal, 'expanded Mermaid source has a code block');
        assert.deepEqual(modal, chat, 'expanded markup and syntax colors match chat');
        assert.equal(modal.source, diagram);
        assert.equal(modal.label, 'Mermaid');
        assert.equal(modal.whitespace, 'pre');
        assert.equal(new Set(modal.colors).size, 3);
      }
      const before = copied.length;
      await page(`document.querySelector('#document-preview .markdown-code-copy').click()`);
      await until(() => copied.length === before + 1, 'expanded Copy code');
      assert.equal(copied.at(-1), diagram);
      await page('YAAMDocumentPreview.close()');
      await page('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
      fs.writeFileSync(path.join(screenshotRoot, 'YAAM-mermaid-publication.png'), (await win.webContents.capturePage()).toPNG());
    }
    process.stdout.write(`PASS ${provider}: .mmd file drawn above its exact copyable source and CDN Mermaid page drawn offline in the isolated frame\n`);
  }
  assert.deepEqual([...new Set(previewRequests)].sort(), [fixture.htmlPath, fixture.mmdPath].sort());
  assert.equal(fs.readFileSync(fixture.mmdPath, 'utf8'), diagram);
  process.stdout.write(`PASS zero network, unchanged files, both previews requested through the real IPC (native OS: ${process.platform})\nSCREENSHOT ${path.join(screenshotRoot, 'YAAM-mermaid-publication.png')}\n`);
  cleanup(); app.exit(0);
}).catch(async error => {
  process.stderr.write(String(error.stack || error) + '\n');
  try { cleanup(); } catch (cleanupError) { process.stderr.write(String(cleanupError) + '\n'); }
  app.exit(1);
});
