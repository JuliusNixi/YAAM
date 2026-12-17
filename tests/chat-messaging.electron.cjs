/* Offline Chat messaging integration. Real renderer, mocked IPC, no user data or CLIs.
 * Run: npm run build:css && node_modules/.bin/electron tests/chat-messaging.electron.cjs
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { renderContent, stopContentRenderer } = require('../src/main/content-renderer');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-chat-messaging-ui-'));
app.setPath('userData', path.join(scratch, 'user-data'));
app.setPath('sessionData', path.join(scratch, 'session-data'));
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
const rendererRoot = path.resolve(__dirname, '../src/renderer');
const baseTest = fs.readFileSync(path.join(__dirname, 'chat-ui.electron.cjs'), 'utf8');
// Reuse the existing offline fixture, without importing or running its suite.
const mockStart = baseTest.indexOf('function mocks() {');
const mockEnd = baseTest.indexOf('\nfunction page(script)', mockStart);
assert.ok(mockStart >= 0 && mockEnd > mockStart, 'shared offline mock fixture is available');
const baseMocks = baseTest.slice(mockStart, mockEnd);
const failures = [];
let testCount = 0;
let win;

function messagingMocks() {
  const data = fixture.data, clone = value => JSON.parse(JSON.stringify(value));
  Object.assign(data, { transfers: [], claims: [], settlements: [], catalogWaiters: [] });
  const originalI18n = YAAM.getI18nSync;
  fixture.language = 'it';
  YAAM.getI18nSync = () => fixture.language === 'en' ? { translations: {}, language: 'en', languages: [] }
    : { ...originalI18n(), translations: { ...originalI18n().translations,
      'Chats and attachments': 'Chat e allegati', 'No matching chats or attachments': 'Nessuna chat o allegato corrispondente',
      'Message sent to {identifier}': 'Messaggio inviato a {identifier}', 'Message received from {identifier}': 'Messaggio ricevuto da {identifier}',
      'Reply sent to {identifier}': 'Risposta inviata a {identifier}', 'Reply received from {identifier}': 'Risposta ricevuta da {identifier}',
      'Shift+Enter to grant transcript access':'Maiusc+Invio per consentire la lettura della cronologia' } };
  const providers = ['openai', 'claude', 'grok', 'antigravity', 'qwen'];
  YAAM.getSettingsSync = () => ({ theme: 'light', connectors: Object.fromEntries(providers.map(id => [id, 'connected'])) });
  fixture.catalogs = Object.fromEntries(providers.map(provider => [provider, {
    ok: true, defaultModel: `${provider}-mail`, models: [{ id: `${provider}-mail`, label: `${provider} mail`, efforts: ['low', 'medium', 'high'] }], efforts: ['low', 'medium', 'high'],
  }]));
  YAAM.listProviderModels = async provider => {
    if (data.holdCatalog === provider) await new Promise(resolve => data.catalogWaiters.push(resolve));
    return clone(fixture.catalogs[provider]);
  };
  const oldChunk = YAAM.onChatChunk;
  YAAM.onChatChunk = callback => { fixture.receiveChunk = callback; return oldChunk(callback); };
  YAAM.listChatMessages = async id => ({ ok: true, transfers: clone(data.transfers.filter(item => !id || item.sourceId === id || item.targetId === id)) });
  const oldLoad = YAAM.loadChat;
  YAAM.loadChat = async id => {
    const result = await oldLoad(id);
    result.chat.correspondence = clone(data.transfers.filter(item => item.sourceId === id || item.targetId === id));
    return result;
  };
  YAAM.claimChatMessage = async (id, targetId, requestId) => {
    data.claims.push({ id, targetId, requestId });
    const transfer = data.transfers.find(item => item.id === id && item.targetId === targetId);
    if (!transfer) return { ok: false };
    if (transfer.status !== 'pending') return { ok: true, claimed: false, transfer: clone(transfer) };
    Object.assign(transfer, { status: 'processing', requestId });
    return { ok: true, claimed: true, transfer: clone(transfer) };
  };
  YAAM.settleChatMessage = async (id, targetId, requestId, status) => {
    data.settlements.push({ id, targetId, requestId, status });
    const transfer = data.transfers.find(item => item.id === id && item.targetId === targetId && item.requestId === requestId);
    if (!transfer) return { ok: false };
    transfer.status = status;
    return { ok: true, transfer: clone(transfer) };
  };
  fixture.seed = (id, identifier, provider = 'openai', extra = {}) => data.chats[id] = {
    id, title: `Title ${identifier}`, provider, model: `${provider}-mail`, effort: 'high', permissionMode: 'ask',
    identifier: { custom: identifier }, identifierColor: '#2f81bc', kb: [], messages: [], ...extra,
  };
  fixture.open = async (id, { active = false } = {}) => {
    YAAMChat.show();
    await fixture.until(() => document.querySelector(`[data-chat-id="${id}"] .chat-history-open`));
    fixture.click(`[data-chat-id="${id}"] .chat-history-open`);
    await fixture.until(() => document.getElementById('chat-input')?.closest('.chat-pane').dataset.chatPaneId === id
      && (active ? YAAMChat.forConversation(id)?.isRunning && document.getElementById('chat-model').disabled
        : !document.getElementById('chat-model').disabled));
    document.getElementById('chat-input').focus();
  };
  fixture.mail = (sourceId, targetId, content, extra = {}) => {
    const contact = id => { const chat = data.chats[id]; return { id, title: chat.title, identifierLabel: chat.identifier.custom, identifierColor: chat.identifierColor }; };
    const transfer = { id: `transfer-${data.transfers.length + 1}`, sourceId, targetId, source: contact(sourceId), target: contact(targetId), content,
      sourceQueueEntryId: '', sourceRequestId: '', createdAt: new Date().toISOString(), status: 'pending', ...extra };
    data.transfers.push(transfer);
    return transfer;
  };
  fixture.deliver = transfer => fixture.receiveChunk({ stream: 'chat-message', transfer: clone(transfer) });
  fixture.key = (key, extra = {}) => document.getElementById('chat-input').dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra }));
  fixture.done = async (index, text = 'Offline answer') => {
    fixture.finish(index, text);
    await fixture.until(() => !YAAMChat.forConversation(data.calls[index].conversationId)?.isRunning);
    await fixture.settle();
  };
  fixture.savedDraft = (text, provider = 'claude', pending = [], paused = false) => ({ version: 1,
    draft: { text, quotes: [], attachments: [], kb: [], provider, model: `${provider}-mail`, effort: 'high', permissionMode: 'auto' },
    queue: { paused, pending },
  });
}

function page(script) { return win.webContents.executeJavaScript(script, true); }
async function test(name, run) {
  testCount++;
  try { await run(); process.stdout.write(`PASS ${name}\n`); }
  catch (error) { failures.push({ name, message: error.message }); process.stdout.write(`FAIL ${name}: ${error.stack}\n`); }
}

async function main() {
  await app.whenReady();
  // The shared chat-ui mocks render Markdown through this test preload.
  const renderingPreload = path.join(scratch, 'rendering-preload.cjs');
  fs.writeFileSync(renderingPreload, `const {contextBridge, ipcRenderer} = require('electron');
contextBridge.exposeInMainWorld('YAAMRenderingFixture', {renderContentSync: payload => ipcRenderer.sendSync('fixture:render-content', payload)});`);
  ipcMain.on('fixture:render-content', async (event, payload) => { event.returnValue = await renderContent(payload); });
  win = new BrowserWindow({ width: 1100, height: 760, useContentSize: true, show: false, webPreferences: { preload: renderingPreload, nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false, partition: `offline-chat-messaging-${Date.now()}` } });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (_details, callback) => callback({ cancel: true }));
  let html = fs.readFileSync(path.join(rendererRoot, 'project.html'), 'utf8').replace(/<script src="js\/(?:workflow|kb-explorer)\.js"><\/script>/g, '');
  if (process.env.YAAM_MENTION_BASELINE_DIR) {
    html = html.replace(/src="js\/(chat(?:-mentions|-mention-matching|-messaging)?\.js)"/g,
      (_, name) => `src="${pathToFileURL(path.join(process.env.YAAM_MENTION_BASELINE_DIR, 'src/renderer/js', name)).href}"`);
  }
  html = html.replace('<head>', `<head><base href="${pathToFileURL(rendererRoot + path.sep).href}"><script>${baseMocks};mocks();(${messagingMocks.toString()})();</script>`);
  const fixturePath = path.join(scratch, 'project-offline.html');
  fs.writeFileSync(fixturePath, html);
  await win.loadFile(fixturePath);
  await page(`(async () => {
    document.getElementById('workflow-view').classList.add('hidden');
    for (const id of ['chat-view', 'chat-history', 'chat-history-divider']) document.getElementById(id).classList.remove('hidden');
    document.getElementById('nav-workflow').classList.remove('menu-active'); document.getElementById('nav-chat').classList.add('menu-active');
    fixture.seed('source-editor', 'Delfino'); fixture.seed('target-editor', 'Balena', 'claude', {title:'Ricerca sui cetacei',identifierColor:'#d34f4f'});
    fixture.seed('unrelated-editor', 'Caffe', 'grok'); await fixture.open('source-editor');
  })()`);

  await test('chat suggestions distinguish titles, identifiers and colliding attachments while excluding the current chat', async () => {
    const result = await page(`(async () => {
      window.YAAM.chooseChatFiles = async () => [{name:'BALENA',path:'/offline/BALENA'},{name:'notes.txt',path:'/offline/notes.txt'}];
      fixture.click('#chat-attach'); await fixture.settle(); fixture.input('@');
      const options=[...document.querySelectorAll('#chat-mention-list [role=option]')].map(node=>({title:node.title,name:node.querySelector('.chat-mention-name').textContent,meta:node.querySelector('.chat-mention-path').textContent,id:node.dataset.chatId}));
      const heading=document.getElementById('chat-mention-menu').querySelector('.chat-mention-heading').textContent;
      fixture.input('@cetacei');const filtered=[...document.querySelectorAll('#chat-mention-list [role=option]')].map(node=>node.dataset.chatId);
      fixture.key('Enter');const chosen=document.getElementById('chat-input').value;
      fixture.input('Leggi @balena e @/offline/BALENA, mail person@Balena.');await fixture.settle();
      const input=document.getElementById('chat-input'),mirror=document.querySelector('#chat-input-highlights .chat-input-mirror');
      const marks=[...mirror.querySelectorAll('.chat-mention')].map(node=>({text:node.textContent,id:node.dataset.chatId,color:getComputedStyle(node).color}));
      const historyColor=getComputedStyle(document.querySelector('[data-chat-id="target-editor"] .chat-history-identifier')).color;
      return {options,heading,filtered,chosen,marks,historyColor,transparent:getComputedStyle(input).color,caret:getComputedStyle(input).caretColor,mirror:mirror.textContent,calls:fixture.data.calls.length};
    })()`);
    assert.equal(result.heading, 'Chat e allegati');
    assert.deepEqual(result.options.filter(item => item.id).map(item => item.id).sort(), ['target-editor','unrelated-editor']);
    assert.equal(result.options.find(item => item.id === 'target-editor').meta, '@Balena · Maiusc+Invio per consentire la lettura della cronologia');
    assert.deepEqual(result.filtered, ['target-editor']); assert.equal(result.chosen, '@Balena ');
    assert.deepEqual(result.marks.map(item => item.text), ['@balena','@/offline/BALENA']);
    assert.equal(result.marks[0].color, result.historyColor); assert.equal(result.marks[0].color, 'rgb(211, 79, 79)');
    assert.equal(result.transparent, 'rgba(0, 0, 0, 0)'); assert.notEqual(result.caret, 'rgba(0, 0, 0, 0)');
    assert.equal(result.mirror, 'Leggi @balena e @/offline/BALENA, mail person@Balena.\n'); assert.equal(result.calls, 0);
  });

  await test('Shift+Enter selects an explicit transcript read grant', async () => {
    const text = await page(`(() => {
      fixture.input('@cetacei');
      const input = document.getElementById('chat-input');
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }));
      return input.value;
    })()`);
    assert.equal(text, '@Balena:read ');
  });

  await test('completing a stable chat ID keeps its spelling in the textarea', async () => {
    const result = await page(`(async () => {
      fixture.seed('chat-without-label', '', 'openai', { identifier: null });
      YAAMChat.show();
      await fixture.until(() => document.querySelector('[data-chat-id="chat-without-label"] .chat-history-open'));
      document.getElementById('chat-input').focus();
      fixture.input('@chat-without');
      fixture.key('Tab');
      const legacy = document.getElementById('chat-input').value;
      fixture.input('@target-ed');
      const option = document.querySelector('#chat-mention-list [aria-selected=true]');
      fixture.key('Tab');
      await fixture.settle();
      const mark = document.querySelector('#chat-input-highlights .chat-mention--chat');
      return { legacy, option: option?.dataset.chatId, input: document.getElementById('chat-input').value,
        marked: mark?.textContent, id: mark?.dataset.chatId };
    })()`);
    assert.deepEqual(result, { legacy: '@chat-without-label ', option: 'target-editor', input: '@target-editor ', marked: '@target-editor', id: 'target-editor' });
  });

  await test('colored tags preserve native selection, caret, composition, insertion and undo', async () => {
    const before = await page(`(() => { fixture.input('Prima @Balena dopo');const input=document.getElementById('chat-input');input.setSelectionRange(6,13);return {text:input.value,selection:[input.selectionStart,input.selectionEnd],selected:input.value.slice(input.selectionStart,input.selectionEnd)}; })()`);
    assert.deepEqual(before.selection,[6,13]); assert.equal(before.selected,'@Balena');
    const result = await page(`(() => {
      const input=document.getElementById('chat-input');input.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true,data:''}));
      const composing={native:!input.classList.contains('has-colored-mentions'),color:getComputedStyle(input).color,selection:[input.selectionStart,input.selectionEnd],text:input.value};
      input.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:''}));const restored=input.classList.contains('has-colored-mentions');
      fixture.input('@cetacei');fixture.key('Tab');const inserted=input.value;document.execCommand('undo');input.dispatchEvent(new Event('input',{bubbles:true}));
      return {composing,restored,inserted,undone:input.value};
    })()`);
    assert.equal(result.composing.native,true); assert.notEqual(result.composing.color,'rgba(0, 0, 0, 0)');
    assert.deepEqual(result.composing.selection,before.selection); assert.equal(result.composing.text,before.text);
    assert.equal(result.restored,true); assert.equal(result.inserted,'@Balena '); assert.equal(result.undone,'@cetacei');
  });

  await test('sending grants only tagged chat UUIDs and keeps chat references out of attachments', async () => {
    const result = await page(`(async () => {
      fixture.input('Chiedi a @target-editor e @BALENA un controllo di @notes.txt.');fixture.click('#chat-send');await fixture.until(()=>fixture.data.calls.length===1);
      const request=fixture.data.calls[0],chat=window.YAAMChat.forConversation('source-editor').chat;
      const user=chat.messages.find(message=>message.role==='user');const mark=document.querySelector('.chat-bubble-user .chat-mention--chat');
      const result={request,user:JSON.parse(JSON.stringify(user)),color:getComputedStyle(mark).color};
      fixture.finish(0,'Risposta di prova');await fixture.until(()=>chat.messages.some(message=>message.status==='complete'));return result;
    })()`);
    assert.deepEqual(result.request.chatMentionTargets,['target-editor']); assert.deepEqual(result.request.chatTargets.map(item=>item.id),['target-editor']);
    for (const prompt of [result.request.prompt, result.request.followupPrompt]) {
      const current = JSON.parse(prompt.split('Current user message (JSON):').pop());
      const file = current.attachments.find(item => item.name === 'notes.txt');
      assert.equal(current.content, 'Chiedi a @target-editor e @BALENA un controllo di `' + file.path + '`.');
      assert.deepEqual(current.chatTags.map(tag => tag.id), ['target-editor']);
    }
    assert.equal(result.request.provider,'openai'); assert.equal(result.request.model,'openai-mail'); assert.equal(result.request.effort,'high');
    assert.deepEqual(result.user.chatTargets.map(item=>item.id),['target-editor']);
    assert.ok(result.user.attachments.every(item=>item.kind!=='chat'&&!item.path.startsWith('chat:')));
    assert.equal(result.color,'rgb(211, 79, 79)');
  });

  await test('live mail opens a hidden recipient internally with its own provider and preserves its saved draft', async () => {
    const result = await page(`(async () => {
      fixture.seed('hidden-recipient','Hidden','claude',{composerState:fixture.savedDraft('Bozza destinatario da preservare')});
      fixture.seed('hidden-unrelated','Unrelated','grok');YAAMChat.show();await fixture.settle();
      const before=fixture.data.calls.length;fixture.data.holdCatalog='claude';
      const mail=fixture.mail('source-editor','hidden-recipient','**Prepara** una risposta per il mittente, controllando il codice \u0060totale\u0060.');fixture.deliver(mail);
      await fixture.until(()=>fixture.data.catalogWaiters.length>0);fixture.data.holdCatalog='';fixture.data.catalogWaiters.splice(0).forEach(resolve=>resolve());
      await fixture.until(()=>fixture.data.calls.length===before+1);
      const request=fixture.data.calls[before],recipient=YAAMChat.forConversation('hidden-recipient');
      const running={request,draft:recipient.root.querySelector('[data-chat-field="chat-input"]').value,active:document.getElementById('chat-input').closest('.chat-pane').dataset.chatPaneId,userCount:recipient.chat.messages.filter(message=>message.role==='user').length,claims:fixture.data.claims.filter(item=>item.id===mail.id).length};
      fixture.finish(before,'Risposta destinazione');await fixture.until(()=>fixture.data.transfers.find(item=>item.id===mail.id).status==='complete');
      fixture.deliver(fixture.data.transfers.find(item=>item.id===mail.id));await fixture.settle();await fixture.open('hidden-recipient');
      const notice=document.querySelector('.chat-correspondence'),collapsed=!notice.open;
      const markdown={bold:notice.querySelector('strong')?.textContent,code:notice.querySelector('code')?.textContent,visible:notice.querySelector('.chat-correspondence-content').checkVisibility()};
      fixture.deliver(fixture.data.transfers.find(item=>item.id===mail.id));await fixture.settle();
      return {running,calls:fixture.data.calls.length-before,draft:document.getElementById('chat-input').value,notice:notice?.textContent,collapsed,markdown,preserved:document.querySelector('.chat-correspondence').open,assistant:recipient.chat.messages.find(item=>item.role==='assistant'),mailId:mail.id};
    })()`);
    assert.equal(result.running.request.provider,'claude');assert.equal(result.running.request.model,'claude-mail');assert.equal(result.running.request.effort,'high');assert.equal(result.running.request.permissionMode,'claude:bypassPermissions');
    assert.deepEqual(result.running.request.chatTargets.map(item=>item.id),['source-editor']);assert.deepEqual(result.running.request.chatMentionTargets,[]);
    assert.equal(result.running.draft,'Bozza destinatario da preservare');assert.equal(result.running.active,'source-editor');assert.equal(result.running.userCount,0);assert.equal(result.running.claims,1);
    assert.equal(result.calls,1);assert.equal(result.draft,result.running.draft);assert.equal(result.assistant.inReplyToTransferId,result.mailId);assert.match(result.notice,/ricevuto da.*Delfino/s);
    assert.equal(result.collapsed,false);assert.deepEqual(result.markdown,{bold:'Prepara',code:'totale',visible:true});assert.equal(result.preserved,true);
  });

  await test('busy recipients queue incoming mail without interrupting the current request', async () => {
    const result = await page(`(async () => {
      fixture.seed('busy-recipient','Busy','grok');await fixture.open('busy-recipient');
      const before=fixture.data.calls.length,aborts=fixture.data.aborts.length;fixture.enter('Prima richiesta lunga');await fixture.until(()=>fixture.data.calls.length===before+1);
      fixture.input('Bozza mentre lavoro');const mail=fixture.mail('source-editor','busy-recipient','Seconda richiesta da altra chat');fixture.deliver(mail);await fixture.until(()=>fixture.queued().some(text=>text.includes(mail.content)));
      if (!document.querySelector('.chat-queue-item .chat-queue-actions button').disabled) throw Error('Mail could join a private user turn');
      const queued={calls:fixture.data.calls.length-before,aborts:fixture.data.aborts.length-aborts,draft:document.getElementById('chat-input').value,status:mail.status};
      fixture.finish(before,'Prima completata');await fixture.until(()=>fixture.data.calls.length===before+2);
      const next=fixture.data.calls[before+1];fixture.finish(before+1,'Seconda completata');await fixture.until(()=>mail.status==='complete');
      return {queued,next,aborts:fixture.data.aborts.length-aborts,draft:document.getElementById('chat-input').value,userCount:YAAMChat.active().chat.messages.filter(item=>item.role==='user').length};
    })()`);
    assert.deepEqual(result.queued,{calls:1,aborts:0,draft:'Bozza mentre lavoro',status:'pending'});
    assert.equal(result.next.provider,'grok');assert.equal(result.next.model,'grok-mail');assert.equal(result.next.effort,'high');
    assert.equal(result.aborts,0);assert.equal(result.draft,'Bozza mentre lavoro');assert.equal(result.userCount,1);
  });

  await test('A receives B’s linked reply during the still-open request from a third chat', async () => {
    const result = await page(`(async () => {
      fixture.seed('waiting-a','WaitingA'); fixture.seed('answering-b','AnsweringB');
      const start=fixture.data.calls.length, steers=fixture.data.followups.length;
      const incoming=fixture.mail('source-editor','waiting-a','Chiedi a B un nome e riportamelo.');
      fixture.deliver(incoming);
      await fixture.until(()=>fixture.data.calls.length===start+1);
      const active=fixture.data.calls[start];
      fixture.emit(start,'Prima dello scambio.');await fixture.settle();
      const question=fixture.mail('waiting-a','answering-b','Che nome scegli?',{
        sourceQueueEntryId:active.sourceQueueEntryId,sourceRequestId:active.requestId,status:'complete'});
      await fixture.settle();
      const reply=fixture.mail('answering-b','waiting-a','Gir pagina',{
        replyTo:question.id,requiresReply:false});
      await fixture.settle();
      const unrelated=fixture.mail('source-editor','waiting-a','Richiesta indipendente');
      fixture.interaction(start,{id:'pending-input',kind:'permission',status:'pending',title:'A needs approval'});
      fixture.deliver(unrelated); fixture.deliver(reply); fixture.deliver(reply);
      fixture.deliver(question);
      await fixture.settle();
      if(fixture.data.followups.length!==steers) throw Error('Mail preempted a pending user approval');
      fixture.interaction(start,{id:'pending-input',status:'resolved'});
      await fixture.until(()=>reply.status==='complete');
      const pane=YAAMChat.forConversation('waiting-a');
      const rows=()=>[...pane.root.querySelector('[data-chat-field="chat-thread"]').children]
        .filter(el=>el.matches('.chat-correspondence,.chat-msg--assistant'))
        .map(el=>el.dataset.transferId || el.querySelector('.chat-bubble').textContent.trim() || 'running');
      const liveRows=rows();
      fixture.emit(start,'B ha scelto Gir pagina.');await fixture.settle();
      const streamedRows=rows();
      const during={active:YAAMChat.forConversation('waiting-a').isRunning,calls:fixture.data.calls.length-start,
        initial:incoming.status,unrelated:unrelated.status,steers:fixture.data.followups.length-steers,
        payload:fixture.data.followups.at(-1),claims:fixture.data.claims.filter(item=>item.id===reply.id).length,
        users:YAAMChat.forConversation('waiting-a').chat.messages.filter(m=>m.role==='user').length};
      const settlement=YAAM.settleChatMessage;let finalText;
      YAAM.settleChatMessage=(id,target,run,status,text)=>{
        if(id===incoming.id) finalText=text;
        return settlement(id,target,run,status,text);
      };
      try {
        fixture.finish(start,undefined,{output:'B ha scelto Gir pagina.'});
        await fixture.until(()=>fixture.data.calls.length===start+2);
        fixture.finish(start+1,'Seconda richiesta completata.');
        await fixture.until(()=>unrelated.status==='complete');
      } finally {YAAM.settleChatMessage=settlement;}
      return {during,finalText,activeId:active.requestId,liveRows,streamedRows,finalRows:rows(),
        ids:[incoming.id,question.id,reply.id,unrelated.id]};
    })()`);
    assert.equal(result.during.active,true); assert.equal(result.during.initial,'processing');
    assert.equal(result.during.unrelated,'pending'); assert.equal(result.during.calls,1);
    assert.equal(result.during.users,0); assert.equal(result.during.claims,1); assert.equal(result.during.steers,1);
    assert.equal(result.during.payload.activeRequestId,result.activeId);
    assert.equal(result.during.payload.linkedChatReply,true); assert.match(result.during.payload.followupPrompt,/Gir pagina/);
    assert.equal(result.finalText,'B ha scelto Gir pagina.');
    const [incoming,question,reply,unrelated]=result.ids;
    const prefix=[incoming,'Prima dello scambio.',question,reply,unrelated];
    assert.deepEqual(result.liveRows,[...prefix,'running']);
    assert.deepEqual(result.streamedRows,[...prefix,'B ha scelto Gir pagina.']);
    assert.deepEqual(result.finalRows,[...prefix,'B ha scelto Gir pagina.','Seconda richiesta completata.']);
  });

  await test('recovered pending mail stays paused until the user resumes the queue', async () => {
    const result = await page(`(async () => {
      fixture.seed('recovered-recipient','Recovered','claude',{composerState:fixture.savedDraft('Bozza ripristinata','claude',[],true)});
      const mail=fixture.mail('source-editor','recovered-recipient','Richiesta pendente dal riavvio');const before=fixture.data.calls.length;
      await fixture.open('recovered-recipient');await fixture.until(()=>fixture.queued().some(text=>text.includes(mail.content)));
      const paused={calls:fixture.data.calls.length-before,status:mail.status,draft:document.getElementById('chat-input').value};
      fixture.click('#chat-queue-pause');await fixture.until(()=>fixture.data.calls.length===before+1);fixture.finish(before,'Ripresa completata');await fixture.until(()=>mail.status==='complete');
      return {paused,calls:fixture.data.calls.length-before};
    })()`);
    assert.deepEqual(result.paused,{calls:0,status:'pending',draft:'Bozza ripristinata'});assert.equal(result.calls,1);
  });

  await test('mail headings localize in both languages and colored prompts stay readable in light and dark themes', async () => {
    for (const [language,theme] of [['it','light'],['en','dark']]) {
      const result=await page(`(async()=>{
        fixture.language=${JSON.stringify(language)};document.documentElement.dataset.theme=${JSON.stringify(theme)};window.dispatchEvent(new Event('YAAM:language-changed'));
        await fixture.open('source-editor');fixture.input('Testo normale con @Balena e @Hidden.');await fixture.settle();
        const source={labels:[...document.querySelectorAll('.chat-correspondence summary')].map(item=>item.textContent),colored:[...document.querySelectorAll('#chat-input-highlights .chat-mention--chat')].map(item=>getComputedStyle(item).color),normal:getComputedStyle(document.querySelector('#chat-input-highlights .chat-input-mirror')).color,input:getComputedStyle(document.getElementById('chat-input')).color};
        return source;
      })()`);
      assert.ok(result.labels.length>=3);assert.ok(result.labels.every(label=>label.includes(language==='it'?'Messaggio inviato a':'Message sent to')));
      assert.deepEqual(result.colored,['rgb(211, 79, 79)','rgb(47, 129, 188)']);assert.notEqual(result.normal,'rgba(0, 0, 0, 0)');assert.equal(result.input,'rgba(0, 0, 0, 0)');
      const screenshot=path.join(os.tmpdir(),`YAAM-chat-messaging-${theme}.png`);fs.writeFileSync(screenshot,(await win.webContents.capturePage()).toPNG());process.stdout.write(`SCREENSHOT ${screenshot}\n`);
    }
  });
  await test('attachments and delegated rights are visible; final responses return to the sender without copying context or causing reply loops', async () => {
    const result = await page(`(async () => {
      fixture.language='it';window.dispatchEvent(new Event('YAAM:language-changed'));
      fixture.seed('reply-source','Mittente','openai',{messages:[{role:'user',content:'SOURCE_PRIVATE_CONTEXT'}]});
      fixture.seed('reply-target','Destinataria','claude',{messages:[{role:'user',content:'RECIPIENT_PRIVATE_CONTEXT'}]});
      const originalSettle=YAAM.settleChatMessage;
      YAAM.settleChatMessage=async (...args)=>{
        const result=await originalSettle(...args);
        if(result.ok && !result.transfer.replyTo && result.transfer.requiresReply!==false){
          const mail=result.transfer;
          result.reply=fixture.mail(mail.targetId,mail.sourceId,args[4]||'No final answer',{replyTo:mail.id,requiresReply:false});
        }
        return result;
      };
      const before=fixture.data.calls.length, initial=fixture.data.transfers.length;
      const mail=fixture.mail('reply-source','reply-target','Controlla il documento',{requiresReply:true,
        attachments:[{path:'/authorized/document.txt',realPath:'/authorized/document.txt',name:'document.txt',kind:'file',access:'read'}],
        chatPermissions:[{chatId:'unrelated-editor',access:'message'}]});
      fixture.deliver(mail);await fixture.until(()=>fixture.data.calls.length===before+1);
      const incoming=fixture.data.calls[before];
      await fixture.open('reply-target', { active: true });
      if (!document.querySelector('.chat-correspondence').open) throw Error('Incoming request is collapsed');
      const attachment=document.querySelector('.chat-correspondence-attachment')?.textContent;
      const permission=document.querySelector('.chat-correspondence-permission')?.textContent;
      const visible=document.querySelector('.chat-correspondence-attachment').checkVisibility();
      let opened;const oldOpen=YAAM.openOutputFile;
      YAAM.openOutputFile=(...args)=>{opened=args;return Promise.resolve({ok:true});};
      document.querySelector('.chat-correspondence-attachment button').click();YAAM.openOutputFile=oldOpen;
      fixture.finish(before,'Risposta finale con esito verificato');
      await fixture.until(()=>fixture.data.calls.length===before+2);
      const response=fixture.data.transfers.find(item=>item.replyTo===mail.id), returning=fixture.data.calls[before+1];
      fixture.finish(before+1,'Esito ricevuto');await fixture.until(()=>response.status==='complete');
      const sentBox=YAAMChat.forConversation('reply-target').root.querySelector('.chat-correspondence--sent');
      if(!sentBox?.open || !sentBox.querySelector('summary').textContent.includes('Risposta inviata a @Mittente') ||
          !sentBox.textContent.includes(response.content)) throw Error('Missing visible outbound reply');
      await fixture.open('reply-source');await fixture.settle();
      const displayed=[...document.querySelectorAll('.chat-correspondence')].find(item=>item.dataset.transferId===response.id);
      const reply={content:response.content,linked:response.replyTo,requiresReply:response.requiresReply,
        visible:!!displayed,mark:displayed.querySelector('summary').textContent};
      YAAM.settleChatMessage=originalSettle;
      return {incoming,returning,attachment,permission,visible,opened,reply,calls:fixture.data.calls.length-before,
        transfers:fixture.data.transfers.length-initial,mailId:mail.id};
    })()`);
    assert.equal(result.calls,2);assert.equal(result.transfers,2);
    assert.equal(result.incoming.sourceText,undefined);assert.deepEqual(result.incoming.chatMentionTargets,[]);
    assert.match(result.incoming.prompt,/RECIPIENT_PRIVATE_CONTEXT/);assert.doesNotMatch(result.incoming.prompt,/SOURCE_PRIVATE_CONTEXT/);
    assert.match(result.returning.prompt,/SOURCE_PRIVATE_CONTEXT/);assert.doesNotMatch(result.returning.prompt,/RECIPIENT_PRIVATE_CONTEXT/);
    assert.equal(result.attachment,'document.txt (Read)');assert.match(result.permission,/@Caffe \(Send messages\)/);
    assert.equal(result.visible,true);assert.deepEqual(result.opened,['/authorized/document.txt',{conversationId:'reply-target'}]);
    assert.deepEqual(result.reply,{content:'Risposta finale con esito verificato',linked:result.mailId,requiresReply:false,visible:true,mark:'↙Risposta ricevuta da @Destinataria'});
  });
  await test('assistant chat tags retain user colors through streaming, history and linked quotations without granting access', async () => {
    const passage = 'Le due immagini di @squirrel sono presenti su disco e risultano pubblicate correttamente nella risposta.';
    const source = passage + '\n\n**@SQUIRREL** e @Balena.\n\n> Controlla @squirrel.\n\n'
      + '`@squirrel`\n\n```text\n@squirrel\n```\n\n'
      + '[profilo @squirrel](https://example.invalid/@squirrel) person@squirrel @squirrel.txt @squirrel/path @unknown';
    const result = await page(`(async () => {
      fixture.seed('mention-squirrel', 'squirrel', 'grok', {identifierColor:'#a34fa1'});
      fixture.seed('mention-answer', 'ProvaTag', 'openai', {messages:[
        {role:'user',content:'Controlla @squirrel',chatTargets:[{id:'mention-squirrel',identifierLabel:'squirrel',color:'#a34fa1'}]},
        {role:'assistant',status:'complete',content:${JSON.stringify(source)}}
      ]});
      await fixture.open('mention-answer');await fixture.settle();
      const api=YAAMChat.forConversation('mention-answer');
      const colors=[];
      for(const theme of ['light','dark']) {
        document.documentElement.dataset.theme=theme;
        const user=document.querySelector('.chat-bubble-user .chat-mention--chat');
        const assistant=document.querySelector('.chat-bubble-assistant .chat-mention--chat');
        colors.push({theme,user:getComputedStyle(user).color,assistant:assistant&&getComputedStyle(assistant).color,
          userBackground:getComputedStyle(user).backgroundColor,assistantBackground:assistant&&getComputedStyle(assistant).backgroundColor});
      }
      const bubble=document.querySelector('.chat-bubble-assistant');
      const marks=()=>[...bubble.querySelectorAll('.chat-mention--chat')].map(node=>node.textContent);
      const historical=marks();api.refreshContacts();api.refreshContacts();const repeated=marks();
      const excluded=bubble.querySelectorAll('a .chat-mention, code .chat-mention, pre .chat-mention').length;
      const paragraph=bubble.querySelector('p').textContent;
      await fixture.quoteMenu('.chat-bubble-assistant p',${JSON.stringify(passage)});fixture.clickQuote();await fixture.settle();
      const quote=document.querySelector('.chat-composer-quote-text');
      const draftQuote={text:quote.textContent,marks:[...quote.querySelectorAll('.chat-mention--chat')].map(node=>node.textContent)};
      fixture.input('Verifica questa frase.');await fixture.settle();const index=fixture.data.calls.length;
      fixture.click('#chat-send');await fixture.until(()=>fixture.data.calls.length===index+1);
      const sentQuote=document.querySelector('.chat-bubble-user .chat-message-quote-text');
      const quotedMarks=[...sentQuote.querySelectorAll('.chat-mention--chat')].map(node=>node.textContent);
      fixture.emit(index,'Ancora @squi');await fixture.settle();
      const partial=[...document.querySelectorAll('.chat-bubble-assistant')].at(-1).querySelectorAll('.chat-mention--chat').length;
      fixture.emit(index,'rrel disponibile.');await fixture.settle();
      const streamed=[...document.querySelectorAll('.chat-bubble-assistant')].at(-1).querySelector('.chat-mention--chat')?.textContent;
      await fixture.done(index,'Ancora @squirrel disponibile.');
      const saved=JSON.parse(JSON.stringify(api.chat));
      fixture.seed('mention-restored','Ripristinata','openai',{messages:saved.messages});await fixture.open('mention-restored');
      const restored=[...document.querySelectorAll('.chat-bubble-assistant .chat-mention--chat')].map(node=>node.textContent);
      return {colors,historical,repeated,excluded,paragraph,draftQuote,quotedMarks,partial,streamed,restored,
        original:saved.messages[1].content,permissions:fixture.data.calls[index].chatTargets.map(item=>item.id),
        explicit:fixture.data.calls[index].chatMentionTargets};
    })()`);
    assert.deepEqual(result.historical,['@squirrel','@squirrel','@Balena','@squirrel','@squirrel','@squirrel','@squirrel']);
    assert.deepEqual(result.repeated,result.historical);
    for(const item of result.colors) {
      assert.equal(item.assistant,item.user,item.theme);assert.equal(item.assistant,'rgb(163, 79, 161)');
      assert.equal(item.assistantBackground,item.userBackground,item.theme);
    }
    assert.equal(result.excluded,3);assert.equal(result.paragraph,passage);assert.equal(result.original,source);
    assert.deepEqual(result.draftQuote,{text:'"'+passage+'"',marks:['@squirrel']});
    assert.deepEqual(result.quotedMarks,['@squirrel']);assert.equal(result.partial,0);assert.equal(result.streamed,'@squirrel');
    assert.deepEqual(result.restored,[...result.historical,'@squirrel']);
    assert.deepEqual(result.explicit,[]);assert.deepEqual(result.permissions,['mention-squirrel']);
  });
  for (const provider of ['openai','claude','grok','antigravity','qwen']) {
    await test(`${provider}: user, activity, final, linked quotes and restored chats highlight every known tag`, async () => {
      const result = await page(`(async () => {
        const provider=${JSON.stringify(provider)},id='all-tags-'+provider;
        fixture.seed('all-tags-peeler','peeler','qwen',{identifierColor:'#4361aa',identifierLabels:['peeler','pelapatate']});
        const passage='In @peeler premi Riprova sulla preview già in errore.';
        const source=['Controllo @peeler.','','<<<YAAM_THINK>>>','Valuto @peeler.','<<<END_YAAM_THINK>>>',
          '<<<YAAM_TOOL:Verifica>>>','Esito @peeler.','<<<END_YAAM_TOOL>>>','',passage].join(String.fromCharCode(10));
        const answer={role:'assistant',provider,status:'complete',content:source};
        const quote=YAAMChatQuotes.create(answer,id,passage);
        fixture.seed(id,'Tags'+provider,provider,{messages:[
          {role:'user',content:'Controlla @peeler e @pelapatate.'},
          answer,{role:'user',promptText:'Verifica.',content:'Verifica.',quotes:[quote]},
          {role:'assistant',status:'error',content:'Errore di @peeler.',error:{key:'Execution failed.'}}
        ]});
        await fixture.open(id);await fixture.settle();
        const api=YAAMChat.forConversation(id),root=api.root;
        const marks=node=>[...node.querySelectorAll('.chat-mention--chat')].map(mark=>mark.textContent);
        const user=marks(root.querySelector('.chat-bubble-user'));
        const assistant=marks(root.querySelector('.chat-bubble-assistant'));
        const thought=marks(root.querySelector('.execution-thinking'));
        const tool=marks(root.querySelector('.execution-tool'));
        const error=marks(root.querySelector('.chat-error'));
        const quoted=marks(root.querySelector('.chat-message-quote-text'));
        const before=JSON.stringify(api.chat.messages);
        api.refreshContacts();api.refreshContacts();
        fixture.input('Continua.');await fixture.settle();const index=fixture.data.calls.length;fixture.click('#chat-send');
        await fixture.until(()=>fixture.data.calls.length===index+1);
        fixture.emit(index,'Ora @pee');await fixture.settle();
        const partial=marks([...root.querySelectorAll('.chat-bubble-assistant')].at(-1));
        fixture.emit(index,'ler.');await fixture.settle();
        const streamed=marks([...root.querySelectorAll('.chat-bubble-assistant')].at(-1));
        await fixture.done(index,'Ora @peeler.');
        const saved=JSON.parse(JSON.stringify(api.chat));
        fixture.seed(id+'-restored','Restored'+provider,provider,{messages:saved.messages});
        await fixture.open(id+'-restored');await fixture.settle();
        const restored=marks(YAAMChat.forConversation(id+'-restored').root.querySelector('.chat-bubble-assistant'));
        return {user,assistant,thought,tool,error,quoted,partial,streamed,restored,provider:fixture.data.calls[index].provider,
          explicit:fixture.data.calls[index].chatMentionTargets,contacts:fixture.data.calls[index].chatTargets,
          unchanged:JSON.stringify(saved.messages.slice(0,4))===before};
      })()`);
      assert.deepEqual(result.user,['@peeler','@peeler']);
      assert.deepEqual(result.assistant,['@peeler','@peeler','@peeler','@peeler']);
      assert.deepEqual(result.thought,['@peeler']);assert.deepEqual(result.tool,['@peeler']);
      assert.deepEqual(result.error,['@peeler']);
      assert.deepEqual(result.quoted,['@peeler']);assert.deepEqual(result.partial,[]);
      assert.deepEqual(result.streamed,['@peeler']);assert.deepEqual(result.restored,result.assistant);
      assert.equal(result.provider,provider);assert.deepEqual(result.explicit,[]);assert.deepEqual(result.contacts,[]);
      assert.equal(result.unchanged,true);
    });
  }
  await test('historical peeler tags and quoted selections retain saved colors when the target is absent from history', async () => {
    const result=await page(`(async()=>{
      delete fixture.data.chats['all-tags-peeler'];
      const id='old-peeler-quote',passage='In @peeler premi Riprova sulla preview già in errore. Il PDF non va rigenerato.';
      const answer={role:'assistant',content:['Analizzo @peeler.','',passage].join(String.fromCharCode(10)),status:'complete'};
      const quote=YAAMChatQuotes.create(answer,id,passage);
      fixture.seed(id,'OldQuote','openai',{messages:[
        {role:'user',content:'Risolvi @peeler.',chatTargets:[{id:'deleted-peeler',identifierLabel:'peeler',color:'#765432'}]},
        answer,{role:'user',content:'Verifica la citazione.',promptText:'Verifica la citazione.',quotes:[quote]}
      ]});
      await fixture.open(id);await fixture.settle();
      const api=YAAMChat.forConversation(id),root=api.root;
      api.refreshContacts();
      const marks=[...root.querySelectorAll('.chat-thread .chat-mention--chat')].map(mark=>({
        text:mark.textContent,id:mark.dataset.chatId,color:getComputedStyle(mark).color}));
      fixture.input('Prosegui.');await fixture.settle();const index=fixture.data.calls.length;fixture.click('#chat-send');
      await fixture.until(()=>fixture.data.calls.length===index+1);await fixture.done(index);
      return {marks,explicit:fixture.data.calls[index].chatMentionTargets,contacts:fixture.data.calls[index].chatTargets};
    })()`);
    assert.deepEqual(result.marks,Array(4).fill({text:'@peeler',id:'deleted-peeler',color:'rgb(118, 84, 50)'}));
    assert.deepEqual(result.explicit,[]);assert.deepEqual(result.contacts,[]);
  });
  await test('late history metadata and changed colors repaint existing messages and composer quotes in place', async () => {
    const result = await page(`(async()=>{
      const passage='Controlla @LateTag.';
      fixture.seed('late-tags','LateSource','openai',{messages:[{role:'user',content:passage},{role:'assistant',content:passage,status:'complete'}]});
      await fixture.open('late-tags');await fixture.settle();
      const api=YAAMChat.forConversation('late-tags'),root=api.root;
      await fixture.quoteMenu('.chat-bubble-assistant p',passage);fixture.clickQuote();await fixture.settle();
      const bubble=root.querySelector('.chat-bubble-assistant'),quote=root.querySelector('.chat-composer-quote-text');
      const before=root.querySelectorAll('.chat-mention--chat').length;
      fixture.seed('late-target','LateTag','grok',{identifierColor:'#123456'});
      YAAMChat.show();await fixture.settle();
      if(root.querySelectorAll('.chat-mention--chat').length!==3) throw new Error(JSON.stringify({
        count:root.querySelectorAll('.chat-mention--chat').length,bubble:bubble.innerHTML,quote:quote?.innerHTML,
        marks:[...root.querySelectorAll('.chat-mention--chat')].map(mark=>mark.parentElement.className)}));
      fixture.data.chats['late-target'].identifierColor='#987654';YAAMChat.show();
      await fixture.settle();
      const currentBubble=root.querySelector('.chat-bubble-assistant'),currentQuote=root.querySelector('.chat-composer-quote-text');
      api.refreshContacts();api.refreshContacts();
      return {before,colors:[...root.querySelectorAll('.chat-mention--chat')].map(mark=>getComputedStyle(mark).color),
        sameBubble:currentBubble===root.querySelector('.chat-bubble-assistant'),sameQuote:currentQuote===root.querySelector('.chat-composer-quote-text'),
        text:currentBubble.textContent,quote:currentQuote.textContent};
    })()`);
    assert.equal(result.before,0);assert.deepEqual(result.colors,Array(3).fill('rgb(152, 118, 84)'));
    assert.equal(result.sameBubble,true);assert.equal(result.sameQuote,true);
    assert.equal(result.text.trim(),'Controlla @LateTag.');assert.equal(result.quote,'"Controlla @LateTag."');
  });
  await test('inline formatting preserves complete tags, boundaries, links, code copying and repeated decoration', async () => {
    const result=await page(`(()=>{
      const root=document.createElement('div');document.body.append(root);
      root.innerHTML='<p>@<strong>peeler</strong> <em>@pee</em>ler <a href="https://example.invalid/@peeler">@<b>peeler</b></a></p>'+
        '<p>person<strong>@peeler</strong> @peeler<em>.txt</em> /<b>@peeler</b> <span>@pee</span><br>ler</p>'+
        '<pre><code><span>@</span><span>peeler</span></code></pre>'+
        '<button>@peeler</button><div class="markdown-artifact-stage">@peeler</div>';
      const before=root.textContent,items=[{kind:'chat',chatId:'p',path:'chat:p',name:'peeler',color:'#123456'}];
      YAAMChatMentions.highlight(root,items);
      const texts=[...root.querySelectorAll('p,pre')].map(node=>[...node.querySelectorAll('mark')].map(mark=>mark.textContent).join(''));
      const html=root.innerHTML;YAAMChatMentions.highlight(root,items);
      const result={texts,unchanged:root.textContent===before,idempotent:html===root.innerHTML,
        code:root.querySelector('code').textContent,href:root.querySelector('a').href,
        excluded:root.querySelectorAll('button mark,.markdown-artifact-stage mark').length};
      root.remove();return result;
    })()`);
    assert.deepEqual(result.texts,['@peeler@peeler@peeler','','@peeler']);
    assert.equal(result.unchanged,true);assert.equal(result.idempotent,true);assert.equal(result.excluded,0);
    assert.equal(result.code,'@peeler');assert.equal(result.href,'https://example.invalid/@peeler');
  });
  await test('chat tags open their stable history ID only on Cmd/Ctrl left click', async () => {
    const result = await page(`(async()=>{
      fixture.seed('navigate-target','NavigateTarget');
      fixture.seed('navigate-source','NavigateSource','openai',{messages:[
        {role:'user',content:'Leggi @NavigateTarget.',chatTargets:[{id:'navigate-target',identifierLabel:'NavigateTarget'}]},
        {role:'assistant',content:'Apri @NavigateTarget.',status:'complete'}
      ]});
      await fixture.open('navigate-source');await fixture.settle();
      const root=YAAMChat.active().root,opened=[];
      for(const selector of ['.chat-bubble-user','.chat-bubble-assistant']){
        for(const options of [{},{button:1,metaKey:true},{button:2,ctrlKey:true},{metaKey:true},{ctrlKey:true}]){
          root.querySelector(selector+' .chat-mention--chat').dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,...options}));
          await fixture.settle();opened.push(YAAMChat.active().chat.id);
          if(YAAMChat.active().chat.id!=='navigate-source')await fixture.open('navigate-source');
        }
      }
      return {opened,calls:fixture.data.calls.length};
    })()`);
    assert.deepEqual(result.opened,Array(2).fill(['navigate-source','navigate-source','navigate-source','navigate-target','navigate-target']).flat());
  });
  await test('deleted tags stay struck and inert after name reuse, save/reload and new messages', async () => {
    const result=await page(`(async()=>{
      delete fixture.data.chats['navigate-target'];fixture.seed('navigate-replacement','NavigateTarget');
      await fixture.open('navigate-source');YAAMChat.show();await fixture.settle();
      const api=YAAMChat.active(), root=api.root;
      const tags=()=>[...root.querySelectorAll('.chat-mention--chat')].map(tag=>({id:tag.dataset.chatId,
        deleted:tag.dataset.chatMentionDeleted,decoration:getComputedStyle(tag).textDecorationLine,role:tag.getAttribute('role')}));
      const before=tags();
      for(const tag of root.querySelectorAll('.chat-mention--chat')) {
        tag.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,metaKey:true}));
        tag.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
      }
      await fixture.settle();const active=YAAMChat.active().chat.id;
      await api.save();
      const saved=JSON.parse(JSON.stringify(fixture.data.chats['navigate-source'].messages));
      fixture.seed('sealed-reloaded','SealedReloaded','openai',{messages:saved});await fixture.open('sealed-reloaded');
      const reloaded=[...YAAMChat.active().root.querySelectorAll('.chat-mention--chat')].map(tag=>({id:tag.dataset.chatId,deleted:tag.dataset.chatMentionDeleted}));
      fixture.input('Nuovo riferimento @NavigateTarget.');await fixture.settle();const index=fixture.data.calls.length;fixture.click('#chat-send');
      await fixture.until(()=>fixture.data.calls.length===index+1);await fixture.done(index,'Controllo @NavigateTarget.');
      const current=YAAMChat.active();
      const fresh=[...current.root.querySelectorAll('.chat-bubble-user')].at(-1).querySelector('.chat-mention--chat');
      const answer=[...current.root.querySelectorAll('.chat-bubble-assistant')].at(-1).querySelector('.chat-mention--chat');
      return {before,active,saved:saved.map(message=>({refs:message.chatMentionRefs,targets:message.chatTargets})),reloaded,
        fresh:{id:fresh.dataset.chatId,deleted:fresh.dataset.chatMentionDeleted||'',role:fresh.getAttribute('role')},
        answer:{id:answer.dataset.chatId,deleted:answer.dataset.chatMentionDeleted||''}};
    })()`);
    assert.ok(result.before.length>=2);
    assert.ok(result.before.every(tag=>tag.id==='navigate-target' && tag.deleted==='true' && tag.decoration==='line-through' && tag.role===null));
    assert.equal(result.active,'navigate-source');
    assert.ok(result.saved.every(message=>message.refs.some(ref=>ref.id==='navigate-target'&&ref.deleted)));
    assert.equal(result.saved[1].targets,undefined);
    assert.ok(result.reloaded.every(tag=>tag.id==='navigate-target'&&tag.deleted==='true'));
    assert.deepEqual(result.fresh,{id:'navigate-replacement',deleted:'',role:'link'});
    assert.deepEqual(result.answer,{id:'navigate-replacement',deleted:''});
  });
  await test('legacy references bind to their saved UUID on first load after name reuse', async () => {
    const result=await page(`(async()=>{
      fixture.seed('legacy-reused','lock','openai',{identifierLabels:['lock','serratura']});
      fixture.seed('legacy-deleted-source','LegacyDeleted','openai',{messages:[
        {role:'user',content:'Leggi @serratura.',chatTargets:[{id:'legacy-missing',identifierLabel:'serratura',color:'#123456'}]},
        {role:'assistant',content:'Controllo @serratura e @**serratura**.',status:'complete'}
      ]});
      await fixture.open('legacy-deleted-source');await fixture.settle();
      const api=YAAMChat.active();await api.save();
      const tags=[...api.root.querySelectorAll('.chat-mention--chat')].map(tag=>({id:tag.dataset.chatId,deleted:tag.dataset.chatMentionDeleted}));
      fixture.seed('legacy-missing','serratura');YAAMChat.show();await fixture.settle();
      const revived=[...api.root.querySelectorAll('.chat-mention--chat')].map(tag=>({deleted:tag.dataset.chatMentionDeleted,role:tag.getAttribute('role')}));
      return {tags,revived};
    })()`);
    assert.ok(result.tags.length>=3);
    assert.ok(result.tags.every(tag=>tag.id==='legacy-missing' && tag.deleted==='true'));
    assert.ok(result.revived.every(tag=>tag.deleted==='true' && tag.role===null));
  });
  await test('failed or partial history requests cannot permanently strike live tags', async () => {
    const result=await page(`(async()=>{
      await fixture.open('sealed-reloaded');const list=YAAM.listChats, results=[];
      for(const response of [{ok:false,chats:[]},{ok:true,chats:[],complete:false}]){
        YAAM.listChats=async()=>response;YAAMChat.show();await fixture.settle();
        const tag=[...YAAMChat.active().root.querySelectorAll('.chat-bubble-user')].at(-1).querySelector('.chat-mention--chat');
        results.push({deleted:tag.dataset.chatMentionDeleted||'',stored:YAAMChat.active().chat.messages.at(-2).chatMentionRefs.some(ref=>ref.deleted)});
        YAAM.listChats=list;YAAMChat.show();await fixture.settle();
      }
      return results;
    })()`);
    assert.deepEqual(result,[{deleted:'',stored:false},{deleted:'',stored:false}]);
  });
  await test('historical tags localize on load and language changes, including parked panes and quotes', async () => {
    const result=await page(`(async()=>{
      fixture.language='en';window.dispatchEvent(new Event('YAAM:language-changed'));
      fixture.seed('localized-target','dolphin2','openai',{identifier:{word:'dolphin',suffix:'2'},identifierLabels:['dolphin2','delfino2']});
      fixture.seed('localized-source','LocalizedSource','openai',{messages:[
        {role:'user',content:'Leggi @delfino2.',chatTargets:[{id:'localized-target',identifierLabel:'delfino2'}]},
        {role:'assistant',content:'Leggi @delfino2. Poi @**delfino2** e [@delfino2](https://example.invalid/).',status:'complete'}
      ]});
      await fixture.open('localized-source');await fixture.settle();
      const api=YAAMChat.active(),root=api.root,bubble=root.querySelector('.chat-bubble-user');
      const before=JSON.stringify(api.chat.messages),texts=()=>[...root.querySelectorAll('.chat-bubble-text,.chat-bubble-assistant p')].map(n=>n.textContent);
      const english=texts();
      await fixture.open('navigate-source');fixture.language='it';window.dispatchEvent(new Event('YAAM:language-changed'));await fixture.settle();
      const italian=texts(),sameParked=bubble===root.querySelector('.chat-bubble-user');await fixture.open('localized-source');
      const reopened=root.querySelector('.chat-bubble-user');
      fixture.language='en';window.dispatchEvent(new Event('YAAM:language-changed'));await fixture.settle();
      const again=texts();api.refreshContacts();api.refreshContacts();
      return {english,italian,again,unchanged:before===JSON.stringify(api.chat.messages),same:sameParked&&reopened===root.querySelector('.chat-bubble-user')};
    })()`);
    assert.deepEqual(result.english,['Leggi @dolphin2.','Leggi @dolphin2. Poi @dolphin2 e @dolphin2.']);
    assert.deepEqual(result.italian,['Leggi @delfino2.','Leggi @delfino2. Poi @delfino2 e @delfino2.']);
    assert.deepEqual(result.again,result.english);assert.equal(result.unchanged,true);assert.equal(result.same,true);
  });
  await test('quoting a translated tag retains its original source reference', async () => {
    const result=await page(`(async()=>{
      await fixture.open('localized-source');await fixture.settle();
      await fixture.quoteMenu('.chat-bubble-user .chat-bubble-text','Leggi @dolphin2.');fixture.clickQuote();await fixture.settle();
      const root=YAAMChat.active().root,english=root.querySelector('.chat-composer-quote-text')?.textContent;
      fixture.language='it';window.dispatchEvent(new Event('YAAM:language-changed'));await fixture.settle();
      const italian=root.querySelector('.chat-composer-quote-text')?.textContent;
      fixture.language='en';window.dispatchEvent(new Event('YAAM:language-changed'));await fixture.settle();
      fixture.input('Verifica.');const index=fixture.data.calls.length;fixture.click('#chat-send');
      await fixture.until(()=>fixture.data.calls.length===index+1);await fixture.done(index);
      return {english,italian,sent:root.querySelectorAll('.chat-message-quote-text').length,errors:fixture.data.errors};
    })()`);
    assert.equal(result.english,'"Leggi @dolphin2."');assert.equal(result.italian,'"Leggi @delfino2."');assert.ok(result.sent);assert.deepEqual(result.errors,[]);
  });
  await test('real partial catalog migrates historical deleted tags, survives reload and ignores reused names', async () => {
    const { catalog, writeChat } = require('./helpers/chat-catalog-fixture.cjs');
    const folder = path.join(scratch, 'historical-project', 'YAAM-data', 'chats');
    await fs.promises.mkdir(path.join(folder, 'residual', 'output'), { recursive: true });
    const unreadable = await writeChat(folder, 'chat-historical-unreadable');
    await fs.promises.writeFile(unreadable, '{broken');
    const backend = await catalog(folder)();
    assert.equal(backend.ok, true); assert.equal(backend.complete, false);
    const historical = process.env.YAAM_HISTORICAL_MESSAGE_FILE
      ? JSON.parse(fs.readFileSync(process.env.YAAM_HISTORICAL_MESSAGE_FILE, 'utf8'))
      : { role: 'user', content: 'Leggi @mucca. Leggi @serratura e @pinguino.', chatTargets: [
        { id: 'historic-cow', identifierLabel: 'mucca', color: '#5776d5' },
        { id: 'historic-lock', identifierLabel: 'serratura', color: '#d34f4f' },
        { id: 'historic-penguin', identifierLabel: 'pinguino', color: '#c55e31' }],
        chatMentionRefs: [ { id: 'historic-lock', identifierLabel: 'serratura', aliases: ['serratura'] },
          { id: 'historic-penguin', identifierLabel: 'pinguino', aliases: ['pinguino'] } ] };
    const lists = require('../src/shared/chat-wordlists').getBundledIdentifierLists();
    const result = await page(`(async()=>{
      const historical=${JSON.stringify(historical)}, backend=${JSON.stringify(backend)}, lists=${JSON.stringify(lists)};
      const originalI18n=YAAM.getI18nSync, originalList=YAAM.listChats;
      const cow=historical.chatTargets.find(item=>item.identifierLabel==='mucca');
      const missing=historical.chatTargets.filter(item=>item.id!==cow.id).map(item=>item.id);
      YAAM.getI18nSync=()=>({...originalI18n(),chatIdentifierLists:lists});
      fixture.language='en';window.dispatchEvent(new Event('YAAM:language-changed'));
      fixture.seed(cow.id,'cow','openai',{identifier:{word:'cow',suffix:'1'},identifierLabels:['cow','mucca']});
      fixture.seed('historical-source','HistoricalSource','openai',{messages:[historical,
        {role:'assistant',content:'Controllo @serratura e @pinguino.',status:'complete'},
        {role:'user',content:'Leggi @Uncertain.',chatTargets:[{id:'chat-historical-unreadable',identifierLabel:'Uncertain'}]}]});
      let inventory=backend.existingIds;
      YAAM.listChats=async()=>{const result=await originalList();return {...result,complete:backend.complete,
        ...(inventory ? {existingIds:[...result.chats.map(item=>item.id),...inventory]} : {})};};
      await fixture.open('historical-source');await fixture.settle();
      const api=YAAMChat.active(), root=api.root;
      const tags=()=>[...root.querySelectorAll('.chat-mention--chat')].map(tag=>({id:tag.dataset.chatId,text:tag.textContent,
        deleted:tag.dataset.chatMentionDeleted||'',decoration:getComputedStyle(tag).textDecorationLine,role:tag.getAttribute('role')}));
      const initial=tags(); await api.save();
      const saved=JSON.parse(JSON.stringify(fixture.data.chats['historical-source'].messages));
      fixture.language='it';window.dispatchEvent(new Event('YAAM:language-changed'));await fixture.settle();
      const italian=tags();
      fixture.language='en';window.dispatchEvent(new Event('YAAM:language-changed'));await fixture.settle();
      fixture.seed('historical-new-lock','lock','openai',{identifier:{word:'lock',suffix:'1'},identifierLabels:['lock','serratura']});
      fixture.seed('historical-new-penguin','penguin','openai',{identifier:{word:'penguin',suffix:'1'},identifierLabels:['penguin','pinguino']});
      YAAMChat.show();await fixture.settle();
      for(const tag of root.querySelectorAll('.chat-mention--deleted'))tag.dispatchEvent(new MouseEvent('click',{metaKey:true,bubbles:true,cancelable:true}));
      await fixture.settle();const active=YAAMChat.active().chat.id;
      inventory=[];YAAMChat.show();await fixture.settle();const inventoryOnly=tags();
      fixture.seed('historical-reloaded','HistoricalReloaded','openai',{messages:saved});
      await fixture.open('historical-reloaded');await fixture.settle();
      const reloaded=[...YAAMChat.active().root.querySelectorAll('.chat-mention--chat')].map(tag=>({id:tag.dataset.chatId,text:tag.textContent,deleted:tag.dataset.chatMentionDeleted||''}));
      YAAM.getI18nSync=originalI18n;YAAM.listChats=originalList;
      return {initial,italian,saved,missing,active,inventoryOnly,reloaded,content:historical.content,
        sourceUnchanged:api.chat.messages[0].content===historical.content};
    })()`);
    const gone = values => values.filter(tag => result.missing.includes(tag.id));
    assert.equal(gone(result.initial).length, 4);
    assert.deepEqual(gone(result.initial).map(tag=>tag.text), ['@lock','@penguin','@lock','@penguin']);
    assert.ok(gone(result.initial).every(tag=>tag.deleted==='true'&&tag.decoration==='line-through'&&tag.role===null));
    assert.deepEqual(gone(result.italian).map(tag=>tag.text), ['@serratura','@pinguino','@serratura','@pinguino']);
    assert.equal(result.initial.find(tag=>tag.id==='chat-historical-unreadable').deleted,'');
    assert.equal(result.inventoryOnly.find(tag=>tag.id==='chat-historical-unreadable').deleted,'true');
    assert.equal(result.active,'historical-source');assert.equal(result.sourceUnchanged,true);
    assert.equal(result.saved[0].content,result.content);
    assert.ok(result.saved[0].chatMentionRefs.filter(ref=>result.missing.includes(ref.id)).every(ref=>ref.deleted&&ref.identifier));
    assert.ok(gone(result.reloaded).every(tag=>tag.deleted==='true'));
  });
  await test('no renderer errors occurred', async () => assert.deepEqual(await page('fixture.data.errors'), []));
  await page(`(async()=>{await fixture.open('reply-target');document.querySelectorAll('.chat-correspondence').forEach(box=>box.open=true);await fixture.settle();})()`);
  const screenshotPath = path.join(os.tmpdir(),'YAAM-chat-messaging-ui.png');
  fs.writeFileSync(screenshotPath,(await win.webContents.capturePage()).toPNG());
  process.stdout.write(`SCREENSHOT ${screenshotPath}\n`);
  process.stdout.write(`RESULT ${testCount-failures.length}/${testCount} tests passed\n`);
  win.destroy();stopContentRenderer();fs.rmSync(scratch,{recursive:true,force:true});app.exit(failures.length?1:0);
}
main().catch(error=>{process.stderr.write(`${error.stack}\n`);if(win&&!win.isDestroyed())win.destroy();stopContentRenderer();fs.rmSync(scratch,{recursive:true,force:true});app.exit(1);});
