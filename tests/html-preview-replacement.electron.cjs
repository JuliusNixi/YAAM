/* A page corrected with show_html (same title) replaces its preview in the real Electron chat renderer.
 * Replays Grok use_tool publications through the shared Python transcript; also repairs a saved
 * transcript whose preview markers an older history repair had duplicated.
 * Synthetic project only; no CLI inference, live chat or network.
 * Run: node_modules/.bin/electron tests/html-preview-replacement.electron.cjs
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createOutputPreviews, guardOutputPreviewNavigation } = require('../src/main/output-preview');
const { renderContentSync } = require('../src/main/content-renderer');
const { repairLegacyChatFiles } = require('../src/main/chat-history-repair');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-html-replacement-'));
const project = path.join(scratch, 'project');
const repository = path.resolve(__dirname, '..');
const renderer = path.join(repository, 'src/renderer');
const screenshotRoot = process.env.YAAM_TEST_SCREENSHOTS || '';
fs.mkdirSync(project);
app.setPath('userData', path.join(scratch, 'user-data'));
app.setPath('sessionData', path.join(scratch, 'session-data'));
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
app.on('window-all-closed', () => {});
const network = [];
let win;
const page = code => win.webContents.executeJavaScript(code, true);
const pause = () => new Promise(resolve => setTimeout(resolve, 20));
async function until(check, label) {
  const deadline = Date.now() + 15000;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error('Timed out: ' + label);
    await pause();
  }
}
function cleanup() {
  if (win && !win.isDestroyed()) win.destroy();
  ipcMain.removeHandler('output:preview');
  fs.rmSync(scratch, { recursive: true, force: true });
}

function makeGrokTranscript() {
  // The real publication helper and Grok event parser: a draft quiz, then the
  // corrected quiz with the same title, as in the reported chat.
  const script = String.raw`
import json, sys
from pathlib import Path
from engine.chat_preview_mcp import publish_html
from engine.stream import Transcript, apply_grok_event
root = Path(sys.argv[1]).resolve()
def quiz(label):
    return ('<!doctype html><html lang="it"><head><meta charset="utf-8"><title>Quiz lampo</title></head><body>'
            '<h2 id="version">' + label + '</h2><button id="submit">Consegna il quiz</button><output id="score">0</output>'
            '<script>document.querySelector("#submit").onclick=()=>document.querySelector("#score").textContent="7/7";</script>'
            '</body></html>')
out, state, stages, paths = Transcript(), {}, [], []
out.answer('Preparo un quiz di sette domande, poi lo apro qui.\n\n')
for index, label in enumerate(('Bozza del quiz', 'Quiz corretto')):
    identity = 'call-' + str(index)
    arguments = {'tool_name': 'YAAM_html_chat_render_sys__show_html', 'tool_input': {'title': 'Quiz lampo', 'html': quiz(label)}}
    apply_grok_event(out, {'type': 'tool_call', 'toolCallId': identity, 'toolName': 'use_tool', 'rawInput': arguments},
                     cwd=str(root), state=state)
    payload = publish_html(root, quiz(label), 'Quiz lampo')
    paths.append(payload['YAAM_chat_preview']['path'])
    apply_grok_event(out, {'type': 'tool_call_update', 'toolCallId': identity, 'toolName': 'use_tool',
                           'status': 'completed', 'rawOutput': payload}, cwd=str(root), state=state)
    stages.append(out.text())
out.answer('Rispondi a tutte, poi premi Consegna il quiz.')
out.close()
print(json.dumps({'stages': stages, 'content': out.text(), 'answerText': out.answer_text(), 'paths': paths}))
`;
  const python = process.env.YAAM_TEST_PYTHON || path.join(repository, 'engine/.venv/bin/python');
  return JSON.parse(execFileSync(python, ['-c', script, project], { cwd: repository, encoding: 'utf8', timeout: 15000 }));
}

app.whenReady().then(async () => {
  const fixture = makeGrokTranscript();
  const [draft, corrected] = fixture.paths;
  // The saved transcript keeps both publications; the corrected one names the draft.
  const markers = [...fixture.answerText.matchAll(/\ue200visualize\ue202([^\ue201]*)\ue201/g)].map(match => JSON.parse(match[1]));
  assert.deepEqual(markers, [{ path: draft }, { path: corrected, replaces: draft }]);

  ipcMain.on('engine:parse-transcript-sync', (event, source) => {
    event.returnValue = typeof source === 'string' && source.startsWith('\u001eYAAM_RENDER:')
      ? renderContentSync(JSON.parse(source.slice('\u001eYAAM_RENDER:'.length))) : { chunks: null };
  });
  const load = createOutputPreviews({ getProjectRoot: () => project });
  ipcMain.handle('output:preview', (event, source) => load(source));
  const labels = require('./flat-translations.cjs').it;
  const html = `<!doctype html><html lang="it" data-theme="light"><head><meta charset="utf-8">
    <base href="${pathToFileURL(renderer + path.sep)}"><link rel="stylesheet" href="styles.css">
    <script>window.t=key=>(${JSON.stringify(labels)})[key]||key;window.errors=[];
    addEventListener('error',event=>{if(event.message)errors.push(event.message)});
    addEventListener('unhandledrejection',event=>errors.push(String(event.reason)));</script>
    <style>body{margin:0;padding:20px;font:14px system-ui}main{max-width:720px;margin:auto}
    .chat-thread{display:block;padding:0}.chat-bubble{max-width:100%;width:100%;box-sizing:border-box}</style>
    </head><body><main><h1>Quiz lampo · una sola preview</h1><div id="chat-thread" class="chat-thread">
    <div class="chat-msg chat-msg--assistant"><div id="answer" class="chat-bubble chat-bubble-assistant"></div></div>
    </div></main><script src="../../node_modules/@highlightjs/cdn-assets/highlight.min.js"></script>
    <script src="js/markdown.js"></script><script src="js/llm-output.js"></script>
    <script src="js/output-preview.js"></script></body></html>`;
  const fixturePage = path.join(scratch, 'preview.html');
  fs.writeFileSync(fixturePage, html);
  win = new BrowserWindow({ show: false, width: 820, height: 760, useContentSize: true,
    webPreferences: { preload: path.join(repository, 'src/main/preload.js'), sandbox: true,
      contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
      partition: 'html-preview-replacement-' + process.pid } });
  guardOutputPreviewNavigation(win.webContents);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.session.webRequest.onBeforeRequest(
    { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
    (details, callback) => { network.push(details.url); callback({ cancel: true }); });
  await win.loadFile(fixturePage);

  async function show(source, phase, expected, version) {
    await page(`document.getElementById('answer').innerHTML=YAAMLlmOutput.formatHtml(${JSON.stringify(source)},{groupActivity:true})`);
    const figures = await page(`[...document.querySelectorAll('.markdown-artifact-preview')].map(figure=>figure.dataset.previewPath)`);
    assert.deepEqual(figures, [expected], phase + ': exactly one preview, the latest version');
    await until(async () => await page(`document.querySelector('.markdown-artifact-preview')?.getAttribute('aria-busy')==='false'`), phase + ' hydration');
    const name = await page(`document.querySelector('.markdown-artifact-frame')?.name||''`);
    const frame = win.webContents.mainFrame.frames.find(item => item.name === name);
    assert.ok(frame, phase + ': the page is rendered');
    await until(async () => await frame.executeJavaScript(`Boolean(document.querySelector('#version'))`), phase + ' page content');
    assert.equal(await frame.executeJavaScript(`document.querySelector('#version').textContent`), version);
    await frame.executeJavaScript(`document.querySelector('#submit').click()`, true);
    assert.equal(await frame.executeJavaScript(`document.querySelector('#score').textContent`), '7/7');
    assert.deepEqual(await page('errors'), []);
    process.stdout.write(`PASS ${phase}: one interactive preview (${version})\n`);
  }
  await show(fixture.stages[0], 'draft shown while Grok works', draft, 'Bozza del quiz');
  await show(fixture.stages[1], 'corrected page replaces the draft', corrected, 'Quiz corretto');
  await show(fixture.content, 'completed answer', corrected, 'Quiz corretto');
  if (screenshotRoot) {
    // A hidden window keeps its last composited frame until asked to repaint.
    win.webContents.invalidate();
    await new Promise(resolve => setTimeout(resolve, 600));
    fs.mkdirSync(screenshotRoot, { recursive: true });
    fs.writeFileSync(path.join(screenshotRoot, 'html-preview-replacement.png'), (await win.webContents.capturePage()).toPNG());
  }

  // A saved answer from before this fix: an older repair added a JavaScript
  // JSON copy of each engine marker. Repairing it leaves one marker per page.
  const copy = `\ue200visualize\ue202${JSON.stringify({ path: draft })}\ue201`;
  const engine = `\ue200visualize\ue202{"path": ${JSON.stringify(draft)}}\ue201`;
  const result = `<<<YAAM_TOOL:Result · show_html>>>\n${JSON.stringify({ YAAM_chat_preview: { version: 1, path: draft, kind: 'html', title: 'Quiz lampo' } })}\n<<<END_YAAM_TOOL>>>`;
  const [saved] = repairLegacyChatFiles([{ role: 'assistant', content: `${result}\n\n${copy}\n\n\n\n${engine}\n\nFatto.`,
    answerText: `${engine}\n\n${copy}\n\nFatto.` }]);
  for (const text of [saved.content, saved.answerText]) assert.equal(text.split('\ue200visualize').length - 1, 1);
  await page(`document.getElementById('answer').innerHTML=YAAMLlmOutput.formatHtml(${JSON.stringify(saved.content)},{groupActivity:true})`);
  assert.equal(await page(`document.querySelectorAll('.markdown-artifact-preview').length`), 1);
  await until(async () => await page(`document.querySelector('.markdown-artifact-preview')?.getAttribute('aria-busy')==='false'`), 'saved preview hydration');
  process.stdout.write('PASS saved transcript: the duplicated preview marker is repaired to one\n');
  assert.deepEqual(network, []);
  cleanup();
  app.exit(0);
}).catch(error => {
  console.error(error);
  cleanup();
  app.exit(1);
});
