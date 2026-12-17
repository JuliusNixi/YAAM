/* Offline Electron playback through the production preload, scoped readers and renderers.
 * TMPDIR selects the parent of the disposable media and browser profile. */
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { createOutputPreviews, guardOutputPreviewNavigation } = require('../src/main/output-preview');
const { createOutputFiles } = require('../src/main/output-files');
const { createChatImagePreviews } = require('../src/main/chat-image-preview');
const { chooseChatFiles, importDroppedChatFiles } = require('../src/main/chat-import-files');
const { authorizePreview, stopContentRenderer } = require('../src/main/content-renderer');
const { chatFile, chatsDir } = require('../src/shared/project-layout');
const { resolvePython } = require('../src/main/engine');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-media-preview-'));
app.setPath('userData', path.join(scratch, 'user-data'));
app.setPath('sessionData', path.join(scratch, 'session-data'));
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.on('window-all-closed', () => {});
let win;
const page = source => win.webContents.executeJavaScript(source, true);
async function until(check, label) {
  const deadline = Date.now() + 15000;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for ' + label);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

// Runs inside Chromium. Sample the decoded waveform, including audio from video
// files, to catch containers where the browser silently drops one track.
async function measure(selector) {
  const player = document.querySelector(selector);
  const audio = new AudioContext();
  const analyser = audio.createAnalyser();
  analyser.fftSize = 4096;
  audio.createMediaElementSource(player).connect(analyser);
  analyser.connect(audio.destination);
  player.muted = false;
  try {
    await audio.resume();
    await player.play();
    const bins = new Float32Array(analyser.frequencyBinCount);
    const deadline = performance.now() + 2500;
    let frequency;
    while (performance.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 35));
      analyser.getFloatFrequencyData(bins);
      const peak = Math.max(...bins);
      frequency = bins.indexOf(peak) * audio.sampleRate / analyser.fftSize;
      if (peak > -45 && Math.abs(frequency - 440) < 25 && player.currentTime > 0.1) break;
      frequency = 0;
    }
    const result = { time: player.currentTime, duration: player.duration, frequency };
    if (player.tagName === 'VIDEO') {
      result.size = [player.videoWidth, player.videoHeight];
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(player, 0, 0, 1, 1);
      result.rgba = [...ctx.getImageData(0, 0, 1, 1).data];
    }
    return result;
  } finally {
    player.pause();
    await audio.close();
  }
}

async function verify(execute, selector, item, surface) {
  const label = item.name + ' ' + surface;
  await until(() => execute(`(() => {
    const media = document.querySelector(${JSON.stringify(selector)});
    if (media?.error) throw Error(media.error.message);
    return media && media.readyState >= 2;
  })()`), label);
  const result = await execute(`(${measure.toString()})(${JSON.stringify(selector)})`);
  assert.ok(result.duration >= 0.9 && result.duration < 1.15 && result.time > 0.1, label + JSON.stringify(result));
  assert.ok(Math.abs(result.frequency - 440) < 25, label + JSON.stringify(result));
  if (item.video) {
    assert.deepEqual(result.size, [160, 90], label);
    const [red, green, blue, alpha] = result.rgba;
    assert.ok(green > 90 && green > red * 2 && green > blue * 2 && alpha === 255, label + result.rgba);
  }
}

async function main() {
  const root = path.resolve(__dirname, '..');
  const renderer = path.join(root, 'src/renderer');
  const projectRoot = path.join(scratch, 'project');
  const originals = path.join(scratch, 'originals');
  const conversationId = 'chat-media-test';
  fs.mkdirSync(projectRoot);
  fs.mkdirSync(originals);
  const saved = chatFile(chatsDir(projectRoot), conversationId);
  fs.mkdirSync(path.dirname(saved), { recursive: true });
  const fixtures = JSON.parse(execFileSync(resolvePython(), [path.join(__dirname, 'fixtures/chat_media_samples.py'), projectRoot, originals, conversationId], {
    cwd: root, env: {...process.env, PYTHONPATH: root}, encoding: 'utf8',
  }));
  await app.whenReady();
  const previews = createChatImagePreviews({ authorizeFile: (_owner, source, options) =>
    authorizePreview({root: projectRoot, source, conversationId: options.conversationId}) });
  const project = {getProjectRoot: () => projectRoot, getScopeRequest: ({attachment, source}) => {
    const picked = attachment && previews.pickedFile(win.webContents, source);
    return picked ? {sourceText: '', attachments: [picked]} : null;
  }};
  const load = createOutputPreviews(project);
  const files = createOutputFiles(project);
  let minimal = false;
  const markdownLibrary = execFileSync(resolvePython(), ['-c', 'from pathlib import Path; import quickjs; print(Path(quickjs.__file__).resolve().parents[1])'],
    {encoding:'utf8'}).trim();
  // The text on an Open/Save card is generated by the required Markdown engine.
  // Preload only that binding, then remove site-packages before running YAAM.
  const minimalRunner = `import sys, importlib.util
sys.path.insert(0, sys.argv[1])
import quickjs
sys.path.pop(0)
assert importlib.util.find_spec('av') is None
from engine.rendering.__main__ import main
raise SystemExit(main())`;
  const minimalRender = payload => JSON.parse(execFileSync(resolvePython(), ['-S', '-c', minimalRunner, markdownLibrary], {
    cwd: root, input: JSON.stringify(payload) + '\n', encoding: 'utf8', env: {...process.env, PYTHONPATH: root},
  }));
  ipcMain.handle('output:preview', (event, source, options) => {
    assert.equal(event.senderFrame, event.sender.mainFrame);
    if (minimal) return minimalRender({op:'artifact', root:projectRoot, source, conversationId:options.conversationId, options});
    return load(source, options);
  });
  ipcMain.handle('chat:preview-document', (event, source, options) => previews.previewDocument(event.sender, source, options));
  ipcMain.handle('output:preview-file', (_event, source, options) => files.previewFile(win, source, options));
  ipcMain.handle('output:cancel-preview-file', () => files.closePreview(win));
  const html = `<!doctype html><html data-theme="light"><head><base href="${pathToFileURL(renderer + path.sep)}"><link rel="stylesheet" href="styles.css"><script>window.t=key=>key;</script></head><body>
    <main id="chat-thread" class="chat-thread markdown-body" style="width:600px;margin:20px"><div id="output"></div><div id="chat-attachments"></div></main>
    <dialog id="chat-image-preview"><img id="chat-image-preview-image"><span id="chat-image-preview-title"></span><span id="chat-image-preview-status"></span><button id="chat-image-preview-close">Close</button></dialog>
    <script src="../shared/chat-attachment-kinds.js"></script><script src="js/document-preview.js"></script><script src="js/chat-attachment-preview.js"></script><script src="js/output-preview.js"></script></body></html>`;
  const file = path.join(scratch, 'index.html');
  fs.writeFileSync(file, html);
  win = new BrowserWindow({ show: false, width: 800, height: 700, webPreferences: {
    preload: path.join(root, 'src/main/preload.js'), contextIsolation: true, nodeIntegration: false,
    sandbox: true, backgroundThrottling: false,
  }});
  win.webContents.setAudioMuted(true);
  const network = [];
  win.webContents.session.webRequest.onBeforeRequest({urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*']}, (details, callback) => {
    network.push(details.url);
    callback({ cancel: true });
  });
  guardOutputPreviewNavigation(win.webContents);
  await win.loadFile(file);
  await page(`window.YAAMChat = {forElement: () => ({id: ${JSON.stringify(conversationId)}})};0`);
  for (const [index, item] of fixtures.entries()) {
    const source = path.join(originals, item.name);
    const original = fs.readFileSync(source);
    const picked = await chooseChatFiles({window:win, dialog:{
      showMessageBox: async () => ({response:0}), showOpenDialog: async () => ({filePaths:[source]}),
    }});
    assert.deepEqual(picked, await importDroppedChatFiles([source]), 'Picker and dropped/pasted paths resolve the same file');
    previews.allowFiles(win.webContents, picked, { picked: true });
    const tag = item.video ? 'video' : 'audio';
    const record = JSON.stringify(picked[0]);
    for (const option of ['draft', 'userMessage']) {
      if (option === 'userMessage') {
        fs.writeFileSync(saved, JSON.stringify({id: conversationId, messages: [{role: 'user', content: 'Play', attachments: [JSON.parse(record)]}]}));
        previews.revoke(win.webContents);
      }
      await page(`(() => {
        const card = YAAMOutputPreview.createAttachment(${record}, document.createTextNode(${JSON.stringify(item.name)}), {${option}: true, conversationId:${JSON.stringify(conversationId)}});
        document.querySelector('#chat-attachments').replaceChildren(card);
      })()`);
      await verify(page, '#chat-attachments ' + tag, item, option);
      assert.equal(await page(`document.querySelector('#chat-attachments ${tag}').controls`), !item.video);
    }
    await page("document.querySelector('#chat-attachments').replaceChildren()");
    for (const [route, html] of [['provider resource', item.resource], ['show_file', item.html]]) {
      assert.ok(html.includes('data-preview-path='), item.name + ' ' + route);
      await page(`document.documentElement.dataset.theme=${JSON.stringify(index % 2 ? 'dark' : 'light')};document.querySelector('#output').innerHTML=${JSON.stringify(html)};0`);
      await until(() => page("!!document.querySelector('#output iframe')"), item.name + ' ' + route);
      const frameName = await page("document.querySelector('#output iframe').name");
      const frame = win.webContents.mainFrame.frames.find(child => child.name === frameName);
      assert.ok(frame);
      await verify(script => frame.executeJavaScript(script, true), tag, item, route);
      assert.equal(await frame.executeJavaScript('typeof require + ":" + typeof window.YAAM'), 'undefined:undefined');
    }
    await page("document.querySelector('#output .chat-file-preview-open').click()");
    await verify(page, '#document-preview[open] ' + tag, item, 'output viewer');
    await page("YAAMDocumentPreview.close();document.querySelector('#output').replaceChildren()");
    await page(`(() => {
      const button = document.createElement('button');
      document.querySelector('#chat-attachments').replaceChildren(button);
      YAAMChatAttachmentPreview.mount(button, ${record}, {conversationId:${JSON.stringify(conversationId)}});
    })()`);
    await verify(page, '.chat-attachment-preview ' + tag, item, 'attachment button');
    await page("document.querySelector('.chat-attachment-preview').click()");
    await verify(page, '#document-preview[open] ' + tag, item, 'attachment viewer');
    await page("YAAMDocumentPreview.close();document.querySelector('#chat-attachments').replaceChildren()");
    assert.deepEqual(fs.readFileSync(source), original);
    console.log('PASS', item.name, 'draft, saved user message, provider resource, show_file, output viewer, attachment and viewer');
  }
  // -S starts Python without site-packages. This also catches accidental imports
  // that would prevent a minimal installation from reaching its native player.
  minimal = true;
  for (const name of ['pcm.WAV', 'raw.AAC', 'native.m4a', 'native.mov', 'baseline.mp4', 'native.WEBM', 'legacy.AVI', 'lossless.MKV']) {
    const item = fixtures.find(fixture => fixture.name === name);
    const source = path.join(originals, name);
    fs.writeFileSync(saved, JSON.stringify({id:conversationId, messages:[{role:'user', content:'Play', attachments:[{path:source}]}]}));
    const result = minimalRender({op:'media_preview', extension:path.extname(name).slice(1).toLowerCase(),
      bytes:fs.readFileSync(source).toString('base64')});
    assert.ok(result.ok);
    await page(`document.querySelector('#output').innerHTML=${JSON.stringify(item.html)};0`);
    if (/\.(avi|mkv)$/i.test(name)) {
      assert.equal(result.kind, 'limited');
      assert.match(result.noticeKey, /PyAV/);
      await until(() => page("document.querySelector('#output .markdown-artifact-stage')?.textContent.includes('PyAV')"), name + ' codec message');
      assert.equal(await page("!!document.querySelector('#output [data-output-file-action=open]')"), true);
    } else {
      assert.equal(result.kind, 'media');
      assert.equal(result.bytes, undefined, name + ' uses original bytes');
      await until(() => page("!!document.querySelector('#output iframe')"), name + ' minimal frame');
      const frameName = await page("document.querySelector('#output iframe').name");
      const frame = win.webContents.mainFrame.frames.find(child => child.name === frameName);
      await verify(script => frame.executeJavaScript(script, true), item.video ? 'video' : 'audio', item, 'without PyAV');
    }
    await page("document.querySelector('#output').replaceChildren()");
    console.log('PASS without PyAV', name);
  }
  const invalid = {path:path.join(originals, 'invalid.mov'), name:'invalid.mov'};
  fs.writeFileSync(invalid.path, 'Unreadable movie');
  fs.writeFileSync(saved, JSON.stringify({id:conversationId, messages:[{role:'user', content:'Play', attachments:[invalid]}]}));
  await page(`document.querySelector('#chat-attachments').replaceChildren(
    YAAMOutputPreview.createAttachment(${JSON.stringify(invalid)}, document.createTextNode('invalid.mov'),
    {userMessage:true, conversationId:${JSON.stringify(conversationId)}}))`);
  await until(() => page("document.querySelector('#chat-attachments .markdown-preview-status.is-error')?.textContent.includes('PyAV')"), 'native decode error');
  console.log('PASS without PyAV: the rejected native stream displays a codec message');
  assert.deepEqual(network, []);
}
main().then(() => finish(0), error => { console.error(error); finish(1); });
function finish(code) {
  if (win && !win.isDestroyed()) win.destroy();
  stopContentRenderer();
  require('../src/main/engine-service').close();
  fs.rmSync(scratch, { recursive: true, force: true });
  app.exit(code);
}
