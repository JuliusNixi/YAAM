/* Real renderer + physical chat storage in an isolated, offline Electron
 * instance. No production profile, live conversation or provider is loaded. */
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { renderContent, stopContentRenderer, configureRenderCache } = require('../src/main/content-renderer');
const { createChatStorage } = require('../src/main/chat-storage');
const { createChatMailbox } = require('../src/main/chat-mailbox');
const translations = require('./flat-translations.cjs').it;
const generationTranslations = Object.fromEntries(['Model', 'Effort', 'Not recorded'].map(key => [key, translations[key]]));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-timeline-ui-'));
app.setPath('userData', path.join(scratch, 'profile'));
app.setPath('sessionData', path.join(scratch, 'session'));
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
configureRenderCache(path.join(scratch, 'render-cache'));
const folder = path.join(scratch, 'project', 'YAAM-data', 'chats');
fs.mkdirSync(folder, { recursive: true });
const storage = createChatStorage();
const read = id => JSON.parse(fs.readFileSync(path.join(folder, id, `${id}.json`), 'utf8'));
const rendererRoot = path.resolve(__dirname, '../src/renderer');
const base = fs.readFileSync(path.join(__dirname, 'chat-ui.electron.cjs'), 'utf8');
const mocks = base.slice(base.indexOf('function mocks() {'), base.indexOf('\nfunction page(script)'));
let win;
let passed = 0;
const failures = [];
const page = script => win.webContents.executeJavaScript(script, true);
async function test(name, run) {
  try { await run(); passed++; process.stdout.write(`PASS ${name}\n`); }
  catch (error) { failures.push({ name, error: error.stack }); process.stdout.write(`FAIL ${name}: ${error.stack}\n`); }
}
function setup(generationTranslations) {
  const data = fixture.data;
  const i18n = YAAM.getI18nSync();
  YAAM.getI18nSync = () => ({ ...i18n, translations: { ...i18n.translations, ...generationTranslations } });
  YAAM.getSettingsSync = () => ({ theme: 'light', connectors: Object.fromEntries(['openai', 'claude', 'grok', 'qwen', 'antigravity'].map(id => [id, 'connected'])) });
  YAAM.listProviderModels = async provider => ({ ok: true, defaultModel: `${provider}-original`, models: ['original', 'new'].map(name => ({ id: `${provider}-${name}`, label: name, efforts: ['low', 'high'] })), efforts: ['low', 'high'] });
  YAAM.codeCapabilities = async () => ({ ok: true, languages: ['sh'], shells: [] });
  data.codeRuns = [];
  YAAM.runChatCode = async payload => {
    data.codeRuns.push(payload);
    return { ok: true, requestId: payload.requestId, stdout: `Fixture output ${data.codeRuns.length}`, stderr: '', exitCode: 0 };
  };
  const save = YAAM.saveChat;
  YAAM.saveChat = async chat => {
    const result = await save(chat);
    if (!result.ok) return result;
    return YAAMRenderingFixture.save(chat);
  };
  fixture.open = async (id, provider = 'openai') => {
    data.chats[id] = { id, title: id, provider, model: `${provider}-original`, effort: 'high', messages: [{ role: 'user', content: 'Legacy input' }, { role: 'assistant', content: 'Legacy answer', status: 'complete' }] };
    YAAMChat.show();
    await fixture.until(() => document.querySelector(`[data-chat-id="${id}"] .chat-history-open`));
    fixture.click(`[data-chat-id="${id}"] .chat-history-open`);
    await fixture.until(() => YAAMChat.active()?.id === id && !document.getElementById('chat-model').disabled);
  };
  fixture.rows = () => [...YAAMChat.active().root.querySelector('[data-chat-field="chat-thread"]').children].filter(node => node.matches('.chat-msg,.chat-error,.chat-compaction-feedback,.chat-correspondence')).map(node => ({
    kind: node.matches('.chat-correspondence--sent') ? 'sent' : node.matches('.chat-correspondence--received') ? 'received'
      : node.matches('.chat-msg--user') ? 'user' : node.matches('.chat-msg--assistant') ? 'assistant' : node.matches('.chat-error') ? 'error' : node.matches('.chat-provider-compaction') ? 'provider' : 'yaam',
    text: node.querySelector('.chat-bubble')?.textContent || node.textContent,
    provider: node.querySelector('.chat-avatar')?.title || '',
    generation: node.querySelector('.chat-message-generation')?.textContent || '',
    time: node.querySelector('.chat-message-time')?.dateTime || '',
    keys: [...node.querySelectorAll('[data-chat-output-key],[data-chat-disclosure-key]')].map(el => el.dataset.chatOutputKey || el.dataset.chatDisclosureKey),
  }));
  fixture.force = async text => {
    const before = data.followups.length;
    fixture.enter(text); fixture.queueAction(text, 'send');
    await fixture.until(() => data.followups.length === before + 1 && !fixture.queued().includes(text));
    await fixture.settle();
  };
  fixture.done = async index => { fixture.finish(index); await fixture.until(() => !YAAMChat.active().isRunning); await fixture.settle(); };
}
async function main() {
  await app.whenReady();
  const preload = path.join(scratch, 'preload.cjs');
  fs.writeFileSync(preload, "const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('YAAMRenderingFixture',{renderContentSync:payload=>ipcRenderer.sendSync('fixture:render',payload),save:chat=>ipcRenderer.invoke('fixture:save',chat)});");
  ipcMain.on('fixture:render', async (event, payload) => { event.returnValue = await renderContent(payload); });
  ipcMain.handle('fixture:save', (_event, chat) => storage.save(folder, chat));
  win = new BrowserWindow({ show: false, width: 1120, height: 780, webPreferences: { preload, contextIsolation: true, sandbox: true, backgroundThrottling: false } });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (_detail, callback) => callback({ cancel: true }));
  let html = fs.readFileSync(path.join(rendererRoot, 'project.html'), 'utf8').replace(/<script src="js\/(?:workflow|kb-explorer)\.js"><\/script>/g, '');
  html = html.replace('<head>', `<head><base href="${pathToFileURL(rendererRoot + path.sep).href}"><script>${mocks};mocks();(${setup.toString()})(${JSON.stringify(generationTranslations)});</script>`);
  const fixturePath = path.join(scratch, 'fixture.html'); fs.writeFileSync(fixturePath, html); await win.loadFile(fixturePath);
  await page(`document.getElementById('workflow-view').classList.add('hidden');for(const id of ['chat-view','chat-history','chat-history-divider'])document.getElementById(id).classList.remove('hidden');`);

  for (const provider of ['openai', 'claude', 'grok', 'qwen', 'antigravity']) {
    await test(`${provider}: forced input splits only at a safe boundary and retains attribution on disk`, async () => {
      const id = `chat-timeline-${provider}`;
      const result = await page(`(async()=>{
        await fixture.open(${JSON.stringify(id)},${JSON.stringify(provider)});
        const index=fixture.data.calls.length,aborts=fixture.data.aborts.length;
        fixture.enter('A');await fixture.until(()=>fixture.data.calls.length===index+1);
        fixture.emit(index,'B in progress');await fixture.settle();await fixture.force('C');
        const before=fixture.rows().slice(2);
        fixture.emit(index,' completes its sentence.');await fixture.settle();
        const sentence=fixture.rows().slice(2);
        fixture.emit(index,'\\n<<<YAAM_TH');await fixture.settle();
        fixture.emit(index,'INK>>>\\nThink\\n<<<END_YAAM_THINK>>>\\nD after C');await fixture.settle();
        const during=fixture.rows().slice(2);
        await fixture.done(index);
        return {before,sentence,during,after:fixture.rows().slice(2),calls:fixture.data.calls.length-index,aborts:fixture.data.aborts.length-aborts,chat:YAAMChat.active().chat};
      })()`);
      assert.deepEqual(result.before.map(row => row.kind), ['user', 'assistant', 'user']);
      assert.match(result.before[1].text, /B in progress/);
      assert.deepEqual(result.sentence.map(row => row.kind), ['user', 'assistant', 'user']);
      assert.match(result.sentence[1].text, /B in progress completes its sentence\./);
      assert.deepEqual(result.during.map(row => row.kind), ['user', 'assistant', 'user', 'assistant']);
      assert.match(result.during[3].text, /D after C/);
      assert.ok(result.during.filter(row => row.kind === 'assistant').every(row => !row.time));
      assert.equal(result.calls, 1); assert.equal(result.aborts, 0);
      for (const row of result.after.filter(row => row.kind === 'assistant')) {
        assert.match(row.generation, new RegExp(`${provider}-original`)); assert.match(row.generation, /high/); assert.ok(row.time);
      }
      assert.ok(result.after.filter(row => row.kind === 'user').every(row => !row.generation));
      const disk = read(id), reply = disk.messages.at(-1);
      assert.equal(reply.model, `${provider}-original`); assert.equal(reply.effort, 'high');
      assert.equal(reply.timeline[0].kind, 'user'); assert.ok(Number.isInteger(reply.timeline[0].offset));
      assert.equal(disk.messages.filter(message => message.content === 'C').length, 1);
      assert.equal(disk.messages.filter(message => message.role === 'assistant').length, 2, 'visual segments preserve one logical answer');
    });
  }

  await test('automatic compaction, error and multiple follow-ups stay between exact segments through reload', async () => {
    const result = await page(`(async()=>{
      await fixture.open('chat-timeline-events');const index=fixture.data.calls.length;
      fixture.enter('Start');await fixture.until(()=>fixture.data.calls.length===index+1);
      fixture.emit(index,'First.\\n<<<YAAM_TOOL:Read>>>\\nResult\\n<<<END_YAAM_TOOL>>>\\n');await fixture.settle();
      fixture.context(index,{used:100,total:1000,compactions:[{id:'auto-one',status:'started',provider:'openai',trigger:'auto'}]});
      await fixture.settle();fixture.emit(index,'Second.\\n<<<YAAM_THINK>>>\\nReasoning\\n<<<END_YAAM_THINK>>>\\n');await fixture.settle();
      YAAMChat.active().showError('A recoverable issue');await fixture.settle();
      await fixture.force('Follow-up one');await fixture.force('Follow-up two');
      fixture.emit(index,'Third.\\n<<<YAAM_TOOL:Write>>>\\nSaved\\n<<<END_YAAM_TOOL>>>\\nFinal.');await fixture.settle();
      fixture.context(index,{used:10,total:1000,compactions:[{id:'auto-one',status:'completed',provider:'openai',trigger:'auto'}]});
      await fixture.done(index);
      const rows=fixture.rows().slice(2),chat=YAAMChat.active().chat;
      return {rows,chat,errors:fixture.data.errors};
    })()`);
    assert.deepEqual(result.rows.map(row => row.kind), ['user', 'assistant', 'provider', 'assistant', 'error', 'user', 'user', 'assistant']);
    assert.match(result.rows[1].text, /First/); assert.match(result.rows[3].text, /Second/); assert.match(result.rows[7].text, /Third/);
    assert.ok(result.rows[7].keys.includes('tool:1')); assert.ok(result.rows[7].keys.includes('md:2'));
    const disk = read('chat-timeline-events');
    assert.deepEqual(disk.messages.at(-1).timeline.map(event => event.kind), ['provider_compaction', 'error', 'user', 'user']);
    await page(`fixture.data.chats['chat-timeline-reloaded']=${JSON.stringify({ ...disk, id: 'chat-timeline-reloaded', title: 'chat-timeline-reloaded', model: 'openai-new', effort: 'low' })};YAAMChat.show();`);
    const reopened = await page(`(async()=>{await fixture.until(()=>document.querySelector('[data-chat-id="chat-timeline-reloaded"] .chat-history-open'));fixture.click('[data-chat-id="chat-timeline-reloaded"] .chat-history-open');await fixture.until(()=>YAAMChat.active()?.id==='chat-timeline-reloaded');await fixture.settle();return fixture.rows().slice(2);})()`);
    assert.deepEqual(reopened, result.rows);
  });

  await test('manual YAAM compaction is anchored before late continuation of an earlier reply', async () => {
    const result = await page(`(async()=>{
      await fixture.open('chat-timeline-yaam');const index=fixture.data.calls.length;
      fixture.enter('Start');await fixture.until(()=>fixture.data.calls.length===index+1);fixture.emit(index,'Original answer.');await fixture.done(index);
      fixture.click('#chat-YAAM-compact');await fixture.until(()=>fixture.data.calls.length===index+2);
      fixture.finish(index+1,'Summary.');await fixture.until(()=>!YAAMChat.active().isRunning);await fixture.settle();
      fixture.session(index,'background');fixture.emit(index,'\\nContinuation after compaction.',{late:true});await fixture.settle();
      return {rows:fixture.rows().slice(2),chat:YAAMChat.active().chat};
    })()`);
    assert.deepEqual(result.rows.map(row => row.kind), ['user', 'assistant', 'yaam', 'assistant']);
    assert.match(result.rows[3].text, /Continuation after compaction/);
    const disk = read('chat-timeline-yaam');
    assert.equal(disk.YAAMCompactions[0].position.offset, 'Original answer.'.length);
  });

  await test('a native compaction pause between plain text chunks needs no tool marker', async () => {
    const result = await page(`(async()=>{
      await fixture.open('chat-timeline-plain');const index=fixture.data.calls.length;
      fixture.enter('Start');await fixture.until(()=>fixture.data.calls.length===index+1);fixture.emit(index,'Before native compaction.');await fixture.settle();
      fixture.context(index,{used:99,total:100,compactions:[{id:'plain',status:'started',provider:'openai',trigger:'auto'}]});await fixture.settle();
      fixture.emit(index,'After native compaction.');await fixture.done(index);
      return fixture.rows().slice(2);
    })()`);
    assert.deepEqual(result.map(row => row.kind), ['user', 'assistant', 'provider', 'assistant']);
    assert.equal(result[1].text, 'Before native compaction.');
    assert.equal(result[3].text, 'After native compaction.');
  });

  await test('failed streams preserve exact text and cut positions; late output follows the error', async () => {
    const result = await page(`(async()=>{
      await fixture.open('chat-timeline-failure');const index=fixture.data.calls.length;
      fixture.enter('Start');await fixture.until(()=>fixture.data.calls.length===index+1);
      const before='First.\\n\\n<<<YAAM_TOOL:Read>>>\\n\\nLine\\nLine\\n<<<END_YAAM_TOOL>>>\\n\\n';
      fixture.emit(index,before);await fixture.settle();await fixture.force('Steering');
      fixture.emit(index,'Partial answer.');await fixture.settle();
      fixture.finish(index,null,{ok:false,output:'Partial answer.',stderr:'Disconnected'});await fixture.until(()=>!YAAMChat.active().isRunning);await fixture.settle();
      const failed=fixture.rows().slice(2),content=YAAMChat.active().chat.messages.at(-1).content;
      fixture.session(index,'background');fixture.emit(index,'\\nRecovered.',{late:true});await fixture.settle();
      return {before,content,failed,after:fixture.rows().slice(2)};
    })()`);
    assert.equal(result.content, result.before + 'Partial answer.');
    assert.deepEqual(result.failed.map(row => row.kind), ['user', 'assistant', 'user', 'assistant', 'error']);
    assert.deepEqual(result.after.map(row => row.kind), ['user', 'assistant', 'user', 'assistant', 'error', 'assistant']);
    assert.match(result.after.at(-1).text, /Recovered/);
    assert.equal(result.after.filter(row => row.text.includes('Disconnected')).length, 1);
  });

  await test('sending /plan with a prompt submits one timestamped message in plan mode', async () => {
    const result = await page(`(async () => {
      await fixture.open('chat-timeline-plan', 'claude');
      const index = fixture.data.calls.length;
      fixture.input('/plan Outline the changes');
      await fixture.until(() => !document.getElementById('chat-send').disabled);
      const before = Date.now();
      fixture.click('#chat-send');
      const after = Date.now();
      await fixture.until(() => fixture.data.calls.length === index + 1);
      const request = fixture.data.calls[index];
      await fixture.done(index);
      return { before, after, turns: fixture.data.calls.length - index, input: request.input, mode: request.permissionMode };
    })()`);
    assert.equal(result.turns, 1);
    assert.equal(result.input, 'Outline the changes');
    assert.equal(result.mode, 'claude:plan');
    const [user] = read('chat-timeline-plan').messages.slice(-2);
    assert.equal(user.content, result.input);
    assert.ok(Date.parse(user.sentAt) >= result.before && Date.parse(user.sentAt) <= result.after);
  });

  await test('a queued user message keeps its submission time and the answer keeps the engine completion time', async () => {
    const observation = await page(`(async()=>{
      await fixture.open('chat-timeline-queued-time');
      const index = fixture.data.calls.length;
      fixture.enter('First'); await fixture.until(()=>fixture.data.calls.length === index+1);
      const before = Date.now();
      fixture.enter('Queued'); const after = Date.now();
      await fixture.settle();
      fixture.finish(index, 'First answer'); await fixture.until(()=>fixture.data.calls.length === index+2);
      const completedAt = new Date().toISOString();
      fixture.finish(index+1, 'Second answer', {completedAt});
      await fixture.until(()=>!YAAMChat.active().isRunning); await fixture.settle();
      return {before, after, completedAt, rows: fixture.rows().slice(2)};
    })()`);
    const [user, assistant] = read('chat-timeline-queued-time').messages.slice(-2);
    assert.ok(Date.parse(user.sentAt) >= observation.before && Date.parse(user.sentAt) <= observation.after);
    assert.equal(assistant.sentAt, observation.completedAt);
    assert.deepEqual(observation.rows.map(row => row.kind), ['user','user','assistant','assistant']);
    assert.equal(observation.rows[1].time, user.sentAt);
    assert.equal(observation.rows[3].time, assistant.sentAt);
  });

  await test('subsequent provider, model and effort changes leave each previous reply attributed to its own request', async () => {
    const result = await page(`(async()=>{
      await fixture.open('chat-timeline-selection');const index=fixture.data.calls.length;
      fixture.enter('First');await fixture.until(()=>fixture.data.calls.length===index+1);fixture.emit(index,'Old reply');await fixture.done(index);
      YAAMChat.active().applySelection({provider:'claude',model:'claude-new',effort:'low'});
      await fixture.until(()=>!document.getElementById('chat-model').disabled);await fixture.settle();
      fixture.enter('Second');await fixture.until(()=>fixture.data.calls.length===index+2);fixture.emit(index+1,'New reply');await fixture.done(index+1);
      return fixture.rows().slice(2);
    })()`);
    assert.deepEqual([result[1].provider, result[3].provider], ['OpenAI', 'Claude']);
    assert.match(result[1].generation, /openai-original.*high/);
    assert.match(result[3].generation, /claude-new.*low/);
    const saved = read('chat-timeline-selection');
    assert.deepEqual(saved.messages.filter(message => message.model).map(message => [message.provider, message.model, message.effort]), [['openai', 'openai-original', 'high'], ['claude', 'claude-new', 'low']]);
    await page(`fixture.data.chats['chat-selection-reopened'] = ${JSON.stringify({ ...saved, id: 'chat-selection-reopened' })}; YAAMChat.show();`);
    const reopened = await page(`(async()=>{
      await fixture.until(()=>document.querySelector('[data-chat-id="chat-selection-reopened"] .chat-history-open'));
      fixture.click('[data-chat-id="chat-selection-reopened"] .chat-history-open');
      await fixture.until(()=>YAAMChat.active()?.id === 'chat-selection-reopened'); await fixture.settle();
      return fixture.rows().slice(2);
    })()`);
    assert.deepEqual(reopened, result);
  });

  await test('generation metadata and time remain visible without hovering', async () => {
    const state = await page(`(async()=>{const nodes=[...document.querySelectorAll('.chat-msg--assistant')];const node=nodes.at(-1);const meta=node.querySelector('.chat-message-generation');const rect=node.querySelector('.chat-message-body').getBoundingClientRect();return {opacity:getComputedStyle(meta).opacity,x:rect.x+20,y:rect.y+5,legacy:!!nodes[0].querySelector('.chat-message-generation'),users:document.querySelectorAll('.chat-msg--user .chat-message-generation').length};})()`);
    assert.equal(state.opacity, '1'); assert.equal(state.legacy, false); assert.equal(state.users, 0);
    win.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(state.x), y: Math.round(state.y) });
    await new Promise(resolve => setTimeout(resolve, 220));
    const hovered = await page(`(()=>{const node=[...document.querySelectorAll('.chat-msg--assistant')].at(-1);return {meta:getComputedStyle(node.querySelector('.chat-message-generation')).opacity,time:getComputedStyle(node.querySelector('.chat-message-time')).opacity};})()`);
    assert.equal(hovered.meta, '1'); assert.equal(hovered.time, '1');
  });

  await test('legacy model-only replies show unrecorded effort while new replies keep their saved effort after reload', async () => {
    const result = await page(`(async()=>{
      await fixture.open('chat-timeline-legacy-effort');
      const legacy=YAAMChat.active().chat.messages[1];
      legacy.context={provider:'openai',model:'openai-original'};
      legacy.sentAt='2026-10-06T21:26:22.366Z';
      const index=fixture.data.calls.length;
      fixture.enter('New request');await fixture.until(()=>fixture.data.calls.length===index+1);
      fixture.emit(index,'New reply');await fixture.done(index);
      return fixture.rows();
    })()`);
    assert.equal(result[1].generation, 'Modello: openai-original · Sforzo: Non registrato');
    assert.equal(result[3].generation, 'Modello: openai-original · Sforzo: high');
    const disk = read('chat-timeline-legacy-effort');
    assert.equal(Object.hasOwn(disk.messages[1], 'effort'), false);
    assert.equal(disk.messages[3].effort, 'high');
    await page(`fixture.data.chats['chat-timeline-legacy-effort-reloaded']=${JSON.stringify({ ...disk, id: 'chat-timeline-legacy-effort-reloaded', title: 'chat-timeline-legacy-effort-reloaded', model: 'openai-new', effort: 'low' })};YAAMChat.show();`);
    const reopened = await page(`(async()=>{
      await fixture.until(()=>document.querySelector('[data-chat-id="chat-timeline-legacy-effort-reloaded"] .chat-history-open'));
      fixture.click('[data-chat-id="chat-timeline-legacy-effort-reloaded"] .chat-history-open');
      await fixture.until(()=>YAAMChat.active()?.id==='chat-timeline-legacy-effort-reloaded');await fixture.settle();
      return fixture.rows();
    })()`);
    assert.deepEqual(reopened, result);
  });

  await test('segment quotes address the right occurrence and identical code blocks keep independent results', async () => {
    const result = await page(`(async()=>{
      await fixture.open('chat-timeline-actions');const index=fixture.data.calls.length;
      fixture.enter('Start');await fixture.until(()=>fixture.data.calls.length===index+1);
      const snippet='Repeated answer\\n\\n'+String.fromCharCode(96).repeat(3)+'sh\\nprintf same\\n'+String.fromCharCode(96).repeat(3)+'\\n';
      const before=snippet+'\\n<<<YAAM_TOOL:Read>>>\\nResult\\n<<<END_YAAM_TOOL>>>\\n';
      fixture.emit(index,before);await fixture.settle();await fixture.force('C');fixture.emit(index,snippet);await fixture.done(index);
      let bubbles=[...document.querySelectorAll('.chat-bubble-assistant')].slice(-2);
      const quoted=YAAMChat.active().composeQuote('Repeated answer',bubbles[1],{sourceKeys:['md:1']});
      const ref=YAAMChat.active().chat.composerState.draft.quotes[0];
      await fixture.until(()=>bubbles[0].querySelector('.chat-code-run')&&!bubbles[0].querySelector('.chat-code-run').disabled);
      bubbles[0].querySelector('.chat-code-run').click();await fixture.until(()=>bubbles[0].querySelector('.chat-code-output').textContent.includes('Fixture output 1'));
      const firstOnly=!bubbles[1].querySelector('.chat-code-output').textContent.includes('Fixture output 1');
      bubbles[1].querySelector('.chat-code-run').click();await fixture.until(()=>bubbles[1].querySelector('.chat-code-output').textContent.includes('Fixture output 2'));
      return {quoted,ref,before,firstOnly,firstOutput:bubbles[0].querySelector('.chat-code-output').textContent,secondOutput:bubbles[1].querySelector('.chat-code-output').textContent};
    })()`);
    assert.equal(result.quoted, true); assert.equal(result.ref.parts[0].start, result.before.length);
    assert.equal(result.firstOnly, true);
    assert.match(result.firstOutput, /Fixture output 1/); assert.doesNotMatch(result.firstOutput, /Fixture output 2/);
    assert.match(result.secondOutput, /Fixture output 2/); assert.doesNotMatch(result.secondOutput, /Fixture output 1/);
  });

  await test('reading position identifies a continuation segment through a rerender', async () => {
    const result = await page(`(async()=>{
      await fixture.open('chat-timeline-reading');const index=fixture.data.calls.length;
      fixture.enter('Start');await fixture.until(()=>fixture.data.calls.length===index+1);
      fixture.emit(index,'Earlier paragraph.\\n\\n'.repeat(70)+'<<<YAAM_TOOL:Read>>>\\nResult\\n<<<END_YAAM_TOOL>>>\\n');await fixture.settle();
      await fixture.force('Middle input');fixture.emit(index,'Continuation paragraph.\\n\\n'.repeat(70));await fixture.done(index);
      const thread=document.getElementById('chat-thread'),last=[...thread.querySelectorAll('.chat-msg--assistant')].at(-1);
      last.querySelector('.chat-message-fold:not([open]) > summary')?.click();await fixture.settle();
      thread.dispatchEvent(new WheelEvent('wheel',{deltaY:-100,bubbles:true}));
      thread.scrollTop+=last.getBoundingClientRect().top-thread.getBoundingClientRect().top+80;
      thread.dispatchEvent(new Event('scroll'));await fixture.settle();
      const chat=YAAMChat.active().chat,position=JSON.parse(JSON.stringify(chat.readingPosition)),offset=chat.messages.at(-1).timeline[0].offset;
      fixture.context(index,{used:50,total:1000,compactions:[{id:'after-read',status:'completed',provider:'openai',trigger:'auto'}]});await fixture.settle();
      return {position,offset,after:thread.scrollTop};
    })()`);
    assert.equal(result.position.atBottom, false);
    assert.ok(result.position.anchor.key.endsWith(':' + result.offset), result.position.anchor.key);
    assert.ok(Math.abs(result.after - result.position.scrollTop) < 3, JSON.stringify(result));
  });

  assert.deepEqual(await page('fixture.data.errors'), []);
  await test('mailbox exchanges split the live reply and keep their order after reopening the on-disk chat', async () => {
    const id = 'chat-timeline-mail', peer = 'chat-timeline-peer';
    const mailbox = createChatMailbox();
    assert.ok((await storage.save(folder, {id: peer, messages: [{role:'user', content:'Peer'}]})).ok);
    const request = await page(`(async () => {
      await fixture.open('${id}'); fixture.enter('Ask the other chat');
      await fixture.until(() => fixture.data.calls.at(-1)?.conversationId === '${id}');
      const index = fixture.data.calls.length - 1;
      fixture.emit(index, 'Repeated text.'); await fixture.settle();
      return {...fixture.data.calls[index], index};
    })()`);
    const sent = await mailbox.send(folder, {sourceId:id, targetId:peer, sourceRequestId:request.requestId,
      sourceQueueEntryId:request.sourceQueueEntryId, content:'Question'});
    assert.ok(sent.ok);
    const deliver = transfers => page(`YAAMChat.active().receiveCorrespondence(${JSON.stringify(transfers)})`);
    await deliver([sent.transfer]);
    await page(`fixture.context(${request.index}, {used:10,total:100,compactions:[{id:'pause',status:'completed',provider:'openai'}]})`);
    const claim = await mailbox.claim(folder, {id:sent.transfer.id,targetId:peer,requestId:'peer-turn'});
    assert.ok(claim.claimed);
    const answer = await mailbox.settle(folder, {id:sent.transfer.id,targetId:peer,requestId:'peer-turn',status:'complete',replyContent:'Peer answer'});
    assert.ok(answer.reply);
    assert.ok((await mailbox.claim(folder,{id:answer.reply.id,targetId:id,requestId:'accepted-reply'})).claimed);
    assert.ok((await mailbox.settle(folder,{id:answer.reply.id,targetId:id,requestId:'accepted-reply',status:'complete'})).ok);
    const transfers = (await mailbox.list(folder,id)).transfers;
    await deliver(transfers);
    await deliver(transfers);
    const rows = await page(`(async () => {
      YAAMChat.active().showError('Recovered issue');
      fixture.emit(${request.index}, 'Repeated text.'); await fixture.done(${request.index});
      const bubble = YAAMChat.active().root.querySelectorAll('.chat-bubble-assistant')[2];
      YAAMChat.active().composeQuote('Repeated text.', bubble, {sourceKeys:['md:1']});
      return fixture.rows().slice(2);
    })()`);
    assert.deepEqual(rows.map(row => row.kind), ['user','assistant','sent','provider','received','error','assistant']);
    await storage.drain();
    const disk = read(id);
    assert.deepEqual(disk.messages.at(-1).timeline.map(event => event.kind), ['mail','provider_compaction','mail','error']);
    assert.equal(disk.messages.at(-1).content, 'Repeated text.Repeated text.');
    assert.equal(await page('YAAMChat.active().chat.composerState.draft.quotes[0].parts[0].start'), 'Repeated text.'.length);
    await win.loadFile(fixturePath);
    const reopened = await page(`(async () => {
      fixture.data.chats['${id}'] = ${JSON.stringify(disk)}; YAAMChat.show();
      const selector = '[data-chat-id="${id}"] .chat-history-open';
      await fixture.until(() => document.querySelector(selector)); fixture.click(selector);
      await fixture.until(() => YAAMChat.active()?.id === '${id}'); await fixture.settle();
      return fixture.rows().slice(2);
    })()`);
    assert.deepEqual(reopened, rows);
  });
  await test('an error reported outside a turn remains above the next input and response', async () => {
    const kinds = await page(`(async () => {
      await fixture.open('chat-timeline-idle-error');
      YAAMChat.active().showError('Idle error');
      const index = fixture.data.calls.length;
      fixture.enter('Next input'); await fixture.until(() => fixture.data.calls.length > index);
      fixture.emit(index, 'Next answer'); await fixture.done(index);
      return fixture.rows().slice(2).map(row => row.kind);
    })()`);
    assert.deepEqual(kinds, ['error', 'user', 'assistant']);
    assert.equal(read('chat-timeline-idle-error').chatEvents[0].through, 2);
  });
  assert.deepEqual(await page('fixture.data.errors'), []);
  await storage.drain(); await stopContentRenderer(); win.destroy();
  process.stdout.write(`${passed} passed; ${failures.length} failed. Isolated project: ${scratch}\n`);
  app.exit(failures.length ? 1 : 0);
}
main().catch(error => { process.stderr.write(error.stack + '\n'); stopContentRenderer(); app.exit(1); });
