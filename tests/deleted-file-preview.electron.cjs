/* Real preview readers, filesystem events, shared preload and isolated UI. */
const {app, BrowserWindow, ipcMain} = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {pathToFileURL} = require('node:url');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const {createOutputPreviews} = require('../src/main/output-preview');
const {createChatImagePreviews} = require('../src/main/chat-image-preview');
const {createOutputFiles} = require('../src/main/output-files');
const {createPreviewFileWatches, MISSING_FILE_KEY} = require('../src/main/preview-file-watch');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-deleted-preview-'));
app.setPath('userData', path.join(scratch, 'profile')); app.setPath('sessionData', path.join(scratch, 'session'));
app.commandLine.appendSwitch('disable-background-networking'); app.on('window-all-closed', () => {});
let win; const watches = createPreviewFileWatches({debounceMs:10});
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const page = code => win.webContents.executeJavaScript(code, true);
async function until(code, label) {
  const end = Date.now() + 10000;
  while (!await page(code)) { if (Date.now() > end) throw new Error(label); await pause(25); }
}
app.whenReady().then(async () => {
  const project = path.join(scratch, 'project'); fs.mkdirSync(project);
  const load = createOutputPreviews({getProjectRoot:()=>project});
  const images = createChatImagePreviews({trustedRoots:()=>[project]});
  const documents = createOutputFiles({getProjectRoot:()=>project});
  const watch = async (event, source, promise, options) => {
    const result = await promise;
    if (result.ok && result.kind !== 'reference' && !options?.page && options?.offset == null) result.previewWatchId = watches.track(event.sender, source, result.path);
    return result;
  };
  ipcMain.handle('output:preview', (event, source, options) => watch(event, source, load(source, options), options));
  ipcMain.handle('output:preview-file', (event, source, options) => watch(event, source, documents.previewFile(win, source, options), options));
  ipcMain.handle('output:cancel-preview-file', () => {documents.closePreview(win); return {ok:true};});
  ipcMain.handle('chat:preview-image', (event, source, options) => watch(event, source, images.preview(event.sender, source, options), options));
  ipcMain.handle('chat:preview-document', (event, source, options) => watch(event, source, images.previewDocument(event.sender, source, options), options));
  ipcMain.on('preview:watch', (event, id) => watches.activate(event.sender, id));
  ipcMain.on('preview:unwatch', (event, id) => watches.release(event.sender, id));
  const renderer = path.resolve(__dirname, '../src/renderer');
  fs.writeFileSync(path.join(scratch, 'fixture.html'), `<!doctype html><html><head><base href="${pathToFileURL(renderer + path.sep)}"><link rel="stylesheet" href="styles.css"></head><body><main id="surface" class="chat-thread markdown-body"></main><dialog id="chat-image-preview"><h2 id="chat-image-preview-title"></h2><button id="chat-image-preview-close">Close</button><p id="chat-image-preview-status"></p><img id="chat-image-preview-image"></dialog><script>window.t = key => key;</script><script src="../shared/chat-attachment-kinds.js"></script><script src="js/document-preview.js"></script><script src="js/output-preview.js"></script><script src="js/chat-attachment-preview.js"></script></body></html>`);
  win = new BrowserWindow({show:false, width:800, height:800, webPreferences:{preload:path.resolve(__dirname, '../src/main/preload.js'), contextIsolation:true, nodeIntegration:false, sandbox:true, backgroundThrottling:false}});
  await win.loadFile(path.join(scratch, 'fixture.html'));
  const pixel = await sharp({create:{width:10,height:10,channels:3,background:'green'}}).png().toBuffer();
  let passed = 0;
  for (const theme of ['light','dark']) {
    await page(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`);
    for (const [name, bytes] of [['inline.md','# Visible content'], ['frame.html','<p>Visible frame</p>'], ['image.png',pixel], ['large.txt','Large fixture\n'.repeat(10000)], ['unsupported.bin','Opaque fixture']]) {
      const source = path.join(project, name); fs.writeFileSync(source, bytes);
      await page(`(() => {const figure=document.createElement('figure');figure.className='markdown-artifact-preview';figure.dataset.previewPath=${JSON.stringify(source)};figure.innerHTML='<div class="markdown-artifact-stage"><p class="markdown-preview-status">Loading...</p></div>';document.getElementById('surface').replaceChildren(figure);})()`);
      await until(`document.querySelector('figure')?.getAttribute('aria-busy') === 'false' && !document.querySelector('.markdown-preview-status.is-error')`, `${name} loaded`);
      fs.unlinkSync(source);
      await until(`document.querySelector('.markdown-preview-status.is-error')?.textContent === ${JSON.stringify(MISSING_FILE_KEY)}`, `${name} deletion invalidated`);
      assert.equal(await page(`document.querySelectorAll('.markdown-artifact-frame, .markdown-paged-text, .markdown-output-file').length`), 0);
      fs.writeFileSync(source, bytes);
      await page(`document.querySelector('[data-preview-retry]').click()`);
      await until(`document.querySelector('figure')?.getAttribute('aria-busy') === 'false' && !document.querySelector('.markdown-preview-status.is-error')`, `${name} retry after restoration`);
      passed++;
    }
    const missing = path.join(project, 'absent.txt');
    await page(`document.getElementById('surface').innerHTML='<figure class="markdown-artifact-preview" data-preview-path="${missing}"><div class="markdown-artifact-stage"><p class="markdown-preview-status">Loading...</p></div></figure>'`);
    await until(`document.querySelector('.markdown-preview-status.is-error')?.textContent === ${JSON.stringify(MISSING_FILE_KEY)}`, 'missing on first load'); passed++;
    const outside = path.join(scratch, 'external.txt'); fs.writeFileSync(outside, 'External');
    await page(`document.getElementById('surface').innerHTML='<figure class="markdown-artifact-preview" data-preview-path="${outside}"><div class="markdown-artifact-stage"><p class="markdown-preview-status">Loading...</p></div></figure>'`);
    await until(`document.querySelector('.markdown-artifact-stage')?.textContent === 'Preview is only available for project files or this chat’s authorized attachments.'`, 'existing external reference'); passed++;
    // Duplicate attachment requests share the same promise/ticket. Removing
    // the first node must not retire the second consumer's filesystem watch.
    for (const [name, bytes] of [['attachment.png',pixel],['attachment.txt','Attachment content']]) {
      const source=path.join(project,name);fs.writeFileSync(source,bytes);images.allowFiles(win.webContents,[source]);
      await page(`(() => {const surface=document.getElementById('surface');surface.innerHTML='<div class="chat-chip"><button id="first"></button></div><div class="chat-chip"><button id="second"></button></div>'; for(const id of ['first','second']) YAAMChatAttachmentPreview.mount(document.getElementById(id),{name:${JSON.stringify(name)},path:${JSON.stringify(source)}});})()`);
      await until(`!document.getElementById('first').classList.contains('hidden') && !document.getElementById('second').classList.contains('hidden')`, 'attachment loaded twice');
      await page(`document.getElementById('first').closest('.chat-chip').remove()`); await pause(30); fs.unlinkSync(source);
      await until(`document.getElementById('second').textContent === ${JSON.stringify(MISSING_FILE_KEY)}`, 'remaining shared attachment invalidates'); passed++;
      win.setSize(320, 800);
      await page(`document.body.id='chat-view';document.body.classList.add('is-split')`);
      await pause(50);
      const dimensions = await page(`(() => {const button=document.getElementById('second');return {clipped:button.scrollHeight>button.clientHeight+1||button.scrollWidth>button.clientWidth+1,width:button.getBoundingClientRect().width,title:button.title};})()`);
      assert.equal(dimensions.clipped,false,'missing attachment message fits a narrow split pane');
      assert.ok(dimensions.width <= 320);assert.equal(dimensions.title,MISSING_FILE_KEY);
      await page(`document.body.removeAttribute('id');document.body.classList.remove('is-split')`);win.setSize(800,800);passed++;
    }
    const document = path.join(project, 'dialog.txt'); fs.writeFileSync(document,'Full document');
    assert.equal((await page(`YAAMDocumentPreview.open(${JSON.stringify(document)})`)).ok,true);
    fs.unlinkSync(document);
    await until(`document.querySelector('.document-preview-status.is-error')?.textContent === ${JSON.stringify(MISSING_FILE_KEY)}`, 'open document invalidates');
    assert.equal(await page(`document.querySelector('.document-preview-stage').textContent`),'');
    await page('YAAMDocumentPreview.close()'); passed++;
    // An image data URL retained in DOM must never bypass source validation.
    const img = path.join(project,'modal.png');fs.writeFileSync(img,pixel);
    await page(`YAAMChatAttachmentPreview.open({path:${JSON.stringify(img)},name:'modal.png'})`);
    fs.unlinkSync(img);
    await until(`document.getElementById('chat-image-preview-status').textContent === ${JSON.stringify(MISSING_FILE_KEY)}`, 'open image invalidates');
    assert.equal(await page(`document.getElementById('chat-image-preview-image').hasAttribute('src')`),false);
    await page('YAAMChatAttachmentPreview.close()'); passed++;
  }
  process.stdout.write(`PASS ${passed} deletion/restoration checks in light/dark, including duplicate attachment subscriptions\n`);
  watches.close();win.destroy();await fs.promises.rm(scratch,{recursive:true,force:true,maxRetries:5,retryDelay:100});app.quit();
}).catch(async error => {
  process.stderr.write(error.stack+'\n');watches.close();if(win&&!win.isDestroyed())win.destroy();await fs.promises.rm(scratch,{recursive:true,force:true,maxRetries:5,retryDelay:100});app.exit(1);
});
