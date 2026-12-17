const assert = require("node:assert/strict");
const { test } = require("node:test");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { registerChatRunIpc } = require("../src/main/chat-run-ipc");
const { createChatRunPool } = require("../src/main/chat-run");

const projectPage = path.join(__dirname, "..", "src", "renderer", "project.html");
const projectRoot = path.join(__dirname, "fixtures");
function setup(actualRunner, options = {}) {
  const handlers = new Map();
  const runs = [], stops = [], replies = [];
  let project = projectRoot;
  let starting = true;
  const ownership = registerChatRunIpc({ ipcMain: { handle: (name, handler) => handlers.set(name, handler) }, projectPage,
    getProjectRoot: () => project,
    canStart: () => starting,
    runner: actualRunner || {
      runChat: (payload, chunk, scope) => { runs.push({ payload, chunk, scope }); return { ok: true }; },
      stopChat: async (requestId, scope) => { stops.push({ requestId, scope }); return { ok: true, stopped: true }; },
      respondChatInteraction: async (payload, scope) => { replies.push({ payload, scope }); return { ok: true }; },
    }, ...options });
  function window(id = 7) {
    const sender = new EventEmitter();
    const sent = [];
    Object.assign(sender, { id, mainFrame: { url: pathToFileURL(projectPage).href },
      isDestroyed: () => false, send: (...args) => sent.push(args) });
    return { sender, senderFrame: sender.mainFrame, sent };
  }
  return { handlers, runs, stops, replies, ownership, window, project: (value) => { project = value; },
    starting: (value) => { starting = value; } };
}

function permissionTransport() {
  const captured = [];
  let discoveries = 0;
  const runner = createChatRunPool({
    resolvePython: async () => { discoveries++; return "offline-engine"; },
    spawn: (_binary, _args, options) => {
      const child = Object.assign(new EventEmitter(), { pid: 910000 + captured.length, exitCode: null, signalCode: null,
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
      child.stdin.once("data", data => {
        const payload = JSON.parse(data.toString("utf8"));
        captured.push({ payload, options });
        queueMicrotask(() => {
          child.stdout.write(JSON.stringify({ type: "result", result: { ok: true, output: payload.permissionMode } }) + "\n");
          child.stdout.end(); child.stderr.end();
          child.exitCode = 0;
          child.emit("close", 0, null);
        });
      });
      return child;
    },
    terminateTree: async () => assert.fail("The simulated request should finish without terminating a process"),
  });
  return { runner, captured, discoveries: () => discoveries, ...setup(runner) };
}

test("trusted chat IPC and the real run pool preserve native mode, sandbox, reviewer and legacy values on engine stdin", async t => {
  const h = permissionTransport();
  t.after(() => h.runner.stopChat());
  const owner = h.window();
  const selections = [
    ["openai", "openai:on-request:read-only:user"],
    ["openai", "openai:on-request:workspace-write:auto_review"],
    ["openai", "openai:never:danger-full-access:user"], ["openai", "openai:never:read-only:auto_review"],
    ["claude", "claude:manual"], ["claude", "claude:acceptEdits"], ["claude", "claude:plan"],
    ["claude", "claude:auto"], ["claude", "claude:dontAsk"], ["claude", "claude:bypassPermissions"],
    ["grok", "grok:default:configured"], ["grok", "grok:acceptEdits:workspace"], ["grok", "grok:plan:read-only"],
    ["grok", "grok:auto:strict"], ["grok", "grok:dontAsk:devbox"], ["grok", "grok:bypassPermissions:off"],
    ...["openai", "claude", "grok"].flatMap(provider => [[provider, "ask"], [provider, "auto"], [provider, undefined]]),
  ];
  for (const [index, [provider, permissionMode]] of selections.entries()) {
    const input = { requestId: `permission-${index}`, conversationId: `chat-${provider}`, provider,
      model: `chosen-${provider}`, effort: "high", prompt: "Use the selected permissions.", permissionMode, cwd: "/forged" };
    const before = { ...input };
    const result = await h.handlers.get("chat:run")(owner, input);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.output, permissionMode ?? "ask");
    const delivered = h.captured.at(-1).payload;
    for (const key of ["provider", "model", "effort", "prompt", "requestId", "conversationId"]) assert.equal(delivered[key], input[key]);
    assert.equal(delivered.permissionMode, permissionMode ?? "ask");
    assert.equal(delivered.cwd, projectRoot, "the IPC owner still determines the project");
    assert.deepEqual(input, before);
  }
  assert.equal(h.captured.length, selections.length);
  assert.equal(h.discoveries(), selections.length);
});

test('unsaved selections stay host-scoped to the active project/window/chat and expire with the run', async () => {
  const releases = [];
  const h = setup({runChat: () => new Promise(resolve => releases.push(resolve)), stopChat:async () => ({ok:true})});
  const owner = h.window();
  const input = {requestId:'live-attachment', conversationId:'chat-live', sourceText:'Read the attachment',
    input:'Read the attachment', attachments:[{path:'/original.txt', realPath:'/original-resolved.txt'}],
    kb:[{path:'selected.txt'}], chatTargets:[{id:'chat-tagged'}], chatMentionTargets:['chat-tagged'],
    prompt:'Full history must not be retained here', scopeRequest:{attachments:[{path:'/forged'}]}};
  const running = h.handlers.get('chat:run')(owner, input);
  const query = {project:projectRoot, ownerId:owner.sender.id, conversationId:'chat-live'};
  const snapshot = h.ownership.getPreviewScope(query);
  assert.deepEqual(Object.keys(snapshot).sort(), ['attachments','chatMentionTargets','chatTargets','input','kb','sourceText']);
  assert.equal(snapshot.attachments[0].path, '/original.txt');
  input.attachments[0].path = '/mutated.txt';
  snapshot.attachments[0].path = '/mutated-result.txt';
  assert.equal(h.ownership.getPreviewScope(query).attachments[0].path, '/original.txt');
  for (const changes of [{ownerId:8}, {conversationId:'chat-other'}, {project:'/other'}]) {
    assert.equal(h.ownership.getPreviewScope({...query, ...changes}), null);
  }
  releases.shift()({ok:true}); await running;
  assert.equal(h.ownership.getPreviewScope(query), null);

  const second = h.handlers.get('chat:run')(owner, {...input, requestId:'second'});
  owner.sender.emit('did-start-navigation', {}, owner.senderFrame.url, false, true);
  assert.equal(h.ownership.getPreviewScope(query), null);
  releases.shift()({ok:true}); await second;

  const third = h.handlers.get('chat:run')(owner, {...input, requestId:'third'});
  h.project('/changed');
  assert.equal(h.ownership.getPreviewScope(query), null);
  h.project(projectRoot);
  assert.equal(h.ownership.getPreviewScope(query), null, 'returning to the old project must not restore revoked grants');
  releases.shift()({ok:true}); await third;
});

test('outages block child and live deliveries before and after checkpointing without blocking Stop', async () => {
  let offline = true, saved = 0, rolledBack = 0;
  const delivered = [];
  const h = setup({
    followupChat: () => assert.fail('follow-up delivered offline'),
    controlSubagent: payload => { delivered.push(payload.action); return { ok: true }; },
  }, {
    sendError: () => offline ? 'No Internet connection.' : '',
    checkpointFollowup: async () => { saved++; offline = true; return { ok: true, checkpoint: 'saved' }; },
    cancelFollowupCheckpoint: async () => { rolledBack++; },
  });
  const owner = h.window();
  const child = { conversationId: 'parent', agentId: 'child', action: 'message', content: 'hello',
    immediate: true, sender: 'user', messageId: 'entry' };
  const followup = { conversationId: 'parent', requestId: 'next', sourceText: 'hello', sourceQueueEntryId: 'entry' };
  for (const [channel, request] of [['chat:subagent-control', child], ['chat:followup', followup]]) {
    const send = h.handlers.get(channel);
    const before = saved;
    assert.equal((await send(owner, request)).errorKey, 'No Internet connection.');
    assert.equal(saved, before);
    offline = false;
    assert.equal((await send(owner, request)).followupRejected, true);
    assert.equal(saved, before + 1);
    assert.equal(rolledBack, saved);
  }
  assert.equal((await h.handlers.get('chat:subagent-control')(owner, { ...child, action: 'stop' })).ok, true);
  assert.deepEqual(delivered, ['stop']);
});

test('only genuine run failures check connectivity and suppress misleading login diagnostics while offline', async () => {
  const checks = [];
  let result;
  const h = setup({ runChat: async () => result }, { onProviderFailure: async provider => {
    checks.push(provider);
    return { ok: false, offline: true, errorKey: 'No Internet connection.' };
  } });
  const owner = h.window(), run = () => h.handlers.get('chat:run')(owner, { provider: 'antigravity', requestId: 'sample' });
  for (const outcome of [{ok:true}, {cancelled:true}, {stopError:'stop failed'}, {spawnError:true},
    {followupRejected:true}, {deliveryUncertain:true}]) {
    result = { ok: false, ...outcome };
    assert.equal(await run(), result);
  }
  assert.deepEqual(checks, []);
  result = { ok: false, stdout: 'partial answer', stderr: 'not logged in', detail: 'sign in', vars: {name:'fixture'} };
  const failure = await run();
  assert.deepEqual(checks, ['antigravity']);
  assert.equal(failure.errorKey, 'No Internet connection.');
  assert.equal(failure.stdout, 'partial answer');
  assert.equal(failure.stderr + failure.detail, '');
  assert.deepEqual(failure.vars, {});
});

test('immediate follow-up IPC preserves the active run and authorizes new attachments only for its owner', async () => {
  let finishRun;
  const followups = [];
  const h = setup({ runChat: () => new Promise(resolve => { finishRun = resolve; }),
    followupChat: async (payload, scope) => { followups.push({payload, scope}); return {ok:true,accepted:true,requestId:payload.requestId}; },
    stopChat: async () => ({ok:true}) });
  const owner = h.window();
  const running = h.handlers.get('chat:run')(owner, {requestId:'active',conversationId:'chat-live',sourceText:'First'});
  const followup = {requestId:'steer',activeRequestId:'active',conversationId:'chat-live',sourceText:'Read attached file',
    attachments:[{path:'/authorized.txt'}],cwd:'/forged'};
  const ack = await h.handlers.get('chat:followup')(owner, followup);
  assert.equal(ack.accepted, true);
  assert.equal(followups[0].payload.cwd, projectRoot);
  assert.equal(followups[0].payload.liveSession, true);
  assert.equal(followups[0].scope.senderId, owner.sender.id);
  const query = {project:projectRoot,ownerId:owner.sender.id,conversationId:'chat-live'};
  assert.deepEqual(h.ownership.getPreviewScope(query).attachments, followup.attachments);
  assert.equal((await h.handlers.get('chat:followup')({...owner,senderFrame:{url:'file:///forged'}}, followup)).ok,false);
  assert.equal(followups.length,1);
  finishRun({ok:true}); await running;
  assert.equal(h.ownership.getPreviewScope(query),null);
});

test("foreign or invalid native permission selections are rejected before engine discovery through chat IPC", async t => {
  const h = permissionTransport();
  t.after(() => h.runner.stopChat());
  const owner = h.window();
  const invalid = [
    ["claude", "grok:auto:configured"], ["grok", "claude:auto"], ["openai", "claude:bypassPermissions"],
    ["claude", "claude:default"], ["claude", "claude:auto:off"], ["grok", "grok:auto"],
    ["grok", "grok:auto:unknown"], ["grok", "grok:bypassPermissions:off:extra"],
    ["openai", "openai:untrusted:read-only:user"], ["openai", "openai:never:off:user"],
    ["openai", "openai:on-request:workspace-write:guardian_subagent"],
    ["openai", "openai:on-request:read-only:unknown"], ["claude", { mode: "auto" }],
  ];
  for (const [provider, permissionMode] of invalid) {
    const result = await h.handlers.get("chat:run")(owner, { requestId: "invalid-mode", conversationId: "same-chat",
      provider, permissionMode, prompt: "Must not run" });
    assert.equal(result.ok, false);
    assert.equal(result.errorKey, "Unknown permission mode.");
  }
  assert.equal(h.discoveries(), 0);
  assert.deepEqual(h.captured, []);
});

test("chat IPC captures the trusted window/project scope and preserves conversation ownership", async () => {
  const { handlers, runs, stops, window, project } = setup();
  const owner = window();
  await handlers.get("chat:run")(owner, { requestId: "one", conversationId: "grok-chat", cwd: "/forged", senderId: 8 });
  await handlers.get("chat:run")(owner, { requestId: "two", conversationId: "claude-chat" });
  assert.equal(runs.length, 2);
  assert.equal(runs[0].payload.cwd, projectRoot);
  assert.deepEqual(runs.map((run) => run.scope), [{ senderId: 7, projectRoot }, { senderId: 7, projectRoot }]);
  assert.deepEqual(runs.map((run) => run.payload.conversationId), ["grok-chat", "claude-chat"]);
  assert.equal(owner.sender.listenerCount("did-start-navigation"), 1, "parallel chats share one lifecycle observer");
  assert.equal(owner.sender.listenerCount("destroyed"), 1);
  runs[0].chunk({ requestId: "one", text: "Grok" });
  runs[1].chunk({ requestId: "two", text: "Claude" });
  assert.deepEqual(owner.sent, [["chat:chunk", { requestId: "one", text: "Grok" }], ["chat:chunk", { requestId: "two", text: "Claude" }]]);
  await handlers.get("chat:abort")(window(8), "one");
  assert.deepEqual(stops, [{ requestId: "one", scope: { senderId: 8, projectRoot } }]);
  project(path.dirname(projectRoot));
  runs[0].chunk({ requestId: "one", text: "old project" });
  assert.equal(owner.sent.length, 2);
});

test("only the project main frame can send scoped permission answers", async () => {
  const { handlers, replies, window, project, starting } = setup();
  const owner = window();
  const reply = { requestId: "one", interactionId: "permission-one", decision: "allow", senderId: 100, projectRoot: "/forged" };
  assert.equal((await handlers.get("chat:interaction-response")(owner, reply)).ok, true);
  assert.deepEqual(replies[0].scope, { senderId: owner.sender.id, projectRoot });
  assert.equal((await handlers.get("chat:interaction-response")({ ...owner, senderFrame: { url: owner.senderFrame.url } }, reply)).ok, false);
  starting(false);
  assert.equal((await handlers.get("chat:interaction-response")(owner, reply)).ok, false);
  starting(true);
  project(null);
  assert.equal((await handlers.get("chat:interaction-response")(owner, reply)).ok, false);
  assert.equal(replies.length, 1);
});

test("navigation/destroy stop all chats owned by that window and discard their late output", async () => {
  const { handlers, runs, stops, window } = setup();
  const owner = window();
  await handlers.get("chat:run")(owner, { requestId: "one", conversationId: "a" });
  await handlers.get("chat:run")(owner, { requestId: "two", conversationId: "b" });
  owner.sender.emit("did-start-navigation", {}, "https://preview.test/", false, false);
  owner.sender.emit("did-start-navigation", {}, owner.senderFrame.url + "#chat", true, true);
  assert.equal(stops.length, 0, "previews and in-page chat selection must not stop a conversation");
  owner.sender.emit("did-start-navigation", {}, owner.senderFrame.url, false, true);
  assert.deepEqual(stops, [{ requestId: undefined, scope: { senderId: 7 } }]);
  runs.forEach((run) => run.chunk({ requestId: run.payload.requestId, text: "late" }));
  assert.equal(owner.sent.length, 0);
  await handlers.get("chat:run")(owner, { requestId: "new-page", conversationId: "a" });
  runs[2].chunk({ requestId: "new-page", text: "new" });
  assert.equal(owner.sent.length, 1);
  owner.sender.emit("destroyed");
  assert.deepEqual(stops[1], { requestId: undefined, scope: { senderId: 7 } });
  assert.equal(owner.sender.listenerCount("did-start-navigation"), 0);
  runs[2].chunk({ requestId: "new-page", text: "late" });
  assert.equal(owner.sent.length, 1);
});

test("preview frames, unrelated pages and missing projects cannot start or stop chat processes", async () => {
  const { handlers, runs, stops, window, project } = setup();
  const owner = window();
  const untrusted = [{ ...owner, senderFrame: { url: owner.senderFrame.url } }, window(8)];
  untrusted[1].senderFrame.url = pathToFileURL(path.join(__dirname, "preview.html")).href;
  for (const event of untrusted) {
    assert.equal((await handlers.get("chat:run")(event, { requestId: "forged", conversationId: "a" })).ok, false);
    assert.equal((await handlers.get("chat:abort")(event, "forged")).ok, false);
  }
  project(null);
  assert.equal((await handlers.get("chat:run")(owner, { conversationId: "a" })).ok, false);
  assert.equal((await handlers.get("chat:abort")(owner, "one")).ok, false);
  assert.equal(runs.length, 0);
  assert.equal(stops.length, 0);
});

test("project close/quit rejects late queue dispatch until navigation or a cancelled close finishes", async () => {
  const { handlers, runs, stops, window, starting } = setup();
  const owner = window();
  starting(false);
  const late = await handlers.get("chat:run")(owner, { requestId: "late", conversationId: "a" });
  assert.equal(late.cancelled, true);
  assert.equal(runs.length, 0);
  await handlers.get("chat:abort")(owner, "previous");
  assert.equal(stops.length, 1, "an active process can still be stopped during project cleanup");
  starting(true);
  assert.equal((await handlers.get("chat:run")(owner, { requestId: "resumed", conversationId: "a" })).ok, true);
  assert.equal(runs.length, 1);
});

test("renderer crashes synchronously install an inbox recovery barrier which waits for native Stop", async () => {
  const handlers = new Map(), barriers = [];
  let release;
  const stopped = new Promise(resolve => { release = resolve; });
  registerChatRunIpc({ ipcMain: { handle: (name, handler) => handlers.set(name, handler) }, projectPage,
    getProjectRoot: () => projectRoot,
    runner: { runChat: async () => ({ ok: true }), stopChat: () => stopped },
    onOwnerStopped: barrier => barriers.push(barrier) });
  const sender = Object.assign(new EventEmitter(), { id: 9, mainFrame: { url: pathToFileURL(projectPage).href }, isDestroyed: () => false, send() {} });
  await handlers.get("chat:run")({ sender, senderFrame: sender.mainFrame }, { requestId: "one", conversationId: "a" });
  sender.emit("render-process-gone", {}, { reason: "crashed" });
  assert.equal(barriers.length, 1);
  assert.deepEqual(barriers[0].projects, [projectRoot]);
  let settled = false;
  barriers[0].stopped.then(() => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false);
  release({ ok: true });
  assert.equal((await barriers[0].stopped).ok, true);
});

test("the queue pause reaches the runner with the window scope and only from the trusted page", async () => {
  const holds = [];
  const h = setup({ runChat: async () => ({ ok: true }), stopChat: async () => ({ ok: true, stopped: true }),
    respondChatInteraction: async () => ({ ok: true }),
    holdChatSession: (conversationId, held, scope) => { holds.push({ conversationId, held, scope }); return { ok: true, held, applied: true }; } });
  const owner = h.window(11);
  assert.deepEqual(await h.handlers.get("chat:hold-session")(owner, "chat-paused", true), { ok: true, held: true, applied: true });
  assert.deepEqual(await h.handlers.get("chat:hold-session")(owner, "chat-paused", "yes"), { ok: true, held: false, applied: true }, "only a real true pauses");
  assert.deepEqual(holds, [{ conversationId: "chat-paused", held: true, scope: { senderId: 11, projectRoot } },
    { conversationId: "chat-paused", held: false, scope: { senderId: 11, projectRoot } }]);
  assert.deepEqual(await h.handlers.get("chat:hold-session")(owner, "", true), { ok: false, held: false });
  assert.deepEqual(await h.handlers.get("chat:hold-session")(owner, 42, true), { ok: false, held: false });
  const forged = h.window(12);
  forged.sender.mainFrame = { url: "file:///elsewhere/project.html" };
  forged.senderFrame = forged.sender.mainFrame;
  assert.deepEqual(await h.handlers.get("chat:hold-session")(forged, "chat-paused", true), { ok: false, held: false });
  h.project("");
  assert.deepEqual(await h.handlers.get("chat:hold-session")(owner, "chat-paused", true), { ok: false, held: false }, "no project, no session to hold");
  assert.equal(holds.length, 2);
});
