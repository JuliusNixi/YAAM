/* Offline regression: an interrupted thought fence must not swallow the final SVG.
 * Optional YAAM_GROK_SVG_CHAT_SOURCE points to an explicitly supplied, read-only
 * JSON fixture {content, answerText}; default runs never read live chat data.
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { renderContent, stopContentRenderer } = require('../src/main/content-renderer');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-grok-svg-'));
const screenshotRoot = process.env.YAAM_TEST_SCREENSHOTS || (process.platform === 'darwin' ? '/private/tmp' : os.tmpdir());
app.setPath('userData', path.join(scratch, 'user-data'));
app.setPath('sessionData', path.join(scratch, 'session-data'));
app.commandLine.appendSwitch('disable-background-networking');
app.on('window-all-closed', () => {});

let win;
const copied = [], attempted = [];
const renderer = path.resolve(__dirname, '../src/renderer');
const page = code => win.webContents.executeJavaScript(code, true);
const pause = () => new Promise(resolve => setTimeout(resolve, 20));
async function until(check) {
  const deadline = Date.now() + 10000;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error('SVG regression check timed out');
    await pause();
  }
}
async function cleanup() {
  if (win && !win.isDestroyed()) win.destroy();
  ipcMain.removeHandler('output:copy-code');
  ipcMain.removeAllListeners('engine:parse-transcript-sync');
  stopContentRenderer();
  await fsp.rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

app.whenReady().then(async () => {
  const boat = require('./fixtures/content-types.cjs').find(item => item.id === 11);
  assert.ok(boat?.code?.[0], 'The standalone boat SVG fixture must exist');
  const partialThought = 'Preparo una barchetta SVG.\n\n```svg\n<svg xmlns="http://www.w3.';
  const answerText = boat.source + '\n\nIl codice completo resta copiabile.';
  const fixtures = [{
    name: 'synthetic', answerText, expectedCode: boat.code[0],
    content: '<<<YAAM_THINK>>>\n' + partialThought + '\n<<<END_YAAM_THINK>>>\n\n' + answerText,
  }];
  if (process.env.YAAM_GROK_SVG_CHAT_SOURCE) {
    const supplied = JSON.parse(fs.readFileSync(process.env.YAAM_GROK_SVG_CHAT_SOURCE, 'utf8'));
    assert.equal(typeof supplied.content, 'string', 'Optional fixture requires content');
    assert.equal(typeof supplied.answerText, 'string', 'Optional fixture requires authoritative answerText');
    assert.ok(supplied.content.length < 1000000, 'Optional fixture is unexpectedly large');
    fixtures.push({ name: 'supplied', content: supplied.content, answerText: supplied.answerText });
  }
  // The real preload renders Markdown through the main process, as in main.js.
  ipcMain.on('engine:parse-transcript-sync', async (event, source) => {
    event.returnValue = typeof source === 'string' && source.startsWith('\u001eYAAM_RENDER:')
      ? await renderContent(JSON.parse(source.slice(13))) : { ok: false, chunks: [], answer: '' };
  });
  ipcMain.handle('output:copy-code', (_event, source) => {
    copied.push(source); // Deliberately never write to the system clipboard.
    return { ok: true };
  });
  const labels = require('./flat-translations.cjs').it;
  const html = `<!doctype html><html lang="it" data-theme="light"><head>
    <meta charset="utf-8"><base href="${pathToFileURL(renderer + path.sep)}">
    <link rel="stylesheet" href="styles.css">
    <style>body{margin:0;padding:20px;font:14px system-ui}main{max-width:780px;margin:auto}
    .test-surface{min-width:0}.chat-thread{display:block;padding:0}
    #execution-dialog{width:min(780px,calc(100vw - 36px));max-height:90vh;padding:20px;box-sizing:border-box}
    #execution-output{max-height:78vh;overflow:auto}h1{font-size:18px}</style>
    <script>window.t=key=>(${JSON.stringify(labels)})[key]||key;
    window.fixtureErrors=[];
    addEventListener('error',event=>fixtureErrors.push(event.message||'Resource error: '+event.target.tagName),true);
    addEventListener('unhandledrejection',event=>fixtureErrors.push(String(event.reason)));
    </script></head><body><main><h1>Chat · SVG finale</h1>
    <div id="chat-thread" class="chat-thread test-surface"><div class="chat-msg chat-msg--assistant">
    <div id="chat-output" class="chat-bubble chat-bubble-assistant"></div></div></div></main>
    <dialog id="execution-dialog"><h1>Workflow · Test Execution</h1><div id="execution-output" class="execution-output test-surface"></div></dialog>
    <script src="../../node_modules/@highlightjs/cdn-assets/highlight.min.js"></script>
    <script src="js/markdown.js"></script><script src="js/llm-output.js"></script>
    </body></html>`;
  fs.writeFileSync(path.join(scratch, 'preview.html'), html);
  win = new BrowserWindow({
    show: false, width: 900, height: 1000, useContentSize: true,
    webPreferences: {
      preload: path.resolve(__dirname, '../src/main/preload.js'), contextIsolation: true,
      nodeIntegration: false, sandbox: true, backgroundThrottling: false,
      partition: 'grok-svg-regression-' + process.pid,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.webContents.session.webRequest.onBeforeRequest(
    { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
    (details, callback) => { attempted.push(details.url); callback({ cancel: true }); },
  );
  await win.loadFile(path.join(scratch, 'preview.html'));
  assert.equal(await page('typeof require'), 'undefined');
  assert.equal(await page('typeof window.YAAMLlmOutput.formatHtml'), 'function');

  for (const fixture of fixtures) {
    await page(`window.fixture=${JSON.stringify(fixture)}`);
    // Standalone Markdown provides an independent reference for the final
    // answer's code. It does not invoke the transcript splitter being tested.
    const reference = await page(`(()=>{
      const holder=document.createElement('div');holder.innerHTML=renderMarkdown(fixture.answerText);
      window.expectedSvgCodes=[...holder.querySelectorAll('.markdown-svg-preview')]
        .map(figure=>figure.nextElementSibling.querySelector('pre code').textContent);
      return {codes:expectedSvgCodes,previews:holder.querySelectorAll('.markdown-svg-image').length};
    })()`);
    assert.ok(reference.previews > 0, fixture.name + ': reference answer must contain a valid SVG');
    if (fixture.expectedCode) assert.equal(reference.codes[0], fixture.expectedCode);

    for (const surface of ['chat-output', 'execution-output']) {
      await page(`document.getElementById('chat-output').replaceChildren();
        document.getElementById('execution-output').replaceChildren();
        document.getElementById('execution-dialog').close();
        document.documentElement.dataset.theme=${JSON.stringify(surface === 'chat-output' ? 'light' : 'dark')};
        ${surface === 'execution-output' ? "document.getElementById('execution-dialog').showModal();" : ''}
        window.target=document.getElementById(${JSON.stringify(surface)});`);

      // Mount every stream prefix through the same renderer as saved Chat and
      // workflow output. Yield periodically so native image/error events run.
      const streamed = await page(`(async()=>{
        for(let end=0;end<=fixture.content.length;end++){
          target.innerHTML=window.YAAMLlmOutput.formatHtml(fixture.content.slice(0,end));
          if(end%128===0)await new Promise(resolve=>setTimeout(resolve,0));
        }
        return {prefixes:fixture.content.length+1,answerMatches:window.YAAMLlmOutput.answerText(fixture.content)===fixture.answerText.trim(),
          chunks:window.YAAMLlmOutput.parseTranscript(fixture.content).map(chunk=>({type:chunk.type,complete:chunk.complete})),
          errors:fixtureErrors.slice()};
      })()`);
      assert.ok(streamed.prefixes > 100);
      assert.equal(streamed.answerMatches, true, fixture.name + ': final answer must remain exact after streaming');
      assert.deepEqual(streamed.chunks, [{ type: 'thinking', complete: true }, { type: 'md', complete: true }]);
      assert.deepEqual(streamed.errors, []);

      const state = await page(`(async()=>{
        const figures=[...target.querySelectorAll('.markdown-svg-preview')];
        const result=[];
        for(const figure of figures){
          const img=figure.querySelector('.markdown-svg-image');img.loading='eager';await img.decode();
          const block=figure.nextElementSibling;
          const canvas=document.createElement('canvas');canvas.width=480;canvas.height=320;
          const context=canvas.getContext('2d');context.drawImage(img,0,0,480,320);
          const pixel=(x,y)=>[...context.getImageData(x,y,1,1).data];
          const pixels=context.getImageData(0,0,480,320).data;
          let opaque=0;for(let i=3;i<pixels.length;i+=4)if(pixels[i])opaque++;
          result.push({outsideFold:!figure.closest('.execution-fold'),hidden:figure.hidden,
            natural:[img.naturalWidth,img.naturalHeight],isolated:img.src.startsWith('data:image/svg+xml;'),
            code:block.querySelector('pre code').textContent,complete:block.dataset.codeComplete,
            opaque,pixels:{sun:pixel(350,145),sea:pixel(20,260),hull:pixel(230,235),sail:pixel(215,180)}});
        }
        const thought=target.querySelector('.execution-thinking');
        return {images:result,activeNodes:target.querySelectorAll('svg,iframe,script,object,embed').length,
          thoughtComplete:thought?.querySelector('.markdown-code-block')?.dataset.codeComplete,
          thoughtCode:thought?.querySelector('pre code')?.textContent,
          thoughtHasPreview:Boolean(thought?.querySelector('.markdown-svg-preview')),
          markersVisible:/<<<(?:END_)?YAAM_/.test(target.textContent),errors:fixtureErrors.slice()};
      })()`);
      assert.equal(state.images.length, reference.previews, fixture.name + ': SVG preview count');
      assert.equal(state.activeNodes, 0, 'SVG must stay an image, never active DOM');
      assert.equal(state.thoughtHasPreview, false, 'Incomplete thought SVG stays code');
      assert.equal(state.thoughtComplete, 'false');
      assert.equal(state.markersVisible, false, 'Protocol delimiters must not leak into the rendered answer');
      assert.deepEqual(state.errors, []);
      if (fixture.name === 'synthetic') assert.equal(state.thoughtCode, '<svg xmlns="http://www.w3.');
      for (let index = 0; index < state.images.length; index++) {
        const image = state.images[index];
        assert.equal(image.outsideFold, true, fixture.name + ': final SVG must be outside Thinking');
        assert.equal(image.hidden, false);assert.equal(image.isolated, true);
        assert.equal(image.complete, 'true');assert.ok(image.natural.every(size => size > 0));
        assert.ok(image.opaque > 100, fixture.name + ': SVG must draw visible pixels');
        assert.equal(image.code === reference.codes[index], true, 'Rendered SVG source must remain byte-identical');
        const copyCount = copied.length;
        await page(`target.querySelectorAll('.markdown-svg-preview')[${index}].nextElementSibling.querySelector('.markdown-code-copy').click()`);
        await until(() => copied.length === copyCount + 1);
        assert.equal(copied.at(-1) === reference.codes[index], true, 'Copy must preserve the exact SVG source');
      }
      if (fixture.name === 'synthetic') {
        assert.deepEqual(state.images[0].natural, [480, 320]);
        assert.deepEqual(state.images[0].pixels, {
          sun: [255, 232, 163, 255], sea: [40, 127, 158, 255],
          hull: [73, 53, 72, 255], sail: [255, 248, 236, 255],
        });
      }

      // Repeat the saved-message render after streaming and collapse Thinking:
      // final output must remain visible and decode independently of that fold.
      await page(`target.innerHTML=window.YAAMLlmOutput.formatHtml(fixture.content);
        target.querySelector('.execution-thinking').open=false;
        target.scrollTop=0;document.getElementById('chat-thread').scrollTop=0;
        Promise.all([...target.querySelectorAll('.markdown-svg-image')].map(img=>{img.loading='eager';return img.decode()}))`);
      assert.equal(await page(`(()=>{const image=target.querySelector('.markdown-svg-image');return image.getBoundingClientRect().height>0&&!image.closest('.execution-fold')})()`), true);
      await page('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
      const screenshot = path.join(screenshotRoot, `YAAM-grok-svg-${fixture.name}-${surface}.png`);
      fs.writeFileSync(screenshot, (await win.webContents.capturePage()).toPNG());
      assert.deepEqual(await page('fixtureErrors'), []);
      assert.deepEqual(attempted, [], 'This test must not make network requests');
      process.stdout.write(`PASS ${fixture.name} ${surface}: ${streamed.prefixes} streaming prefixes, final SVG decoded outside Thinking, exact copy\nSCREENSHOT ${screenshot}\n`);
    }
  }
  await cleanup();
  app.exit(0);
}).catch(async error => {
  process.stderr.write(String(error.stack || error) + '\n');
  try { await cleanup(); } catch (cleanupError) { process.stderr.write(String(cleanupError) + '\n'); }
  app.exit(1);
});
