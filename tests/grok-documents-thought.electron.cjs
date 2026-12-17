/* Offline regression: incomplete Grok thought drafts must not absorb later
 * tools, thought sections, or delivered Word/PDF output. Optional
 * YAAM_GROK_DOCUMENTS_CHAT_SOURCE reads an explicitly supplied {content,
 * answerText} fixture; ordinary test runs never access live conversations.
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { renderContent, stopContentRenderer } = require('../src/main/content-renderer');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-grok-documents-'));
app.setPath('userData', path.join(scratch, 'user-data'));
app.setPath('sessionData', path.join(scratch, 'session-data'));
app.commandLine.appendSwitch('disable-background-networking');
app.on('window-all-closed', () => {});
let win;
const attempted = [];
const page = code => win.webContents.executeJavaScript(code, true);
async function cleanup() {
  if (win && !win.isDestroyed()) win.destroy();
  stopContentRenderer();
  await fsp.rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

app.whenReady().then(async () => {
  const think = text => `<<<YAAM_THINK>>>\n${text}\n<<<END_YAAM_THINK>>>\n\n`;
  const tool = (name, text) => `<<<YAAM_TOOL:${name}>>>\n${text}\n<<<END_YAAM_TOOL>>>\n\n`;
  const literalExample = '<<<END_YAAM_THINK>>>\n<<<YAAM_TOOL:literal example>>>\n```xml\n<example/>\n```';
  const finalAnswer = '## Word e PDF pronti\n\nIl testo completo resta fuori dal ragionamento.\n\n' +
    ':codex-file-citation{path="/output/taccuino.docx" purpose="output"}\n\n' +
    ':codex-file-citation{path="/output/ricevuta.pdf" purpose="output"}\n\n' +
    'Dati inventati: **Marta**, limoni e delfino. Fine della risposta.';
  const commentary = 'Controllo le librerie e preparo i due documenti.';
  const fixtures = [{
    name: 'synthetic', answerText: commentary + '\n\n' + finalAnswer, thoughts: 3, tools: 3,
    content: think('Preparo il documento.\n\n```xml\n<?xml version="1.') +
      commentary + '\n\n' +
      tool('run_terminal_command', '```\npython3 -c "print(42)"\n```') +
      think('Questi delimitatori sono un esempio letterale:\n\n````text\n' + literalExample + '\n````') +
      tool('Result · run_terminal_command', '```\n42\n```') +
      think('Verifico anche il secondo file.\n\n~~~xml\n<document title="') +
      tool('write_file', '~~~\nricevuta.pdf\n~~~') + finalAnswer,
  }];
  if (process.env.YAAM_GROK_DOCUMENTS_CHAT_SOURCE) {
    const supplied = JSON.parse(fs.readFileSync(process.env.YAAM_GROK_DOCUMENTS_CHAT_SOURCE, 'utf8'));
    assert.equal(typeof supplied.content, 'string');
    assert.equal(typeof supplied.answerText, 'string');
    assert.ok(supplied.content.length <= 5000000, 'Supplied fixture is unexpectedly large');
    fixtures.push({ name: 'supplied', content: supplied.content, answerText: supplied.answerText });
  }
  const renderer = path.resolve(__dirname, '../src/renderer');
  const html = `<!doctype html><html lang="it"><head><meta charset="utf-8">
    <base href="${pathToFileURL(renderer + path.sep)}"><link rel="stylesheet" href="styles.css">
    <script>window.t=key=>key;window.fixtureErrors=[];window.copied=[];
    window.YAAM={renderContentSync:payload=>window.YAAMRenderingFixture.renderContentSync(payload),
      copyOutputCode:async source=>{copied.push(source);return {ok:true}}};
    addEventListener('error',event=>fixtureErrors.push(event.message||'Resource error: '+event.target.tagName),true);
    addEventListener('unhandledrejection',event=>fixtureErrors.push(String(event.reason)));
    </script></head><body>
    <main id="chat-output" class="chat-bubble chat-bubble-assistant"></main>
    <main id="workflow-output" class="execution-output"></main>
    <script src="js/markdown.js"></script><script src="js/llm-output.js"></script>
    </body></html>`;
  fs.writeFileSync(path.join(scratch, 'index.html'), html);
  // Markdown is rendered by the real content renderer through a test preload.
  const renderingPreload = path.join(scratch, 'rendering-preload.cjs');
  fs.writeFileSync(renderingPreload, `const {contextBridge, ipcRenderer} = require('electron');
contextBridge.exposeInMainWorld('YAAMRenderingFixture', {renderContentSync: payload => ipcRenderer.sendSync('fixture:render-content', payload)});`);
  ipcMain.on('fixture:render-content', async (event, payload) => { event.returnValue = await renderContent(payload); });
  win = new BrowserWindow({ show: false, webPreferences: {
    preload: renderingPreload, nodeIntegration: false, contextIsolation: true, sandbox: true,
    backgroundThrottling: false, partition: 'grok-documents-regression-' + process.pid,
  } });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.webContents.session.webRequest.onBeforeRequest(
    { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
    (details, callback) => { attempted.push(details.url); callback({ cancel: true }); },
  );
  await win.loadFile(path.join(scratch, 'index.html'));
  assert.equal(await page('typeof require'), 'undefined');

  for (const fixture of fixtures) {
    await page(`window.fixture=${JSON.stringify(fixture)}; void 0;`);
    // Standalone rendering is independent of transcript splitting. Compare
    // visible answer content, inline document previews and images, including
    // legacy answers that report output paths as ordinary inline code.
    const reference = await page(`(() => {
      window.reference=document.createElement('div');reference.innerHTML=renderMarkdown(fixture.answerText);
      window.describe=node=>({text:node.textContent.trim(),previews:[...node.querySelectorAll('.markdown-artifact-preview')].map(figure=>({
        path:figure.dataset.previewPath,reference:figure.querySelector('.markdown-preview-path .markdown-file-reference')?.dataset.outputLink
      })),images:[...node.querySelectorAll('img')].map(img=>({src:img.getAttribute('src'),alt:img.alt})),
        headings:[...node.querySelectorAll('h1,h2,h3,h4,h5,h6')].map(heading=>heading.textContent)});
      return describe(reference);
    })()`);
    if (fixture.name === 'synthetic') {
      assert.deepEqual(reference.previews, [
        { path: '/output/taccuino.docx', reference: '/output/taccuino.docx' },
        { path: '/output/ricevuta.pdf', reference: '/output/ricevuta.pdf' },
      ]);
    }
    for (const surface of ['chat-output', 'workflow-output']) {
      const streamed = await page(`(async () => {
        document.querySelectorAll('main').forEach(node=>node.replaceChildren());
        window.target=document.getElementById(${JSON.stringify(surface)});
        const options={groupActivity:${JSON.stringify(surface === 'chat-output')}};
        const positions=fixture.name==='synthetic'
          ? Array.from({length:fixture.content.length+1},(_,index)=>index)
          : [...new Set([0,fixture.content.length,...[...fixture.content.matchAll(/^<<<(?:END_)?YAAM_(?:THINK|TOOL(?::[^\\n]*)?)>>>/gm)]
            .flatMap(match=>[match.index,match.index+match[0].length-1,match.index+match[0].length])])].sort((a,b)=>a-b);
        for(let index=0;index<positions.length;index++){
          const source=fixture.content.slice(0,positions[index]);
          if(fixture.name==='synthetic')target.innerHTML=YAAMLlmOutput.formatHtml(source,options);
          else YAAMLlmOutput.parseTranscript(source);
          if(index%64===0)await new Promise(resolve=>setTimeout(resolve,0));
        }
        target.innerHTML=YAAMLlmOutput.formatHtml(fixture.content,options);
        const chunks=YAAMLlmOutput.parseTranscript(fixture.content);
        const answer=document.createElement('div');
        [...target.children].filter(node=>!node.classList.contains('execution-fold')).forEach(node=>answer.append(node.cloneNode(true)));
        return {prefixes:positions.length,answerMatches:YAAMLlmOutput.answerText(fixture.content)===fixture.answerText.trim(),
          thoughtCount:chunks.filter(chunk=>chunk.type==='thinking').length,toolCount:chunks.filter(chunk=>chunk.type==='tool').length,
          allComplete:chunks.every(chunk=>chunk.complete),answer:describe(answer),errors:fixtureErrors.slice(),
          activityGroups:[...target.querySelectorAll('.chat-activity')].map(group=>({open:group.open,
            thoughts:group.querySelectorAll('.execution-thinking').length,tools:group.querySelectorAll('.execution-tool').length})),
          previewsOutsideFolds:[...target.querySelectorAll('.markdown-artifact-preview')].every(figure=>!figure.closest('.execution-fold'))};
      })()`);
      assert.equal(streamed.answerMatches, true, fixture.name + ': authoritative answer text is preserved exactly');
      assert.equal(streamed.allComplete, true, fixture.name + ': every provider section closes');
      assert.equal(streamed.previewsOutsideFolds, true, 'Delivered document previews stay outside thought/tool folds');
      assert.deepEqual(streamed.answer, reference, fixture.name + ': all delivered text and media match standalone rendering');
      assert.deepEqual(streamed.errors, []);
      assert.deepEqual(streamed.activityGroups, surface === 'chat-output'
        ? [{open:false,thoughts:streamed.thoughtCount,tools:streamed.toolCount}] : []);
      if (fixture.name === 'synthetic') {
        assert.equal(streamed.thoughtCount, fixture.thoughts);
        assert.equal(streamed.toolCount, fixture.tools);
        const codeState = await page(`(() => {
          const thoughts=[...target.querySelectorAll('.execution-thinking')];
          const codes=thoughts.map(thought=>thought.querySelector('pre code').textContent);
          const visible=target.cloneNode(true);visible.querySelectorAll('pre,code').forEach(code=>code.remove());
          copied.length=0;thoughts.forEach(thought=>thought.querySelector('.markdown-code-copy').click());
          return {codes,copied:copied.slice(),markersOutsideCode:/<<<(?:END_)?YAAM_/.test(visible.textContent),
            completeness:thoughts.map(thought=>thought.querySelector('.markdown-code-block').dataset.codeComplete)};
        })()`);
        assert.deepEqual(codeState.codes, ['<?xml version="1.', literalExample, '<document title="']);
        assert.deepEqual(codeState.copied, codeState.codes, 'Copies preserve unfinished drafts and complete literal examples exactly');
        assert.equal(codeState.markersOutsideCode, false, 'Protocol syntax cannot leak outside explicitly quoted code');
        assert.deepEqual(codeState.completeness, ['false', 'true', 'false']);
      }
      await page(`target.querySelectorAll('.execution-fold').forEach(fold=>{fold.open=false}); void 0;`);
      assert.equal(await page(`(() => {const heading=target.querySelector(':scope > .markdown-body h2');return Boolean(heading&&heading.getBoundingClientRect().height>0)})()`), true);
      assert.deepEqual(await page('fixtureErrors'), []);
      assert.deepEqual(attempted, [], 'No provider calls, preview conversion or network requests');
      process.stdout.write(`PASS ${fixture.name} ${surface}: ${streamed.prefixes} stream boundaries, ${streamed.thoughtCount} thoughts, ${streamed.toolCount} tools; exact final content outside folds\n`);
    }
  }
  await cleanup();
  app.exit(0);
}).catch(async error => {
  process.stderr.write(String(error.stack || error) + '\n');
  try { await cleanup(); } catch (cleanupError) { process.stderr.write(String(cleanupError) + '\n'); }
  app.exit(1);
});
