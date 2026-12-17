/* Real preload + native project-file IPC + shared renderer, using isolated files. */
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { createOutputPreviews, guardOutputPreviewNavigation } = require('../src/main/output-preview');
const { renderContentSync } = require('../src/main/content-renderer');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-output-native-'));
const screenshotRoot = scratch;
app.setPath('userData', path.join(scratch, 'user-data'));
app.setPath('sessionData', path.join(scratch, 'session-data'));
app.commandLine.appendSwitch('disable-background-networking');
// Keep assertion failures alive through cleanup so app.exit(1) is honored.
app.on('window-all-closed', () => {});
let win;
const renderer = path.resolve(__dirname, '../src/renderer');
const pause = () => new Promise(resolve => setTimeout(resolve, 30));
async function until(check) { const end = Date.now() + 15000; while (!await check()) { if (Date.now() > end) throw new Error('Preview timed out'); await pause(); } }
const page = code => win.webContents.executeJavaScript(code, true);
const chartFrame = () => win.webContents.mainFrame.frames.find(frame => frame.name.startsWith('YAAM-output-preview-'));
const mermaid = `flowchart TD
    A([Inizio]) --> B["Trova una mappa"]
    B --> C{"La mappa è leggibile?"}
    C -- No --> D["Chiedi aiuto al pappagallo"]
    D --> C
    C -- Sì --> E["Raggiungi l'isola"]
    E --> F["Cerca il tesoro"]
    F --> G{"Hai trovato lo scrigno?"}
    G -- No --> H["Esplora un'altra zona"]
    H --> F
    G -- Sì --> I["Apri lo scrigno e festeggia!"]
    I --> L([Fine])`;

app.whenReady().then(async () => {
  ipcMain.on('engine:parse-transcript-sync', (event, source) => {
    event.returnValue = typeof source === 'string' && source.startsWith('\u001eYAAM_RENDER:')
      ? renderContentSync(JSON.parse(source.slice('\u001eYAAM_RENDER:'.length))) : { chunks: null };
  });
  const project = path.join(scratch, 'project'); fs.mkdirSync(project);
  const chartPath = path.join(project, 'grafici-casuali.html');
  fs.copyFileSync(path.join(__dirname, 'fixtures/grafici-casuali.html'), chartPath);
  const quizPath = path.join(project, 'quiz-animali.html');
  fs.copyFileSync(path.join(__dirname, 'fixtures/quiz-animali.html'), quizPath);
  const audioPath = path.join(project, 'per-elisa-ascolto.html');
  fs.copyFileSync(path.join(__dirname, 'fixtures/per-elisa-ascolto.html'), audioPath);
  const moleculePaths = ['anfetamina-3d.html','molecola-ipotetica-2d.html'].map(name=>{
    const target=path.join(project,name);fs.copyFileSync(path.join(__dirname,'fixtures',name),target);return target;
  });
  const load = createOutputPreviews({ getProjectRoot: () => project });
  const copied = [], attempted = [], previewErrors = [], resizeEventSignatures = new Set();
  ipcMain.handle('output:preview', async (event, source) => {
    if(event.senderFrame !== event.sender.mainFrame)return {ok:false};
    const result=await load(source);
    // Capture errors before a failed iframe is removed. The files themselves
    // remain byte-identical fixtures; this observer only reports diagnostics.
    if(result.ok&&moleculePaths.includes(source))result.html=`<script>addEventListener('error',event=>console.error('MOLECULE_EVENT:'+JSON.stringify({message:event.message,errorType:typeof event.error,errorName:event.error?.name??null,errorMessage:event.error?.message??null,errorString:String(event.error),filename:event.filename,lineno:event.lineno,colno:event.colno,isTrusted:event.isTrusted})));</script>`+result.html;
    return result;
  });
  ipcMain.handle('output:copy-code', (_event, source) => { copied.push(source); return {ok:true}; });
  const labels = require('./flat-translations.cjs').it;
  const doc = `<!doctype html><html data-theme="light"><head><base href="${pathToFileURL(renderer + path.sep)}"><link rel="stylesheet" href="styles.css"><script>window.t=key=>(${JSON.stringify(labels)})[key]||key;</script><style>body{margin:0;padding:24px;font:14px system-ui}main{max-width:780px;margin:auto}.surface{min-width:0}</style></head><body><main><div id="chat-thread" class="surface markdown-body"></div><div id="execution-output" class="surface markdown-body"></div></main><script src="../../node_modules/@highlightjs/cdn-assets/highlight.min.js"></script><script src="js/markdown.js"></script><script src="js/llm-output.js"></script><script src="js/output-preview.js"></script><script src="js/mermaid-preview.js"></script></body></html>`;
  fs.writeFileSync(path.join(scratch, 'preview.html'), doc);
  win = new BrowserWindow({show:false,width:900,height:1100,useContentSize:true,webPreferences:{preload:path.resolve(__dirname,'../src/main/preload.js'),contextIsolation:true,nodeIntegration:false,sandbox:true,backgroundThrottling:false}});
  win.webContents.setAudioMuted(true);
  win.webContents.on('console-message',event=>{
    if(event.message.startsWith('MOLECULE_EVENT:')) {
      const details=JSON.parse(event.message.slice('MOLECULE_EVENT:'.length));previewErrors.push(details);
      const signature=JSON.stringify(details);
      if(!resizeEventSignatures.has(signature)){resizeEventSignatures.add(signature);process.stdout.write(`BROWSER_MOLECULE_ERROR ${signature}\n`);}
    }
  });
  guardOutputPreviewNavigation(win.webContents); win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  win.webContents.session.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']}, (details,callback)=>{attempted.push(details.url);callback({cancel:true});});
  await win.loadFile(path.join(scratch, 'preview.html'));
  for(const surface of ['chat-thread','execution-output']) {
    for(const dark of [false,true]) {
      await page(`document.documentElement.dataset.theme=${JSON.stringify(dark?'dark':'light')}`);
      for(const source of moleculePaths) {
        previewErrors.length=0;
        win.setContentSize(900,1100);
        const reference=`visualize${JSON.stringify({path:source})}`;
        await page(`document.querySelectorAll('.surface').forEach(el=>el.replaceChildren());document.getElementById(${JSON.stringify(surface)}).innerHTML=window.YAAMLlmOutput.formatHtml(${JSON.stringify(reference)});`);
        await until(async()=>await page(`document.querySelector('.markdown-artifact-preview')?.getAttribute('aria-busy')==='false'`));
        await pause();await pause();
        const frame=chartFrame();assert.ok(frame,`${path.basename(source)} failed: ${JSON.stringify(previewErrors)}`);
        assert.equal(await frame.executeJavaScript(`typeof window.YAAM+':'+typeof require`),'undefined:undefined');
        assert.equal(await page(`document.querySelector('iframe.markdown-artifact-frame').contentDocument===null`),true);
        if(source.endsWith('anfetamina-3d.html')) {
          const canvasState = () => frame.executeJavaScript(`(()=>{const canvas=document.querySelector('canvas');const pixels=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;let hash=2166136261,visible=0;for(let i=0;i<pixels.length;i+=4){if(pixels[i+3])visible++;hash=Math.imul(hash^pixels[i],16777619);hash=Math.imul(hash^pixels[i+1],16777619);hash=Math.imul(hash^pixels[i+2],16777619);hash=Math.imul(hash^pixels[i+3],16777619)}return {hash:hash>>>0,visible,width:canvas.width,height:canvas.height,cssWidth:canvas.getBoundingClientRect().width,status:document.querySelector('[data-status]').textContent,nitrogen:getComputedStyle(document.querySelector('.atom-n')).backgroundColor,overflow:document.documentElement.scrollWidth>innerWidth+1}})()`);
          const initial=await canvasState();assert.ok(initial.visible>1000);assert.ok(initial.width>400&&initial.height>=300);assert.equal(initial.overflow,false);assert.notEqual(initial.nitrogen,'rgba(0, 0, 0, 0)');
          await frame.executeJavaScript(`document.querySelector('[data-turn="left"]').click()`,true);
          const rotated=await canvasState();assert.notEqual(rotated.hash,initial.hash);assert.equal(rotated.status,'Ruota verso sinistra');
          await frame.executeJavaScript(`document.querySelector('[data-zoom="in"]').click()`,true);
          const zoomed=await canvasState();assert.notEqual(zoomed.hash,rotated.hash);assert.ok(zoomed.visible>rotated.visible);assert.equal(zoomed.status,'Zoom 115%');
          win.setContentSize(410,800);
          await until(async()=>(await canvasState()).cssWidth<350);
          const narrow=await canvasState();assert.ok(narrow.visible>1000);assert.equal(narrow.overflow,false);assert.ok(narrow.width<initial.width);
          await frame.executeJavaScript(`document.querySelector('[data-turn="up"]').click()`,true);
          assert.notEqual((await canvasState()).hash,narrow.hash);
          if(surface==='chat-thread'&&!dark) {
            await frame.executeJavaScript(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);
            await page(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);
            fs.writeFileSync(path.join(screenshotRoot,'YAAM-molecule-3d-preview.png'),(await win.webContents.capturePage()).toPNG());
          }
        } else {
          const moleculeState=()=>frame.executeJavaScript(`(()=>{const svg=document.querySelector('svg');return {bonds:svg.querySelectorAll('line.bond').length,oxygen:[...svg.querySelectorAll('text.oxygen')].map(node=>node.textContent).join(''),formula:document.querySelector('h3').textContent,fill:getComputedStyle(svg.querySelector('text.oxygen')).fill,stroke:getComputedStyle(svg.querySelector('line.bond')).stroke,width:svg.getBoundingClientRect().width,height:svg.getBoundingClientRect().height,viewBox:svg.getAttribute('viewBox'),overflow:document.documentElement.scrollWidth>innerWidth+1}})()`);
          const initial=await moleculeState();assert.equal(initial.bonds,19);assert.equal(initial.oxygen,'OOOOHO');assert.match(initial.formula,/C₁₂H₂₀O₅/);assert.ok(initial.width>400&&initial.height>100);assert.equal(initial.overflow,false);assert.notEqual(initial.fill,initial.stroke);
          // The 2D figure has no controls: resizing is its reactive behavior.
          win.setContentSize(410,800);
          await until(async()=>{const state=await moleculeState();return state.width<350 && state.viewBox!==initial.viewBox;});
          const narrow=await moleculeState();assert.equal(narrow.bonds,19);assert.equal(narrow.oxygen,initial.oxygen);assert.notEqual(narrow.viewBox,initial.viewBox);assert.ok(narrow.height<initial.height);assert.equal(narrow.overflow,false);
          if(surface==='chat-thread'&&!dark) {
            await frame.executeJavaScript(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);
            await page(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);
            fs.writeFileSync(path.join(screenshotRoot,'YAAM-molecule-2d-preview.png'),(await win.webContents.capturePage()).toPNG());
          }
        }
        assert.equal(await page(`document.querySelectorAll('.markdown-preview-status.is-error').length`),0);
        assert.deepEqual(previewErrors, [], `${path.basename(source)} must resize without browser errors`);
        assert.equal(await page(`document.body.scrollWidth>innerWidth+1`),false);assert.deepEqual(attempted,[]);
        process.stdout.write(`PASS ${surface}: ${path.basename(source)} ${dark?'dark':'light'} draws, responds to controls/resize, stays narrow and isolated\n`);
      }
    }
  }
  win.setContentSize(900,1100);
  const marker = `visualize${JSON.stringify({path:chartPath})}`;
  for (const surface of ['chat-thread','execution-output']) {
    await page(`document.documentElement.dataset.theme=${JSON.stringify(surface==='execution-output'?'dark':'light')}`);
    await page(`document.querySelectorAll('.surface').forEach(el=>el.replaceChildren());document.getElementById(${JSON.stringify(surface)}).innerHTML=window.YAAMLlmOutput.formatHtml(${JSON.stringify(marker)});`);
    await until(async()=>await page(`document.querySelector('.markdown-artifact-preview')?.getAttribute('aria-busy')==='false'`));
    const frame = chartFrame(); assert.ok(frame);
    const geometry = await frame.executeJavaScript(`(()=>({charts:document.querySelectorAll('svg.chart').length,pie:document.querySelectorAll('[data-pie] path').length,bars:document.querySelectorAll('[data-histogram] rect[data-tooltip]').length,marks:document.querySelectorAll('[data-timeline] circle').length,labels:document.body.textContent,colors:[...document.querySelectorAll('[data-pie] path')].map(p=>getComputedStyle(p).fill),native:typeof window.YAAM,node:typeof require,overflow:document.documentElement.scrollWidth>innerWidth+1}))()`);
    assert.equal(geometry.charts,3); assert.equal(geometry.pie,5); assert.equal(geometry.bars,6); assert.equal(geometry.marks,5);
    assert.match(geometry.labels,/Cioccolato/);assert.match(geometry.labels,/Tempo di attesa/);assert.match(geometry.labels,/Lancio del progetto/);
    assert.ok(geometry.colors.every(color=>color!=='rgb(0, 0, 0)'));assert.equal(new Set(geometry.colors).size,5);
    assert.equal(geometry.native,'undefined');assert.equal(geometry.node,'undefined');assert.equal(geometry.overflow,false);
    assert.equal(await frame.executeJavaScript(`getComputedStyle(document.body).color`),surface==='execution-output'?'rgb(230, 237, 243)':'rgb(36, 41, 47)');
    assert.equal(await page(`(()=>{try{return document.querySelector('iframe.markdown-artifact-frame').contentWindow.document.body.textContent}catch{return 'isolated'}})()`),'isolated');
    if(surface==='chat-thread')fs.writeFileSync(path.join(screenshotRoot,'YAAM-charts-preview.png'),(await win.webContents.capturePage()).toPNG());
    process.stdout.write(`PASS ${surface}: real chart HTML, three plots, palette, opaque frame and preload IPC\n`);
  }
  win.setContentSize(410,800);
  await until(async()=>await chartFrame().executeJavaScript(`document.querySelector('[data-pie]').getBoundingClientRect().width<350`));
  assert.equal(await chartFrame().executeJavaScript(`document.documentElement.scrollWidth<=innerWidth+1`),true);
  process.stdout.write('PASS narrow HTML chart layout\n');

  for(const surface of ['chat-thread','execution-output']) {
    await page(`document.querySelectorAll('.surface').forEach(el=>el.replaceChildren());document.getElementById(${JSON.stringify(surface)}).innerHTML=window.YAAMLlmOutput.formatHtml(${JSON.stringify('```mermaid\n'+mermaid+'\n```')});`);
    await until(async()=>await page(`Boolean(document.querySelector('img.markdown-mermaid-image')?.complete && document.querySelector('img.markdown-mermaid-image')?.naturalWidth)`));
    const result=await page(`(()=>{const image=document.querySelector('img.markdown-mermaid-image');const block=document.querySelector('.markdown-code-block');block.querySelector('button').click();return {size:[image.naturalWidth,image.naturalHeight],source:block.querySelector('code').textContent,active:document.getElementById(${JSON.stringify(surface)}).querySelectorAll('svg,iframe,script').length,src:image.src,overflow:document.body.scrollWidth>innerWidth+1}})()`);
    assert.deepEqual(result.source,mermaid);assert.equal(result.active,0);assert.equal(result.overflow,false);assert.ok(result.size.every(size=>size>100), JSON.stringify({size:result.size,svg:decodeURIComponent(result.src.split(',').slice(1).join(',')).slice(0,1200)}));
    await until(()=>copied.at(-1)===mermaid);
    if(surface==='chat-thread')fs.writeFileSync(path.join(screenshotRoot,'YAAM-mermaid-preview.png'),(await win.webContents.capturePage()).toPNG());
    process.stdout.write(`PASS ${surface}: treasure-hunt Mermaid decoded and exact source copied\n`);
  }

  const answers = {
    'A quale gruppo appartiene il delfino?': 'Mammiferi',
    'Quante braccia ha un polpo?': 'Otto',
    'Quale di questi uccelli non può volare?': 'Pinguino',
    'Quale di questi animali nasce da un bruco?': 'Farfalla',
    'Quale animale è famoso per il suo lunghissimo collo?': 'Giraffa',
  };
  const quizMarker = `visualize${JSON.stringify({path:quizPath})}`;
  for (const surface of ['chat-thread','execution-output']) {
    const dark = surface === 'execution-output';
    await page(`document.documentElement.dataset.theme=${JSON.stringify(dark ? 'dark' : 'light')};document.querySelectorAll('.surface').forEach(el=>el.replaceChildren());document.getElementById(${JSON.stringify(surface)}).innerHTML=window.YAAMLlmOutput.formatHtml(${JSON.stringify(quizMarker)});`);
    await until(async()=>await page(`document.querySelector('.markdown-artifact-preview')?.getAttribute('aria-busy')==='false'`));
    const frame = chartFrame(); assert.ok(frame);
    const state = await frame.executeJavaScript(`(()=>({radios:document.querySelectorAll('input[type="radio"]').length,disabled:document.querySelector('[data-action]').disabled,question:document.querySelector('[data-question]').textContent,score:document.querySelector('[data-score]').textContent,overflow:document.documentElement.scrollWidth>innerWidth+1,color:getComputedStyle(document.body).color,native:typeof window.YAAM,node:typeof require}))()`);
    assert.equal(state.radios, 4); assert.equal(state.disabled, true); assert.ok(answers[state.question]); assert.equal(state.score,'Punteggio: 0 / 5');
    assert.equal(state.overflow,false);assert.equal(state.color,dark?'rgb(230, 237, 243)':'rgb(36, 41, 47)');assert.equal(state.native,'undefined');assert.equal(state.node,'undefined');
    assert.equal(await page(`(()=>{const frame=document.querySelector('iframe.markdown-artifact-frame');return !frame.sandbox.contains('allow-same-origin')&&frame.contentDocument===null&&document.body.scrollWidth<=innerWidth+1})()`),true);
    const seen = new Set();
    for (let i = 0; i < 5; i++) {
      const selected = await frame.executeJavaScript(`(()=>{const answers=${JSON.stringify(answers)};const question=document.querySelector('[data-question]').textContent;const input=[...document.querySelectorAll('input[type="radio"]')].find(el=>${i === 0 ? 'el.value!==answers[question]' : 'el.value===answers[question]'});input.click();return {question,enabled:!document.querySelector('[data-action]').disabled,position:document.querySelector('[data-position]').textContent}})()`);
      seen.add(selected.question); assert.equal(selected.enabled,true);assert.equal(selected.position,`Domanda ${i+1} di 5`);
      // Use the native button click path: dispatching a synthetic submit event
      // would conceal regressions in the iframe's sandbox form permissions.
      const confirmed = await frame.executeJavaScript(`(()=>{document.querySelector('[data-action]').click();return {visible:!document.querySelector('[data-feedback]').hidden,feedback:document.querySelector('[data-feedback]').textContent,score:document.querySelector('[data-score]').textContent,progress:document.querySelector('[role="progressbar"]').getAttribute('aria-valuenow'),disabled:[...document.querySelectorAll('input[type="radio"]')].every(el=>el.disabled),action:document.querySelector('[data-action]').textContent}})()`);
      assert.equal(confirmed.visible,true,`Quiz submit must invoke the real handler: ${JSON.stringify(confirmed)}`);
      assert.match(confirmed.feedback,i===0?/Risposta errata/:/Risposta corretta/);assert.equal(confirmed.score,`Punteggio: ${i} / 5`);assert.equal(confirmed.progress,String(i+1));assert.equal(confirmed.disabled,true);
      assert.equal(confirmed.action,i===4?'Vedi il risultato':'Prossima domanda');
      if(surface==='chat-thread'&&i===0) {
        // Native DOM checks complete before Chromium necessarily paints the
        // iframe. Capture the confirmed answer after both documents repaint.
        await frame.executeJavaScript(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);
        await page(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);
        fs.writeFileSync(path.join(screenshotRoot,'YAAM-quiz-preview.png'),(await win.webContents.capturePage()).toPNG());
      }
      await frame.executeJavaScript(`document.querySelector('[data-action]').click()`);
    }
    assert.equal(seen.size,5);
    const completed = await frame.executeJavaScript(`(()=>({result:!document.querySelector('[data-result]').hidden,game:document.querySelector('[data-game]').hidden,summary:document.querySelector('[data-summary]').textContent,score:document.querySelector('[data-score]').textContent,progress:document.querySelector('.progress-bar').style.width,overflow:document.documentElement.scrollWidth>innerWidth+1}))()`);
    assert.equal(completed.result,true);assert.equal(completed.game,true);assert.match(completed.summary,/4 risposte corrette su 5/);assert.equal(completed.score,'Punteggio: 4 / 5');assert.equal(completed.progress,'100%');assert.equal(completed.overflow,false);
    const restarted = await frame.executeJavaScript(`(()=>{document.querySelector('[data-restart]').click();return {result:document.querySelector('[data-result]').hidden,game:!document.querySelector('[data-game]').hidden,score:document.querySelector('[data-score]').textContent,progress:document.querySelector('[role="progressbar"]').getAttribute('aria-valuenow'),position:document.querySelector('[data-position]').textContent,radios:document.querySelectorAll('input[type="radio"]:not(:disabled)').length,checked:document.querySelectorAll('input[type="radio"]:checked').length,disabled:document.querySelector('[data-action]').disabled}})()`);
    assert.deepEqual(restarted,{result:true,game:true,score:'Punteggio: 0 / 5',progress:'0',position:'Domanda 1 di 5',radios:4,checked:0,disabled:true});
    process.stdout.write(`PASS ${surface}: real quiz native submit, 4/5 score, restart, ${dark?'dark':'light'} narrow layout and opaque preload isolation\n`);
  }

  const audioMarker = `visualize${JSON.stringify({path:audioPath})}`;
  for (const surface of ['chat-thread','execution-output']) {
    const dark = surface === 'execution-output';
    await page(`document.documentElement.dataset.theme=${JSON.stringify(dark ? 'dark' : 'light')};document.querySelectorAll('.surface').forEach(el=>el.replaceChildren());document.getElementById(${JSON.stringify(surface)}).innerHTML=window.YAAMLlmOutput.formatHtml(${JSON.stringify(audioMarker)});`);
    await until(async()=>await page(`document.querySelector('.markdown-artifact-preview')?.getAttribute('aria-busy')==='false'`));
    const frame = chartFrame();assert.ok(frame);
    const initial = await frame.executeJavaScript(`(()=>({label:document.querySelector('[data-action="play"]').textContent,time:document.querySelector('[data-time]').textContent,status:document.querySelector('[data-status]').textContent,progress:document.querySelector('[role="progressbar"]').getAttribute('aria-valuenow'),native:typeof window.YAAM,node:typeof require,overflow:document.documentElement.scrollWidth>innerWidth+1}))()`);
    assert.match(initial.label,/Ascolta/);assert.equal(initial.time,'0:00 / 0:08');assert.equal(initial.status,'');assert.equal(initial.progress,'0');assert.equal(initial.native,'undefined');assert.equal(initial.node,'undefined');assert.equal(initial.overflow,false);
    assert.equal(win.webContents.isAudioMuted(),true);
    assert.equal(await page(`(()=>{const frame=document.querySelector('iframe.markdown-artifact-frame');return !frame.sandbox.contains('allow-same-origin')&&frame.contentDocument===null})()`),true);
    // Observe the actual AudioContext without changing playback, time, decoded
    // audio, or the fixture. The click receives Chromium's real user-gesture
    // flag so autoplay gating matches an explicit press of Ascolta.
    await frame.executeJavaScript(`(()=>{const resume=AudioContext.prototype.resume;AudioContext.prototype.resume=function(...args){window.__previewAudioContext=this;return resume.apply(this,args)}})()`);
    const clickPlay = () => frame.executeJavaScript(`document.querySelector('[data-action="play"]').click()`,true);
    const audioState = () => frame.executeJavaScript(`(()=>({label:document.querySelector('[data-action="play"]').textContent,time:document.querySelector('[data-time]').textContent,status:document.querySelector('[data-status]').textContent,progress:Number(document.querySelector('[role="progressbar"]').getAttribute('aria-valuenow')),fill:parseFloat(document.querySelector('.progress-bar').style.width),state:window.__previewAudioContext?.state,currentTime:window.__previewAudioContext?.currentTime,disabled:document.querySelector('[data-action="play"]').disabled}))()`);
    await clickPlay();
    await until(async()=>{const state=await audioState();assert.equal(state.status,'',`Audio playback error: ${state.status}`);return state.state==='running'&&/Pausa/.test(state.label)&&state.progress>=13});
    const running=await audioState();assert.match(running.time,/^0:0[1-7] \/ 0:08$/);assert.ok(running.currentTime>0);assert.ok(running.fill>0&&running.fill<100);assert.equal(running.disabled,false);
    if(surface==='chat-thread') {
      await frame.executeJavaScript(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);
      await page(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);
      fs.writeFileSync(path.join(screenshotRoot,'YAAM-audio-preview.png'),(await win.webContents.capturePage()).toPNG());
    }
    await clickPlay();
    const paused=await audioState();assert.match(paused.label,/Riprendi/);assert.equal(paused.status,'');
    await new Promise(resolve=>setTimeout(resolve,350));
    const stillPaused=await audioState();assert.equal(stillPaused.progress,paused.progress);assert.equal(stillPaused.time,paused.time);assert.equal(stillPaused.fill,paused.fill);
    await clickPlay();
    await until(async()=>{const state=await audioState();return /Pausa/.test(state.label)&&state.progress>paused.progress});
    await until(async()=>/Riascolta/.test((await audioState()).label));
    const ended=await audioState();assert.equal(ended.progress,100);assert.equal(ended.fill,100);assert.equal(ended.time,'0:08 / 0:08');assert.equal(ended.status,'');
    await clickPlay();
    await until(async()=>{const state=await audioState();return /Pausa/.test(state.label)&&state.progress>0&&state.progress<20});
    const replayed=await audioState();assert.equal(replayed.state,'running');assert.equal(replayed.status,'');assert.match(replayed.time,/^0:00 \/ 0:08$/);
    await clickPlay();
    await frame.executeJavaScript(`window.__previewAudioContext.close()`);
    assert.equal(frame.url,'about:srcdoc');assert.deepEqual(attempted,[]);
    process.stdout.write(`PASS ${surface}: real inline MP3 WebAudio runs muted, progresses, pauses, resumes, ends and replays without network\n`);
  }

  // Mermaid: a published .mmd file renders through the same figure as a fenced
  // block, and HTML that loads Mermaid from a CDN gets the bundled library offline.
  const mermaidFile = path.join(project, 'flusso-casuale.mmd');
  fs.writeFileSync(mermaidFile, 'flowchart TD\n    S(["Inizio"]) --> Q{"Piove?"}\n    Q -->|"Sì"| A["Prendi l\'ombrello"]\n    Q -->|"No"| B["Esci a piedi"]\n    A --> F(["Fine"])\n    B --> F\n');
  const mermaidSource = fs.readFileSync(mermaidFile, 'utf8').replace(/\n$/, '');
  for (const surface of ['chat-thread','execution-output']) {
    const dark = surface === 'execution-output';
    const citation = `:codex-file-citation{path=${JSON.stringify(mermaidFile)} purpose="output"}`;
    await page(`document.documentElement.dataset.theme=${JSON.stringify(dark?'dark':'light')};document.querySelectorAll('.surface').forEach(el=>el.replaceChildren());document.getElementById(${JSON.stringify(surface)}).innerHTML=window.YAAMLlmOutput.formatHtml(${JSON.stringify(citation)});`);
    await until(async()=>await page(`document.querySelector('.markdown-artifact-preview')?.getAttribute('aria-busy')==='false'`));
    await until(async()=>await page(`Boolean(document.querySelector('.markdown-artifact-preview img.markdown-mermaid-image')?.complete && document.querySelector('.markdown-artifact-preview img.markdown-mermaid-image')?.naturalWidth)`));
    const result=await page(`(()=>{const figure=document.querySelector('.markdown-artifact-preview');const image=figure.querySelector('img.markdown-mermaid-image');const block=figure.querySelector('.markdown-code-block');block.querySelector('button').click();const labels=[...new DOMParser().parseFromString(decodeURIComponent(image.src.slice(image.src.indexOf(',')+1)),'image/svg+xml').querySelectorAll('text')].map(n=>n.textContent).join(' ');return {size:[image.naturalWidth,image.naturalHeight],source:block.querySelector('code').textContent,labels,captions:[...figure.querySelectorAll('figcaption')].map(n=>n.textContent),footer:figure.querySelector('.markdown-preview-path')?.textContent||'',active:figure.querySelectorAll('svg,iframe,script').length,errors:document.querySelectorAll('.markdown-preview-status.is-error').length,overflow:document.body.scrollWidth>innerWidth+1}})()`);
    assert.equal(result.source,mermaidSource);assert.equal(result.active,0);assert.equal(result.errors,0);assert.equal(result.overflow,false);
    assert.ok(result.size.every(size=>size>100),JSON.stringify(result.size));
    assert.match(result.labels.replace(/\s/g,''),/Piove\?/);assert.match(result.labels,/ombrello/);
    assert.deepEqual(result.captions,['flusso-casuale.mmd']);assert.ok(result.footer.includes(mermaidFile),result.footer);
    await until(()=>copied.at(-1)===mermaidSource);
    if(surface==='chat-thread')fs.writeFileSync(path.join(screenshotRoot,'YAAM-mermaid-file-preview.png'),(await win.webContents.capturePage()).toPNG());
    process.stdout.write(`PASS ${surface}: published .mmd file renders the diagram above its exact copyable source\n`);
  }
  const cdnPages = {
    'mermaid-cdn-script.html': `<!doctype html><html><head><meta charset="utf-8"><script src="https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js"></script></head><body><h2>Flusso via CDN</h2><pre class="mermaid">flowchart LR\n  A["Sveglia"] --> B{"Caffè pronto?"}\n  B -->|Sì| C["Bevi"]\n  B -->|No| D["Prepara"]\n  D --> C</pre><script>mermaid.initialize({startOnLoad:true,securityLevel:'strict'});</script></body></html>`,
    'mermaid-cdn-module.html': `<!doctype html><html><head><meta charset="utf-8"></head><body><h2>Flusso via ESM</h2><div class="mermaid">sequenceDiagram\n  Alice->>Bob: Ciao Bob!\n  Bob-->>Alice: Ciao Alice!</div><script type="module">import mermaid from 'https://cdn.jsdelivr.net/npm/mermaid@11.4.1/dist/mermaid.esm.min.mjs';mermaid.initialize({startOnLoad:false});await mermaid.run();document.body.dataset.rendered='yes';</script></body></html>`,
  };
  for (const [name, source] of Object.entries(cdnPages)) {
    const target = path.join(project, name); fs.writeFileSync(target, source);
    await page(`document.documentElement.dataset.theme='light';document.querySelectorAll('.surface').forEach(el=>el.replaceChildren());document.getElementById('chat-thread').innerHTML=window.YAAMLlmOutput.formatHtml(${JSON.stringify('visualize'+JSON.stringify({path:target})+'')});`);
    await until(async()=>await page(`document.querySelector('.markdown-artifact-preview')?.getAttribute('aria-busy')==='false'`));
    const frame=chartFrame();assert.ok(frame,name);
    await until(async()=>await frame.executeJavaScript(`document.querySelectorAll('svg').length>0&&document.querySelector('svg').getBoundingClientRect().width>100`));
    const state=await frame.executeJavaScript(`(()=>{const svg=document.querySelector('svg');return {svgs:document.querySelectorAll('svg').length,text:svg.textContent,width:svg.getBoundingClientRect().width,height:svg.getBoundingClientRect().height,global:typeof window.mermaid,native:typeof window.YAAM,node:typeof require,cdn:[...document.scripts].some(s=>/cdn\\.jsdelivr|unpkg|cdnjs|esm\\.sh/.test(s.src)),overflow:document.documentElement.scrollWidth>innerWidth+1}})()`);
    assert.ok(state.svgs>=1&&state.width>100&&state.height>50,JSON.stringify(state));
    assert.match(state.text,name.includes('script')?/Caffè pronto\?/:/Ciao Bob!/);
    assert.equal(state.global,'object');assert.equal(state.native,'undefined');assert.equal(state.node,'undefined');assert.equal(state.cdn,false);assert.equal(state.overflow,false);
    assert.equal(await page(`document.querySelectorAll('.markdown-preview-status.is-error').length`),0);
    assert.deepEqual(attempted,[]);
    if(name.includes('script'))fs.writeFileSync(path.join(screenshotRoot,'YAAM-mermaid-cdn-preview.png'),(await win.webContents.capturePage()).toPNG());
    process.stdout.write(`PASS chat-thread: ${name} renders real Mermaid from the bundled library without network\n`);
  }

  const hostile = path.join(project,'hostile.html');
  fs.writeFileSync(hostile,`<h2>Isolated chart</h2><script>try{parent.document.body.dataset.escaped='yes'}catch{};fetch('https://preview-test.invalid/data').catch(()=>{});addEventListener('securitypolicyviolation',event=>{if(event.effectiveDirective==='form-action')document.body.dataset.formBlocked='yes'});addEventListener('submit',()=>{document.body.dataset.formHandler='yes'});</script><img src="https://preview-test.invalid/pixel"><button id="navigate" onclick="location.href='https://preview-test.invalid/navigate'">Navigate</button><form method="POST" action="https://preview-test.invalid/post"><input name="payload" value="test-only"><button id="post" type="submit">Send</button></form>`);
  await page(`document.querySelectorAll('.surface').forEach(el=>el.replaceChildren());document.getElementById('chat-thread').innerHTML=window.YAAMLlmOutput.formatHtml(${JSON.stringify('visualize'+JSON.stringify({path:hostile})+'')});`);
  await until(async()=>await page(`document.querySelector('.markdown-artifact-preview')?.getAttribute('aria-busy')==='false'`));
  await chartFrame().executeJavaScript(`document.getElementById('navigate').click()`);
  await pause();await pause();
  assert.equal(await page(`document.body.dataset.escaped || ''`),'');assert.equal(chartFrame().url,'about:srcdoc');
  await chartFrame().executeJavaScript(`document.getElementById('post').click()`);
  await until(async()=>await chartFrame().executeJavaScript(`document.body.dataset.formBlocked==='yes'`));
  assert.equal(await chartFrame().executeJavaScript(`document.body.dataset.formHandler`),'yes');
  assert.equal(chartFrame().url,'about:srcdoc');
  assert.equal(await page(`document.querySelector('iframe.markdown-artifact-frame').sandbox.contains('allow-same-origin')`),false);
  assert.deepEqual(attempted,[]);
  process.stdout.write('PASS generated HTML cannot read parent, use native APIs, fetch resources, POST forms or navigate away\n');
  // A complex self-contained page: storage, cookies, eval, WebAssembly, a blob
  // worker, an ES module, canvas and a local data: fetch, all offline.
  const complex = path.join(project,'complex.html');
  fs.writeFileSync(complex,`<!doctype html><html><head><title>Complex</title><style>.ok{color:green}</style></head><body><h1 class="ok">Complex page</h1><canvas id="c" width="40" height="20"></canvas><button id="boom">Boom</button><script>
const results={};localStorage.setItem('score','42');localStorage.best='7';sessionStorage.setItem('s','1');
results.storage=localStorage.getItem('score')+'/'+localStorage.best+'/'+sessionStorage.getItem('s')+'/'+localStorage.length;
document.cookie='theme=dark; path=/';document.cookie='lang=it';document.cookie='gone=1; max-age=0';results.cookie=document.cookie;
results.evaluated=eval('6*7')+new Function('a','b','return a+b')(1,2);
results.wasm=new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array([0,97,115,109,1,0,0,0,1,7,1,96,2,127,127,1,127,3,2,1,0,7,7,1,3,97,100,100,0,0,10,9,1,7,0,32,0,32,1,106,11]))).exports.add(20,22);
const context=document.getElementById('c').getContext('2d');context.fillStyle='#ff0000';context.fillRect(0,0,10,10);results.canvas=context.getImageData(1,1,1,1).data[0];
document.getElementById('boom').onclick=()=>{throw new Error('interaction failure')};window.results=results;
const worker=new Worker(URL.createObjectURL(new Blob(['onmessage=e=>postMessage(e.data*2)'],{type:'text/javascript'})));worker.onmessage=e=>{results.worker=e.data;document.body.dataset.worker='done'};worker.postMessage(21);
fetch('data:text/plain,inline').then(r=>r.text()).then(text=>{results.fetch=text;document.body.dataset.fetch='done'});
</script><script type="module">import value from 'data:text/javascript,export default 5';window.results.module=value;document.body.dataset.module='done';</script></body></html>`);
  await page(`document.querySelectorAll('.surface').forEach(el=>el.replaceChildren());document.getElementById('chat-thread').innerHTML=window.YAAMLlmOutput.formatHtml(${JSON.stringify('\ue200visualize\ue202'+JSON.stringify({path:complex})+'\ue201')});`);
  await until(async()=>await page(`document.querySelector('.markdown-artifact-preview')?.getAttribute('aria-busy')==='false'`));
  await until(async()=>await chartFrame()?.executeJavaScript(`document.body.dataset.worker==='done'&&document.body.dataset.fetch==='done'&&document.body.dataset.module==='done'`));
  assert.deepEqual(await chartFrame().executeJavaScript('window.results'),{storage:'42/7/1/2',cookie:'theme=dark; lang=it',evaluated:45,wasm:42,canvas:255,worker:42,fetch:'inline',module:5});
  await new Promise(resolve=>setTimeout(resolve,1300));
  await chartFrame().executeJavaScript(`document.getElementById('boom').click()`);
  await pause();await pause();await pause();
  assert.equal(await page(`document.querySelectorAll('.markdown-artifact-frame').length`),1,'An interaction error must not remove a loaded page');
  assert.equal(await page(`Boolean(document.querySelector('.markdown-preview-status.is-error'))`),false);
  assert.deepEqual(attempted,[]);
  process.stdout.write('PASS complex self-contained HTML runs offline with storage, eval, WebAssembly, workers and modules\n');
  const broken = path.join(project,'broken.html');
  fs.writeFileSync(broken,'<script>missingChartLibrary.draw()</script>');
  const resizeException = path.join(project,'broken-resize-error.html');
  fs.writeFileSync(resizeException,"<script>throw new Error('ResizeObserver loop completed with undelivered notifications.')</script>");
  const promiseException = path.join(project,'broken-promise.html');
  fs.writeFileSync(promiseException,"<script>Promise.reject(new Error('Preview failed asynchronously'))</script>");
  for(const source of [path.join(project,'missing.html'),broken,resizeException,promiseException]) {
    await page(`document.querySelectorAll('.surface').forEach(el=>el.replaceChildren());document.getElementById('chat-thread').innerHTML=window.YAAMLlmOutput.formatHtml(${JSON.stringify('visualize'+JSON.stringify({path:source})+'')});`);
    await until(async()=>await page(`Boolean(document.querySelector('.markdown-preview-status.is-error'))`));
    assert.equal(await page(`document.querySelectorAll('.markdown-artifact-frame').length`),0);
    const errorKey = source === path.join(project,'missing.html')
      ? 'File not found. It may have been deleted, renamed or moved.' : 'Could not load the preview.';
    assert.equal(await page(`document.querySelector('.markdown-preview-status').textContent`),labels[errorKey]);
    assert.equal(await page(`document.querySelector('.markdown-preview-path code').textContent`),source);
  }
  process.stdout.write('PASS unavailable files and rendering errors retain the path in a localized error box\n');
  win.destroy();await fsp.rm(scratch,{recursive:true,force:true,maxRetries:5,retryDelay:100});app.exit(0);
}).catch(async error=>{process.stderr.write(`${error.stack||error}\n`);if(win&&!win.isDestroyed())win.destroy();await fsp.rm(scratch,{recursive:true,force:true,maxRetries:5,retryDelay:100}).catch(()=>{});app.exit(1);});
