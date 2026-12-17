const assert = require("node:assert/strict");
const { test } = require("node:test");
const http = require("node:http");
const fs = require("node:fs");
const { spawn, execFileSync } = require("node:child_process");
const path = require("node:path");
const { createChatMessageBridge, MAX_MESSAGE_BYTES, ENV_URL, ENV_TOKEN, ENV_TARGETS_FILE } = require("../src/main/chat-message-bridge");
const { createChatRunPool } = require("../src/main/chat-run");

const targets = [{ id: "destination", identifierLabel: "Delfino", title: "Target" }];
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const next = () => new Promise(resolve => setImmediate(resolve));
function post(env, body, overrides = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(env[ENV_URL], { method: "POST", headers: {
      Authorization: `Bearer ${env[ENV_TOKEN]}`, "Content-Type": "application/json", ...overrides,
    } }, response => {
      let text = "";
      response.setEncoding("utf8"); response.on("data", chunk => { text += chunk; });
      response.on("end", () => {
        try { resolve({ status: response.statusCode, body: JSON.parse(text) }); } catch (error) { reject(error); }
      });
    });
    request.on("error", reject);
    request.end(typeof body === "string" ? body : JSON.stringify(body));
  });
}

test('L: even a known creator needs the host attestation of a real user tag, bound to target and content', async t => {
  const { createHmac } = require('node:crypto');
  const { ENV_CHILD_TOKEN } = require('../src/main/chat-message-bridge');
  const calls = [];
  const bridge = await createChatMessageBridge({ sourceId: 'created', targets,
    requiresExplicitTag: async target => target === 'destination',
    sendMessage: async input => { calls.push(input); return { ok: true, transfer: { id: 'receipt', ...input } }; } });
  t.after(() => bridge.close());
  const body = { targetId: 'destination', content: 'Caffè 🐬\nTest' };
  const sign = (key, value) => createHmac('sha256', key).update(JSON.stringify([value.targetId, value.content, { attachments: value.attachments || [], chatPermissions: value.chatPermissions || [], replyTo: value.replyTo || null }])).digest('hex');
  for (const targetId of ['destination', 'Delfino']) {
    assert.equal((await post(bridge.env, { ...body, targetId, authorized: true, chatMentionTargets: ['destination'] })).status, 403);
  }
  assert.equal((await post(bridge.env, body, { 'X-YAAM-User-Tag': sign(bridge.env[ENV_TOKEN], body) })).status, 403);
  const headers = { 'X-YAAM-User-Tag': sign(bridge.env[ENV_CHILD_TOKEN], body) };
  assert.equal((await post(bridge.env, { ...body, content: 'Changed' }, headers)).status, 403);
  assert.deepEqual(calls, []);
  assert.equal((await post(bridge.env, { ...body, targetId: 'Delfino' }, headers)).status, 403, 'proof is bound to the exact resolved ID');
  assert.equal((await post(bridge.env, body, headers)).body.ok, true);
  assert.equal(calls.length, 1);
  bridge.updateTurn({ targets, sendMessage: async input => { calls.push(input); return { ok: true, transfer: { id: 'second' } }; } });
  assert.equal((await post(bridge.env, body)).status, 403, 'a previous accepted message never grants reverse access');
});

test("authenticated known contacts resolve to stable IDs and concurrent retries emit only after one durable commit", async () => {
  const accepted = deferred(), commit = deferred();
  const calls = [], events = [];
  const bridge = await createChatMessageBridge({ targets, sourceId: "source",
    sendMessage: async input => { calls.push(input); accepted.resolve(); await commit.promise; return { ok: true, transfer: { id: "delivery", ...input } }; },
    onMessage: transfer => events.push(transfer),
  });
  try {
    const first = post(bridge.env, { targetId: "deLFiNo", content: "Caffè 🐬\nLine two", sourceId: "forged" });
    await accepted.promise;
    const duplicate = post(bridge.env, { targetId: "destination", content: "Caffè 🐬\nLine two" });
    assert.deepEqual(events, []);
    assert.deepEqual(calls, [{ targetId: "destination", content: "Caffè 🐬\nLine two" }]);
    const changed = await post(bridge.env, { targetId: "destination", content: "Another message" });
    assert.equal(changed.status, 409);
    commit.resolve();
    const results = await Promise.all([first, duplicate]);
    assert.deepEqual(results[0], results[1]); assert.equal(results[0].body.ok, true);
    assert.equal(calls.length, 1); assert.equal(events.length, 1);
    assert.equal((await post(bridge.env, { targetId: "Delfino", content: "Caffè 🐬\nLine two" })).body.transfer.id, "delivery");
    assert.equal(events.length, 1);
  } finally { commit.resolve(); await bridge.close(); }
});

test("the bridge rejects forged tokens, origins, unknown/self/ambiguous targets and oversized UTF-8 without delivery", async () => {
  const calls = [];
  const bridge = await createChatMessageBridge({ sourceId: "source", targets: [...targets,
    { id: "source", identifierLabel: "Self" }, { id: "a", identifierLabel: "Caffè" }, { id: "b", identifierLabel: "Caffe" }],
    sendMessage: async input => { calls.push(input); return { ok: true, transfer: { id: "valid" } }; },
  });
  try {
    for (const body of ["{", null, { targetId: "source", content: "x" }, { targetId: "Self", content: "x" },
      { targetId: "elsewhere", content: "x" }, { targetId: "CAFFE", content: "x" }, { targetId: "destination", content: " " },
      { targetId: "destination", content: "\0" }, { targetId: "destination", content: "🐬".repeat(MAX_MESSAGE_BYTES / 4 + 1) }]) {
      assert.equal((await post(bridge.env, body)).body.ok, false);
    }
    assert.equal((await post(bridge.env, { targetId: "destination", content: "x" }, { Authorization: "Bearer forged" })).status, 403);
    assert.equal((await post(bridge.env, { targetId: "destination", content: "x" }, { Origin: "null" })).status, 403);
    assert.equal((await post(bridge.env, "a".repeat(MAX_MESSAGE_BYTES * 6 + 8192))).status, 413);
    assert.deepEqual(calls, []);
  } finally { await bridge.close(); }
});

test("live turns update authorized contacts and callbacks while retaining one capability and accepted commits", async () => {
  const pending = deferred(), accepted = deferred(), calls = [], reports = [];
  const bridge = await createChatMessageBridge({targets,sourceId:'source',
    sendMessage:async input => { accepted.resolve(); await pending.promise; calls.push(['first',input]); return {ok:true,transfer:{id:'first'}}; },
    onMessage:transfer=>reports.push(['first',transfer.id])});
  try {
    const env = {...bridge.env};
    const original = post(env,{targetId:'destination',content:'Old turn'});
    await accepted.promise;
    const updated = [{id:'new-target',identifierLabel:'Nuovo'}];
    bridge.updateTurn({targets:updated,sendMessage:async input=>{calls.push(['next',input]);return {ok:true,transfer:{id:'next'}};},
      onMessage:transfer=>reports.push(['next',transfer.id])});
    assert.deepEqual(bridge.env,env);
    assert.deepEqual(JSON.parse(fs.readFileSync(env[ENV_TARGETS_FILE],'utf8')),bridge.targets);
    assert.equal((await post(env,{targetId:'destination',content:'No longer current'})).body.ok,false);
    assert.equal((await post(env,{targetId:'Nuovo',content:'New turn'})).body.ok,true);
    pending.resolve(); assert.equal((await original).body.ok,true);
    assert.deepEqual(reports,[['next','next'],['first','first']]);
    assert.equal(calls.length,2);
  } finally {pending.resolve();await bridge.close();}
});

test("the 64 KiB content boundary accounts for UTF-8 bytes without rejecting JSON escaping", async () => {
  const messages = [];
  const bridge = await createChatMessageBridge({ targets, sourceId: "source",
    sendMessage: async input => { messages.push(input.content); return { ok: true, transfer: { id: "boundary", ...input } }; },
  });
  try {
    const content = "x" + "\u0001".repeat(MAX_MESSAGE_BYTES - 1);
    assert.equal(Buffer.byteLength(content), MAX_MESSAGE_BYTES);
    assert.equal((await post(bridge.env, { targetId: "destination", content })).body.ok, true);
    assert.deepEqual(messages, [content]);
  } finally { await bridge.close(); }
});

test("an empty contact list still exposes a capability without discovery, and failed commits may retry", async () => {
  const empty = await createChatMessageBridge({ targets: [], sourceId: "source", sendMessage: () => { throw new Error("No contact"); } });
  try { assert.equal((await post(empty.env, { targetId: "guess", content: "x" })).body.ok, false); }
  finally { await empty.close(); }
  let attempts = 0;
  const events = [];
  const bridge = await createChatMessageBridge({ targets, sourceId: "source", onMessage: value => events.push(value),
    sendMessage: async () => ++attempts === 1 ? { ok: false, errorKey: "Disk unavailable" } : { ok: true, transfer: { id: "retry" } },
  });
  try {
    const failed = await post(bridge.env, { targetId: "destination", content: "x" });
    assert.equal(failed.body.ok, false); assert.deepEqual(events, []);
    assert.equal((await post(bridge.env, { targetId: "destination", content: "x" })).body.transfer.id, "retry");
    assert.equal(events.length, 1); assert.equal(attempts, 2);
  } finally { await bridge.close(); }
});

test("parent/subagent replies with empty contacts explain native routing without authorizing another chat", async () => {
  const calls = [];
  const bridge = await createChatMessageBridge({ targets: [], sourceId: "chat-parent",
    sendMessage: async input => { calls.push(input); return { ok: true, transfer: { id: "external", ...input } }; },
  });
  try {
    for (const targetId of ["chat-parent", "native-child", "chat-unrelated"]) {
      const result = await post(bridge.env, { targetId, content: "Ciao, ho aspettato 60 secondi." });
      assert.equal(result.status, 400);
      assert.equal(result.body.ok, false);
      assert.match(result.body.error, /native/);
      assert.match(result.body.error, /no @ tag or contact is required/);
      assert.match(result.body.error, /final response/);
      if (targetId === "chat-parent") assert.match(result.body.error, /owning chat/);
    }
    assert.deepEqual(calls, []);
    assert.deepEqual(JSON.parse(fs.readFileSync(bridge.env[ENV_TARGETS_FILE], "utf8")), []);
    bridge.updateTurn({ targets, sendMessage: async input => {
      calls.push(input); return { ok: true, transfer: { id: "external", ...input } };
    } });
    assert.equal((await post(bridge.env, { targetId: "Delfino", content: "Requested external message" })).body.ok, true);
    assert.deepEqual(calls, [{ targetId: "destination", content: "Requested external message" }]);
  } finally { await bridge.close(); }
});

test("large contact lists live in a private per-run file and remain outside the Windows environment block", async () => {
  const many = Array.from({ length: 4096 }, (_, index) => ({ id: `contact-${index}`, identifierLabel: `Delfino${index}`, title: "A title with spaces and Unicode 🐬" }));
  const bridge = await createChatMessageBridge({ targets: many, sourceId: "source",
    sendMessage: async input => ({ ok: true, transfer: { id: "last-contact", ...input } }),
  });
  const file = bridge.env[ENV_TARGETS_FILE];
  try {
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).length, many.length);
    assert.ok(JSON.stringify(bridge.env).length < 1024);
    assert.equal(bridge.env.YAAM_CHAT_MESSAGE_TARGETS, undefined);
    assert.equal((await post(bridge.env, { targetId: "Delfino4095", content: "A useful finding" })).body.transfer.targetId, "contact-4095");
  } finally { await bridge.close(); }
  assert.equal(fs.existsSync(file), false);
});

test("close revokes new requests immediately but waits for an accepted durable commit and acknowledges it", async () => {
  const accepted = deferred(), commit = deferred();
  const events = [];
  const bridge = await createChatMessageBridge({ targets, sourceId: "source", onMessage: value => events.push(value),
    sendMessage: async () => { accepted.resolve(); await commit.promise; return { ok: true, transfer: { id: "committed-before-stop" } }; },
  });
  const sending = post(bridge.env, { targetId: "destination", content: "A message" });
  await accepted.promise;
  let finished = false;
  const closing = bridge.close().then(() => { finished = true; });
  try {
    await next(); assert.equal(finished, false);
    await assert.rejects(post(bridge.env, { targetId: "destination", content: "Later" }));
    commit.resolve();
    assert.equal((await sending).body.ok, true);
    await closing; assert.equal(finished, true); assert.equal(events.length, 1);
    await bridge.close();
  } finally { commit.resolve(); await closing; }
});

const python = execFileSync(process.platform === "win32" ? "where" : "which", ["python3"], { encoding: "utf8" }).trim().split(/\r?\n/)[0];
const driver = [
  "import json,sys,os", "from engine.chat_message_mcp import bridge_from_env,send_message,CHILD_TOKEN_ENV",
  "payload=json.loads(sys.stdin.readline())", "url,token,targets=bridge_from_env()",
  "sent=send_message(url,token,'destination',payload['prompt'],authorization_key=os.environ[CHILD_TOKEN_ENV])",
  "print(json.dumps({'type':'result','result':{'ok':True,'code':0,'stdout':json.dumps(sent)}}),flush=True)",
].join("\n");

test('A/B/C: host proof binds all delegated rights and is mandatory even for a remembered contact', async t => {
  const { createHmac } = require('node:crypto');
  const { ENV_CHILD_TOKEN } = require('../src/main/chat-message-bridge');
  const { messageEnvelope } = require('../src/shared/chat-message-envelope');
  const calls = [];
  const bridge = await createChatMessageBridge({ sourceId:'source', targets, requireHostAuthorization:true,
    sendMessage: async input => { calls.push(input); return {ok:true, transfer:{id:'signed-mail'}}; } });
  t.after(() => bridge.close());
  const body = { targetId:'destination', content:'File and selected permission',
    attachments:[{path:'/granted/file.txt', realPath:'/granted/file.txt', access:'read', name:'file.txt', kind:'file'}],
    chatPermissions:[{chatId:'pippo', access:'message'}], replyTo:'incoming' };
  const proof = createHmac('sha256', bridge.env[ENV_CHILD_TOKEN]).update(JSON.stringify([body.targetId, body.content, messageEnvelope(body)])).digest('hex');
  const headers = {'X-YAAM-User-Tag':proof};
  assert.equal((await post(bridge.env, body)).status, 403);
  for (const tampered of [
    {...body, attachments:[{...body.attachments[0], access:'write'}]},
    {...body, chatPermissions:[{chatId:'pippo', access:'read'}]},
    {...body, replyTo:'other'}, {...body, targetId:'someone-else'}, {...body, content:'Other text'},
  ]) assert.equal((await post(bridge.env, tampered, headers)).status, 403);
  assert.equal(calls.length, 0);
  assert.equal((await post(bridge.env, body, headers)).body.ok, true);
  assert.equal((await post(bridge.env, body, headers)).body.ok, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].attachments, body.attachments);
});

test("the actual process pool forwards each run's private callback and MCP helper acknowledgement for all providers", { timeout: 10000 }, async () => {
  const events = [], sent = [];
  const pool = createChatRunPool({ resolvePython: async () => python,
    spawn: (bin, args, options) => {
      assert.deepEqual(args, ["-m", "engine.chat"]);
      return spawn(bin, ["-c", driver], options);
    },
  });
  try {
    const runs = ["openai", "claude", "grok"].map(provider => pool.runChat({ provider, requestId: provider,
      conversationId: provider, prompt: provider + " message 🐬", chatTargets: targets,
    }, chunk => events.push(chunk), { senderId: 17, projectRoot: path.resolve(__dirname, ".."),
      sendMessage: async message => {
        sent.push({ provider, ...message });
        return { ok: true, transfer: { id: provider + "-delivery", targetId: message.targetId } };
      },
    }));
    const results = await Promise.all(runs);
    assert.ok(results.every(result => result.ok), JSON.stringify(results));
    assert.equal(sent.length, 3); assert.equal(events.length, 3);
    for (const result of results) {
      assert.deepEqual(JSON.parse(result.stdout), { sent: true, deliveryId: result.requestId + "-delivery", targetId: "destination", status: "queued" });
      assert.deepEqual(events.find(event => event.requestId === result.requestId), { requestId: result.requestId,
        stream: "chat-message", transfer: { id: result.requestId + "-delivery", targetId: "destination" } });
    }
  } finally { await pool.stopChat(); }
});

test("Stop of a native run waits for its in-flight send commit and revokes the endpoint", { timeout: 10000 }, async () => {
  const accepted = deferred(), commit = deferred();
  let environment, stopped = false;
  const events = [];
  const pool = createChatRunPool({ resolvePython: async () => python,
    spawn: (bin, _args, options) => { environment = options.env; return spawn(bin, ["-c", driver], options); },
  });
  const scope = { senderId: 17, projectRoot: path.resolve(__dirname, ".."),
    sendMessage: async input => { accepted.resolve(); await commit.promise; return { ok: true, transfer: { id: "during-stop", ...input } }; },
  };
  const running = pool.runChat({ provider: "claude", requestId: "stop", conversationId: "source", prompt: "Durable message", chatTargets: targets }, event => events.push(event), scope);
  try {
    await accepted.promise;
    const stopping = pool.stopChat("stop", scope).then(value => { stopped = true; return value; });
    await next(); assert.equal(stopped, false);
    await assert.rejects(post(environment, { targetId: "destination", content: "Late message" }));
    commit.resolve();
    assert.equal((await stopping).ok, true); assert.equal((await running).cancelled, true);
    assert.equal(events.filter(event => event.stream === "chat-message").length, 1);
  } finally { commit.resolve(); await pool.stopChat(); }
});
