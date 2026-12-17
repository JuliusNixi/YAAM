const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createChatMailbox, LEDGER_FILENAME, MAX_CONTENT_LENGTH } = require("../src/main/chat-mailbox");
const service = require("../src/main/engine-service");
const { createChatStorage } = require("../src/main/chat-storage");

const timestamp = "2026-09-16T10:00:00.000Z";
const box = options => createChatMailbox({ now: () => timestamp, ...options });
const input = extra => ({ sourceId: "chat-source", targetId: "chat-target", sourceRequestId: "source-turn-1",
  sourceQueueEntryId: "prompt-1", content: "Can you check these results?", ...extra });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const chat = (id, extra = {}) => ({ id, title: `Chat ${id}`, createdAt: timestamp, updatedAt: timestamp,
  messages: [{ role: "user", content: `Prompt ${id}` }], ...extra });

test('D/E: settlement atomically returns the final answer exactly once and replies do not trigger more replies', async t => {
  const f = await fixture(t), mailbox = box();
  const request = (await mailbox.send(f.folder, input())).transfer;
  await mailbox.claim(f.folder, { id: request.id, targetId: 'chat-target', requestId: 'recipient-run' });
  const settled = await mailbox.settle(f.folder, { id: request.id, targetId: 'chat-target', requestId: 'recipient-run',
    status: 'complete', replyContent: 'Risposta finale 🐬' });
  assert.equal(settled.reply.content, 'Risposta finale 🐬');
  assert.equal(settled.reply.sourceId, 'chat-target');
  assert.equal(settled.reply.targetId, 'chat-source');
  assert.equal(settled.reply.replyTo, request.id);
  assert.equal(settled.reply.requiresReply, false);
  assert.equal(settled.transfer.replyId, settled.reply.id);
  const recovered = box();
  assert.equal((await recovered.settle(f.folder, { id: request.id, requestId: 'recipient-run', status: 'complete' })).settled, false);
  await recovered.claim(f.folder, { id: settled.reply.id, requestId: 'sender-run' });
  await recovered.settle(f.folder, { id: settled.reply.id, requestId: 'sender-run', status: 'complete', replyContent: 'Acknowledgement' });
  assert.equal((await recovered.list(f.folder)).transfers.length, 2);
});

test('A/D/E: explicit responses preserve selected grants and suppress the automatic fallback', async t => {
  const f = await fixture(t), mailbox = box();
  const request = (await mailbox.send(f.folder, input())).transfer;
  await mailbox.claim(f.folder, { id: request.id, requestId: 'recipient-run' });
  const response = { sourceId: 'chat-target', targetId: 'chat-source', sourceRequestId: 'recipient-run', replyTo: request.id,
    content: 'Risposta con allegato', attachments: [{path:'/authorized/report.txt', realPath:'/authorized/report.txt', name:'report.txt', access:'read', kind:'file'}],
    chatPermissions: [{chatId:'colleague', access:'message'}] };
  const sent = await mailbox.send(f.folder, response);
  assert.equal(sent.ok, true);
  assert.equal((await mailbox.send(f.folder, { ...response, attachments: [{...response.attachments[0], access:'write'}] })).ok, false);
  assert.equal((await mailbox.send(f.folder, { ...response, replyTo:'missing', sourceRequestId:'forged' })).ok, false);
  const settled = await mailbox.settle(f.folder, { id: request.id, requestId:'recipient-run', status:'complete', replyContent:'Do not duplicate' });
  assert.equal(settled.reply.id, sent.transfer.id);
  assert.equal((await mailbox.send(f.folder, input({ sourceRequestId: 'reply-loop', replyTo: sent.transfer.id }))).ok, false);
  assert.deepEqual(settled.reply.attachments, response.attachments);
  assert.equal((await mailbox.list(f.folder)).transfers.length, 2);
});

test('D: cancellation also records a response and invalid response sizes do not partially settle', async t => {
  const f = await fixture(t), mailbox = box();
  const request = (await mailbox.send(f.folder, input())).transfer;
  const payload = { id:request.id, targetId:'chat-target', status:'cancelled' };
  assert.equal((await mailbox.settle(f.folder, {...payload, replyContent:'🐬'.repeat(20000)})).ok, false);
  assert.equal((await mailbox.list(f.folder)).transfers[0].status, 'pending');
  const settled = await mailbox.settle(f.folder, payload);
  assert.equal(settled.reply.requiresReply, false);
  assert.match(settled.reply.content, /stopped/);
});
const draft = () => ({ version: 1, draft: { text: "Still typing", quotes: [], attachments: [], kb: [],
  provider: "grok", model: "example", effort: "high", permissionMode: "ask" }, queue: { paused: true, pending: [] } });

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-chat-mailbox-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = path.join(root, "YAAM-data", "chats");
  await fs.mkdir(folder, {recursive: true});
  const ledgerPath = path.join(root, "YAAM-data", ".chat-metadata", LEDGER_FILENAME);
  const filename = id => path.join(folder, id, `${id}.json`);
  const writeChat = async (id, data) => {
    const file = filename(id);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify(data, null, 2));
  };
  const source = chat("chat-source", { identifier: { custom: "Research42" }, identifierColor: "#AABBCC", identifierLabel: "Research42" });
  const target = chat("chat-target", { identifier: { word: "dolphin", suffix: "2" }, identifierColor: "#112233", identifierLabel: "delfino2" });
  await writeChat("chat-source", source);
  await writeChat("chat-target", target);
  return { root, folder, filename, source, target, writeChat, ledgerPath,
    readChat: async id => JSON.parse(await fs.readFile(filename(id), "utf8")),
    readLedger: async () => JSON.parse(await fs.readFile(ledgerPath, "utf8")) };
}

test("one atomic transfer persists sent and received views with stable chat and identifier snapshots", async t => {
  const f = await fixture(t), mailbox = box();
  const result = await mailbox.send(f.folder, input({ source: { title: "Spoofed source" }, target: { identifierLabel: "Spoofed target" } }));
  assert.equal(result.ok, true);
  assert.equal(result.duplicate, false);
  const transfer = result.transfer;
  assert.equal(transfer.status, "pending");
  assert.equal(transfer.createdAt, timestamp);
  assert.equal(transfer.sourceQueueEntryId, "prompt-1");
  assert.deepEqual(transfer.source, { id: "chat-source", title: "Chat chat-source", identifier: { custom: "Research42" },
    identifierColor: "#aabbcc", identifierLabel: "Research42" });
  assert.deepEqual(transfer.target, { id: "chat-target", title: "Chat chat-target", identifier: { word: "dolphin", suffix: "2" },
    identifierColor: "#112233", identifierLabel: "delfino2" });
  assert.deepEqual(await mailbox.list(f.folder, "chat-source"), { ok: true, transfers: [transfer] });
  assert.deepEqual(await mailbox.list(f.folder, "chat-target"), { ok: true, transfers: [transfer] });
  assert.deepEqual(await mailbox.list(f.folder, "another-chat"), { ok: true, transfers: [] });
  assert.deepEqual(await f.readLedger(), { version: 1, transfers: [transfer] });
  assert.deepEqual(await f.readChat("chat-source"), { ...f.source, correspondence: [transfer] });
  assert.deepEqual(await f.readChat("chat-target"), { ...f.target, correspondence: [transfer] });
  transfer.source.title = "Changed response object";
  assert.equal((await mailbox.list(f.folder)).transfers[0].source.title, "Chat chat-source");
});

test("an empty mailbox is read-only and callback metadata falls back to canonical identifier labels", async t => {
  const f = await fixture(t);
  assert.deepEqual(await box().list(f.folder), { ok: true, transfers: [] });
  assert.deepEqual(await box().recover(f.folder), { ok: true, recovered: 0 });
  await assert.rejects(fs.stat(f.ledgerPath), { code: "ENOENT" });
  const calls = [];
  const mailbox = box({ getChat: async (folder, id) => {
    calls.push([folder, id]);
    return { id, title: id, identifier: id === "chat-source" ? { custom: "Source9" } : { word: "dolphin", suffix: "1" } };
  } });
  const result = await mailbox.send(f.folder, input());
  assert.equal(result.transfer.source.identifierLabel, "Source9");
  assert.equal(result.transfer.target.identifierLabel, "dolphin");
  assert.deepEqual(calls.sort((a, b) => a[1].localeCompare(b[1])), [[f.folder, "chat-source"], [f.folder, "chat-target"]]);
});

test("invalid and unavailable destinations never create a ledger or partially deliver a message", async t => {
  const f = await fixture(t), mailbox = box();
  const invalid = [null, [], {}, input({ sourceId: "../source" }), input({ targetId: "../target" }),
    input({ targetId: "chat-source" }), input({ sourceId: "a".repeat(81) }), input({ sourceRequestId: "" }),
    input({ sourceRequestId: "has spaces" }), input({ sourceQueueEntryId: "bad/id" }),
    ...[undefined, null, 42, "", " \n ", "x".repeat(MAX_CONTENT_LENGTH + 1)].map(content => input({ content }))];
  for (const payload of invalid) assert.deepEqual(await mailbox.send(f.folder, payload), { ok: false, errorKey: "Invalid chat message." });
  assert.equal((await mailbox.send(f.folder, input({ targetId: "missing" }))).ok, false);
  assert.equal((await mailbox.send(f.folder, input({ sourceId: "missing" }))).ok, false);
  assert.equal((await box({ getChat: async () => ({ id: "wrong" }) }).send(f.folder, input())).ok, false);
  await assert.rejects(fs.stat(f.ledgerPath), { code: "ENOENT" });
  assert.equal((await mailbox.send(f.folder, input({ content: "x".repeat(MAX_CONTENT_LENGTH) }))).ok, true);
});

test("concurrent send retries across instances commit once per source request and target", { timeout: 5000 }, async t => {
  const f = await fixture(t), first = box(), second = box();
  const results = await Promise.all(Array.from({ length: 30 }, (_, index) => (index % 2 ? first : second)
    .send(f.folder, input({ content: "Identical retry" }))));
  assert.ok(results.every(result => result.ok));
  assert.equal(results.filter(result => !result.duplicate).length, 1);
  assert.equal(new Set(results.map(result => result.transfer.id)).size, 1);
  assert.equal(new Set(results.map(result => result.transfer.content)).size, 1);
  assert.equal((await first.list(f.folder)).transfers.length, 1);
  await f.writeChat("other", chat("other"));
  const otherTarget = await first.send(f.folder, input({ targetId: "other" }));
  const otherTurn = await first.send(f.folder, input({ sourceRequestId: "source-turn-2" }));
  const otherSource = await first.send(f.folder, input({ sourceId: "other" }));
  assert.ok([otherTarget, otherTurn, otherSource].every(result => result.ok && !result.duplicate));
  assert.equal((await first.list(f.folder)).transfers.length, 4);
});

test("retry after a lost commit acknowledgement returns the original transfer without redelivery", async t => {
  const f = await fixture(t);
  let lostReply = true;
  const mailbox = box({ request: async (...args) => {
    const result = await service.call(...args);
    if (lostReply) { lostReply = false; throw Error("Process exited after commit before replying"); }
    return result;
  } });
  assert.equal((await mailbox.send(f.folder, input())).ok, false);
  const persisted = (await f.readLedger()).transfers[0];
  assert.equal((await box().send(f.folder, input({ content: "A second body must not replace the delivered body" }))).ok, false);
  const retry = await box().send(f.folder, input());
  assert.equal(retry.duplicate, true);
  assert.deepEqual(retry.transfer, persisted);
  assert.equal((await f.readLedger()).transfers.length, 1);
});

test("claim is durable and unique; settlement checks the target and exact request identity", async t => {
  const f = await fixture(t), mailbox = box();
  const { transfer } = await mailbox.send(f.folder, input());
  assert.equal((await mailbox.claim(f.folder, { id: transfer.id, targetId: "chat-source", requestId: "run-1" })).ok, false);
  assert.equal((await mailbox.settle(f.folder, { id: transfer.id, status: "complete" })).ok, false);
  const results = await Promise.all(Array.from({ length: 12 }, (_, index) => mailbox.claim(f.folder,
    { id: transfer.id, targetId: "chat-target", requestId: `run-${index}` })));
  assert.equal(results.filter(result => result.claimed).length, 1);
  const winner = results.find(result => result.claimed).transfer;
  assert.equal((await f.readLedger()).transfers[0].requestId, winner.requestId);
  assert.equal((await mailbox.list(f.folder)).transfers[0].status, "processing", "listing never resets a live claim");
  for (const changes of [{ requestId: "wrong-run" }, { targetId: "chat-source" }, { requestId: undefined }]) {
    assert.equal((await mailbox.settle(f.folder, { id: transfer.id, status: "complete", targetId: "chat-target", requestId: winner.requestId, ...changes })).ok, false);
  }
  const completed = await mailbox.settle(f.folder, { id: transfer.id, status: "complete", targetId: "chat-target", requestId: winner.requestId });
  assert.equal(completed.settled, true);
  assert.equal(completed.transfer.status, "complete");
  const duplicate = await mailbox.settle(f.folder, { id: transfer.id, status: "complete", requestId: winner.requestId });
  assert.equal(duplicate.settled, false);
  assert.equal((await mailbox.claim(f.folder, { id: transfer.id, requestId: "new-run" })).claimed, false);
  assert.equal((await mailbox.settle(f.folder, { id: transfer.id, status: "cancelled", requestId: winner.requestId })).ok, false);
});

test("pending messages can be deleted without a claim and processing cancellation requires its matching run", async t => {
  const f = await fixture(t), mailbox = box();
  const first = (await mailbox.send(f.folder, input())).transfer;
  const second = (await mailbox.send(f.folder, input({ sourceRequestId: "another-turn" }))).transfer;
  assert.equal((await mailbox.settle(f.folder, { id: first.id, status: "cancelled", targetId: "chat-target" })).settled, true);
  assert.equal((await mailbox.settle(f.folder, { id: first.id, status: "cancelled" })).settled, false);
  assert.equal((await mailbox.claim(f.folder, { id: first.id, requestId: "new-run" })).claimed, false);
  await mailbox.claim(f.folder, { id: second.id, requestId: "running" });
  assert.equal((await mailbox.settle(f.folder, { id: second.id, status: "cancelled" })).ok, false);
  assert.equal((await mailbox.settle(f.folder, { id: second.id, status: "cancelled", requestId: "running" })).ok, true);
});

test("restart recovery preserves mail, clears only abandoned claims and rejects stale completions", async t => {
  const f = await fixture(t), mailbox = box();
  const pending = (await mailbox.send(f.folder, input())).transfer;
  const active = (await mailbox.send(f.folder, input({ sourceRequestId: "active-turn" }))).transfer;
  const complete = (await mailbox.send(f.folder, input({ sourceRequestId: "complete-turn" }))).transfer;
  await mailbox.claim(f.folder, { id: active.id, requestId: "old-process" });
  await mailbox.claim(f.folder, { id: complete.id, requestId: "finished-process" });
  await mailbox.settle(f.folder, { id: complete.id, requestId: "finished-process", status: "complete" });
  const restarted = box();
  assert.deepEqual(await restarted.recover(f.folder), { ok: true, recovered: 1 });
  const recovered = (await restarted.list(f.folder)).transfers;
  assert.deepEqual(recovered.find(item => item.id === pending.id), pending);
  assert.deepEqual(recovered.find(item => item.id === active.id), { ...active, interrupted: true, revision: 3 });
  assert.equal(recovered.find(item => item.id === complete.id).status, "complete");
  assert.equal((await restarted.settle(f.folder, { id: active.id, requestId: "old-process", status: "complete" })).ok, false);
  assert.deepEqual(await restarted.recover(f.folder), { ok: true, recovered: 0 });
  const resumed = await restarted.claim(f.folder, { id: active.id, requestId: "explicit-resume" });
  assert.equal(resumed.claimed, true);
  assert.equal((await restarted.settle(f.folder, { id: active.id, requestId: "old-process", status: "cancelled" })).ok, false);
  assert.equal((await restarted.settle(f.folder, { id: active.id, requestId: "explicit-resume", status: "complete" })).ok, true);
});

test("identifier changes, deletion and human-label reuse never retarget a committed transfer", async t => {
  const f = await fixture(t), mailbox = box();
  const { transfer } = await mailbox.send(f.folder, input());
  await f.writeChat("chat-target", { ...f.target, identifier: { custom: "NewName" }, identifierLabel: "NewName", title: "Renamed" });
  assert.deepEqual((await mailbox.list(f.folder, "chat-target")).transfers[0], transfer);
  await fs.unlink(f.filename("chat-target"));
  await f.writeChat("replacement", { ...f.target, id: "replacement" });
  assert.equal((await mailbox.claim(f.folder, { id: transfer.id, requestId: "must-not-retarget" })).ok, false);
  assert.equal((await mailbox.send(f.folder, input({ sourceRequestId: "new-turn" }))).ok, false);
  assert.deepEqual((await mailbox.send(f.folder, input())).transfer, transfer, "the original send remains idempotently acknowledged");
  assert.deepEqual((await mailbox.list(f.folder, "replacement")).transfers, []);
  assert.equal((await mailbox.settle(f.folder, { id: transfer.id, targetId: "chat-target", status: "cancelled" })).ok, true);
});

test("renderer transcript and composer snapshots cannot erase inter-chat mail", async t => {
  const f = await fixture(t), mailbox = box();
  const storage = createChatStorage({ getIdentifierWords: () => ["dolphin", "pineapple"],
    getIdentifierLists: () => ({ en: ["dolphin", "pineapple"], it: ["delfino", "ananas"] }), randomInt: () => 0 });
  const results = await Promise.all([
    mailbox.send(f.folder, input()), storage.save(f.folder, f.source),
    storage.saveComposerState(f.folder, "chat-target", draft()), storage.save(f.folder, f.target),
  ]);
  assert.ok(results.every(result => result.ok), JSON.stringify(results));
  const transfer = results[0].transfer;
  await storage.save(f.folder, { ...f.source, messages: [], correspondence: [] });
  await storage.save(f.folder, { ...f.target, messages: [] });
  await storage.saveComposerState(f.folder, "chat-target", { ...draft(), queue: { paused: true, pending: [] } });
  assert.deepEqual((await mailbox.list(f.folder, "chat-source")).transfers, [transfer]);
  assert.deepEqual((await mailbox.list(f.folder, "chat-target")).transfers, [transfer]);
  assert.deepEqual((await mailbox.list(f.folder)).transfers, [transfer]);
  for (const id of ["chat-source", "chat-target"]) {
    assert.deepEqual(JSON.parse(await fs.readFile(f.filename(id), "utf8")).correspondence, [transfer]);
  }
});

test("failed writes preserve the old ledger, clean temporary files and permit retry", async t => {
  const f = await fixture(t);
  const first = (await box().send(f.folder, input())).transfer;
  let fail = true;
  const mailbox = box({ request: async (...args) => {
    if (fail) throw Error("Engine could not commit");
    return service.call(...args);
  } });
  const before = await fs.readFile(f.ledgerPath);
  assert.equal((await mailbox.send(f.folder, input({ sourceRequestId: "new-turn" }))).ok, false);
  assert.equal((await mailbox.claim(f.folder, { id: first.id, requestId: "run" })).ok, false);
  assert.equal((await mailbox.settle(f.folder, { id: first.id, status: "cancelled" })).ok, false);
  assert.deepEqual(await fs.readFile(f.ledgerPath), before);
  assert.deepEqual((await fs.readdir(f.folder)).sort(), ["chat-source", "chat-target"]);
  fail = false;
  assert.equal((await mailbox.claim(f.folder, { id: first.id, requestId: "run" })).claimed, true);
  const processing = await fs.readFile(f.ledgerPath);
  fail = true;
  assert.equal((await mailbox.recover(f.folder)).ok, false);
  assert.deepEqual(await fs.readFile(f.ledgerPath), processing);
  fail = false;
  assert.deepEqual(await mailbox.recover(f.folder), { ok: true, recovered: 1 });
  await mailbox.drain();
});

test("malformed ledgers are reported without truncating any stored mail", async t => {
  const f = await fixture(t);
  const transfer = (await box().send(f.folder, input())).transfer;
  const invalid = ["{broken", "[]", JSON.stringify({ version: 2, transfers: [] }),
    ...[{}, { ...transfer, status: "unknown" }, { ...transfer, sourceId: "../escape" },
      { ...transfer, status: "processing" }, { ...transfer, target: { id: "wrong" } }].map(value => JSON.stringify({ version: 1, transfers: [value] })),
    JSON.stringify({ version: 1, transfers: [transfer, transfer] }),
    JSON.stringify({ version: 1, transfers: [transfer, { ...transfer, id: "different-id" }] })];
  for (const raw of invalid) {
    await fs.writeFile(f.ledgerPath, raw);
    const mailbox = box();
    for (const result of [await mailbox.list(f.folder), await mailbox.send(f.folder, input()),
      await mailbox.claim(f.folder, { id: transfer.id, requestId: "run" }), await mailbox.recover(f.folder)]) assert.equal(result.ok, false);
    assert.equal(await fs.readFile(f.ledgerPath, "utf8"), raw);
  }
});

test("captured folders and payloads stay independent and drain includes queued writes", { timeout: 5000 }, async t => {
  const f = await fixture(t), entered = deferred(), release = deferred();
  t.after(() => release.resolve());
  const other = path.join(f.root, "other-chats");
  await fs.mkdir(other);
  for (const [id, value] of [["chat-source", f.source], ["chat-target", f.target]]) {
    await fs.mkdir(path.join(other, id), { recursive: true });
    await fs.writeFile(path.join(other, id, `${id}.json`), JSON.stringify(value));
  }
  let first = true;
  const mailbox = box({ request: async (method, params) => {
    if (first && params.directory === f.folder) { first = false; entered.resolve(); await release.promise; }
    return service.call(method, params);
  } });
  const sending = mailbox.send(f.folder, input());
  await entered.promise;
  const nextInput = input({ sourceRequestId: "second-turn" });
  const next = mailbox.send(f.folder, nextInput);
  nextInput.targetId = "different-target";
  nextInput.content = "Modified after enqueue";
  let drained = false;
  const draining = mailbox.drain().then(() => { drained = true; });
  assert.equal((await mailbox.send(other, input())).ok, true, "an unrelated project must not wait for the blocked commit");
  assert.equal(drained, false);
  release.resolve();
  assert.equal((await sending).ok, true);
  assert.equal((await next).transfer.targetId, "chat-target");
  await draining;
  const transfers = (await mailbox.list(f.folder)).transfers;
  assert.equal(transfers.length, 2);
  assert.equal(transfers[1].content, input().content);
  assert.equal((await mailbox.list(other)).transfers.length, 1);
});

test("future ledger metadata survives state transitions", async t => {
  const f = await fixture(t), mailbox = box();
  const { transfer } = await mailbox.send(f.folder, input());
  const ledger = await f.readLedger();
  ledger.extra = { keep: true };
  ledger.transfers[0].extra = { future: [1, 2, 3] };
  await fs.writeFile(f.ledgerPath, JSON.stringify(ledger));
  await mailbox.claim(f.folder, { id: transfer.id, requestId: "run" });
  await mailbox.settle(f.folder, { id: transfer.id, requestId: "run", status: "complete" });
  const actual = await f.readLedger();
  assert.deepEqual(actual.extra, ledger.extra);
  assert.deepEqual(actual.transfers[0].extra, ledger.transfers[0].extra);
});

test("transfer revisions increase on real transitions, including recovery, and accept legacy records", async t => {
  const f = await fixture(t), mailbox = box();
  const sent = (await mailbox.send(f.folder, input())).transfer;
  assert.equal(sent.revision, 1);
  assert.equal((await mailbox.send(f.folder, input())).transfer.revision, 1);
  const claimed = await mailbox.claim(f.folder, { id: sent.id, requestId: "first-run" });
  assert.equal(claimed.transfer.revision, 2);
  assert.equal((await mailbox.claim(f.folder, { id: sent.id, requestId: "duplicate-run" })).transfer.revision, 2);
  await mailbox.recover(f.folder);
  assert.equal((await mailbox.list(f.folder)).transfers[0].revision, 3);
  const resumed = await mailbox.claim(f.folder, { id: sent.id, requestId: "resumed-run" });
  assert.equal(resumed.transfer.revision, 4);
  const completed = await mailbox.settle(f.folder, { id: sent.id, requestId: "resumed-run", status: "complete" });
  assert.equal(completed.transfer.revision, 5);
  assert.equal((await mailbox.settle(f.folder, { id: sent.id, requestId: "resumed-run", status: "complete" })).transfer.revision, 5);
  await mailbox.recover(f.folder);
  assert.equal((await mailbox.list(f.folder)).transfers[0].revision, 5);

  const legacy = (await mailbox.send(f.folder, input({ sourceRequestId: "legacy-turn" }))).transfer;
  const ledger = await f.readLedger();
  delete ledger.transfers.find(item => item.id === legacy.id).revision;
  await fs.writeFile(f.ledgerPath, JSON.stringify(ledger));
  assert.equal((await mailbox.list(f.folder)).ok, true);
  assert.equal((await mailbox.claim(f.folder, { id: legacy.id, requestId: "legacy-run" })).transfer.revision, 1);
});

test("malformed or exhausted revisions fail without overwriting the ledger", async t => {
  const f = await fixture(t), mailbox = box();
  const sent = (await mailbox.send(f.folder, input())).transfer;
  for (const revision of [0, -1, 1.5, "2", null, Number.MAX_SAFE_INTEGER + 1]) {
    const raw = JSON.stringify({ version: 1, transfers: [{ ...sent, revision }] });
    await fs.writeFile(f.ledgerPath, raw);
    assert.equal((await mailbox.list(f.folder)).ok, false);
    assert.equal((await mailbox.claim(f.folder, { id: sent.id, requestId: "invalid-run" })).ok, false);
    assert.equal(await fs.readFile(f.ledgerPath, "utf8"), raw);
  }
  const exhausted = JSON.stringify({ version: 1, transfers: [{ ...sent, revision: Number.MAX_SAFE_INTEGER }] });
  await fs.writeFile(f.ledgerPath, exhausted);
  assert.equal((await mailbox.list(f.folder)).ok, true);
  assert.equal((await mailbox.claim(f.folder, { id: sent.id, requestId: "overflow-run" })).ok, false);
  assert.equal(await fs.readFile(f.ledgerPath, "utf8"), exhausted);
});

test("recovery after one window stops leaves another window's processing mail untouched", async t => {
  const f = await fixture(t), mailbox = box();
  const first = (await mailbox.send(f.folder, input())).transfer;
  const second = (await mailbox.send(f.folder, input({ sourceRequestId: "other-owner-turn" }))).transfer;
  const legacy = (await mailbox.send(f.folder, input({ sourceRequestId: "legacy-owner-turn" }))).transfer;
  await mailbox.claim(f.folder, { id: first.id, requestId: "first-run", ownerId: 0 });
  const other = (await mailbox.claim(f.folder, { id: second.id, requestId: "second-run", ownerId: 12 })).transfer;
  const unowned = (await mailbox.claim(f.folder, { id: legacy.id, requestId: "legacy-run" })).transfer;
  assert.deepEqual(await mailbox.recover(f.folder, { ownerId: 0 }), { ok: true, recovered: 1 });
  const transfers = (await mailbox.list(f.folder)).transfers;
  const recovered = transfers.find(item => item.id === first.id);
  assert.deepEqual(recovered, { ...first, interrupted: true, revision: 3 });
  assert.equal(recovered.ownerId, undefined);
  assert.equal(recovered.requestId, undefined);
  assert.deepEqual(transfers.find(item => item.id === second.id), other);
  assert.deepEqual(transfers.find(item => item.id === legacy.id), unowned);
  assert.deepEqual(await mailbox.recover(f.folder, { ownerId: 0 }), { ok: true, recovered: 0 });
  assert.deepEqual(await mailbox.recover(f.folder), { ok: true, recovered: 2 }, "startup still recovers every abandoned owner");
  const afterStartup = (await mailbox.list(f.folder)).transfers;
  assert.ok(afterStartup.every(item => item.status === "pending" && item.ownerId === undefined && item.requestId === undefined));
  assert.ok(afterStartup.every(item => item.revision === 3));
});

test("claim and recovery reject malformed owner IDs without modifying mail", async t => {
  const f = await fixture(t), mailbox = box();
  const { transfer } = await mailbox.send(f.folder, input());
  const before = await fs.readFile(f.ledgerPath);
  for (const ownerId of [-1, 0.5, "12", null, {}, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal((await mailbox.claim(f.folder, { id: transfer.id, requestId: "run", ownerId })).ok, false);
    assert.equal((await mailbox.recover(f.folder, { ownerId })).ok, false);
    assert.deepEqual(await fs.readFile(f.ledgerPath), before);
    const malformed = { version: 1, transfers: [{ ...transfer, ownerId }] };
    await fs.writeFile(f.ledgerPath, JSON.stringify(malformed));
    assert.equal((await mailbox.list(f.folder)).ok, false);
    await fs.writeFile(f.ledgerPath, before);
  }
});
