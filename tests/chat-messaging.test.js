const { test } = require("node:test");
const assert = require("node:assert/strict");
const { contacts, timeline, context, mergeTransfers, visibleTransfers } = require("../src/renderer/js/chat-messaging");
const { buildPrompt } = require("../src/renderer/js/chat-context");

const source = { id: "a", identifierLabel: "ananas", title: "Pineapple", identifierColor: "#238b69" };
const target = { id: "b", identifierLabel: "delfino", title: "Dolphin", identifierColor: "#2f81bc" };
const hidden = { id: "c", identifierLabel: "cane", title: "Unknown" };
const transfer = { id: "mail", sourceId: "a", targetId: "b", source, target,
  sourceQueueEntryId: "turn-a", createdAt: "2026-09-16T12:00:00Z", content: "Please review this result", status: "pending" };

test("a mailbox refresh cannot restore a retired delivery or its late replies to the edited chat", () => {
  const rows = [
    { id: "later", replyTo: "reply" }, { id: "reply", replyTo: "mail" }, transfer,
    { id: "hidden" }, { id: "keep", sourceId: "b", sourceQueueEntryId: "turn-a" },
  ];
  const rewindState = { chatId: "a", removedEntryIds: ["turn-a"], hiddenTransferIds: ["hidden"] };
  assert.deepEqual(visibleTransfers({ id: "a", rewindState }, rows).map(item => item.id), ["keep"]);
  assert.deepEqual(visibleTransfers({ id: "b", rewindState }, rows), rows);
});

test("display contacts combine live, translated and historical identifiers without granting contacts", () => {
  const { displayContacts } = require("../src/renderer/js/chat-messaging");
  const { targets, matches } = require("../src/renderer/js/chat-mention-matching");
  const saved = [{ id: "peeler", identifierLabel: "pelapatate", color: "#123456" }];
  const history = [{ id: "peeler", identifierLabel: "peeler", identifier: { word: "peeler", suffix: "1" },
    identifierLabels: ["peeler", "pelapatate", "éplucheur"], identifierColor: "#654321" },
    { id: "squirrel", identifierLabel: "scoiattolo2", identifier: { word: "squirrel", suffix: "2" } }];
  const before = structuredClone({ saved, history });
  const display = displayContacts(history, saved);
  const text = "@peeler @pelapatate @éplucheur @squirrel2 @scoiattolo2";
  assert.equal(matches(text, targets(display)).length, 5);
  assert.equal(display[0].color, "#654321");
  assert.equal(matches("@pelapatate", targets(displayContacts([], saved))).length, 1);
  assert.deepEqual(contacts({ id: "other", messages: [] }, history), []);
  assert.deepEqual({ saved, history }, before);
});

test("display aliases never steal another chat's primary identifier or resolve ambiguous translations", () => {
  const { displayContacts } = require("../src/renderer/js/chat-messaging");
  const { targets, matches } = require("../src/renderer/js/chat-mention-matching");
  const items = targets(displayContacts([
    { id: "a", identifierLabel: "first", identifierLabels: ["second", "shared"] },
    { id: "b", identifierLabel: "second", identifierLabels: ["shared"] },
  ]));
  assert.deepEqual(matches("@first @second @shared", items).map(match => match.item.chatId), ["a", "b"]);
});

test("only communicated contacts are available; recipients learn the sender without exposing other history", () => {
  const history = [source, target, hidden];
  assert.deepEqual(contacts({ id: "a", messages: [] }, history), []);
  assert.deepEqual(contacts({ id: "a", messages: [{ chatTargets: [target] }] }, history).map(item => item.id), ["b"]);
  assert.deepEqual(contacts({ id: "b", correspondence: [transfer] }, history).map(item => item.id), ["a"]);
  assert.deepEqual(contacts({ id: "a", correspondence: [transfer] }, history).map(item => item.id), ["b"]);
});

test("known contacts follow UUID through rename, color and language changes, and never reuse a deleted identity", () => {
  const chat = { id: "a", messages: [{ chatTargets: [target] }] };
  const updated = { ...target, identifierLabel: "Dolphin42", identifierColor: "#d34f4f" };
  const known = contacts(chat, [source, updated, hidden]);
  assert.equal(known[0].name, "Dolphin42");
  assert.equal(known[0].color, "#d34f4f");
  assert.deepEqual(contacts(chat, [source, { ...target, id: "new-owner" }]), []);
  assert.deepEqual(contacts(chat, [source, updated], [target, source]).map(item => item.id), ["b"]);
});

test("in-turn sends and receipts precede the answer in chats without completion times", () => {
  const user = { role: "user", queueEntryId: "turn-a" };
  const assistant = { role: "assistant", queueEntryId: "turn-a" };
  const answer = { role: "assistant", queueEntryId: "mail-mail", inReplyToTransferId: "mail" };
  const later = { role: "user", queueEntryId: "later" };
  const sent = timeline({ id: "a", messages: [user, assistant, later], correspondence: [transfer] });
  assert.equal(sent[1].transfer, transfer);
  assert.equal(sent[2], assistant);
  assert.equal(sent[3], later);
  const received = timeline({ id: "b", messages: [later, answer], correspondence: [transfer] });
  assert.equal(received[1].sent, false);
  assert.equal(received[2], answer);
  assert.equal(timeline({ id: "b", messages: [later], correspondence: [transfer] })[1].transfer, transfer);
});

test("interleaved replies stay beside their requests after reopening even without the dispatch queue ID", () => {
  const messages = [1, 2].map(i => ({ role: 'assistant', inReplyToTransferId: 'request' + i }));
  const requests = [1, 2].map(i => ({ ...transfer, id: 'request' + i }));
  const responses = requests.map(mail => ({ ...transfer, id: 'reply-' + mail.id, replyTo: mail.id,
    sourceId: mail.targetId, targetId: mail.sourceId, sourceQueueEntryId: undefined }));
  const items = timeline({ id: 'b', messages, correspondence: [...requests, ...responses.reverse()] });
  assert.deepEqual(items.map(item => item.transfer?.id || 'assistant'),
    ['request1', 'assistant', 'reply-request1', 'request2', 'assistant', 'reply-request2']);
});

test("correspondence enters model context explicitly and excludes the current incoming request", () => {
  const chat = { id: "b", correspondence: [transfer, { ...transfer, id: "current", content: "Fresh request" }] };
  const previous = context(chat, "current");
  assert.equal(previous.length, 1);
  assert.equal(previous[0].chat, "ananas");
  assert.equal(previous[0].chatId, "a");
  assert.equal(previous[0].sourceId, "a");
  assert.equal(previous[0].targetId, "b");
  assert.equal(previous[0].id, "mail");
  const prompt = buildPrompt([], { text: "Current user message" }, undefined, null, previous);
  assert.match(prompt, /other YAAM chat agents/);
  assert.match(prompt, /Please review this result/);
  assert.doesNotMatch(prompt, /Fresh request/);
});

test("ordinary context retains complete correspondence until explicitly compacted", () => {
  const chat = { id: "b", correspondence: Array.from({ length: 100 }, (_, i) => ({ ...transfer, id: String(i), content: "x".repeat(65536) })) };
  const result = context(chat);
  assert.equal(result.reduce((sum, item) => sum + item.content.length, 0), 100 * 65536);
  assert.ok(result.every(item => !item.contentTruncated));
});

test("compaction can read complete correspondence before dividing it into bounded summary steps", () => {
  const chat = { id: "b", correspondence: Array.from({ length: 5 }, (_, i) => ({
    ...transfer, id: String(i), content: `Record ${i}: ` + "x".repeat(65000) + ` Required decision ${i}.`,
  })) };
  const original = structuredClone(chat);
  const result = context(chat, undefined, { unbounded: true });
  assert.deepEqual(result.map(item => item.content), chat.correspondence.map(item => item.content));
  assert.ok(result.every(item => !item.contentTruncated));
  const { buildCompactionPlan } = require("../src/renderer/js/chat-context");
  const plan = buildCompactionPlan([], null, undefined, result);
  assert.ok(plan.total > 5);
  for (let i = 0; i < 5; i++) {
    const reconstructed = plan.chunks.flat().filter(item => item.correspondenceIndex === i).map(item => item.content).join("");
    assert.equal(reconstructed, chat.correspondence[i].content);
  }
  assert.deepEqual(chat, original);
  assert.deepEqual(context(chat), result);
});

test("late mailbox lists never erase new notices or roll a completed claim back to pending", () => {
  const complete = { ...transfer, revision: 3, status: "complete" };
  assert.deepEqual(mergeTransfers([complete], []), [complete]);
  assert.deepEqual(mergeTransfers([complete], [{ ...transfer, revision: 1 }]), [complete]);
  const processing = { ...transfer, revision: 2, status: "processing" };
  assert.deepEqual(mergeTransfers([processing], [complete]), [complete]);
  const recovered = { ...transfer, revision: 4, interrupted: true };
  assert.deepEqual(mergeTransfers([processing], [recovered]), [recovered]);
  const legacy = { ...transfer, status: "complete" };
  assert.deepEqual(mergeTransfers([legacy], [transfer]), [legacy]);
});

test('a sealed reference survives JSON reload, name reuse and even reappearance of the original UUID', () => {
  const { messageContacts, rememberMentions } = require('../src/renderer/js/chat-messaging');
  const { targets, matches } = require('../src/renderer/js/chat-mention-matching');
  const old = { id: 'old-lock', identifierLabel: 'lock', identifierLabels: ['lock', 'serratura'] };
  let message = { role: 'user', chatTargets: [old] };
  const resolve = history => matches('@lock @serratura', targets(messageContacts(history, message))).map(match => match.item);
  rememberMentions(message, resolve([old]), true);
  assert.equal(message.chatMentionRefs[0].deleted, undefined);
  rememberMentions(message, resolve([]), false);
  assert.equal(message.chatMentionRefs[0].deleted, undefined, 'a loading/failed catalog is inconclusive');
  rememberMentions(message, resolve([]), true);
  message = JSON.parse(JSON.stringify(message));
  assert.equal(message.chatMentionRefs[0].deleted, true);
  for (const replacement of [{ ...old, id: 'new-lock' }, old]) {
    const items = resolve([replacement]);
    assert.equal(items.length, 2);
    assert.ok(items.every(item => item.id === 'old-lock' && item.deleted && !item.available));
    const fresh = { chatTargets: [replacement] };
    const live = matches('@lock', targets(messageContacts([replacement], fresh, message.chatMentionRefs)))[0].item;
    assert.equal(live.id, replacement.id);
    assert.equal(live.available, true);
  }
});

test('assistant display snapshots never grant chat permissions and retain the historical owner', () => {
  const { messageContacts, rememberMentions } = require('../src/renderer/js/chat-messaging');
  const old = { id: 'old-penguin', identifierLabel: 'penguin' };
  const replacement = { ...old, id: 'new-penguin' };
  const message = { role: 'assistant', content: '@penguin' };
  const items = messageContacts([replacement], message, [old]);
  assert.deepEqual(items.map(item => item.id), [old.id]);
  rememberMentions(message, items, true);
  assert.equal(message.chatMentionRefs[0].deleted, true);
  assert.equal(message.chatTargets, undefined);
  assert.deepEqual(contacts({ id: 'source', messages: [message] }, [replacement]), []);
});

test('legacy deleted labels recover their language and canonical identity without rebinding reused names', () => {
  const { messageContacts, rememberMentions } = require('../src/renderer/js/chat-messaging');
  const { matches, targets } = require('../src/renderer/js/chat-mention-matching');
  const lists = { en: ['lock', 'penguin'], it: ['serratura', 'pinguino'] };
  const message = { chatTargets: [{ id: 'old-lock', identifierLabel: 'serratura' }, { id: 'old-penguin', identifierLabel: 'pinguino2' }],
    chatMentionRefs: [{ id: 'old-lock', identifierLabel: 'serratura', aliases: ['serratura'] }] };
  const history = [{ id: 'replacement', identifierLabel: 'lock', identifier: { word: 'lock', suffix: '1' }, identifierLabels: ['lock', 'serratura'] }];
  for (const language of ['en', 'it', 'en']) {
    const display = messageContacts(history, message, [], { language, chatIdentifierLists: lists });
    const used = matches('@serratura @pinguino2', targets(display)).map(match => match.item);
    assert.deepEqual(used.map(item => item.id), ['old-lock', 'old-penguin']);
    assert.deepEqual(used.map(item => item.name), language === 'en' ? ['lock','penguin2'] : ['serratura','pinguino2']);
    rememberMentions(message, used, true);
    assert.ok(message.chatMentionRefs.every(item => item.deleted && item.identifier));
  }
  assert.equal(message.chatTargets[0].identifierLabel, 'serratura');
});
test('explicit custom names and ambiguous legacy translations stay literal', () => {
  const { displayContacts } = require('../src/renderer/js/chat-messaging');
  const i18n = { language: 'en', chatIdentifierLists: { en: ['lock','penguin'], it: ['serratura','pinguino'], other: ['pinguino','serratura'] } };
  const saved = [{ id: 'custom', identifierLabel: 'serratura', identifier: { custom: 'serratura' } },
    { id: 'ambiguous', identifierLabel: 'pinguino' }];
  assert.deepEqual(displayContacts([], saved, i18n).map(item => item.name), ['serratura','pinguino']);
});
test('existence inventory protects unreadable references while sealing proven missing UUIDs', () => {
  const { displayContacts, rememberMentions } = require('../src/renderer/js/chat-messaging');
  const message = { chatTargets: [{ id:'unreadable', identifierLabel:'Uncertain' }, { id:'gone', identifierLabel:'Gone' }] };
  rememberMentions(message, displayContacts([], message.chatTargets), true, item => item.id === 'unreadable');
  assert.equal(message.chatMentionRefs[0].deleted, undefined);
  assert.equal(message.chatMentionRefs[1].deleted, true);
});
