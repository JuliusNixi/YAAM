// Exercise the actual main-process wiring, project scope and both UI surfaces.
const assert = require('node:assert/strict');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {launch} = require('./code-editor-app.cjs');
const browserRequests = [];
let failBrowserOpen = true;
const fixture = launch({beforeMain() {
  const helper = require('../src/main/open-html-in-browser');
  const open = helper.openHtmlInBrowser;
  const receive = url => {
    if (failBrowserOpen) throw new Error('Browser unavailable');
    browserRequests.push(url);
  };
  helper.openHtmlInBrowser = file => open(file, {
    lookup:async () => ({path:process.execPath}),
    launch:async (browser, url) => { assert.equal(browser, process.execPath); receive(url); },
    run:async (command, args) => {
      if (command === 'xdg-settings') return {stdout:'test-browser.desktop\n'};
      if (process.platform === 'darwin') {
        assert.equal(command, '/usr/bin/open');
        assert.deepEqual(args.slice(0,-1), ['-a', process.execPath]);
      } else {
        assert.equal(command, 'gtk-launch');
        assert.deepEqual(args.slice(0,-1), ['--', 'test-browser.desktop']);
      }
      receive(args.at(-1));
    },
  });
}, files:{
  'site/index.html':'<!doctype html><html lang="it"><head><link rel="stylesheet" href="style.css"><script src="app.js" defer></script></head><body><button id="count">0</button></body></html>',
  'site/style.css':'body{background:rgb(12,34,56);margin:0}button{color:rgb(78,90,12)}',
  'site/app.js':'document.querySelector("button").onclick=e=>e.target.textContent=String(Number(e.target.textContent)+1);window.siteReady=true;',
}});
const sleep = () => new Promise(resolve => setTimeout(resolve,30));
async function until(check,label) {const deadline=Date.now()+20000;while(!await check()){if(Date.now()>deadline)throw new Error(label);await sleep();}}
(async()=>{
  await fixture.start();
  const source=path.join(fixture.project,'codebase/site/index.html');
  const result=await fixture.page(`YAAM.loadOutputPreview(${JSON.stringify(source)})`);
  assert.equal(result.ok,true);assert.ok(result.browserPreview?.url.startsWith('yaam-preview://'));
  await fixture.page(`YAAM.releaseHtmlPreview(${JSON.stringify(result.browserPreview.id)})`);
  await fixture.page(`(()=>{const figure=document.createElement('figure');figure.id='native-site-check';figure.className='markdown-artifact-preview';figure.dataset.previewPath=${JSON.stringify(source)};figure.style.cssText='position:fixed;inset:0;z-index:99999;background:white';figure.innerHTML='<div class="markdown-artifact-stage"><p class="markdown-preview-status">Loading...</p></div>';document.body.append(figure)})()`);
  await until(()=>fixture.page(`document.querySelector('#native-site-check').getAttribute('aria-busy')==='false'`),'inline ready');
  const {BrowserWindow}=require('electron');
  const win=BrowserWindow.getAllWindows().find(item=>item.webContents.getURL().includes('project.html'));
  const inline=win.webContents.mainFrame.frames.find(item=>item.url.startsWith('yaam-preview:'));
  assert.ok(inline);assert.equal(await inline.executeJavaScript('window.siteReady'),true);
  assert.equal(await inline.executeJavaScript('getComputedStyle(document.body).backgroundColor'),'rgb(12, 34, 56)');
  await inline.executeJavaScript('document.querySelector("button").click()',true);
  assert.equal(await inline.executeJavaScript('document.querySelector("button").textContent'),'1');
  assert.equal(await inline.executeJavaScript('typeof window.YAAM+":"+typeof require'),'undefined:undefined');
  await fixture.page('document.querySelector("#native-site-check").remove()');
  const opened=await fixture.page(`YAAMDocumentPreview.open(${JSON.stringify(source)})`);assert.equal(opened.ok,true);
  await until(()=>Promise.resolve(win.webContents.mainFrame.frames.some(item=>item.url.startsWith('yaam-preview:'))),'dialog ready');
  const dialog=win.webContents.mainFrame.frames.find(item=>item.url.startsWith('yaam-preview:'));
  await until(()=>dialog.executeJavaScript('window.siteReady===true'),'dialog script');
  assert.equal(await dialog.executeJavaScript('getComputedStyle(document.body).backgroundColor'),'rgb(12, 34, 56)');
  assert.deepEqual(browserRequests, []);
  await fixture.page(`document.querySelector('#document-preview [data-document-preview-action="open"]').click()`);
  await until(() => fixture.page(`document.querySelector('#document-preview-status').textContent === 'Could not open the file.'`), 'browser error');
  failBrowserOpen = false;
  await fixture.page(`document.querySelector('#document-preview [data-document-preview-action="open"]').click()`);
  await until(() => fixture.page(`!document.querySelector('#document-preview [data-document-preview-action="open"]').disabled`), 'Open completed');
  assert.deepEqual(browserRequests, [pathToFileURL(source).href]);
  assert.deepEqual(fixture.native.opened, []);
  assert.equal(await fixture.page('document.querySelector("#document-preview-status").hidden'), true);
  const browser = new BrowserWindow({show:false, webPreferences:{sandbox:true, contextIsolation:true, nodeIntegration:false}});
  try {
    await browser.loadURL(browserRequests[0]);
    assert.equal(await browser.webContents.executeJavaScript('window.siteReady'), true);
    assert.equal(await browser.webContents.executeJavaScript('getComputedStyle(document.body).backgroundColor'), 'rgb(12, 34, 56)');
  } finally { browser.destroy(); }
  await fixture.page('YAAMDocumentPreview.close()');
  console.log('PASS real YAAM main/preload/project: inline and full-screen previews, Open sends the original HTML to the browser with working CSS and JS');
})().then(()=>finish(0),error=>{console.error(error);finish(1)});
function finish(code) {
  require('../src/main/content-renderer').stopContentRenderer();
  fixture.win?.destroy(); fixture.cleanup(); fixture.app.exit(code);
}
