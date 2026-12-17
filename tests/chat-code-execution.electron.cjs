/* Offline native renderer regression: all shell calls use an in-memory bridge.
 * Run: node_modules/.bin/electron tests/chat-code-execution.electron.cjs
 * No user settings, provider, application preload, shell or project files are
 * executed; a test preload only forwards Markdown to the real content renderer.
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { renderContent, stopContentRenderer } = require('../src/main/content-renderer');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-chat-code-ui-'));
const renderer = path.resolve(__dirname, '../src/renderer');
const labels = require('./flat-translations.cjs').it;
const network = [];
const screenshots = [];
app.setPath('userData', path.join(scratch, 'user-data'));
app.setPath('sessionData', path.join(scratch, 'session-data'));
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
app.on('window-all-closed', () => {});
let win;
let pageNumber = 0;
const pause = () => new Promise(resolve => setTimeout(resolve, 20));
async function until(check, label) {
  const deadline = Date.now() + 7000;
  while (!await check()) {
    if (Date.now() >= deadline) throw new Error('Timed out: ' + label);
    await pause();
  }
}
const page = (fn, ...args) => win.webContents.executeJavaScript(`(${fn.toString()})(...${JSON.stringify(args)})`, true);
const fence = (language, code, complete = true) => '```' + language + '\n' + code + (complete ? '\n```' : '');

function fixtureBridge(capabilities, translations) {
  const state = { calls: [], stops: [], requests: new Map(), errors: [], capabilityCalls: 0, subscriptions: 0 };
  let chunkListener;
  const bindings = new WeakMap();
  const owners = new Map();
  window.t = (key, vars = {}) => (translations[key] || key).replace(/\{(\w+)\}/g, (_match,name)=>vars[name]??'');
  window.addEventListener('error', event => state.errors.push(event.message));
  window.addEventListener('unhandledrejection', event => state.errors.push(String(event.reason)));
  window.YAAM = {
    renderContentSync: payload => window.YAAMRenderingFixture.renderContentSync(payload),
    codeCapabilities: async () => { state.capabilityCalls++; return capabilities; },
    runChatCode: payload => {
      state.calls.push(structuredClone(payload));
      return new Promise(resolve => state.requests.set(payload.requestId, { payload, resolve }));
    },
    stopChatCode: async requestId => {
      state.stops.push(requestId);
      const result=state.nextStopResult || { ok: true, stopped: true };state.nextStopResult=null;return result;
    },
    onChatCodeChunk: callback => {
      state.subscriptions++;chunkListener = callback;
      return () => { state.subscriptions--;if (chunkListener === callback) chunkListener = null; };
    },
    copyOutputCode: async () => ({ ok: true }),
  };
  window.YAAMChat = {
    codeTarget: block => {
      if (block.closest('.execution-tool, .execution-thinking')) return null;
      const bound = bindings.get(block.closest('.chat-msg'));
      return bound?.message.role === 'assistant' ? bound : null;
    },
  };
  window.fixture = {
    state,
    owner(id = 'chat-code-fixture') {
      if (!owners.has(id)) owners.set(id, { id, messages: [] });
      return owners.get(id);
    },
    add(id, content, { role = 'assistant', status = 'complete', ownerId = 'chat-code-fixture' } = {}) {
      const owner = this.owner(ownerId), message = { id, role, status, content };
      owner.messages.push(message);return message;
    },
    render(ownerId = 'chat-code-fixture') {
      const owner = this.owner(ownerId), thread = document.getElementById('chat-thread');
      thread.replaceChildren();
      for (const message of owner.messages) {
        const wrapper = document.createElement('div');wrapper.className = 'chat-msg chat-msg--' + message.role;wrapper.dataset.messageId = message.id;
        const bubble = document.createElement('div');bubble.className = 'chat-bubble chat-bubble-' + message.role;
        bubble.innerHTML = YAAMLlmOutput.formatHtml(message.content);wrapper.append(bubble);
        bindings.set(wrapper, { owner, message });thread.append(wrapper);
      }
      window.YAAMChatCodeExecution?.refresh(thread);
    },
    block(id, index = 0) { return document.querySelectorAll(`[data-message-id="${id}"] .markdown-code-block`)[index]; },
    button(id, index = 0) { return this.block(id, index)?.querySelector('.chat-code-run'); },
    finish(requestId, result = {}) {
      const request = state.requests.get(requestId);
      if (!request) throw new Error('Unknown simulated request');
      state.requests.delete(requestId);
      request.resolve({ ok:true, requestId, language:request.payload.language, shellId:request.payload.shellId || 'mock-shell', stdout:'', stderr:'', exitCode:0, signal:null, cancelled:false, timedOut:false, truncated:false, ...result });
    },
    chunk(requestId, sequence, stream, text) { chunkListener?.({ requestId, sequence, stream, text }); },
  };
}

async function load(capabilities) {
  const html = `<!doctype html><html lang="it" data-theme="light"><head><meta charset="utf-8"><base href="${pathToFileURL(renderer + path.sep)}"><link rel="stylesheet" href="styles.css"><style>body{margin:0;padding:16px;font:14px system-ui}.surface{max-width:760px;min-width:0;margin:auto}#chat-thread{padding:0}.chat-msg{min-width:0}#chat-thread .chat-bubble{min-width:0;max-width:100%}</style></head><body><main><div id="chat-thread" class="surface chat-thread"></div><div id="execution-output" class="surface markdown-body"></div></main><script>(${fixtureBridge.toString()})(${JSON.stringify(capabilities)},${JSON.stringify(labels)});</script><script src="js/markdown.js"></script><script src="js/llm-output.js"></script><script src="js/chat-code-execution.js"></script></body></html>`;
  const filename = path.join(scratch, `code-${++pageNumber}.html`);
  fs.writeFileSync(filename, html);
  await win.loadFile(filename);
  await until(() => page(() => Boolean(window.YAAMChatCodeExecution)), 'controller initializes');
}

async function state(id) {
  return page(id => {
    const block=fixture.block(id),button=fixture.button(id),output=block?.querySelector('.chat-code-output');
    return { button:Boolean(button),disabled:button?.disabled,action:button?.dataset.chatCodeAction,label:button?.getAttribute('aria-label'),output:output?.textContent || '',status:block?.querySelector('.chat-code-status')?.textContent || '',statusError:block?.querySelector('.chat-code-status')?.classList.contains('is-error') || false,stream:[...block?.querySelectorAll('pre.chat-code-stream') || []].map(item=>item.textContent).join('\n'),elements:output?.querySelectorAll('script,img,iframe,svg').length || 0 };
  }, id);
}

async function click(id) { await page(id => fixture.button(id).click(), id); }
async function untilButton(id, enabled = true) { await until(async () => { const value=await state(id);return value.button && value.disabled === !enabled; }, id + ' button'); }
const pass = label => process.stdout.write('PASS ' + label + '\n');
function finish(exitCode) {
  if (win && !win.isDestroyed()) win.destroy();
  stopContentRenderer();
  try { fs.rmSync(scratch, { recursive:true, force:true }); }
  catch (error) { console.error('Scratch cleanup failed: ' + error.message);exitCode=1; }
  app.exit(exitCode);
}

app.whenReady().then(async () => {
  const renderingPreload = path.join(scratch, 'rendering-preload.cjs');
  fs.writeFileSync(renderingPreload, `const {contextBridge, ipcRenderer} = require('electron');
contextBridge.exposeInMainWorld('YAAMRenderingFixture', {renderContentSync: payload => ipcRenderer.sendSync('fixture:render-content', payload)});`);
  ipcMain.on('fixture:render-content', async (event, payload) => { event.returnValue = await renderContent(payload); });
  win = new BrowserWindow({ show:false, width:860, height:900, useContentSize:true, webPreferences:{ preload:renderingPreload, contextIsolation:true, nodeIntegration:false, sandbox:true, backgroundThrottling:false, partition:'YAAM-code-test-' + Date.now() } });
  win.webContents.setWindowOpenHandler(() => ({ action:'deny' }));
  win.webContents.session.webRequest.onBeforeRequest({ urls:['http://*/*','https://*/*','ws://*/*','wss://*/*'] }, (details, callback) => { network.push(details.url);callback({ cancel:true }); });
  await load({ ok:true, platform:'darwin', languages:['bash'], shells:[] });
  // Scenarios below deliberately use only mock bridge responses.
  await runScenarios();
  await runRetainedScenarios();
  assert.deepEqual(await page(() => fixture.state.errors), []);
  assert.deepEqual(network, []);
  pass(`offline renderer suite (${process.platform}/${process.arch}); no native commands or network`);
  process.stdout.write(JSON.stringify({screenshots})+'\n');
  finish(0);
}).catch(error => { console.error(error.stack);finish(1); });

async function runScenarios() {
  const code = 'printf \'<strong>safe & literal</strong>\\n\'\n\nprintf \'second line\\n\'';
  await page((code, fence) => {
    fixture.add('ready', fence);
    fixture.add('user', fence, {role:'user'});
    fixture.add('tool', '<<<YAAM_TOOL:Shell>>>\n' + fence + '\n<<<END_YAAM_TOOL>>>');
    fixture.add('thinking', '<<<YAAM_THINK>>>\n' + fence + '\n<<<END_YAAM_THINK>>>');
    fixture.add('python', '```python\nprint("no execution")\n```');
    fixture.add('incomplete', '```bash\n' + code);
    fixture.add('streaming', fence, {status:'running'});
    fixture.render();
    document.getElementById('execution-output').innerHTML = YAAMLlmOutput.formatHtml(fence);
    YAAMChatCodeExecution.refresh(document);
  }, code, fence('bash', code));
  await untilButton('ready');
  await untilButton('incomplete', false);await untilButton('streaming', false);
  for (const id of ['user','tool','thinking','python']) assert.equal((await state(id)).button, false, id + ' cannot run');
  assert.equal(await page(() => document.querySelectorAll('#execution-output .chat-code-run').length), 0);
  assert.equal(await page(() => fixture.state.calls.length), 0);
  assert.equal(await page(() => fixture.block('ready').dataset.codeComplete), 'true');
  assert.equal(await page(() => fixture.block('incomplete').dataset.codeComplete), 'false');
  await page(() => { fixture.owner().messages.find(message=>message.id==='streaming').status='complete';fixture.render(); });
  await untilButton('streaming');
  pass('closed assistant shell fences only; no automatic execution; incomplete and streaming messages disabled');

  await click('ready');
  await until(() => page(() => fixture.state.calls.length === 1), 'one run click');
  const payload = await page(() => fixture.state.calls[0]);
  assert.deepEqual(Object.keys(payload).sort(), ['code','language','requestId']);
  assert.equal(payload.code, code);assert.equal(payload.language,'bash');assert.ok(payload.requestId);
  await until(async () => (await state('ready')).action === 'stop', 'run becomes stop');
  assert.equal(await page(() => fixture.block('ready').querySelectorAll('[data-chat-code-action="run"]').length),0);
  const stdout = '\u001b[31m<strong>safe & literal</strong>\u001b[0m\n';
  const stderr = '\u001b[33m<img src=x onerror="window.executed=true">\u001b[0m\n';
  await page((id, stdout, stderr) => {
    fixture.chunk('unknown-request',1,'stdout','SHOULD NOT APPEAR');
    fixture.chunk(id,1,'stdout',stdout);fixture.chunk(id,2,'stderr',stderr);
  }, payload.requestId, stdout, stderr);
  await until(async () => (await state('ready')).stream.includes('<strong>safe & literal</strong>'), 'stdout streamed as text');
  let rendered = await state('ready');
  assert.ok(rendered.stream.includes('<img src=x onerror="window.executed=true">'));
  assert.equal(rendered.elements,0);assert.equal(rendered.stream.includes('\u001b'),false);
  assert.equal(await page(() => window.executed === true),false);
  await page(() => fixture.render());
  await until(async () => (await state('ready')).action === 'stop' && (await state('ready')).stream.includes('safe & literal'), 'stream restored after rerender');
  assert.equal(await page(() => fixture.state.calls.length),1);
  await page(() => { fixture.add('elsewhere','Another chat',{ownerId:'other-chat'});fixture.render('other-chat'); });
  assert.equal(await page(() => document.querySelectorAll('.chat-code-run').length),0);
  await page(id => fixture.chunk(id,3,'stdout','while elsewhere\n'),payload.requestId);
  await page(() => fixture.render());
  await until(async () => (await state('ready')).stream.includes('while elsewhere'), 'background run returns with its output');
  await page((id, stdout, stderr) => fixture.finish(id,{stdout:stdout+'while elsewhere\ncompleted\n',stderr}),payload.requestId,stdout,stderr);
  await untilButton('ready');
  rendered=await state('ready');assert.ok(rendered.stream.includes('completed'));assert.equal(rendered.elements,0);
  assert.equal(rendered.stream.split('safe & literal').length-1,1,'final snapshot must not duplicate chunks');
  assert.equal(await page(() => fixture.state.stops.length),0);
  pass('exact multiline payload; stdout/stderr inert and ANSI-clean; one run persists through rerender and chat switch');
  await page(()=>{const owner=fixture.owner();owner.messages=owner.messages.filter(message=>message.id==='ready');fixture.render();document.getElementById('execution-output').replaceChildren();});
  await untilButton('ready');
  win.setContentSize(780,470);
  for (const theme of ['light','dark']) {
    await page(async theme=>{document.documentElement.dataset.theme=theme;await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));},theme);
    const screenshot=path.join(process.env.YAAM_TEST_SCREENSHOTS||(process.platform==='darwin'?'/private/tmp':os.tmpdir()),`YAAM-chat-code-execution-${theme}.png`);
    fs.writeFileSync(screenshot,(await win.webContents.capturePage()).toPNG());screenshots.push(screenshot);
  }
  win.setContentSize(860,900);

  await click('ready');
  await until(() => page(() => fixture.state.calls.length === 2), 'retry starts a new request');
  const stopped = await page(() => fixture.state.calls.at(-1).requestId);
  assert.notEqual(stopped,payload.requestId);
  await until(async () => (await state('ready')).action === 'stop', 'stop available');
  await click('ready');
  await until(() => page(id => fixture.state.stops.includes(id), stopped), 'stop bridge called');
  await page(id => fixture.finish(id,{ok:false,cancelled:true,exitCode:null,signal:'SIGTERM',stdout:'interrupted safely\n'}), stopped);
  await untilButton('ready');
  assert.match((await state('ready')).stream,/interrupted safely/);
  pass('Stop addresses only the current request and restores Run after completion');

  await click('ready');
  await until(() => page(() => fixture.state.calls.length === 3), 'failure request starts');
  const failed = await page(() => fixture.state.calls.at(-1).requestId);
  await page(id => fixture.finish(id,{ok:false,exitCode:2,stderr:'command failed <script>window.executed=true</script>\n'}),failed);
  await untilButton('ready');
  rendered=await state('ready');assert.match(rendered.stream,/command failed <script>/);assert.equal(rendered.elements,0);
  assert.match(rendered.status,/2/,'nonzero exit code is visible');
  await click('ready');
  await until(() => page(() => fixture.state.calls.length === 4), 'bridge error request starts');
  const rejected = await page(() => fixture.state.calls.at(-1).requestId);
  await page(id => fixture.finish(id,{ok:false,exitCode:null,errorKey:'Could not run the code.',detail:'Simulated unavailable shell'}),rejected);
  await untilButton('ready');
  assert.ok((await state('ready')).status.trim());
  assert.equal(await page(() => fixture.state.errors.length),0);
  pass('nonzero exit and bridge errors remain inline; output markup never executes');

  const longText = 'long-output-' + 'x'.repeat(1600) + '\n';
  await click('ready');
  await until(() => page(() => fixture.state.calls.length === 5), 'layout request starts');
  const narrow = await page(() => fixture.state.calls.at(-1).requestId);
  await page((id,text) => fixture.finish(id,{stdout:text}),narrow,longText);
  await untilButton('ready');
  win.setContentSize(340,760);
  for (const theme of ['light','dark']) {
    await page(theme => document.documentElement.dataset.theme=theme,theme);
    await until(() => page(() => document.documentElement.clientWidth === 340), 'narrow viewport');
    const layout=await page(() => {
      const block=fixture.block('ready'),stream=block.querySelector('pre.chat-code-stream'),output=block.querySelector('.chat-code-output');
      return {bodyWidth:document.body.scrollWidth,viewport:innerWidth,blockWidth:block.getBoundingClientRect().width,outputWidth:output.getBoundingClientRect().width,streamClient:stream.clientWidth,streamScroll:stream.scrollWidth,overflow:getComputedStyle(stream).overflowX,text:stream.textContent};
    });
    assert.ok(layout.bodyWidth<=layout.viewport+1,JSON.stringify(layout));assert.ok(layout.outputWidth<=layout.blockWidth+1);
    assert.ok(layout.streamScroll>layout.streamClient);assert.match(layout.overflow,/auto|scroll/);assert.equal(layout.text,longText);
  }
  pass('long output scrolls inside its panel at 340px in light and dark themes');

  // Windows coverage exercises capabilities rather than claiming a Windows run.
  await load({ok:true,platform:'win32',languages:['cmd','powershell'],shells:[]});
  await page((cmd,powershell) => {fixture.add('cmd',cmd);fixture.add('powershell',powershell);fixture.add('unavailable','```bash\necho unavailable\n```');fixture.render();},fence('cmd','echo Windows\r\necho second'),fence('powershell','Write-Output "PowerShell"\n$answer = 42'));
  for (const language of ['cmd','powershell']) {
    await untilButton(language);await click(language);
    await until(() => page(language=>fixture.state.calls.some(call=>call.language===language),language),language+' request');
    const call=await page(language=>fixture.state.calls.find(call=>call.language===language),language);
    assert.equal(call.language,language);
    assert.equal(call.code,language==='cmd'?'echo Windows\necho second':'Write-Output "PowerShell"\n$answer = 42');
    await page(id=>fixture.finish(id,{stdout:'mock '+id+'\n'}),call.requestId);await untilButton(language);
  }
  const unavailable=await state('unavailable');assert.ok(!unavailable.button||unavailable.disabled,'capability does not permit Bash');
  assert.equal(await page(()=>fixture.state.calls.length),2);
  await click('cmd');
  await until(()=>page(()=>fixture.state.calls.length===3),'stop-failure request starts');
  const cannotStop=await page(()=>fixture.state.calls.at(-1).requestId);
  const forget=await page(async()=>{
    fixture.state.nextStopResult={ok:false,detail:'Simulated stop failure'};
    return YAAMChatCodeExecution.forgetMessage(fixture.owner().messages.find(message=>message.id==='cmd'));
  });
  assert.equal(forget.ok,false);assert.equal((await state('cmd')).action,'stop');assert.equal((await state('cmd')).disabled,false);
  await page(id=>fixture.finish(id,{ok:false,exitCode:null,stopError:'Simulated stop failure',detail:'Simulated process still active'}),cannotStop);
  await until(async()=>{const current=await state('cmd');return current.action==='stop'&&!current.disabled&&current.statusError;},'failed final stop preserves retry');
  await click('cmd');
  await untilButton('cmd');
  assert.deepEqual(await page(()=>fixture.state.stops),[cannotStop,cannotStop]);
  assert.equal(await page(()=>fixture.state.calls.length),3);
  pass('failed message cleanup and final stop failure preserve Stop until a successful retry');
  assert.deepEqual(await page(()=>fixture.state.errors),[]);
  await page(()=>YAAMChatCodeExecution.dispose());
  assert.equal(await page(()=>fixture.state.subscriptions),0);
  pass('Windows cmd and PowerShell capability contracts, unavailable shell, and subscription disposal');
}

async function runRetainedScenarios() {
  await load({ ok:true, platform:'darwin', languages:['bash'], shells:[] });
  await page(content => {
    fixture.add('retained', content);fixture.render();
    fixture.retained = fixture.block('retained').closest('.chat-msg');
    fixture.retainedButton = fixture.button('retained');
    fixture.park = () => {
      fixture.retained.remove();
      YAAMChatCodeExecution.refresh(document);
    };
    fixture.unpark = () => {
      document.getElementById('chat-thread').append(fixture.retained);
      YAAMChatCodeExecution.refresh(document.getElementById('chat-thread'));
    };
  }, fence('bash', 'printf "Retained pane fixture\\n"'));
  await untilButton('retained');
  await click('retained');
  await until(() => page(() => fixture.state.calls.length === 1), 'retained code starts once');
  const first = await page(() => fixture.state.calls[0].requestId);
  await page(id => { fixture.park();fixture.chunk(id,1,'stdout','Output while parked\n'); }, first);
  await page(() => fixture.unpark());
  await until(async () => (await state('retained')).action === 'stop' && (await state('retained')).stream.includes('Output while parked'), 'retained active output reconnects');
  assert.deepEqual(await page(() => ({
    same: fixture.button('retained') === fixture.retainedButton,
    buttons: fixture.block('retained').querySelectorAll('.chat-code-run').length,
    outputs: fixture.block('retained').querySelectorAll('.chat-code-output').length,
    calls: fixture.state.calls.length,
  })), {same:true,buttons:1,outputs:1,calls:1});
  await click('retained');
  await until(() => page(id => fixture.state.stops.includes(id), first), 'retained Stop targets the original request');
  await page(id => fixture.finish(id,{ok:false,cancelled:true,stdout:'Stopped retained request\n'}),first);
  await untilButton('retained');

  await click('retained');
  await until(() => page(() => fixture.state.calls.length === 2), 'retained rerun is explicit');
  const second = await page(() => fixture.state.calls[1].requestId);
  await page(id => { fixture.park();fixture.finish(id,{stdout:'Completed while parked\n'}); },second);
  await page(() => fixture.unpark());
  await until(async () => (await state('retained')).action === 'run' && (await state('retained')).stream.includes('Completed while parked'), 'completion while parked repaints retained output');
  assert.deepEqual(await page(() => ({
    same: fixture.button('retained') === fixture.retainedButton,
    buttons: fixture.block('retained').querySelectorAll('.chat-code-run').length,
    outputs: fixture.block('retained').querySelectorAll('.chat-code-output').length,
    calls: fixture.state.calls.length,
    stops: fixture.state.stops,
  })), {same:true,buttons:1,outputs:1,calls:2,stops:[first]});
  assert.deepEqual(await page(() => fixture.state.errors), []);
  await page(() => YAAMChatCodeExecution.dispose());
  pass('retained panes reconnect one code control/output, preserve Stop ownership and show completion while parked');
}
