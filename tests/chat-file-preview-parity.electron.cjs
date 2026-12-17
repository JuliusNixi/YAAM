/* Real YAAM renderer, IPC and file access in a private project and profile.
 * The provider input is a native MCP result fixture, with no account access.
 * Run with: electron tests/chat-file-preview-parity.electron.cjs [provider]
 */
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const electron = require('electron');
const {archives, contents} = require('./fixtures/archive-samples.cjs');

const providers = ['claude', 'openai', 'antigravity'];
const provider = process.argv[2];
if (!provider) {
  let failed = false;
  for (const name of providers) {
    const start = Date.now();
    const result = spawnSync(process.execPath, [__filename, name], {
      stdio: 'inherit', timeout: 120000,
    });
    if (result.error || result.status !== 0) {
      failed = true;
      console.error(`FAIL ${name} after ${Date.now() - start}ms:`, result.error || result.signal || result.status);
    }
  }
  // app.exit() is asynchronous before Electron is ready. Set the result
  // once so a later provider cannot turn a timeout into a successful run.
  electron.app.exit(failed ? 1 : 0);
} else {
  assert.ok(providers.includes(provider), provider);
  run().catch(error => { console.error(error); electron.app.exit(1); });
}

const publication = String.raw`
import json, sys
from pathlib import Path
from engine.antigravity import apply_antigravity_event
from engine.chat_isolation import chat_isolation
from engine.chat_preview_mcp import publish_file
from engine.chat_scope import build_chat_scope
from engine.stream import Transcript, apply_claude_event, apply_codex_event

provider, project, conversation, selected = sys.argv[1:]
root = Path(project)
attachments = json.loads(selected)
scope = build_chat_scope({"conversationId": conversation, "sourceText": "Show attachments",
                          "attachments": attachments}, root)
server = "YAAM_file_preview_chat_sys"
tool = "show_file"
out = Transcript()
state = {"session_id": "preview-fixture"}
with chat_isolation(scope):
    for index, record in enumerate(attachments):
        name = record["path"]
        identity = str(index)
        payload = publish_file(root, name)
        result = {"content": [{"type": "text", "text": json.dumps(payload)}],
                  "structuredContent": payload, "isError": False}
        if provider == "claude":
            use = {"type": "tool_use", "id": identity, "name": f"mcp__{server}__{tool}", "input": {"path": name}}
            apply_claude_event(out, {"type": "assistant", "message": {"id": identity, "content": [use]}}, state, cwd=project)
            reply = {"type": "tool_result", "tool_use_id": identity, "content": result["content"]}
            apply_claude_event(out, {"type": "user", "message": {"content": [reply]}}, state, cwd=project)
        elif provider == "openai":
            item = {"id": identity, "type": "mcp_tool_call", "server": server, "tool": tool, "result": result}
            apply_codex_event(out, {"type": "item.completed", "item": item}, state, cwd=project)
        else:
            event = {"event": "step_update", "step_update": {"conversation_id": "preview-fixture", "step_index": index,
                "step_type": "tool", "state": "DONE", "tool_info": {"name": "call_mcp_tool", "output": result,
                "parameters": {"ServerName": server, "ToolName": tool, "Arguments": {"path": name}}}}}
            apply_antigravity_event(out, event, state, cwd=root)
out.close()
print(json.dumps({"stdout": out.text(), "output": out.answer_text()}))
`;

async function run() {
  const { launch } = require('./code-editor-app.cjs');
  const { chatFile } = require('../src/shared/project-layout');
  const chatId = 'chat-preview-parity';
  const unrelatedId = 'chat-unrelated-save';
  const savedPdf = path.resolve(__dirname, '../Tests Files YAAM/PDF.pdf');
  let files, savedImage, received, finish, releaseUnrelatedSave;
  const harness = launch({ connectors: { [provider]: 'connected' }, beforeMain({ scratch, project }) {
    const downloads = path.join(scratch, 'Downloads');
    fs.mkdirSync(downloads);
    electron.app.setPath('downloads', downloads);
    fs.writeFileSync(path.join(scratch, 'unselected.txt'), 'Unselected fixture');
    savedImage = path.join(scratch, 'Saved screen capture.png');
    const chat = chatFile(path.join(project, 'YAAM-data', 'chats'), chatId);
    fs.mkdirSync(path.dirname(chat), { recursive: true });
    fs.writeFileSync(chat, JSON.stringify({ id: chatId, title: 'Preview parity', provider, model: 'fixture',
      createdAt: '2026-09-01T00:00:00Z', messages: [{role: 'user', content: 'Earlier message',
        attachments: [savedImage, savedPdf].map(file => ({path:file, name:path.basename(file)}))},
      ...Array.from({length: 30}, (_, index) => ({role: 'user', content: `Message ${index}`}))] }));
    const storageWorker = require('../src/main/chat-storage-worker');
    const request = storageWorker.request;
    storageWorker.request = (method, params) => {
      if (method === 'composer' && params.id === unrelatedId) {
        return new Promise(resolve => { releaseUnrelatedSave = resolve; });
      }
      return request(method, params);
    };
    const connectors = require('../src/shared/connectors');
    connectors.listProviderModels = async () => ({ ok: true, defaultModel: 'fixture', efforts: [],
      models: [{ id: 'fixture', label: 'Fixture', efforts: [] }] });
    connectors.listProviderUsage = async () => ({ ok: true });
    require('../src/main/chat-run').runChat = payload => {
      received = payload;
      return new Promise(resolve => { finish = resolve; });
    };
  } });
  const png = await require('sharp')({ create: {
    width: 800, height: 400, channels: 3, background: 'teal',
  } }).png().toBuffer();
  const JSZip = require(require.resolve('jszip', {paths:[require.resolve('mammoth')]}));
  const archive = new JSZip();
  archive.file('Folder/document.txt', 'ZIP preview');
  const fixtures = {
    'New screen capture.png': png,
    'Lettering.ttf': fs.readFileSync(path.resolve(__dirname, '../node_modules/pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf')),
    'Symbols.otf': fs.readFileSync(path.resolve(__dirname, '../node_modules/katex/src/fonts/lib/Extra.otf')),
    'sample.txt': 'Shared text preview',
    'Oscillatore.TEX': String.raw`\documentclass{article}
\title{Oscillatore armonico}
\begin{document}\maketitle
Posizione $x(t) = A \cos(\omega t)$.
\[ E = \frac{m v^2}{2} \]
\end{document}`,
    'sample.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="24"><rect width="48" height="24" fill="teal"/></svg>',
    'sample.html': '<!doctype html><button onclick="this.textContent=\'Updated\'">Interactive preview</button>',
    'sample.zip': await archive.generateAsync({type:'nodebuffer'}),
    'sample.rar': archives.rar,
    'sample.7z': archives['7z'],
    'sample.tar': archives.tar,
    'report.txt.gz': archives.gz,
    'sample.bin': Buffer.from([0, 1, 2]),
    'PDF.pdf': fs.readFileSync(savedPdf),
    'PPTX.pptx': fs.readFileSync(path.resolve(__dirname, '../Tests Files YAAM/PPTX.pptx')),
  };
  const frames = Buffer.alloc(24 * 48 * 3);
  frames.fill(200, 24 * 24 * 3);
  for (const format of ['gif', 'webp']) {
    fixtures['Animated.' + format] = await require('sharp')(frames, {raw:{width:24, height:48, channels:3, pageHeight:24}})
      .toFormat(format, {loop:0, delay:[100,100]}).toBuffer();
  }
  const { until, scratch } = harness;
  let lastCheck = '';
  const page = script => harness.page(script).catch(error => {
    throw new Error(`${lastCheck}: ${script.slice(0, 360)}`, {cause:error});
  });
  const draft = '#chat-attachments';
  const sent = '.chat-msg--user';
  const assistant = '.chat-msg--assistant';
  const ref = (surface, file) => `[...document.querySelectorAll(${JSON.stringify(surface + ' .markdown-artifact-preview')})].find(node=>node.dataset.previewPath===${JSON.stringify(file)})`;
  const draftDimensions = new Map();

  async function check(surface, file) {
    lastCheck = surface + ' ' + path.basename(file);
    const select = ref(surface, file);
    await until(() => page(`Boolean(${select})`), `${surface} card ${path.basename(file)}`);
    await page(`${select}.scrollIntoView({block:'center'});0`);
    await until(() => page(`${select}?.getAttribute('aria-busy')==='false'`), `${surface} preview ${path.basename(file)}`);
    const content = await page(`(() => {
      const figure=${select}, stage=figure.querySelector('.markdown-artifact-stage');
      return {text:stage.querySelector('pre')?.textContent, badge:stage.querySelector('.markdown-output-file-badge')?.textContent,
        error:stage.querySelector('.is-error')?.textContent,
        buttons:[...stage.querySelectorAll('[data-output-file-action]')].map(node=>node.dataset.outputFileAction),
        path:figure.querySelector('.markdown-preview-path code')?.textContent,
        frame:stage.querySelector('iframe')?.name, viewer:!!figure.querySelector('.chat-file-preview-open')};
    })()`);
    assert.ok(!content.error, `${lastCheck}: ${content.error}`);
    assert.equal(content.path, file);
    assert.ok(content.viewer);
    const compact = surface !== assistant;
    assert.equal(await page(`${select}.hasAttribute('data-preview-thumbnail')`), compact, `${surface}: ${path.basename(file)}`);
    const dimensions = await page(`(()=>{const stage=${select}.querySelector('.markdown-artifact-stage');return [stage.clientWidth,stage.clientHeight]})()`);
    if (surface === draft) draftDimensions.set(file, dimensions);
    if (surface === sent) assert.deepEqual(dimensions, draftDimensions.get(file), path.basename(file));
    if (/\.(png|svg|pdf|pptx)$/.test(file)) {
      if (compact || file.endsWith('.png')) {
        await until(() => page(`${select}.querySelector('img')?.naturalWidth > 0`), `${surface} image pixels`);
      }
      if (file.endsWith('.png')) assert.equal(await page(`${select}.querySelector('img').naturalWidth`), compact ? 96 : 800);
      if (surface === assistant) assert.ok(dimensions[0] > draftDimensions.get(file)[0]);
    }
    if (file.endsWith('.txt')) assert.match(content.text, /Shared text preview/);
    if (file.endsWith('.TEX')) {
      const article = select + ".querySelector('article.latex-document')";
      assert.equal(await page(`${article}?.querySelector('h1')?.textContent`), 'Oscillatore armonico');
      assert.ok(await page(`${article}.querySelector('math mfrac')?.getBoundingClientRect().width > 0`));
      await page(`${select}.querySelector('.chat-file-preview-open').click();0`);
      const modal = "document.querySelector('#document-preview[open] .document-preview-stage')";
      await until(() => page(`${modal}?.querySelector('math mfrac')?.getBoundingClientRect().height > 0`), 'LaTeX viewer');
      assert.equal(await page(`${modal}.querySelector('details pre').textContent`), fixtures[path.basename(file)]);
      await page('YAAMDocumentPreview.close();0');
    }
    if (/\.(ttf|otf|gif|webp)$/.test(file)) {
      const picture = `${select}.querySelector('.markdown-artifact-stage img')`;
      await until(() => page(`${picture}?.naturalWidth > 0`), path.basename(file) + ' pixels');
      const isFont = /\.(ttf|otf)$/.test(file);
      if (isFont) {
        assert.equal(await page(`${picture}.naturalWidth`), compact ? 144 : 960);
        assert.match(await page(`${picture}.alt`), file.endsWith('.ttf') ? /Liberation Sans · Aa/ : /Extra · _/);
      }
      await page(`${select}.querySelector('.chat-file-preview-open').click();0`);
      const enlarged = "document.querySelector('#document-preview[open] .document-preview-stage img')";
      await until(() => page(`${enlarged}?.naturalWidth > 0`), path.basename(file) + ' viewer');
      if (isFont) assert.equal(await page(`${enlarged}.naturalWidth`), 960);
      else {
        const expected = 'data:image/' + path.extname(file).slice(1) + ';base64,' + fixtures[path.basename(file)].toString('base64');
        assert.equal(await page(`${enlarged}.src`), expected, 'all animation frames retained');
      }
      await page('YAAMDocumentPreview.close();0');
    }
    if (/\.(zip|rar|7z|tar|gz|bin)$/.test(file)) {
      assert.equal(content.badge, path.extname(file).slice(1).toUpperCase());
      if (!file.endsWith('.bin')) assert.ok(content.buttons.includes('open'));
      if (surface === assistant && /\.(rar|7z|tar|gz)$/.test(file)) {
        const previous = harness.native.opened.length;
        await page(`${select}.querySelector('[data-output-file-action=open]').click();0`);
        await until(() => harness.native.opened.length > previous, path.basename(file) + ' extraction');
        const folder = harness.native.opened.at(-1);
        assert.deepEqual(fs.readFileSync(path.join(folder, file.endsWith('.tar') ? 'Report/report.txt' : 'report.txt')), contents);
      }
    }
    const { frame: frameName, ...details } = content;
    assert.equal(Boolean(frameName), file.endsWith('.html') || (/\.(svg|pdf|pptx)$/.test(file) && surface === assistant));
    if (frameName) {
      const frame = harness.win.webContents.mainFrame.frames.find(item => item.name === frameName);
      assert.ok(frame);
      if (file.endsWith('.html')) {
        assert.equal(await frame.executeJavaScript('document.querySelector("button").textContent'), 'Interactive preview');
        assert.equal(await frame.executeJavaScript('document.querySelector("button").click();document.querySelector("button").textContent'), 'Updated');
      } else if (file.endsWith('.svg')) {
        await until(() => frame.executeJavaScript('document.querySelector("img")?.naturalWidth>0'), 'SVG pixels');
      }
    }
    return details;
  }

  async function checkViewer(surface) {
    const source = files.find(file => file.endsWith('.txt'));
    await page(`${ref(surface, source)}.querySelector('.chat-file-preview-open').click();0`);
    await until(() => page(`(() => {
      const dialog=document.querySelector('#document-preview[open]');
      const error=dialog?.querySelector('.document-preview-status.is-error');
      if(error && !error.hidden) throw Error(error.textContent);
      return dialog?.querySelector('.document-preview-stage')?.textContent.includes('Shared text preview');
    })()`), `${surface} viewer`);
    await page('YAAMDocumentPreview.close();0');
  }

  try {
    files = Object.entries(fixtures).map(([name, contents]) => {
      const target = path.join(scratch, name);
      if (name.endsWith('.html')) {
        const original = path.join(scratch, 'original', name);
        fs.mkdirSync(path.dirname(original));
        fs.writeFileSync(original, contents);
        fs.symlinkSync(original, target);
      } else fs.writeFileSync(target, contents);
      return target;
    });
    fs.writeFileSync(savedImage, png);
    await harness.start();
    await page(`document.getElementById('nav-chat').click();0`);
    await until(() => page(`Boolean(document.querySelector('[data-chat-id="${chatId}"] .chat-history-open'))`), 'seed chat in history');
    await page(`YAAMChat.openChat(${JSON.stringify(chatId)});0`);
    await until(() => page(`YAAMChat.active()?.chat?.id===${JSON.stringify(chatId)} && !document.getElementById('chat-model').disabled`), 'chat composer');
    await page(`void YAAM.saveChatComposerState(${JSON.stringify(unrelatedId)}, {input:'Pending draft'});0`);
    await until(() => Boolean(releaseUnrelatedSave), 'unrelated save is pending', 5000);
    try {
      await page(`document.getElementById('chat-thread').scrollTop=0;0`);
      await until(() => page(`${ref(sent, savedImage)}?.querySelector('img')?.naturalWidth > 0`),
        'saved screenshot hydrates while an unrelated chat is saving', 6000);
      assert.equal(await page(`${ref(sent, savedImage)}.querySelector('img').naturalWidth`), 96);
      await page(`${ref(sent, savedImage)}.querySelector('.chat-file-preview-open').click();0`);
      await until(() => page(`document.querySelector('#document-preview[open] img')?.naturalWidth === 800`),
        'saved screenshot opens while an unrelated chat is saving', 6000);
      await page('YAAMDocumentPreview.close();0');
      const restoredPdf = ref(sent, savedPdf);
      await until(() => page(`${restoredPdf}?.querySelector('.markdown-artifact-stage img')?.naturalWidth > 0`), 'saved PDF thumbnail');
      await page(`${restoredPdf}.querySelector('.chat-file-preview-open').click();0`);
      await until(() => page("!!document.querySelector('#document-preview[open] .is-pdf canvas')"), 'saved PDF opens in the viewer');
      await page('YAAMDocumentPreview.close();0');
    } finally {
      releaseUnrelatedSave({ok: true});
    }
    harness.native.openResponses.push(files);
    await page(`document.getElementById('chat-attach').click();0`);
    const expected = [];
    for (const file of files) expected.push(await check(draft, file));
    const draftImage = ref(draft, files[0]);
    await page(`${draftImage}.scrollIntoView({block:'center'});0`);
    const thumb = await page(`(() => {
      const stage=${draftImage}.querySelector('.markdown-artifact-stage'), r=stage.getBoundingClientRect();
      const x=Math.round(r.x+r.width/2), y=Math.round(r.y+r.height/2);
      return {x, y, width:r.width, height:r.height, clickable:!!document.elementFromPoint(x,y)?.closest('.chat-file-preview-open')};
    })()`);
    assert.ok(thumb.width <= 40 && thumb.height <= 40 && thumb.clickable, JSON.stringify(thumb));
    for (const type of ['mouseDown', 'mouseUp']) {
      harness.win.webContents.sendInputEvent({type, x:thumb.x, y:thumb.y, button:'left', clickCount:1});
    }
    await until(() => page(`document.querySelector('#document-preview[open] img')?.naturalWidth === 800`), 'thumbnail opens full image');
    await page('YAAMDocumentPreview.close();0');
    await checkViewer(draft);
    const archivePath = files.find(file => file.endsWith('.zip'));
    await page(`${ref(draft, archivePath)}.querySelector('.chat-file-preview-open').click();0`);
    await until(() => page("document.querySelector('#document-preview[open] .markdown-output-file-badge')?.textContent === 'ZIP'"), 'ZIP preview');
    const opensBeforeZip = harness.native.opened.length;
    await page("document.querySelector('#document-preview [data-document-preview-action=open]').click();0");
    await until(() => harness.native.opened.length > opensBeforeZip, 'extracted folder opens');
    const extracted = harness.native.opened.at(-1);
    assert.equal(path.dirname(extracted), path.join(harness.scratch, 'Downloads'));
    assert.equal(fs.readFileSync(path.join(extracted, 'Folder', 'document.txt'), 'utf8'), 'ZIP preview');
    assert.deepEqual(fs.readFileSync(archivePath), fixtures['sample.zip']);
    await page('YAAMDocumentPreview.close();0');
    const refused = await page(`YAAM.loadOutputPreview(${JSON.stringify(files[0])}, {conversationId:${JSON.stringify(chatId)}})`);
    assert.equal(refused.kind, 'reference', 'A draft cannot authorize an assistant publication');
    const unselected = await page(`YAAM.loadOutputPreview(${JSON.stringify(path.join(harness.scratch, 'unselected.txt'))},
      {conversationId:${JSON.stringify(chatId)},attachment:true})`);
    assert.equal(unselected.kind, 'reference', 'The draft flag is not a grant');
    await page(`(() => {
      const input=document.getElementById('chat-input');input.value='Show attachments';
      input.dispatchEvent(new Event('input',{bubbles:true}));document.getElementById('chat-send').click();
    })()`);
    await until(() => Boolean(received), 'sent turn');
    assert.deepEqual(received.attachments.map(item => item.path), files);
    for (const [index, file] of files.entries()) assert.deepEqual(await check(sent, file), expected[index]);
    await checkViewer(sent);
    const parsed = JSON.parse(execFileSync(process.env.YAAM_TEST_PYTHON || 'python3',
      ['-c', publication, provider, harness.project, chatId, JSON.stringify(received.attachments)], {
        cwd: path.resolve(__dirname, '..'), encoding: 'utf8', timeout: 15000,
      }));
    for (const file of files) assert.ok(parsed.output.includes(file), parsed.output);
    finish({ ok: true, ...parsed });
    for (const [index, file] of files.entries()) assert.deepEqual(await check(assistant, file), expected[index]);
    await checkViewer(assistant);
    const opensBeforeCard = harness.native.opened.length;
    await page(`${ref(assistant, archivePath)}.querySelector('[data-output-file-action=open]').click();0`);
    await until(() => harness.native.opened.length > opensBeforeCard, 'assistant ZIP card opens the extracted folder');
    const secondFolder = harness.native.opened.at(-1);
    assert.notEqual(secondFolder, extracted);
    assert.equal(fs.readFileSync(path.join(secondFolder, 'Folder', 'document.txt'), 'utf8'), 'ZIP preview');
    // With many expanded assistant cards the earlier user turn is parked.
    // Reveal its wrapper first so the real viewport observer remounts its cards.
    await page(`[...document.querySelectorAll('${sent}')].at(-1).scrollIntoView({block:'start'});0`);
    await until(() => page(`Boolean(${ref(sent, files[0])})`), 'remounted user card');
    await page(`${ref(sent, files[0])}.scrollIntoView({block:'center'});0`);
    await until(() => page(`!!${ref(sent, files[0])}?.querySelector('img')?.naturalWidth`), 'remounted user image');
    fs.unlinkSync(files[0]);
    for (const surface of [sent, assistant]) {
      await page(`[...document.querySelectorAll('${surface}')].at(-1).scrollIntoView({block:'start'});0`);
      await until(() => page(
        `${ref(surface, files[0])}?.querySelector('.markdown-preview-status.is-error')?.textContent.includes('File not found')`), 'shared deletion error');
    }
    console.log(`PASS ${provider}: compact user attachments and expanded assistant previews for ${files.length} formats, viewer, draft scope and deletion`);
    electron.app.once('quit', () => harness.cleanup());
    electron.app.quit();
  } catch (error) {
    console.error(`Isolated project: ${harness.project}`);
    finish?.({ok:false, error:'Test interrupted'});
    throw error;
  }
}
