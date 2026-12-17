/* Offline integration with the real Chat renderer and synthetic CLI events. */
const { app, BrowserWindow, ipcMain } = require('electron');
const {renderContent, stopContentRenderer} = require('../src/main/content-renderer');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const defaults = require('./flat-translations.cjs');
const scratch = fs.mkdtempSync(path.join(process.env.YAAM_TEST_TMPDIR || os.tmpdir(), 'YAAM-provider-context-'));
app.setPath('userData', path.join(scratch, 'user-data'));
app.setPath('sessionData', path.join(scratch, 'session-data'));
app.commandLine.appendSwitch('disable-background-networking');
const rendererRoot = path.resolve(__dirname, '../src/renderer');
const shared = fs.readFileSync(path.join(__dirname, 'chat-ui.electron.cjs'), 'utf8');
const from = shared.indexOf('function mocks() {'), to = shared.indexOf('\nfunction page(script)', from);
let win;
const failures = [];
let totalTests=0;
function contextMocks(italian) {
  YAAM.getSettingsSync = () => ({theme:'light',connectors:{openai:'connected',claude:'connected',grok:'connected',qwen:'connected',antigravity:'connected'}});
  YAAM.getI18nSync = () => ({language:'it',languages:[],translations:italian});
  YAAM.listProviderModels = async provider => ({ok:true,defaultModel:provider+'-test',models:[{
    id:provider+'-test',label:provider,efforts:['high'],contextWindow:provider==='openai'?258400:500000,
    nominalContextWindow:provider==='openai'?272000:500000,maxContextWindow:872000,
  }],efforts:['high']});
  fixture.open = async (id, provider='openai') => {
    if (!fixture.data.chats[id]) fixture.data.chats[id]={id,title:id,provider,model:provider+'-test',effort:'high',permissionMode:'ask',providerSession:{provider,model:provider+'-test',sessionId:id+'-session'},messages:[
      {role:'user',content:'Richiesta sintetica da conservare nel riepilogo. '.repeat(100)},
      {role:'assistant',status:'complete',content:'Risposta sintetica con scelte e vincoli. '.repeat(100),context:{provider,model:provider+'-test',used:120000,total:provider==='openai'?258400:500000,usedKnown:true,totalEstimated:false}},
    ]};
    YAAMChat.show();await fixture.until(()=>document.querySelector(`[data-chat-id="${id}"] .chat-history-open`));
    fixture.click(`[data-chat-id="${id}"] .chat-history-open`);
    await fixture.until(()=>YAAMChat.active()?.chat.id===id&&!YAAMChat.active().root.querySelector('[data-chat-field="chat-model"]').disabled);
  };
  fixture.state = () => {
    const root=YAAMChat.active().root;
    return {nativeReadOnly:root.querySelector('[data-chat-field="chat-context-usage"]').disabled,YAAMDisabled:root.querySelector('[data-chat-field="chat-YAAM-compact"]').disabled,
      YAAMNotices:[...root.querySelectorAll('.chat-YAAM-compaction')].map(n=>n.textContent),bubbles:root.querySelectorAll('.chat-msg').length,
      count:root.querySelector('[data-chat-field="chat-context-count"]').textContent,
      label:root.querySelector('[data-chat-field="chat-context-usage"]').getAttribute('aria-label'),
      notices:[...root.querySelectorAll('.chat-provider-compaction')].map(n=>n.textContent),
      chat:JSON.parse(JSON.stringify(YAAMChat.active().chat)),
      overflow:[...root.querySelectorAll('.chat-provider-compaction')].some(n=>n.scrollWidth>n.clientWidth+1)};
  };
}
function page(code) { return win.webContents.executeJavaScript(code,true); }
async function test(name,run) {
  totalTests++;
  try { await run();process.stdout.write(`PASS ${name}\n`); }
  catch(error) {failures.push(name);process.stdout.write(`FAIL ${name}: ${error.stack}\n`);}
}
async function main() {
  await app.whenReady();
  const preload=path.join(scratch,'preload.cjs');
  fs.writeFileSync(preload,"const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('YAAMRenderingFixture',{renderContentSync:payload=>ipcRenderer.sendSync('fixture:render-content',payload)});");
  ipcMain.on('fixture:render-content',async(event,payload)=>{event.returnValue=await renderContent(payload);});
  win=new BrowserWindow({width:1200,height:850,show:false,webPreferences:{preload,nodeIntegration:false,contextIsolation:true,sandbox:true,backgroundThrottling:false,partition:`context-${Date.now()}`}});
  win.webContents.session.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*','ws://*/*','wss://*/*']},(_d,cb)=>cb({cancel:true}));
  let html=fs.readFileSync(path.join(rendererRoot,'project.html'),'utf8').replace(/<script src="js\/(?:workflow|kb-explorer)\.js"><\/script>/g,'');
  html=html.replace('<head>',`<head><base href="${pathToFileURL(rendererRoot+path.sep).href}"><script>${shared.slice(from,to)};mocks();(${contextMocks.toString()})(${JSON.stringify(defaults.it).replaceAll('<','\\u003c')});</script>`);
  const file=path.join(scratch,'offline.html');fs.writeFileSync(file,html);await win.loadFile(file);
  await page(`(async()=>{document.getElementById('workflow-view').classList.add('hidden');for(const id of ['chat-view','chat-history','chat-history-divider'])document.getElementById(id).classList.remove('hidden');YAAMChat.show();await fixture.until(()=>!document.getElementById('chat-model').disabled)})()`);
  for(const provider of ['openai','claude','grok','antigravity','qwen']) for(const theme of ['light','dark']) {
    await test(`${provider}/${theme}: unknown updates, compaction, save and reopen`,async()=>{
      const result=await page(`(async()=>{
        const provider=${JSON.stringify(provider)},id=provider+'-'+${JSON.stringify(theme)},total=provider==='openai'?258400:500000;
        document.documentElement.dataset.theme=${JSON.stringify(theme)};await fixture.open(id,provider);
        const initial=fixture.state(),index=fixture.data.calls.length;
        fixture.input('Continua con dati sintetici.');await fixture.settle();fixture.click('#chat-send');await fixture.until(()=>fixture.data.calls.length===index+1);
        fixture.context(index,{used:0,total:256000,usedKnown:false,totalEstimated:true});const waiting=fixture.state();
        fixture.context(index,{used:150000,total,usedKnown:true,totalEstimated:false});
        fixture.context(index,{used:0,total:256000,usedKnown:false,totalEstimated:true});const preserved=fixture.state();
        const event={id:'compact-1',provider,status:'started',trigger:'auto',beforeTokens:150000};
        fixture.context(index,{used:150000,total,compactions:[event]});const started=fixture.state();
        const context={used:5000,total,usedKnown:true,totalEstimated:false,compactions:[{...event,status:'completed',afterTokens:5000}]};
        fixture.context(index,context);fixture.context(index,context);const completed=fixture.state();
        fixture.finish(index,'Risposta dopo la compattazione.',{context});await fixture.until(()=>!YAAMChat.active().isRunning);
        const saved=JSON.parse(JSON.stringify(fixture.data.chats[id]));
        const copy=id+'-restored';fixture.data.chats[copy]={...saved,id:copy};await fixture.open(copy,provider);const reopened=fixture.state();
        return {initial,waiting,preserved,started,completed,reopened};
      })()`);
      assert.equal(result.waiting.count,result.initial.count);
      assert.match(result.waiting.label,/ultima lettura CLI/);
      assert.ok(result.preserved.count.startsWith('150k / '));
      assert.equal(result.started.notices.length,1);assert.match(result.started.notices[0],/sta compattando/);assert.match(result.started.notices[0],/automatica/);assert.equal(result.started.YAAMNotices.length,0);
      assert.equal(result.completed.notices.length,1);assert.match(result.completed.notices[0],/ha compattato/);
      assert.deepEqual(result.reopened.notices,result.completed.notices);
      assert.equal(result.reopened.count,result.completed.count);
      assert.equal(result.reopened.overflow,false);
    });
  }
  for(const provider of ['openai','claude','grok','antigravity','qwen']) for(const theme of ['light','dark']) {
    await test(`${provider}/${theme}: manual YAAM summary shows immediate and persistent cards`,async()=>{
      const result=await page(`(async()=>{
        const provider=${JSON.stringify(provider)},id='manual-'+provider+'-'+${JSON.stringify(theme)};
        document.documentElement.dataset.theme=${JSON.stringify(theme)};await fixture.open(id,provider);fixture.input('Bozza da conservare');
        const original=fixture.state(),owner=YAAMChat.active().chat,originalMessages=JSON.stringify(owner.messages);
        const summaryIndex=fixture.data.calls.length;fixture.click('#chat-YAAM-compact');const queued=fixture.state();
        await fixture.until(()=>fixture.data.calls.length===summaryIndex+1);
        const summaryRequest=fixture.data.calls[summaryIndex];fixture.context(summaryIndex,{used:1234,total:64000,usedKnown:true,totalEstimated:false,
          compactions:[{id:'private-compactor-event',provider,status:'started',trigger:'auto'}]});
        const duringSummary=fixture.state();fixture.finish(summaryIndex,'Vincoli e obiettivi sintetici.');await fixture.until(()=>!YAAMChat.active().isRunning);
        const afterSummary=fixture.state(),sameMessages=JSON.stringify(owner.messages)===originalMessages,draft=document.getElementById('chat-input').value;
        const copy=id+'-restored';fixture.data.chats[copy]={...JSON.parse(JSON.stringify(fixture.data.chats[id])),id:copy};await fixture.open(copy,provider);
        const reopened=fixture.state(),next=fixture.data.calls.length;fixture.input('Continua');fixture.click('#chat-send');await fixture.until(()=>fixture.data.calls.length===next+1);
        const nextRequest=fixture.data.calls[next];fixture.finish(next,'Risposta');await fixture.until(()=>!YAAMChat.active().isRunning);
        return {original,queued,duringSummary,summaryRequest,afterSummary,sameMessages,draft,reopened,nextRequest};
      })()`);
      assert.equal(result.summaryRequest.mode,'compact');assert.equal(result.summaryRequest.provider,provider);assert.match(result.summaryRequest.prompt,/summary/i);
      assert.equal(result.queued.YAAMNotices.length,1);assert.match(result.queued.YAAMNotices[0],/Riassunto YAAM in coda/);
      assert.equal(result.duringSummary.YAAMNotices.length,1);assert.match(result.duringSummary.YAAMNotices[0],/Creazione riassunto YAAM/);
      assert.equal(result.duringSummary.notices.length,0,'compactor session events do not describe the chat provider window');
      assert.equal(result.original.count,result.duringSummary.count);
      // The committed summary replaces the provider's context, so the earlier reading is stale:
      // the counter waits for a new CLI reading.
      assert.match(result.afterSummary.count,/^— /);assert.notEqual(result.afterSummary.count,result.original.count);
      assert.equal(result.afterSummary.count.split(' / ')[1],result.original.count.split(' / ')[1]);
      assert.equal(result.sameMessages,true);assert.equal(result.afterSummary.notices.length,0);assert.equal(result.afterSummary.YAAMNotices.length,1);
      assert.match(result.afterSummary.YAAMNotices[0],/Cronologia YAAM riassunta/);assert.equal(result.draft,'Bozza da conservare');
      assert.deepEqual(result.reopened.YAAMNotices,result.afterSummary.YAAMNotices);assert.equal(result.reopened.overflow,false);
      assert.match(result.nextRequest.prompt,/Vincoli e obiettivi sintetici/);assert.equal(result.nextRequest.mode,undefined);
    });
  }
  for (const provider of ['openai','claude','antigravity']) {
    await test(provider + ': both compaction controls wait for CLI exit and preserve the draft', async () => {
      const result = await page(`(async () => {
        const provider = ${JSON.stringify(provider)}, id = 'native-' + provider;
        await fixture.open(id, provider);
        const start = fixture.data.calls.length;
        fixture.input('Primo turno'); await fixture.settle(); fixture.click('#chat-send');
        await fixture.until(() => fixture.data.calls.length === start + 1);
        fixture.session(start, 'open');
        const ring = document.getElementById('chat-context-usage');
        const busy = ring.disabled; ring.click();
        fixture.finish(start, 'Risposta'); await fixture.until(() => !YAAMChat.active().isRunning);
        fixture.input('Bozza'); await fixture.settle();
        const idleLocked = ring.disabled && document.getElementById('chat-YAAM-compact').disabled;
        ring.click(); document.getElementById('chat-YAAM-compact').click(); await fixture.settle();
        fixture.context(start, {used:654,total:128000,usedKnown:true,totalEstimated:false});
        const state = fixture.state(), draft = document.getElementById('chat-input').value;
        fixture.session(start, 'closed');
        await fixture.settle();
        return {busy, idleLocked, state, draft, calls:fixture.data.calls.length - start,
          summaryUnlocked:!document.getElementById('chat-YAAM-compact').disabled};
      })()`);
      assert.equal(result.busy, true); assert.equal(result.idleLocked, true);
      assert.equal(result.calls, 1); assert.equal(result.draft, 'Bozza');
      assert.equal(result.state.count, '654 / 128k'); assert.equal(result.summaryUnlocked, true);
    });
  }
  await test('legacy and mismatched provider sessions leave YAAM summary available',async()=>{
    const result=await page(`(async()=>{
      await fixture.open('legacy-source');const source=JSON.parse(JSON.stringify(fixture.data.chats['legacy-source']));delete source.providerSession;
      fixture.data.chats['legacy-no-session']={...source,id:'legacy-no-session'};await fixture.open('legacy-no-session');const legacy=fixture.state();
      fixture.data.chats['mismatched-session']={...source,id:'mismatched-session',providerSession:{provider:'claude',model:'claude-test',sessionId:'other-model'}};await fixture.open('mismatched-session');const mismatch=fixture.state();
      return{legacy,mismatch};
    })()`);
    for(const state of [result.legacy,result.mismatch]){assert.equal(state.nativeReadOnly,true);assert.equal(state.YAAMDisabled,false);assert.match(state.label,/sola lettura/);}
  });
  await test('interrupted saved provider compactions reopen as cancelled without restarting',async()=>{
    const result=await page(`(async()=>{
      await fixture.open('interrupted-source');const source=JSON.parse(JSON.stringify(YAAMChat.active().chat));
      source.id='interrupted-native';source.messages.push({role:'assistant',kind:'provider_compact',content:'',status:'running',context:{provider:'openai',model:'openai-test',used:0,total:258400,usedKnown:false,totalEstimated:false,compactions:[{id:'interrupted',provider:'openai',status:'started',trigger:'manual'}]}});
      fixture.data.chats[source.id]=source;const calls=fixture.data.calls.length;await fixture.open(source.id);return{state:fixture.state(),calls:fixture.data.calls.length-calls};
    })()`);
    assert.equal(result.calls,0);assert.equal(result.state.chat.messages.at(-1).status,'cancelled');assert.equal(result.state.chat.messages.at(-1).context.compactions[0].status,'cancelled');assert.match(result.state.notices[0],/annullata/);
  });
  await test('reported subagent titles survive aliases and generic native completion',async()=>{
    const value=await page(`(()=>{const api=YAAMChatSubagents;let list=api.merge([],{id:'child',title:'Correggere il contesto',titleSource:'reported',status:'running'});list=api.merge(list,{id:'call',aliases:['child'],title:'Subagent',titleSource:'generic',status:'completed'});return list})()`);
    assert.equal(value.length,1);assert.equal(value[0].title,'Correggere il contesto');assert.equal(value[0].titleSource,'reported');
  });
  await test('renderer has no unhandled errors',async()=>assert.deepEqual(await page('fixture.data.errors'),[]));
  process.stdout.write(`RESULT ${totalTests-failures.length}/${totalTests} passed\n`);
  win.destroy();await stopContentRenderer();fs.rmSync(scratch,{recursive:true,force:true});app.exit(failures.length?1:0);
}
main().catch(error=>{process.stderr.write(`${error.stack}\n`);if(win&&!win.isDestroyed())win.destroy();fs.rmSync(scratch,{recursive:true,force:true});app.exit(1);});
