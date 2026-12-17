/* Synthetic Claude native events -> real Python parser -> isolated ChatPane. */
const { app, BrowserWindow, ipcMain } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { renderContent, stopContentRenderer } = require("../src/main/content-renderer");
const { resolvePython } = require("../src/main/engine");
const root = process.env.YAAM_CHAT_UI_TMPDIR || os.tmpdir();
fs.mkdirSync(root, { recursive: true });
const scratch = fs.mkdtempSync(path.join(root, "claude-agent-lifecycle-"));
app.setPath("userData", path.join(scratch, "profile"));
app.setPath("sessionData", path.join(scratch, "session"));
app.commandLine.appendSwitch("disable-background-networking");
app.commandLine.appendSwitch("disable-component-update");
const rendererRoot = path.resolve(__dirname, "../src/renderer");
const source = fs.readFileSync(path.join(__dirname, "chat-ui.electron.cjs"), "utf8");
const mocks = source.slice(source.indexOf("function mocks() {"), source.indexOf("\nfunction page(script)"));
const failures = [];
let win, fixtureNumber = 0;
const page = source => win.webContents.executeJavaScript(source, true);
async function test(name, run) {
  try { await run(); process.stdout.write(`PASS ${name}\n`); }
  catch (error) { failures.push(name); process.stdout.write(`FAIL ${name}: ${error.stack}\n`); }
}
function parsed(events) {
  const script = [
    "import json, sys",
    "from engine.stream import Transcript, apply_claude_event",
    "from engine.subagents import SubagentHub",
    "out, state = Transcript(), {'subagents': SubagentHub()}",
    "for event in json.load(sys.stdin): apply_claude_event(out, event, state)",
    "print(json.dumps(state['subagents'].snapshots()))",
  ].join("\n");
  const result = spawnSync(resolvePython(), ["-c", script], {
    cwd: path.resolve(__dirname, ".."), encoding: "utf8", input: JSON.stringify(events),
    env: { ...process.env, PYTHONIOENCODING: "utf-8" }, timeout: 15000,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}
const agent = (id, description, prompt) => ({ type: "assistant", message: {
  // Claude can emit multiple envelopes sharing the same assistant message ID.
  id: "claude-shared-message", content: [{ type: "tool_use", id, name: "Agent", input: { description, prompt } }],
} });
const started = (id, call, description, prompt) => ({ type: "system", subtype: "task_started",
  task_id: id, tool_use_id: call, task_type: "local_agent", subagent_type: "general-purpose", description, prompt });
const completed = (id, call, summary, status = "completed") => ({ type: "system", subtype: "task_notification",
  task_id: id, tool_use_id: call, status, summary });
const task = "Controllare il parser Claude";
const initialEvents = [
  agent("spawn-parser", task, "Verifica il parser degli eventi Claude."),
  agent("spawn-style", "Verificare lo stile della chat", "Controlla i nomi dei subagenti."),
  started("native-parser", "spawn-parser", task, "Verifica il parser degli eventi Claude."),
  started("native-style", "spawn-style", "Verificare lo stile della chat", "Controlla i nomi dei subagenti."),
  started("native-notify", "spawn-notify", "Verificare le notifiche", "Controlla le notifiche native."),
  started("native-failed", "spawn-failed", "Controllare gli errori", "Verifica la conservazione degli errori."),
];
const finalEvents = [
  ...initialEvents,
  { type: "assistant", parent_tool_use_id: "spawn-parser", message: { id: "child-final", content: [{ type: "text", text: "Parser verificato correttamente." }] } },
  completed("native-parser", "spawn-parser", "Controllo del parser completato."),
  completed("native-style", "spawn-style", "Stile verificato."),
  completed("native-notify", "spawn-notify", "Notifiche verificate."),
  completed("native-failed", "spawn-failed", "Connessione interrotta: controllo non completato.", "failed"),
];
async function loadFixture(chats = {}) {
  const serialized = JSON.stringify(chats).replace(/</g, "\\u003c");
  let html = fs.readFileSync(path.join(rendererRoot, "project.html"), "utf8")
    .replace(/<script src="js\/(?:workflow|kb-explorer)\.js"><\/script>/g, "");
  html = html.replace("<head>", `<head><base href="${pathToFileURL(rendererRoot + path.sep).href}"><script>${mocks};mocks();fixture.data.chats=${serialized};YAAM.getSettingsSync=()=>({theme:'light',connectors:{claude:'connected'}});</script>`);
  const file = path.join(scratch, `fixture-${++fixtureNumber}.html`);
  fs.writeFileSync(file, html); await win.loadFile(file);
  await page(`(()=>{
    document.getElementById('workflow-view').classList.add('hidden');
    for(const id of ['chat-view','chat-history','chat-history-divider'])document.getElementById(id).classList.remove('hidden');
    window.openParent=async id=>{
      YAAMChat.show();await fixture.until(()=>document.querySelector('[data-chat-id="'+id+'"] .chat-history-open'));
      fixture.click('[data-chat-id="'+id+'"] .chat-history-open');
      await fixture.until(()=>YAAMChat.active()?.id===id&&!document.getElementById('chat-model').disabled);
    };
    YAAM.archiveSubagent=async()=>({ok:true,generation:'verified-archive'});
    window.verifyChild=(index,id)=>fixture.resolveSubagent(index,{id,source:'llm',summary:'Risultato verificato',resolvedAt:new Date().toISOString(),previousStatus:'waiting'});
    window.chips=()=>[...document.querySelectorAll('#chat-subagents .chat-subagent-entry')].map(node=>({
      title:node.querySelector('.chat-subagent-label')?.textContent,
      status:node.classList.contains('is-completed')?'completed':node.classList.contains('is-failed')?'failed':node.classList.contains('is-waiting')?'waiting':'running',
      disabled:node.querySelector('.chat-subagent-dismiss')?.disabled,
    }));
  })()`);
}
async function main() {
  await app.whenReady();
  const preload = path.join(scratch, "preload.cjs");
  fs.writeFileSync(preload, "const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('YAAMRenderingFixture',{renderContentSync:payload=>ipcRenderer.sendSync('claude-lifecycle:render',payload)});");
  ipcMain.on("claude-lifecycle:render", async (event, payload) => { event.returnValue = await renderContent(payload); });
  win = new BrowserWindow({ show: false, width: 1100, height: 800,
    webPreferences: { preload, contextIsolation: true, sandbox: true, backgroundThrottling: false } });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] }, (_detail, callback) => callback({ cancel: true }));
  const initial = parsed(initialEvents), final = parsed(finalEvents);
  await test("spawn arguments show the objective before block stop, tool result or naming report", async () => {
    const events = [
      { type: "stream_event", event: { type: "content_block_start", index: 0,
        content_block: { type: "tool_use", id: "early-title", name: "Agent", input: {
          description: "Verificare il titolo iniziale", prompt: "Controllare il titolo mentre il task lavora.",
        } } } },
      agent("description-only", "Verificare il titolo senza risultato"),
    ];
    const pending = parsed(events);
    assert.equal(pending.length, 2);
    assert.ok(pending.every(item => item.status === "running" && !item.answerText && !item.resultSummary));
    await loadFixture({ "claude-early-title": { id: "claude-early-title", title: "Titoli all’avvio",
      provider: "claude", model: "claude-sonnet", messages: [] } });
    const result = await page(`(async()=>{
      await openParent('claude-early-title');const index=fixture.data.calls.length;
      fixture.enter('Verifica i titoli');await fixture.until(()=>fixture.data.calls.length===index+1);
      for(const item of ${JSON.stringify(pending)})fixture.subagent(index,item);
      await fixture.settle();return {chips:chips(),running:YAAMChat.active().isRunning};
    })()`);
    assert.equal(result.running, true);
    assert.deepEqual(result.chips.map(item => item.title), ["Verificare il titolo iniziale", "Verificare il titolo senza risultato"]);
    assert.ok(result.chips.every(item => item.status === "running" && item.disabled));
  });
  for (const theme of ["light", "dark"]) await test(`${theme}: native task names, delayed completion and dismiss survive renderer restart`, async () => {
    const parentId = `claude-lifecycle-${theme}`;
    await loadFixture({ [parentId]: { id: parentId, title: parentId, provider: "claude", model: "claude-sonnet", effort: "medium",
      messages: [{ role: "user", content: "Verifica i subagenti" }, { role: "assistant", content: "Pronto", provider: "claude", status: "complete" }] } });
    const result = await page(`(async()=>{
      await openParent(${JSON.stringify(parentId)});document.documentElement.dataset.theme=${JSON.stringify(theme)};
      const index=fixture.data.calls.length;fixture.enter('Esegui i controlli');await fixture.until(()=>fixture.data.calls.length===index+1);
      for(const item of ${JSON.stringify(initial)})fixture.subagent(index,item);
      await fixture.settle();const running=chips();
      fixture.finish(index,'Il padre ha concluso il suo messaggio.');await fixture.until(()=>!YAAMChat.active().isRunning);
      const afterParent=chips();
      for(const item of ${JSON.stringify(final)})fixture.subagent(index,item);
      await fixture.settle();const ended=chips();verifyChild(index,${JSON.stringify(final[0].id)});await fixture.settle();
      document.querySelector('#chat-subagents .chat-subagent-dismiss').click();await fixture.settle();
      await YAAMChat.flushPendingState();return {running,afterParent,ended,remaining:chips(),chats:fixture.data.chats};
    })()`);
    const titles = [task, "Verificare lo stile della chat", "Verificare le notifiche", "Controllare gli errori"];
    assert.deepEqual(result.running.map(item => item.title), titles);
    assert.ok(result.running.every(item => item.status === "running" && item.disabled));
    assert.deepEqual(result.afterParent, result.running, "parent prose cannot complete native children");
    assert.deepEqual(result.ended.map(item => item.status), ["waiting", "waiting", "waiting", "failed"]);
    assert.deepEqual(result.ended.map(item => item.disabled), [true, true, true, true]);
    assert.deepEqual(result.remaining.map(item => item.title), titles.slice(1));
    await loadFixture(result.chats);
    const restored = await page(`(async()=>{await openParent(${JSON.stringify(parentId)});const visible=chips();fixture.click('#chat-subagent-archive');const rows=[...document.querySelectorAll('.chat-subagent-archive[open] .chat-subagent-archive-open')].map(node=>node.textContent);return {visible,rows};})()`);
    assert.deepEqual(restored.visible, result.remaining);
    assert.equal(restored.rows.length, 1);assert.ok(restored.rows.some(row => row.includes(task)));
  });
  await test("sixteen parallel Claude agents keep unique task names and dismiss after reverse completion order", async () => {
    const tasks = Array.from({ length: 16 }, (_, index) => ({ call: `burst-call-${index}`, id: `burst-native-${index}`, title: `Controllare componente ${index + 1}`, prompt: `Verifica il componente ${index + 1}.` }));
    const events = tasks.flatMap(item => [agent(item.call, item.title, item.prompt), started(item.id, item.call, item.title, item.prompt)]);
    const pending = parsed(events), finished = parsed([...events, ...[...tasks].reverse().map(item => completed(item.id, item.call, `${item.title}: completato.`))]);
    const parentId = "claude-burst";
    await loadFixture({ [parentId]: { id: parentId, title: parentId, provider: "claude", model: "claude-sonnet", messages: [{ role: "user", content: "Verifica tutti i componenti" }] } });
    const result = await page(`(async()=>{
      await openParent('claude-burst');const index=fixture.data.calls.length;fixture.enter('Esegui tutti i controlli');await fixture.until(()=>fixture.data.calls.length===index+1);
      for(const item of ${JSON.stringify(pending)})fixture.subagent(index,item);
      await fixture.settle();const before=chips();
      for(const item of ${JSON.stringify(finished)}.reverse())fixture.subagent(index,item);
      fixture.finish(index,'I controlli sono terminati.');await fixture.until(()=>!YAAMChat.active().isRunning);
      const waiting=chips();for(const item of ${JSON.stringify(finished)})verifyChild(index,item.id);await fixture.settle();const after=chips();for(let remaining=16;remaining>0;remaining--){document.querySelector('#chat-subagents .chat-subagent-dismiss').click();await fixture.until(()=>chips().length===remaining-1);}
      await YAAMChat.flushPendingState();const archived=YAAMChatSubagents.archive(YAAMChat.active().chat.messages,[],YAAMChat.active().chat.dismissedSubagents);
      return {before,waiting,after,archived:archived.map(item=>({id:item.id,hidden:item.hidden,status:item.status})),chats:fixture.data.chats};
    })()`);
    assert.deepEqual(result.before.map(item => item.title), tasks.map(item => item.title));
    assert.ok(result.before.every(item => item.status === "running" && item.disabled));
    assert.deepEqual(result.after.map(item => item.title), tasks.map(item => item.title));
    assert.ok(result.waiting.every(item => item.status === "waiting" && item.disabled));
    assert.ok(result.after.every(item => item.status === "completed" && !item.disabled));
    assert.equal(new Set(result.archived.map(item => item.id)).size, 16);
    assert.ok(result.archived.every(item => item.hidden && item.status === "completed"));
    await loadFixture(result.chats);
    const restored = await page(`(async()=>{await openParent('claude-burst');return chips();})()`);
    assert.deepEqual(restored, []);
  });
  await test("legacy serialized assignments recover names while unverified failures remain protected", async () => {
    const id = "claude-legacy";
    await loadFixture({ [id]: { id, title: id, provider: "claude", model: "claude-sonnet", messages: [{ role: "assistant", provider: "claude", status: "complete", content: "Il padre dice di aver finito.", subagents: [
      { id: "legacy-child", title: "Subagent", titleSource: "generic", type: "Agent", status: "failed",
        input: JSON.stringify({ description: "Controllare la cache", prompt: "Verifica la cache della chat." }), failureReason: "Parent turn ended before this subagent reported completion." },
      { id: "legacy-running", title: "Subagent", titleSource: "generic", type: "Agent", status: "failed", input: "Verificare gli allegati. Controllare i percorsi.", failureReason: "No final result captured" },
    ] }] } });
    const result = await page(`(async()=>{await openParent('claude-legacy');return chips();})()`);
    assert.deepEqual(result.map(item => item.title), ["Controllare la cache", "Verificare gli allegati"]);
    assert.ok(result.every(item => item.status === "failed" && item.disabled));
  });
  for (const status of ["running", "failed"]) await test(`${status}: a saved continuation with follow-ups receives the original native completion`, async () => {
    await loadFixture();
    const result = await page(`(async()=>{
      const parentId='claude-followups-${status}',initial=${JSON.stringify(initial)}.find(item=>item.title===${JSON.stringify(task)}),final=${JSON.stringify(final)}.find(item=>item.title===${JSON.stringify(task)});
      initial.status=${JSON.stringify(status)};initial.output='Risultato ancora parziale';
      if(initial.status==='failed')initial.failureReason='Il flusso precedente era incompleto';
      const parent={id:parentId,title:parentId,provider:'claude',model:'claude-sonnet',messages:[{role:'assistant',status:'complete',provider:'claude',content:'Task in corso',subagents:[initial]}]};
      const id=await YAAMSubagentConversation.identity(parentId,initial.id),child=YAAMSubagentConversation.seed(parent,initial,id,YAAMLlmOutput.answerText);initial.continuationId=id;
      child.messages.push({role:'user',content:'Mio seguito'},{role:'assistant',content:'Risposta al seguito',provider:'claude',status:'complete'});
      fixture.data.chats[parentId]=parent;fixture.data.chats[id]=child;await openParent(parentId);
      document.querySelector('#chat-subagents .chat-subagent').click();await fixture.until(()=>YAAMChat.active()?.id===id);
      const current=YAAMChat.active();current.refreshSubagentOrigin(parent,final);await fixture.settle();await YAAMChat.flushPendingState();
      return {origin:current.chat.subagentOrigin,messages:current.chat.messages,text:document.getElementById('chat-thread').textContent,saved:fixture.data.chats[id]};
    })()`);
    assert.equal(result.origin.status, "waiting");
    assert.match(result.messages.find(message => message.subagentSeed === "result").content, /Parser verificato correttamente/);
    assert.deepEqual(result.messages.slice(-2).map(message => message.content), ["Mio seguito", "Risposta al seguito"]);
    assert.match(result.text, /Parser verificato correttamente/);assert.doesNotMatch(result.text, /Risultato ancora parziale|flusso precedente era incompleto/);
    assert.equal(result.saved.subagentOrigin.status, "waiting");
  });
  await test("a terminal notification followed by the detailed native result refreshes a saved continuation", async () => {
    const detailed = parsed([...finalEvents, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "spawn-style", content: "Risposta finale originale sullo stile." }] },
      tool_use_result: { status: "completed", agentId: "native-style", prompt: "Controlla i nomi dei subagenti.", content: [{ type: "text", text: "Risposta finale originale sullo stile." }] } }]);
    await loadFixture();
    const saved = await page(`(async()=>{
      const parentId='claude-notification-first',item=${JSON.stringify(final)}.find(item=>item.title==='Verificare lo stile della chat');
      const parent={id:parentId,title:parentId,provider:'claude',model:'claude-sonnet',messages:[{role:'assistant',status:'complete',provider:'claude',content:'Task terminato',subagents:[item]}]};
      const id=await YAAMSubagentConversation.identity(parentId,item.id),child=YAAMSubagentConversation.seed(parent,item,id,YAAMLlmOutput.answerText);item.continuationId=id;
      child.messages.push({role:'user',content:'Seguito dopo la notifica'},{role:'assistant',content:'Risposta al seguito',provider:'claude',status:'complete'});
      return {chats:{[parentId]:parent,[id]:child},id,pending:child.messages.find(message=>message.subagentSeed==='result').seedPendingResult};
    })()`);
    assert.equal(saved.pending, true);
    await loadFixture(saved.chats);
    const result = await page(`(async()=>{
      await openParent('claude-notification-first');document.querySelector('#chat-subagents .chat-subagent').click();await fixture.until(()=>YAAMChat.active()?.id===${JSON.stringify(saved.id)});
      const current=YAAMChat.active(),parent=fixture.data.chats['claude-notification-first'],updated=${JSON.stringify(detailed)}.find(item=>item.title==='Verificare lo stile della chat');
      current.refreshSubagentOrigin(parent,updated);await fixture.settle();await YAAMChat.flushPendingState();
      return {messages:current.chat.messages,text:document.getElementById('chat-thread').textContent,origin:current.chat.subagentOrigin};
    })()`);
    const original = result.messages.find(message => message.subagentSeed === "result");
    assert.match(original.content, /Risposta finale originale sullo stile/);
    assert.equal(original.seedPendingResult, undefined);
    assert.match(result.text, /Risposta finale originale sullo stile/);
    assert.equal(result.origin.status, "waiting");
    assert.deepEqual(result.messages.slice(-2).map(message => message.content), ["Seguito dopo la notifica", "Risposta al seguito"]);
  });
  await test("no application errors", async () => assert.deepEqual(await page("fixture.data.errors"), []));
  win.destroy();stopContentRenderer();fs.rmSync(scratch, { recursive: true, force: true });app.exit(failures.length ? 1 : 0);
}
main().catch(error => { process.stderr.write(error.stack + "\n");if (win && !win.isDestroyed()) win.destroy();stopContentRenderer();fs.rmSync(scratch, { recursive: true, force: true });app.exit(1); });
