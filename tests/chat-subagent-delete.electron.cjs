/* Real workspace/composer with isolated provider and disk fixtures. */
const { app, BrowserWindow, ipcMain } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { pathToFileURL } = require("node:url");
const { renderContent, stopContentRenderer } = require("../src/main/content-renderer");
const { createChatStorage } = require("../src/main/chat-storage");
const { continuationId } = require("../src/main/chat-subagent-delete");
const root = process.env.YAAM_CHAT_UI_TMPDIR || os.tmpdir();
fs.mkdirSync(root, { recursive: true });
const scratch = fs.mkdtempSync(path.join(root, "YAAM-agent-delete-ui-"));
app.setPath("userData", path.join(scratch, "profile")); app.setPath("sessionData", path.join(scratch, "session"));
app.commandLine.appendSwitch("disable-background-networking");
const rendererRoot = path.resolve(__dirname, "../src/renderer");
const source = fs.readFileSync(path.join(__dirname, "chat-ui.electron.cjs"), "utf8");
const mocks = source.slice(source.indexOf("function mocks() {"), source.indexOf("\nfunction page(script)"));
const folder = path.join(scratch, "project", "YAAM-data", "chats");
fs.mkdirSync(folder, { recursive: true });
const store = createChatStorage({ useWorker: false });
let win; const failures = [];
const page = source => win.webContents.executeJavaScript(source, true);
async function test(name, run) { try { await run(); process.stdout.write(`PASS ${name}\n`); }
  catch (error) { failures.push(name); process.stdout.write(`FAIL ${name}: ${error.stack}\n`); } }

async function main() {
  await app.whenReady();
  const preload = path.join(scratch, "preload.cjs");
  fs.writeFileSync(preload, "const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('YAAMRenderingFixture',{renderContentSync:payload=>ipcRenderer.sendSync('agent-delete:render',payload),deleteArchive:payload=>ipcRenderer.invoke('agent-delete:archive',payload)});");
  ipcMain.on("agent-delete:render", async (event, payload) => { event.returnValue = await renderContent(payload); });
  ipcMain.handle("agent-delete:archive", async (_event, payload) => {
    for (const chat of Object.values(payload.chats)) await store.save(folder, chat);
    const journalFile = path.join(folder, payload.id, "native-child-generations.json");
    const children = Object.fromEntries(['done', 'resolved', 'failed'].map(id => [id, {
      logicalId: id, childChatId: continuationId(payload.id, id), provider: payload.chats[payload.id].provider, phase: 'active', generation: 0,
      activeNativeId: id, activeIds: [id], retiredIds: [], lastCheckpoint: { text: id === 'failed' ? 'KEEP_FAILED_NATIVE' : 'ERASED_NATIVE_COPY' } }]));
    const liveAGY = payload.chats[payload.id].provider === 'antigravity';
    if (liveAGY) {
      const home = path.join(folder, payload.id, 'tmp/provider-live/.gemini/antigravity-cli');
      fs.mkdirSync(home, {recursive: true});
      const {DatabaseSync} = require('node:sqlite');
      const database = new DatabaseSync(path.join(home, 'conversation_summaries.db'));
      try {
        database.exec("CREATE TABLE conversation_summaries(conversation_id TEXT); INSERT INTO conversation_summaries VALUES('done'),('failed')");
      } finally { database.close(); }
    }
    fs.writeFileSync(journalFile, JSON.stringify({ version: 1, parentChatId: payload.id, children,
      ...(liveAGY ? {runtime: {runtimePid: process.pid}} : {}),
      codexRollouts: { done: 'ERASED_NATIVE_COPY', resolved: 'ERASED_NATIVE_COPY', failed: 'KEEP_FAILED_NATIVE' } }));
    const result = await store.deleteCompletedSubagents(folder, payload.id, payload.ids, { isBusy: id => payload.protectedIds.includes(id) });
    const parent = JSON.parse(fs.readFileSync(path.join(folder, payload.id, `${payload.id}.json`), "utf8"));
    return { ...result, parent, nativeJournal: JSON.parse(fs.readFileSync(journalFile, 'utf8')) };
  });
  win = new BrowserWindow({ show: false, width: 1000, height: 780, webPreferences: { preload, contextIsolation: true, sandbox: true, backgroundThrottling: false } });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*"] }, (_detail, callback) => callback({ cancel: true }));
  let html = fs.readFileSync(path.join(rendererRoot, "project.html"), "utf8").replace(/<script src="js\/(?:workflow|kb-explorer)\.js"><\/script>/g, "");
  html = html.replace("<head>", `<head><base href="${pathToFileURL(rendererRoot + path.sep).href}"><script>${mocks};mocks();YAAM.getSettingsSync=()=>({theme:'light',connectors:{openai:'connected',antigravity:'connected'}});</script>`);
  const fixture = path.join(scratch, "fixture.html"); fs.writeFileSync(fixture, html); await win.loadFile(fixture);
  await page(`(()=>{
    document.getElementById('workflow-view').classList.add('hidden');for(const id of ['chat-view','chat-history','chat-history-divider'])document.getElementById(id).classList.remove('hidden');
    fixture.data.archiveDeletes=[];
    YAAM.deleteCompletedSubagents=async(id,ids,protectedIds)=>{
      fixture.data.archiveDeletes.push({id,ids,protectedIds});
      if(fixture.data.archiveError)return {ok:false,errorKey:'Could not delete completed subagents.'};
      const result=await YAAMRenderingFixture.deleteArchive({id,ids,protectedIds,chats:fixture.data.chats});
      fixture.data.lastDeletedNativeJournal=result.nativeJournal;
      if(result.ok){fixture.data.chats[id]=result.parent;for(const childId of result.continuationIds)delete fixture.data.chats[childId];}
      return result;
    };
    window.setupArchive=async(id,provider='openai')=>{
      fixture.data.chats[id]={id,title:id,provider,model:provider==='antigravity'?'fixture':'gpt-5.4',effort:'medium',permissionMode:'ask',
        tasks:[{id:'task-done',text:'Archived work',done:true,agentId:'done',agentTitle:'Saved name'}],dismissedSubagents:['done','resolved'],messages:[
        {role:'user',content:'Parent'}, {role:'assistant',content:'Parent result',status:'complete',subagents:[
          {id:'done',title:'Completed task',titleSource:'reported',status:'completed',resolution:{source:'llm',summary:'Verified',resolvedAt:'2026-09-27T10:00:00Z'},taskSummary:'Completed task',output:'DONE_LOG'},
          {id:'failed',title:'Failed task',titleSource:'reported',status:'failed',taskSummary:'Failed task',failureReason:'Offline'},
          {id:'resolved',title:'Resolved task',titleSource:'reported',status:'failed',resolution:{source:'llm',summary:'Verified',previousStatus:'failed',resolvedAt:'2026-09-20T22:00:00Z'}},
        ]}]};
      YAAMChat.show();await fixture.until(()=>document.querySelector('[data-chat-id="'+id+'"] .chat-history-open'));
      fixture.click('[data-chat-id="'+id+'"] .chat-history-open');await fixture.until(()=>YAAMChat.active()?.id===id&&!document.getElementById('chat-model').disabled);
    };
  })()`);

  for (const theme of ["light", "dark"]) await test(`${theme}: trash confirmation, hidden/resolved deletion, cached continuation removal and failed preservation`, async () => {
    const result = await page(`(async()=>{
      document.documentElement.dataset.theme=${JSON.stringify(theme)};const id='chat-archive-'+${JSON.stringify(theme)};await setupArchive(id);
      const robot=()=>YAAMChat.active().root.querySelector('[data-task-id="task-done"] .chat-task-agent');
      const archivedTitle=robot().hidden?'':robot().dataset.agentTitle;
      fixture.input('Preserved draft');fixture.click('#chat-subagent-archive');document.querySelector('.chat-subagent-archive-open').click();
      await fixture.until(()=>YAAMChat.active()?.id.startsWith('subchat-'));const childId=YAAMChat.active().id;
      fixture.click('.chat-subagent-back');await fixture.until(()=>YAAMChat.active()?.id===id);
      fixture.click('#chat-subagent-archive');const button=document.querySelector('.chat-subagent-archive-delete'),original=YAAM.confirm;
      YAAM.confirm=async()=>false;button.click();await fixture.settle();const before=fixture.data.archiveDeletes.length;
      YAAM.confirm=original;button.click();await fixture.until(()=>YAAMChatSubagents.archive(YAAMChat.active().chat.messages).length===1);
      await fixture.until(()=>!button.disabled||YAAMChatSubagents.archive(YAAMChat.active().chat.messages).every(item=>item.status!=='completed'));
      const rows=[...document.querySelectorAll('.chat-subagent-archive[open] .chat-subagent-archive-open')].map(el=>el.textContent);
      const gone=!fixture.data.chats[childId],disabled=button.disabled,remaining=YAAMChatSubagents.archive(YAAMChat.active().chat.messages).map(item=>item.id);
      document.querySelector('.chat-subagent-archive[open] .chat-provider-close').click();await YAAMChat.flushPendingState();
      const draft=document.getElementById('chat-input').value,version=YAAMChat.active().chat.subagentDeletionVersion,index=fixture.data.calls.length;
      fixture.enter('New request after deletion');await fixture.until(()=>fixture.data.calls.length===index+1);const request=fixture.data.calls[index];
      fixture.finish(index,'New response');await fixture.until(()=>!YAAMChat.active().isRunning);
      return {before,after:fixture.data.archiveDeletes.length,gone,disabled,remaining,rows,draft,version,request,nativeJournal:fixture.data.lastDeletedNativeJournal,
        archivedTitle,robotAfterDeletion:!robot().hidden};
    })()`);
    assert.equal(result.after, result.before + 1); assert.equal(result.gone, true); assert.equal(result.disabled, true);
    assert.equal(result.archivedTitle,'Completed task'); assert.equal(result.robotAfterDeletion,false);
    assert.deepEqual(result.remaining, ["failed"]); assert.equal(result.rows.length, 0); assert.equal(result.draft, "Preserved draft");
    assert.equal(result.request.subagentDeletionVersion, result.version); assert.ok(result.request.historyVersion > 0);
    assert.deepEqual(result.request.subagentSummaries.map(item => item.id), ["failed"]);
    assert.deepEqual(Object.keys(result.nativeJournal.children), ['failed']);
    assert.doesNotMatch(JSON.stringify(result.nativeJournal), /ERASED_NATIVE_COPY/);
    assert.match(JSON.stringify(result.nativeJournal), /KEEP_FAILED_NATIVE/);
  });

  await test("first archive open recovers the frozen native transcript and keeps the permission view readable", async () => {
    const result = await page(`(async()=>{
      await setupArchive('chat-unopened-parent');
      const loadSource=YAAM.loadHistorySearchSource;
      YAAM.loadHistorySearchSource=async(parentId,target)=>({ok:true,item:{id:target.agentId,
        messages:[{id:'history-input',role:'user',sender:'parent',content:'Incarico storico completo'}],
        output:'Risposta storica completa'}});
      try {
        fixture.click('#chat-subagent-archive');document.querySelector('.chat-subagent-archive-open').click();
        await fixture.until(()=>YAAMChat.active()?.chat.subagentOrigin?.archived&&document.getElementById('chat-input').disabled);
        const thread=document.getElementById('chat-thread').textContent;
        fixture.click('#chat-permission-button');
        await fixture.until(()=>document.getElementById('chat-permission-menu').matches(':popover-open'));
        const locked=document.getElementById('chat-permission-mode').disabled;
        fixture.click('#chat-permission-close');fixture.click('.chat-subagent-back');
        return {thread,locked};
      } finally {YAAM.loadHistorySearchSource=loadSource;}
    })()`);
    assert.match(result.thread,/Incarico storico completo/);assert.match(result.thread,/Risposta storica completa/);
    assert.equal(result.locked,true);
  });

  await test("backend errors preserve archive and allow retry", async () => {
    const result = await page(`(async()=>{await setupArchive('chat-error-parent');fixture.data.archiveError=true;fixture.click('#chat-subagent-archive');const button=document.querySelector('.chat-subagent-archive[open] .chat-subagent-archive-delete');button.click();await fixture.until(()=>!button.disabled);const count=YAAMChatSubagents.archive(YAAMChat.active().chat.messages).length;fixture.data.archiveError=false;document.querySelector('.chat-subagent-archive[open] .chat-provider-close').click();return {count,error:!!document.querySelector('#chat-thread .chat-error')};})()`);
    assert.deepEqual(result, { count: 3, error: true });
  });

  await test("a live Antigravity parent can empty its archive on the first click", async () => {
    const result = await page(`(async()=>{
      await setupArchive('chat-live-agy', 'antigravity');
      fixture.click('#chat-subagent-archive');
      document.querySelector('.chat-subagent-archive[open] .chat-subagent-archive-delete').click();
      await fixture.until(()=>YAAMChatSubagents.archive(YAAMChat.active().chat.messages).length===1);
      const remaining=YAAMChatSubagents.archive(YAAMChat.active().chat.messages).map(item=>item.id);
      const error=Boolean(YAAMChat.active().root.querySelector('.chat-error'));
      document.querySelector('.chat-subagent-archive[open] .chat-provider-close').click();
      return {remaining,error,journal:fixture.data.lastDeletedNativeJournal};
    })()`);
    assert.deepEqual(result.remaining, ['failed']);
    assert.equal(result.error, false);
    assert.deepEqual(Object.keys(result.journal.children), ['failed']);
    assert.equal(result.journal.runtime.runtimePid, process.pid);
    assert.equal(result.journal.nativeDeletionPending[0].deferred, 'runtime');
  });

  await test("archived continuations cannot start new provider runs", async () => {
    const result = await page(`(async()=>{
      await setupArchive('chat-busy-parent');fixture.click('#chat-subagent-archive');document.querySelector('.chat-subagent-archive-open').click();await fixture.until(()=>YAAMChat.active()?.id.startsWith('subchat-'));
      const child=YAAMChat.active(),index=fixture.data.calls.length;fixture.enter('Continue working');await fixture.settle();
      const disabled=document.getElementById('chat-input').disabled;
      fixture.click('.chat-subagent-back');await fixture.until(()=>YAAMChat.active()?.id==='chat-busy-parent');
      return {disabled, calls:fixture.data.calls.length-index, running:child.isRunning};
    })()`);
    assert.deepEqual(result, {disabled:true,calls:0,running:false});
  });

  await test("opening suspended on identity cannot recreate a deleted continuation", async () => {
    const result = await page(`(async()=>{
      await setupArchive('chat-identity-parent');const helper=YAAMSubagentConversation,original=helper.identityFor;let release;
      helper.identityFor=async(...args)=>{const id=await original(...args);await new Promise(resolve=>{release=resolve});return id;};
      fixture.click('#chat-subagent-archive');document.querySelector('.chat-subagent-archive-open').click();await fixture.until(()=>!!release);
      fixture.click('#chat-subagent-archive');document.querySelector('.chat-subagent-archive[open] .chat-subagent-archive-delete').click();
      await fixture.until(()=>YAAMChatSubagents.archive(YAAMChat.active().chat.messages).length===1);release();helper.identityFor=original;await fixture.settle();
      const childId=await helper.identity('chat-identity-parent','done');document.querySelector('.chat-subagent-archive[open] .chat-provider-close').click();return {active:YAAMChat.active().id,exists:!!fixture.data.chats[childId]};
    })()`);
    assert.deepEqual(result, { active: "chat-identity-parent", exists: false });
  });

  await test("late streamed subagent snapshots and final tool output cannot resurrect deleted data", async () => {
    const result = await page(`(async()=>{
      await setupArchive('chat-stream-parent');const index=fixture.data.calls.length;fixture.enter('Parent keeps working');await fixture.until(()=>fixture.data.calls.length===index+1);
      fixture.click('#chat-subagent-archive');document.querySelector('.chat-subagent-archive[open] .chat-subagent-archive-delete').click();await fixture.until(()=>YAAMChatSubagents.archive(YAAMChat.active().chat.messages).length===1);
      fixture.subagent(index,{id:'done',title:'Completed task',status:'completed',output:'STALE_CHILD_LOG'});await fixture.settle();const count=YAAMChatSubagents.archive(YAAMChat.active().chat.messages).length;
      document.querySelector('.chat-subagent-archive[open] .chat-provider-close').click();fixture.finish(index,'Parent finished');await fixture.until(()=>!YAAMChat.active().isRunning);await YAAMChat.flushPendingState();
      return {count,saved:JSON.stringify(fixture.data.chats['chat-stream-parent']),version:YAAMChat.active().chat.subagentDeletionVersion};
    })()`);
    assert.equal(result.count, 1); assert.doesNotMatch(result.saved, /STALE_CHILD_LOG/); assert.ok(result.version);
  });
  await test("no application errors", async () => assert.deepEqual(await page("fixture.data.errors"), []));
  win.destroy(); stopContentRenderer(); fs.rmSync(scratch, { recursive: true, force: true }); app.exit(failures.length ? 1 : 0);
}
main().catch(error => { process.stderr.write(error.stack + "\n"); if (win && !win.isDestroyed()) win.destroy(); stopContentRenderer(); fs.rmSync(scratch, { recursive: true, force: true }); app.exit(1); });
