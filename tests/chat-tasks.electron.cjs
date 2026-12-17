/* The chat task list above the message box: real ChatPane/workspace in a hidden
 * window with offline IPC. Nothing of the user is touched: Electron data lives
 * in a scratch folder and every engine event is a deterministic fixture.
 * Run: node_modules/.bin/electron tests/chat-tasks.electron.cjs
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { renderContent, stopContentRenderer } = require('../src/main/content-renderer');
const defaults = require('./flat-translations.cjs');
const root = process.env.YAAM_CHAT_UI_TMPDIR || os.tmpdir();
fs.mkdirSync(root, { recursive: true });
const scratch = fs.mkdtempSync(path.join(root, 'YAAM-chat-tasks-'));
const shots = process.env.YAAM_TASKS_SHOTS || '';
app.setPath('userData', path.join(scratch, 'profile')); app.setPath('sessionData', path.join(scratch, 'session'));
app.commandLine.appendSwitch('disable-background-networking'); app.commandLine.appendSwitch('disable-component-update');
const rendererRoot = path.resolve(__dirname, '../src/renderer');
const source = fs.readFileSync(path.join(__dirname, 'chat-ui.electron.cjs'), 'utf8');
const mocks = source.slice(source.indexOf('function mocks() {'), source.indexOf('\nfunction page(script)'));
let win; const failures = []; let total = 0;
const page = script => win.webContents.executeJavaScript(script, true);
async function test(name, run) { total++; try { await run(); process.stdout.write(`PASS ${name}\n`); } catch (error) { failures.push(name); process.stdout.write(`FAIL ${name}: ${error.stack}\n`); } }
async function screenshot(name) { if (shots) fs.writeFileSync(path.join(shots, `${name}.png`), (await win.webContents.capturePage()).toPNG()); }

const TASKS = [
  { id: 'task-a1', text: 'Leggere la richiesta', done: true, createdAt: '2026-09-22T10:00:00+00:00', completedAt: '2026-09-22T10:05:00+00:00' },
  { id: 'task-b2', text: 'Scrivere i test del nuovo MCP', done: false, createdAt: '2026-09-22T10:01:00+00:00' },
  { id: 'task-c3', text: 'Aggiornare la documentazione', done: false, createdAt: '2026-09-22T10:02:00+00:00' },
];

async function main() {
  await app.whenReady();
  const preload = path.join(scratch, 'rendering.cjs');
  fs.writeFileSync(preload, "const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('YAAMRenderingFixture',{renderContentSync:payload=>ipcRenderer.sendSync('tasks:render',payload)});");
  ipcMain.on('tasks:render', async (event, payload) => { event.returnValue = await renderContent(payload); });
  win = new BrowserWindow({ show: false, width: 1100, height: 800, webPreferences: { preload, contextIsolation: true, sandbox: true, backgroundThrottling: false } });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (_detail, callback) => callback({ cancel: true }));
  let html = fs.readFileSync(path.join(rendererRoot, 'project.html'), 'utf8').replace(/<script src="js\/(?:workflow|kb-explorer)\.js"><\/script>/g, '');
  const italian = JSON.stringify(defaults.it).replaceAll('<', '\\u003c');
  html = html.replace('<head>', `<head><base href="${pathToFileURL(rendererRoot + path.sep).href}"><script>${mocks};mocks();` +
    `YAAM.getSettingsSync=()=>({theme:'light',connectors:{openai:'connected',claude:'connected'}});` +
    `(()=>{const base=YAAM.getI18nSync();const it=${italian};YAAM.getI18nSync=()=>({...base,language:'it',translations:{...it,...base.translations}});})();</script>`);
  const file = path.join(scratch, 'fixture.html'); fs.writeFileSync(file, html); await win.loadFile(file);
  await page(`(async()=>{document.getElementById('workflow-view').classList.add('hidden');for(const id of ['chat-view','chat-history','chat-history-divider'])document.getElementById(id).classList.remove('hidden');
    fixture.seed=(id,extra={})=>{fixture.data.chats[id]={id,title:id,provider:'openai',model:'gpt-5.4',effort:'high',permissionMode:'ask',kb:[],messages:[{role:'user',content:'Prepara il piano'},{role:'assistant',content:'Risposta con il piano completo.',answerText:'Risposta con il piano completo.',status:'complete',provider:'openai'}],...extra};};
    fixture.open=async id=>{window.YAAMChat.show();await fixture.until(()=>document.querySelector('[data-chat-id="'+id+'"] .chat-history-open'));fixture.click('[data-chat-id="'+id+'"] .chat-history-open');await fixture.until(()=>YAAMChat.active()?.id===id&&!document.getElementById('chat-model').disabled);await fixture.settle();};
    fixture.strip=()=>YAAMChat.active().root.querySelector('[data-chat-field="chat-tasks"]');
    fixture.list=()=>YAAMChat.active().root.querySelector('[data-chat-field="chat-tasks-list"]');
    fixture.trash=()=>YAAMChat.active().root.querySelector('[data-chat-field="chat-tasks-clear"]');
    fixture.data.clearCalls=[];
    YAAM.clearCompletedChatTasks=async(id,ids)=>{fixture.data.clearCalls.push({id,ids:[...ids].sort()});return fixture.data.clearResult?fixture.data.clearResult(id,ids):{ok:true,applied:true};};
    fixture.rows=()=>[...fixture.strip().querySelectorAll('.chat-task')].map(row=>({id:row.dataset.taskId,text:row.querySelector('.chat-task-text').textContent,done:row.classList.contains('is-done'),label:row.getAttribute('aria-label'),check:getComputedStyle(row.querySelector('.chat-task-check')).display}));
    fixture.visible=el=>Boolean(el)&&!el.classList.contains('hidden')&&el.getBoundingClientRect().height>0&&getComputedStyle(el).display!=='none';
    fixture.rect=sel=>{const el=YAAMChat.active().root.querySelector(sel);const r=el.getBoundingClientRect();return {top:r.top,bottom:r.bottom,height:r.height,visible:fixture.visible(el)};};
    fixture.tasks=(index,tasks)=>fixture.emit(index,'',{stream:'tasks',tasks});
    fixture.row=id=>document.querySelector('[data-chat-id="'+id+'"]');
  })()`);

  await test('a saved chat renders its tasks above the composer with a circle or a check and localized labels', async () => {
    const result = await page(`(async()=>{
      fixture.seed('tasks-saved',{tasks:${JSON.stringify(TASKS)}});fixture.seed('tasks-none');
      await fixture.open('tasks-saved');
      const strip=fixture.strip();const list=fixture.list();
      const order=[...YAAMChat.active().root.querySelector('.chat-composer-box').children].map(el=>el.id||el.className.split(' ')[0]);
      return {visible:fixture.visible(strip),role:list.getAttribute('role'),label:list.getAttribute('aria-label'),rows:fixture.rows(),order,
        composerBelow:fixture.rect('.chat-composer-context').top>=fixture.rect('[data-chat-field="chat-tasks"]').bottom-0.5,
        inputBelow:fixture.rect('[data-chat-field="chat-input"]').top>=fixture.rect('[data-chat-field="chat-tasks"]').bottom-0.5};
    })()`);
    assert.equal(result.visible, true);
    assert.equal(result.role, 'list');
    assert.equal(result.label, 'Task');
    assert.deepEqual(result.rows.map(row => [row.id, row.text, row.done]), TASKS.map(task => [task.id, task.text, task.done]));
    assert.deepEqual(result.rows.map(row => row.label), ['Task completato: Leggere la richiesta', 'Task non completato: Scrivere i test del nuovo MCP', 'Task non completato: Aggiornare la documentazione']);
    assert.deepEqual(result.rows.map(row => row.check), ['block', 'none', 'none']);
    assert.ok(result.order.indexOf('chat-tasks') < result.order.indexOf('chat-quotes'));
    assert.ok(result.order.indexOf('chat-quotes') < result.order.indexOf('chat-composer-context'));
    assert.equal(result.composerBelow, true);
    assert.equal(result.inputBelow, true);
    await screenshot('tasks-saved-light');
  });

  await test('chats without tasks hide the list and switching chats swaps the content', async () => {
    const result = await page(`(async()=>{
      await fixture.open('tasks-none');const hidden=!fixture.visible(fixture.strip());const emptyRows=fixture.rows().length;
      await fixture.open('tasks-saved');const back=fixture.rows().map(row=>row.id);
      return {hidden,emptyRows,back};
    })()`);
    assert.equal(result.hidden, true);
    assert.equal(result.emptyRows, 0);
    assert.deepEqual(result.back, TASKS.map(task => task.id));
  });

  await test('a running turn updates the list live, sends the current list to the engine and saves it with the chat', async () => {
    const result = await page(`(async()=>{
      fixture.seed('tasks-live',{tasks:[{id:'task-old',text:'Compito iniziale',done:false}]});
      await fixture.open('tasks-live');
      fixture.enter('Aggiorna i task');
      await fixture.until(()=>fixture.data.requests.length===1);
      const index=fixture.data.requests.length-1;
      const sent=fixture.data.calls[index].tasks;
      fixture.emit(index,'Sto aggiornando la lista.');
      fixture.tasks(index,[{id:'task-old',text:'Compito iniziale',done:true,completedAt:'2026-09-22T12:00:00+00:00'},{id:'task-new',text:'Nuovo compito creato dal modello',done:false,createdAt:'2026-09-22T12:00:01+00:00'}]);
      await fixture.settle();
      const during=fixture.rows().map(row=>[row.id,row.done]);
      await fixture.until(()=>fixture.data.saveInputs.some(chat=>chat.id==='tasks-live'&&chat.tasks?.length===2));
      fixture.tasks(index,[{id:'task-new',text:'Nuovo compito creato dal modello',done:false}]);
      fixture.tasks(index,[{id:'task-new',text:'Nuovo compito creato dal modello',done:false}]);
      await fixture.settle();
      fixture.finish(index,'Fatto.');
      await fixture.until(()=>fixture.data.requests[index].finished&&document.getElementById('chat-send')&&!document.getElementById('chat-send').classList.contains('is-stop'));
      await fixture.until(()=>fixture.data.chats['tasks-live'].tasks?.length===1);
      const saved=fixture.data.chats['tasks-live'].tasks;
      const rows=fixture.rows().map(row=>[row.id,row.done]);
      fixture.tasks(index,'not a list');await fixture.settle();
      const afterMalformed=fixture.rows().length;
      fixture.tasks(index,[{id:'bad id',text:'x'}]);await fixture.settle();
      await fixture.until(()=>!fixture.data.chats['tasks-live'].tasks);
      return {sent,during,saved,rows,afterMalformed,afterEmpty:fixture.rows().length,stripHidden:!fixture.visible(fixture.strip())};
    })()`);
    assert.deepEqual(result.sent, [{ id: 'task-old', text: 'Compito iniziale', done: false }]);
    assert.deepEqual(result.during, [['task-old', true], ['task-new', false]]);
    assert.deepEqual(result.saved, [{ id: 'task-new', text: 'Nuovo compito creato dal modello', done: false }]);
    assert.deepEqual(result.rows, [['task-new', false]]);
    assert.equal(result.afterMalformed, 1, 'a malformed payload is ignored');
    assert.equal(result.afterEmpty, 0, 'a list without valid tasks clears the strip and the saved chat');
    assert.equal(result.stripHidden, true);
  });

  await test('native child task events repaint the open subchat immediately and never change parent tasks', async () => {
    const result = await page(`(async()=>{
      fixture.seed('tasks-native-parent',{tasks:[{id:'parent-only',text:'Parent task',done:false}]});
      await fixture.open('tasks-native-parent');const parent=YAAMChat.active();
      const index=fixture.data.calls.length;fixture.enter('Delegate task verification');await fixture.until(()=>fixture.data.calls.length===index+1);
      fixture.subagent(index,{id:'native-task-worker',title:'Verify task isolation',titleSource:'reported',status:'running',input:'Verify tasks'});
      fixture.session(index,'background');fixture.finish(index,'Delegated');
      await fixture.until(()=>!parent.isRunning&&document.querySelector('#chat-subagents .chat-subagent'));
      const pendingChildId=await YAAMSubagentConversation.identity(parent.id,'native-task-worker');
      fixture.emit(index,'',{stream:'tasks',conversationId:pendingChildId,parentConversationId:parent.id,tasksRevision:1,
        tasks:[{id:'child-only',text:'Child task',done:false}]});
      fixture.click('#chat-subagents .chat-subagent');await fixture.until(()=>YAAMChat.active()?.chat.subagentOrigin?.id==='native-task-worker');
      const child=YAAMChat.active(), event={stream:'tasks',conversationId:child.id,parentConversationId:parent.id};
      await fixture.until(()=>fixture.rows()[0]?.id==='child-only');const created=fixture.rows();
      fixture.emit(index,'',{...event,tasksRevision:2,tasks:[{id:'child-only',text:'Child task',done:true}]});
      fixture.emit(index,'',{...event,tasksRevision:1,tasks:[{id:'stale',text:'Wrong'}]});
      fixture.emit(index,'',{...event,parentConversationId:'wrong-parent',tasksRevision:3,tasks:[]});
      await fixture.settle();const completed=fixture.rows();
      const parentTasks=parent.chat.tasks, revision=child.chat.tasksRevision;
      fixture.click('.chat-subagent-back');await fixture.until(()=>YAAMChat.active()?.id===parent.id);
      const parentRows=fixture.rows();fixture.session(index,'closed');
      return {created,completed,parentTasks,parentRows,revision};
    })()`);
    assert.deepEqual(result.created.map(row=>[row.id,row.done]), [['child-only',false]]);
    assert.deepEqual(result.completed.map(row=>[row.id,row.done]), [['child-only',true]]);
    assert.equal(result.revision,2);
    assert.deepEqual(result.parentTasks.map(row=>row.id),['parent-only']);
    assert.deepEqual(result.parentRows.map(row=>row.id),['parent-only']);
  });

  await test('a group lists its subtasks indented beneath it with a progress counter, and the list keeps the links live and on disk', async () => {
    const result = await page(`(async()=>{
      fixture.seed('tasks-group',{tasks:[{id:'task-cake',text:'Fare la torta',done:false},{id:'task-apples',text:'Cuocere le mele',done:true,parentId:'task-cake'},
        {id:'task-dough',text:"Preparare l'impasto",done:false,parentId:'task-cake'},{id:'task-table',text:'Apparecchiare',done:false}]});
      await fixture.open('tasks-group');
      const read=()=>[...fixture.strip().querySelectorAll('.chat-task')].map(row=>({id:row.dataset.taskId,depth:row.dataset.depth,group:row.classList.contains('is-group'),sub:row.classList.contains('is-subtask'),
        done:row.classList.contains('is-done'),count:row.querySelector('.chat-task-count').textContent,left:row.querySelector('.chat-task-state').getBoundingClientRect().left,label:row.getAttribute('aria-label'),
        weight:getComputedStyle(row.querySelector('.chat-task-text')).fontWeight}));
      const rows=read();
      const index=fixture.data.calls.length;
      fixture.enter('Finisci la torta');
      await fixture.until(()=>fixture.data.calls.length===index+1);
      const sent=fixture.data.calls[index].tasks.map(t=>[t.id,t.parentId||null]);
      fixture.tasks(index,[{id:'task-cake',text:'Fare la torta',done:true},{id:'task-apples',text:'Cuocere le mele',done:true,parentId:'task-cake'},
        {id:'task-dough',text:"Preparare l'impasto",done:true,parentId:'task-cake'},{id:'task-table',text:'Apparecchiare',done:false}]);
      await fixture.settle();
      const after=read().map(row=>[row.id,row.done,row.count]);
      fixture.finish(index,'Torta pronta.');
      await fixture.until(()=>fixture.data.chats['tasks-group'].tasks?.find(t=>t.id==='task-cake')?.done===true);
      return {rows,sent,after,saved:fixture.data.chats['tasks-group'].tasks.map(t=>[t.id,t.parentId||null,t.done])};
    })()`);
    assert.deepEqual(result.rows.map(row => [row.id, row.depth, row.group, row.sub, row.count]),
      [['task-cake', '0', true, false, '1/2'], ['task-apples', '1', false, true, ''], ['task-dough', '1', false, true, ''], ['task-table', '0', false, false, '']]);
    assert.ok(result.rows[1].left > result.rows[0].left + 10, 'subtasks are indented under their group');
    assert.equal(result.rows[1].left, result.rows[2].left);
    assert.equal(result.rows[3].left, result.rows[0].left);
    assert.equal(result.rows[0].label, 'Task non completato: Fare la torta · 1 di 2 sotto-task completati');
    assert.equal(result.rows[1].label, 'Task completato: Cuocere le mele');
    assert.ok(Number(result.rows[0].weight) > Number(result.rows[1].weight), 'a group is set in a heavier weight');
    assert.deepEqual(result.sent, [['task-cake', null], ['task-apples', 'task-cake'], ['task-dough', 'task-cake'], ['task-table', null]]);
    assert.deepEqual(result.after, [['task-cake', true, '2/2'], ['task-apples', true, ''], ['task-dough', true, ''], ['task-table', false, '']]);
    assert.deepEqual(result.saved, [['task-cake', null, true], ['task-apples', 'task-cake', true], ['task-dough', 'task-cake', true], ['task-table', null, false]]);
    await screenshot('tasks-group-light');
  });

  await test('many tasks scroll inside a bounded panel without hiding the message box', async () => {
    const many = Array.from({ length: 40 }, (_, index) => ({ id: `task-${index}`, text: `Attività numero ${index + 1} con una descrizione abbastanza lunga da occupare spazio`, done: index % 3 === 0 }));
    const result = await page(`(async()=>{
      fixture.seed('tasks-many',{tasks:${JSON.stringify(many)}});
      await fixture.open('tasks-many');
      const strip=fixture.strip();const list=fixture.list();const style=getComputedStyle(list);const rect=strip.getBoundingClientRect();
      const input=YAAMChat.active().root.querySelector('[data-chat-field="chat-input"]').getBoundingClientRect();
      const send=YAAMChat.active().root.querySelector('[data-chat-field="chat-send"]').getBoundingClientRect();
      const trashBefore=fixture.trash().getBoundingClientRect();
      list.scrollTop=list.scrollHeight;await fixture.settle();
      const trashAfter=fixture.trash().getBoundingClientRect();
      return {rows:fixture.rows().length,scrollable:list.scrollHeight>list.clientHeight+1,overflow:style.overflowY,height:rect.height,
        inputVisible:input.height>0&&input.top>=rect.bottom-0.5&&input.bottom<=innerHeight,sendVisible:send.height>0&&send.bottom<=innerHeight,scrolled:list.scrollTop>0,
        trashFixed:trashBefore.top===trashAfter.top&&trashAfter.top>=rect.top&&trashAfter.right<=rect.right,
        trashBesideRows:trashAfter.left>=Math.max(...[...list.children].map(row=>row.getBoundingClientRect().right))-0.5};
    })()`);
    assert.equal(result.rows, 40);
    assert.equal(result.scrollable, true);
    assert.equal(result.overflow, 'auto');
    assert.equal(result.trashFixed, true, 'the trash button stays in place while the list scrolls');
    assert.equal(result.trashBesideRows, true, 'rows never run under the trash button');
    assert.ok(result.height <= 176, `panel height stays bounded: ${result.height}`);
    assert.equal(result.inputVisible, true);
    assert.equal(result.sendVisible, true);
    assert.equal(result.scrolled, true);
    await screenshot('tasks-many-light');
  });

  await test('tasks, attachments and quotes stack above the message box without overlapping', async () => {
    const result = await page(`(async()=>{
      await fixture.open('tasks-saved');
      const previous=YAAM.chooseChatFiles;YAAM.chooseChatFiles=async()=>[{name:'appunti.txt',path:'/offline/appunti.txt'}];
      try{fixture.click('#chat-attach');await fixture.until(()=>YAAMChat.active().root.querySelector('[data-chat-field="chat-attachments"] .chat-chip'));}finally{YAAM.chooseChatFiles=previous;}
      const menu=await fixture.quoteMenu('#chat-thread .chat-bubble-assistant','piano completo');
      fixture.clickQuote();await fixture.until(()=>fixture.quotes().length===1);await fixture.settle();
      const tasks=fixture.rect('[data-chat-field="chat-tasks"]'),attachments=fixture.rect('.chat-composer-context'),quotes=fixture.rect('[data-chat-field="chat-quotes"]'),input=fixture.rect('[data-chat-field="chat-input"]');
      return {menu:menu.visible,tasks,attachments,quotes,input,rows:fixture.rows().length,quotesText:fixture.quotes()};
    })()`);
    assert.equal(result.menu, true);
    assert.equal(result.rows, 3);
    assert.deepEqual(result.quotesText, ['"piano completo"']);
    for (const [name, rect] of Object.entries({ tasks: result.tasks, attachments: result.attachments, quotes: result.quotes, input: result.input })) assert.equal(rect.visible, true, `${name} visible`);
    assert.ok(result.tasks.bottom <= result.quotes.top + 0.5, 'tasks end before the quotes start');
    assert.ok(result.quotes.bottom <= result.attachments.top + 0.5, 'quotes end before the attachments start');
    assert.ok(result.attachments.bottom <= result.input.top + 0.5, 'attachments end before the message box starts');
    await screenshot('tasks-with-attachments-and-quotes');
  });

  await test('the list is hidden while broadcasting to several chats and returns afterwards', async () => {
    const result = await page(`(async()=>{
      await fixture.open('tasks-saved');
      document.getElementById('chat-history-select').click();await fixture.settle();
      for(const id of ['tasks-saved','tasks-none'])fixture.row(id).querySelector('.chat-history-check').click();
      await fixture.until(()=>YAAMChat.active().root.querySelector('.chat-composer-bar').classList.contains('is-broadcast'));await fixture.settle();
      const hidden=!fixture.visible(fixture.strip());
      document.getElementById('chat-history-select').click();
      await fixture.until(()=>!YAAMChat.active().root.querySelector('.chat-composer-bar').classList.contains('is-broadcast'));await fixture.settle();
      return {hidden,back:fixture.visible(fixture.strip()),rows:fixture.rows().length};
    })()`);
    assert.equal(result.hidden, true);
    assert.equal(result.back, true);
    assert.equal(result.rows, 3);
  });

  await test('deleting the parent reply keeps the task robot and opens the same child conversation', async () => {
    const result = await page(`(async()=>{
      const id='chat-deleted-parent-turn', agentId='worker-editor';
      const item={id:agentId,title:'Impostazioni editor',titleSource:'reported',status:'waiting',nativeStatus:'completed',
        input:'Check files',output:'Six files verified'};
      fixture.seed(id,{tasks:[{id:'task-editor',agentId,text:'Check editor',done:true}],messages:[
        {role:'user',content:'Parent request'},{role:'assistant',content:'Parent reply',status:'complete',subagents:[item]}]});
      await fixture.open(id);
      const parent=YAAMChat.active(), childId=await YAAMSubagentConversation.identity(id,agentId);
      const receipt=await parent.deleteMessage(parent.root.querySelector('.chat-msg--assistant'));
      if(!receipt.ok) throw Error('Deletion failed');
      const robot=fixture.strip().querySelector('.chat-task-agent');
      const title=robot.hidden?'':robot.dataset.agentTitle;
      const saved=fixture.data.chats[id];
      fixture.click('#chat-subagents .chat-subagent');
      await fixture.until(()=>YAAMChat.active()?.id===childId);
      return {title, roles:saved.messages.map(m=>m.role), savedChild:saved.subagents[0].id,
        childTitle:YAAMChat.active().chat.subagentOrigin.title, body:document.querySelector('#chat-thread').textContent};
    })()`);
    assert.equal(result.title,'Impostazioni editor');
    assert.deepEqual(result.roles,['user']);
    assert.equal(result.savedChild,'worker-editor');
    assert.equal(result.childTitle,result.title);
    assert.match(result.body,/Six files verified/);
  });

  await test('a delegated task shows the Icons8 robot whose hover tooltip names its subagent, live and after a rename', async () => {
    const result = await page(`(async()=>{
      fixture.seed('tasks-agents',{tasks:[{id:'task-del',text:'Verificare la suite',done:false,agentId:'agent-verify',agentTitle:'Titolo salvato'},
        {id:'task-own',text:'Scrivere il riepilogo',done:false}]});
      await fixture.open('tasks-agents');
      const robot=id=>fixture.list().querySelector('[data-task-id="'+id+'"] .chat-task-agent');
      const hover=async el=>{el.dispatchEvent(new MouseEvent('mouseenter'));await fixture.settle();const tip=document.getElementById('chat-task-agent-tip');
        const r=tip.getBoundingClientRect(),i=el.getBoundingClientRect();
        return {text:tip.textContent,visible:!tip.hidden&&getComputedStyle(tip).display!=='none'&&r.height>0,inViewport:r.top>=0&&r.bottom<=innerHeight&&r.left>=0&&r.right<=innerWidth,
          near:Math.abs((r.top+r.bottom)/2-(i.top+i.bottom)/2)<60,above:r.bottom<=i.top+0.5||r.top>=i.bottom-0.5};};
      const missing={hidden:robot('task-del').hidden,chips:YAAMChat.active().root.querySelectorAll('.chat-subagent').length};
      const mask=getComputedStyle(robot('task-del').querySelector('.chat-task-agent-icon')).maskImage||getComputedStyle(robot('task-del').querySelector('.chat-task-agent-icon')).webkitMaskImage;
      const index=fixture.data.calls.length;fixture.enter('Delega la verifica');await fixture.until(()=>fixture.data.calls.length===index+1);
      const sent=fixture.data.calls[index].tasks.find(task=>task.id==='task-del');
      fixture.subagent(index,{id:'agent-verify',title:'Verificare la suite di test',titleSource:'reported',status:'running',input:'Esegui i test'});
      await fixture.until(()=>robot('task-del').dataset.agentTitle==='Verificare la suite di test');
      const live=await hover(robot('task-del'));
      const chip=YAAMChat.active().root.querySelector('#chat-subagents .chat-subagent')?.textContent;
      robot('task-del').dispatchEvent(new MouseEvent('mouseleave'));await fixture.settle();
      const hiddenAfterLeave=document.getElementById('chat-task-agent-tip').hidden;
      fixture.subagent(index,{id:'agent-verify',title:'Rieseguire la suite completa',titleSource:'reported',status:'running',input:'Esegui i test'});
      await fixture.until(()=>document.getElementById('chat-task-agent-tip').textContent==='Rieseguire la suite completa'||robot('task-del').dataset.agentTitle==='Rieseguire la suite completa');
      const renamed=await hover(robot('task-del'));robot('task-del').dispatchEvent(new MouseEvent('mouseleave'));
      fixture.tasks(index,[{id:'task-del',text:'Verificare la suite',done:false},{id:'task-own',text:'Scrivere il riepilogo',done:false,agentId:'agent-verify',agentTitle:'Verificare la suite di test'}]);
      await fixture.until(()=>robot('task-del').hidden&&!robot('task-own').hidden);
      const moved={del:robot('task-del').hidden,own:robot('task-own').dataset.agentTitle,label:robot('task-own').getAttribute('aria-label'),
        rowLabel:fixture.list().querySelector('[data-task-id="task-own"]').getAttribute('aria-label')};
      await fixture.until(()=>fixture.data.chats['tasks-agents'].tasks?.find(task=>task.id==='task-own')?.agentId==='agent-verify');
      const persisted=fixture.data.chats['tasks-agents'].tasks.map(task=>[task.id,task.agentId||null]);
      fixture.session(index,'closed');fixture.finish(index,'Delegato.');
      await fixture.until(()=>fixture.data.requests[index].finished&&!document.getElementById('chat-send').classList.contains('is-stop'));
      return {missing,chip,hiddenAfterLeave,mask,sent,live,renamed,moved,persisted,noRobot:robot('task-del').hidden};
    })()`);
    assert.deepEqual(result.missing, {hidden:true,chips:0}, 'an assignment with no matching child shows neither icon nor chip');
    assert.match(result.chip, /Verificare la suite di test/);
    for (const tip of [result.live, result.renamed]) {
      assert.equal(tip.visible, true); assert.equal(tip.inViewport, true, 'never clipped by the scrolling panel'); assert.equal(tip.near, true); assert.equal(tip.above, true);
    }
    assert.equal(result.hiddenAfterLeave, true);
    assert.match(result.mask, /bot\.png/);
    assert.equal(result.sent.agentId, 'agent-verify', 'the assignment reaches the engine with the list');
    assert.equal(result.live.text, 'Verificare la suite di test', 'the subagent title of the chat');
    assert.equal(result.renamed.text, 'Rieseguire la suite completa', 'a renamed subagent renames the tooltip');
    assert.equal(result.moved.del, true, 'a moved task leaves its former robot');
    assert.equal(result.moved.own, 'Rieseguire la suite completa');
    assert.equal(result.moved.label, 'Assegnato al subagente: Rieseguire la suite completa');
    assert.match(result.moved.rowLabel, /· Assegnato al subagente: Rieseguire la suite completa$/);
    assert.deepEqual(result.persisted, [['task-del', null], ['task-own', 'agent-verify']]);
    const shown = await page(`(async()=>{fixture.list().querySelector('[data-task-id="task-own"] .chat-task-agent').dispatchEvent(new MouseEvent('mouseenter'));
      await fixture.settle();const tip=document.getElementById('chat-task-agent-tip');
      return {text:tip.textContent,visible:!tip.hidden&&getComputedStyle(tip).display!=='none',layer:getComputedStyle(tip).position,parent:tip.parentElement.tagName};})()`);
    assert.deepEqual(shown, { text: 'Rieseguire la suite completa', visible: true, layer: 'fixed', parent: 'BODY' });
    await screenshot('tasks-agent-tooltip');
    await page(`fixture.list().querySelector('[data-task-id="task-own"] .chat-task-agent').dispatchEvent(new MouseEvent('mouseleave'))`);
  });

  await test('the trash empties only completed tasks from the list and the saved chat, and the next request omits them', async () => {
    const result = await page(`(async()=>{
      fixture.seed('tasks-trash',{tasks:[{id:'t-done',text:'Fatto',done:true},{id:'t-group',text:'Gruppo aperto',done:false},
        {id:'t-step-done',text:'Passo fatto',done:true,parentId:'t-group'},{id:'t-step-open',text:'Passo aperto',done:false,parentId:'t-group'},
        {id:'t-closed',text:'Gruppo chiuso',done:true},{id:'t-inner',text:'Interno',done:true,parentId:'t-closed'},{id:'t-open',text:'Aperto',done:false}]});
      await fixture.open('tasks-trash');
      const trash=fixture.trash();const style=getComputedStyle(trash.querySelector('.chat-tasks-clear-icon'));
      const before={enabled:!trash.disabled,label:trash.getAttribute('aria-label'),tip:trash.getAttribute('data-tip'),visible:fixture.visible(trash),mask:style.maskImage||style.webkitMaskImage};
      const calls=fixture.data.clearCalls.length;
      trash.click();
      await fixture.until(()=>fixture.rows().length===3);
      const rows=fixture.rows().map(row=>row.id);
      await fixture.until(()=>fixture.data.chats['tasks-trash'].tasks?.length===3);
      await fixture.until(()=>fixture.data.clearCalls.length===calls+1);
      const saved=fixture.data.chats['tasks-trash'].tasks.map(task=>task.id);
      const call=fixture.data.clearCalls.at(-1);
      const afterDisabled=fixture.trash().disabled;
      const index=fixture.data.calls.length;fixture.enter('Continua');await fixture.until(()=>fixture.data.calls.length===index+1);
      const sent=fixture.data.calls[index].tasks.map(task=>task.id);
      const historyVersion=fixture.data.calls[index].historyVersion;
      fixture.tasks(index,[{id:'t-group',text:'Gruppo aperto',done:false},{id:'t-step-open',text:'Passo aperto',done:true,parentId:'t-group'},{id:'t-open',text:'Aperto',done:false}]);
      await fixture.until(()=>!fixture.trash().disabled);
      fixture.trash().click();
      await fixture.until(()=>fixture.rows().length===2&&fixture.data.clearCalls.length===calls+2);
      await fixture.until(()=>fixture.data.chats['tasks-trash'].tasks?.length===2);
      const during={rows:fixture.rows().map(row=>row.id),call:fixture.data.clearCalls.at(-1),saved:fixture.data.chats['tasks-trash'].tasks.map(task=>task.id)};
      fixture.finish(index,'Ok.');
      await fixture.until(()=>fixture.data.requests[index].finished&&!document.getElementById('chat-send').classList.contains('is-stop'));
      return {before,rows,saved,call,afterDisabled,sent,historyVersion,during};
    })()`);
    assert.deepEqual(result.before, { enabled: true, label: 'Svuota i task completati', tip: 'Svuota i task completati', visible: true, mask: result.before.mask });
    assert.match(result.before.mask, /trash\.png/, 'the Icons8 trash icon');
    assert.deepEqual(result.rows, ['t-group', 't-step-open', 't-open']);
    assert.deepEqual(result.saved, ['t-group', 't-step-open', 't-open'], 'emptied from the chat file too');
    assert.deepEqual(result.call, { id: 'tasks-trash', ids: ['t-closed', 't-done', 't-inner', 't-step-done'] });
    assert.equal(result.afterDisabled, true, 'nothing completed is left to empty');
    assert.ok(result.historyVersion > 0, 'the next turn starts without old native task receipts');
    assert.deepEqual(result.sent, ['t-group', 't-step-open', 't-open'], 'the next message no longer carries them');
    assert.deepEqual(result.during.rows, ['t-group', 't-open']);
    assert.deepEqual(result.during.call, { id: 'tasks-trash', ids: ['t-step-open'] }, 'a running engine is told as well');
    assert.deepEqual(result.during.saved, ['t-group', 't-open']);
    await screenshot('tasks-after-trash');
  });

  await test('a suspended task shows a pause inside its circle and muted text', async () => {
    const result = await page(`(async()=>{
      fixture.seed('tasks-suspended',{tasks:[{id:'s-group',text:'Gruppo sospeso',done:false,suspended:true},{id:'s-step',text:'Dentro il gruppo',done:false,parentId:'s-group'},
        {id:'s-open',text:'Attivo',done:false}]});
      await fixture.open('tasks-suspended');
      const read=id=>{const row=fixture.list().querySelector('[data-task-id="'+id+'"]');return {suspended:row.classList.contains('is-suspended'),
        pause:getComputedStyle(row.querySelector('.chat-task-pause')).display,style:getComputedStyle(row.querySelector('.chat-task-text')).fontStyle,label:row.getAttribute('aria-label')};};
      return {group:read('s-group'),step:read('s-step'),open:read('s-open'),trash:fixture.trash().disabled};
    })()`);
    assert.deepEqual(result.group, { suspended: true, pause: 'block', style: 'italic', label: 'Task sospeso: Gruppo sospeso · 0 di 1 sotto-task completati' });
    assert.deepEqual(result.step, { suspended: true, pause: 'block', style: 'italic', label: 'Task sospeso: Dentro il gruppo' }, 'a suspended group sets its subtasks aside');
    assert.equal(result.open.suspended, false);
    assert.equal(result.open.pause, 'none');
    assert.equal(result.trash, true);
    await screenshot('tasks-suspended');
  });

  await test('the trash of a subagent conversation empties its authoritative task state through the engine', async () => {
    const result = await page(`(async()=>{
      fixture.seed('tasks-trash-parent');
      await fixture.open('tasks-trash-parent');const parent=YAAMChat.active();
      const index=fixture.data.calls.length;fixture.enter('Delega');await fixture.until(()=>fixture.data.calls.length===index+1);
      fixture.subagent(index,{id:'trash-worker',title:'Controllare i file',titleSource:'reported',status:'running',input:'Controlla'});
      fixture.session(index,'background');fixture.finish(index,'Delegato');
      await fixture.until(()=>!parent.isRunning&&document.querySelector('#chat-subagents .chat-subagent'));
      const childId=await YAAMSubagentConversation.identity(parent.id,'trash-worker');
      fixture.emit(index,'',{stream:'tasks',conversationId:childId,parentConversationId:parent.id,tasksRevision:1,
        tasks:[{id:'c-done',text:'Letto',done:true},{id:'c-open',text:'Da scrivere',done:false}]});
      fixture.click('#chat-subagents .chat-subagent');await fixture.until(()=>YAAMChat.active()?.chat.subagentOrigin?.id==='trash-worker');
      await fixture.until(()=>fixture.rows().length===2);
      fixture.data.clearResult=(id,ids)=>({ok:true,cleared:ids,tasksRevision:2,tasks:[{id:'c-open',text:'Da scrivere',done:false}]});
      fixture.trash().click();
      await fixture.until(()=>fixture.rows().length===1);
      const child=YAAMChat.active();const call=fixture.data.clearCalls.at(-1);
      const state={rows:fixture.rows().map(row=>row.id),revision:child.chat.tasksRevision,call:{...call,matches:call.id===childId}};
      const publish=(revision,tasks)=>fixture.emit(index,'',{stream:'tasks',conversationId:childId,parentConversationId:parent.id,tasksRevision:revision,tasks});
      publish(3,[{id:'c-open',text:'Da scrivere',done:true}]);
      await fixture.until(()=>!fixture.trash().disabled);
      let reply;
      fixture.data.clearResult=()=>new Promise(resolve=>{reply=resolve;});
      fixture.trash().click();
      await fixture.until(()=>Boolean(reply));
      publish(5,[{id:'newer',text:'Verifica successiva',done:false}]);
      await fixture.until(()=>child.chat.tasksRevision===5);
      reply({ok:true,cleared:['c-open'],tasksRevision:4,tasks:[]});
      await fixture.settle();
      state.afterLateReply=fixture.rows().map(row=>row.id);
      delete fixture.data.clearResult;
      fixture.click('.chat-subagent-back');await fixture.until(()=>YAAMChat.active()?.id===parent.id);fixture.session(index,'closed');
      return state;
    })()`);
    assert.deepEqual(result.rows, ['c-open']);
    assert.equal(result.revision, 2);
    assert.deepEqual(result.afterLateReply, ['newer']);
    assert.deepEqual(result.call, { id: result.call.id, ids: ['c-done'], matches: true });
  });

  await test('the dark theme keeps the list readable and identical in structure', async () => {
    const result = await page(`(async()=>{
      await fixture.open('tasks-saved');
      document.documentElement.dataset.theme='dark';await fixture.settle();
      const strip=fixture.strip();const style=getComputedStyle(strip);const row=strip.querySelector('.chat-task.is-done .chat-task-text');
      return {visible:fixture.visible(strip),background:style.backgroundColor,decoration:getComputedStyle(row).textDecorationLine,rows:fixture.rows().length};
    })()`);
    assert.equal(result.visible, true);
    assert.equal(result.rows, 3);
    assert.match(result.decoration, /line-through/);
    await screenshot('tasks-saved-dark');
    await page(`document.documentElement.dataset.theme='light'`);
  });

  const errors = await page('fixture.data.errors.slice()');
  assert.deepEqual(errors, [], 'no renderer errors');
  process.stdout.write(`${total - failures.length}/${total} passed\n`);
  stopContentRenderer();
  fs.rmSync(scratch, { recursive: true, force: true });
  app.exit(failures.length ? 1 : 0);
}

main().catch(error => { process.stdout.write(`FATAL ${error.stack}\n`); stopContentRenderer(); app.exit(1); });
