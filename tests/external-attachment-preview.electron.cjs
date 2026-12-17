/* Isolated UI + real Python authorization, original external attachment paths. */
const {app, BrowserWindow, ipcMain} = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const {pathToFileURL} = require('node:url');
const {chatFile, chatsDir} = require('../src/shared/project-layout');
const {createOutputPreviews} = require('../src/main/output-preview');
const {createOutputFiles} = require('../src/main/output-files');
const {registerChatRunIpc} = require('../src/main/chat-run-ipc');
const {createPreviewFileWatches, MISSING_FILE_KEY} = require('../src/main/preview-file-watch');
// The real path: macOS reaches its temporary folder through the /var alias, and
// an attachment named through an alias counts only with the realPath the file
// picker records, which these hand-built attachments do not carry.
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-external-preview-ui-')));
app.setPath('userData', path.join(scratch, 'profile')); app.setPath('sessionData', path.join(scratch, 'session'));
app.commandLine.appendSwitch('disable-background-networking'); app.on('window-all-closed', () => {});
let win; const watches = createPreviewFileWatches({debounceMs:10});
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const page = code => win.webContents.executeJavaScript(code, true);
async function until(check, label) {
  const end = Date.now() + 15000;
  while (!(typeof check === 'string' ? await page(check) : await check())) {
    if (Date.now() > end) throw new Error(label); await pause(25);
  }
}
app.whenReady().then(async () => {
  const project = path.join(scratch, 'project'), originals = path.join(scratch, 'originals');
  fs.mkdirSync(originals);
  const source = path.join(originals, 'allegato.txt'), large = path.join(originals, 'grande.txt');
  const secret = path.join(originals, 'non-allegato.txt'), destination = path.join(scratch, 'salvato.txt');
  fs.writeFileSync(source, 'Allegato esterno originale'); fs.writeFileSync(large, 'Riga originale\n'.repeat(40000));
  fs.writeFileSync(secret, 'Non autorizzato');
  const conversationId = 'chat-external-preview';
  const transcript = chatFile(chatsDir(project), conversationId);
  fs.mkdirSync(path.dirname(transcript), {recursive:true});
  const savedChat = JSON.stringify({id:conversationId, messages:[
    {role:'user', content:'Leggi questi file', attachments:[source, large].map(file => ({name:path.basename(file), path:file}))},
  ]});
  let ownership, finishRun;
  const getScopeRequest = context => ownership?.getPreviewScope(context);
  const load = createOutputPreviews({getProjectRoot:() => project, getScopeRequest});
  const opened = [], requests = [];
  const documents = createOutputFiles({getProjectRoot:() => project, getScopeRequest,
    openPath:async source => {opened.push(source); return '';}, dialog:{showSaveDialog:async () => ({filePath:destination})}});
  const watch = async (event, source, promise, options) => {
    const result = await promise;
    if (result.ok && result.kind !== 'reference' && !options?.page && options?.offset == null) result.previewWatchId = watches.track(event.sender, source, result.path);
    return result;
  };
  ipcMain.handle('output:preview', (event, source, options) => {
    requests.push({action:'inline', source, options}); return watch(event, source, load(source, options, event.sender.id), options);
  });
  ipcMain.handle('output:preview-file', (event, source, options) => {
    requests.push({action:'viewer', source, options}); return watch(event, source, documents.previewFile(win, source, options), options);
  });
  ipcMain.handle('output:open-file', (event, source, options) => {requests.push({action:'open', source, options}); return documents.openFile(source, options, event.sender.id);});
  ipcMain.handle('output:save-file', (_event, source, options) => {requests.push({action:'save', source, options}); return documents.saveFile(win, source, options);});
  ipcMain.handle('output:cancel-preview-file', () => {documents.closePreview(win); return {ok:true};});
  ipcMain.on('preview:watch', (event, id) => watches.activate(event.sender, id));
  ipcMain.on('preview:unwatch', (event, id) => watches.release(event.sender, id));
  const renderer = path.resolve(__dirname, '../src/renderer'), fixture = path.join(scratch, 'fixture.html');
  ownership = registerChatRunIpc({ipcMain, projectPage:fixture, getProjectRoot:() => project,
    runner:{runChat:() => new Promise(resolve => {finishRun=resolve;}), stopChat:async () => ({ok:true})}});
  fs.writeFileSync(fixture, `<!doctype html><html><head><base href="${pathToFileURL(renderer + path.sep)}"><link rel="stylesheet" href="styles.css"></head><body><main id="surface" class="chat-thread markdown-body"></main><script>window.t=key=>key;window.YAAMChat={forElement:element=>element.closest('#surface')?{chat:{id:${JSON.stringify(conversationId)}}}:null,active:()=>({chat:{id:'chat-unrelated-active'}})};</script><script src="js/document-preview.js"></script><script src="js/output-actions.js"></script><script src="js/output-preview.js"></script></body></html>`);
  win = new BrowserWindow({show:false, width:850, height:800, webPreferences:{preload:path.resolve(__dirname, '../src/main/preload.js'), contextIsolation:true, nodeIntegration:false, sandbox:true, backgroundThrottling:false}});
  await win.loadFile(fixture);
  const figure = source => page(`(() => {const figure=document.createElement('figure');figure.className='markdown-artifact-preview';figure.dataset.previewPath=${JSON.stringify(source)};figure.innerHTML='<div class="markdown-artifact-stage"><p class="markdown-preview-status">Loading...</p></div>';document.getElementById('surface').replaceChildren(figure);})()`);
  let passed = 0;
  await page(`window.pendingRun=YAAM.runChat({requestId:'unsaved-turn', conversationId:${JSON.stringify(conversationId)}, sourceText:'Show my attachment', input:'Show my attachment', attachments:[{path:${JSON.stringify(source)}}]});void 0`);
  await until(() => Boolean(finishRun), 'First turn starts before storage');
  assert.equal(fs.existsSync(transcript), false);
  await figure(source);
  await until(`document.querySelector('.markdown-artifact-stage')?.textContent.includes('Allegato esterno originale')`, 'Unsaved attachment inline'); passed++;
  const unsaved = await page(`YAAM.loadDocumentPreview(${JSON.stringify(source)}, {conversationId:${JSON.stringify(conversationId)}})`);
  assert.equal(unsaved.ok, true); passed++;
  // Commit the user turn while the provider is active; subsequent reopens must
  // use disk history after the ephemeral host snapshot has been removed.
  fs.writeFileSync(transcript, savedChat);
  finishRun({ok:true}); await page('pendingRun');
  assert.equal(ownership.getPreviewScope({project, conversationId, ownerId:win.webContents.id}), null);
  for (const theme of ['light','dark']) {
    await page(`document.documentElement.dataset.theme=${JSON.stringify(theme)}`);
    await figure(source);
    await until(`document.querySelector('.markdown-artifact-stage')?.textContent.includes('Allegato esterno originale')`, 'External attachment inline'); passed++;
    await figure(large);
    await until(`!!document.querySelector('.markdown-paged-text')`, 'External paged attachment');
    for (let count=0; count<4; count++) {
      const before = requests.length;
      await page(`document.querySelector('.markdown-paged-text').lastElementChild.click()`);
      await until(() => requests.length > before, 'Next rows request');
      await until(`!document.querySelector('.markdown-paged-text').lastElementChild.disabled`, 'Next rows completed');
      assert.ok(await page(`document.querySelectorAll('.markdown-paged-text pre').length<=3`));
    }
    assert.ok(requests.filter(item => item.source === large && item.options?.offset).every(item => item.options.conversationId === conversationId)); passed++;
    await page(`document.getElementById('surface').innerHTML='<figure class="markdown-output-file"><button data-output-file-action="preview">Preview</button><span class="markdown-output-action-status" hidden></span></figure>';document.querySelector('.markdown-output-file').dataset.outputPath=${JSON.stringify(source)};document.querySelector('[data-output-file-action="preview"]').click()`);
    await until(`document.querySelector('.document-preview-stage')?.textContent==='Allegato esterno originale'`, 'External card viewer'); passed++;
    const count = opened.length;
    await page(`document.querySelector('[data-document-preview-action="open"]').click()`);
    await until(() => opened.length > count, 'Open original'); assert.equal(opened.at(-1), source); passed++;
    await page(`document.querySelector('[data-document-preview-action="save"]').click()`);
    await until(() => fs.existsSync(destination), 'Save original');
    assert.equal(fs.readFileSync(destination, 'utf8'), 'Allegato esterno originale'); fs.unlinkSync(destination); passed++;
    await page('YAAMDocumentPreview.close()');
    await figure(source);
    await until(`document.querySelector('.markdown-artifact-stage')?.textContent.includes('Allegato esterno originale')`, 'Reload external');
    fs.unlinkSync(source);
    await until(`document.querySelector('.markdown-preview-status.is-error')?.textContent===${JSON.stringify(MISSING_FILE_KEY)}`, 'Deleted original visible error');
    fs.writeFileSync(source, 'Allegato esterno originale');
    await page(`document.querySelector('[data-preview-retry]').click()`);
    await until(`document.querySelector('.markdown-artifact-stage')?.textContent.includes('Allegato esterno originale')`, 'Retry with conversation grant'); passed++;
    await figure(secret);
    await until(`document.querySelector('figure')?.getAttribute('aria-busy')==='false'`, 'Unselected reference');
    assert.equal(await page(`document.querySelector('.markdown-artifact-stage')?.textContent.includes('Non autorizzato')`), false); passed++;
    await win.reload(); await until(`!!window.YAAMDocumentPreview`, 'Reopened renderer');
  }
  assert.ok(requests.every(item => item.options?.conversationId === conversationId), 'Every preview/action uses owning conversation, not active unrelated pane');
  process.stdout.write(`PASS ${passed} external attachment UI checks, light/dark, progressive reads, reopen, actions, deletion and retry\n`);
  watches.close();win.destroy();await fs.promises.rm(scratch,{recursive:true,force:true,maxRetries:5,retryDelay:100});app.quit();
}).catch(async error => {
  process.stderr.write(error.stack+'\n');watches.close();if(win&&!win.isDestroyed())win.destroy();await fs.promises.rm(scratch,{recursive:true,force:true,maxRetries:5,retryDelay:100});app.exit(1);
});
