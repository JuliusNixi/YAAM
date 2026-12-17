const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const timeline = require('../src/renderer/js/chat-timeline');
const { renderContentSync, stopContentRenderer } = require('../src/main/content-renderer');
after(stopContentRenderer);
const parse = (source, options) => {
  const result = renderContentSync({ op: 'transcript', source, options });
  assert.equal(result.ok, true);
  return result.value;
};
const thinking = '\n<<<YAAM_THINK>>>\nReasoning\n<<<END_YAAM_THINK>>>\n';
const tool = '\n<<<YAAM_TOOL:Read>>>\nDetails\n<<<END_YAAM_TOOL>>>\n';
const message = content => ({ role: 'assistant', content, status: 'running', model: 'model-a', effort: 'high' });

test('a forced message waits for a protocol boundary without cutting a sentence or changing the transcript', () => {
  const reply = message('A sentence');
  const user = { role: 'user', content: 'Steering', queueEntryId: 'steer' };
  const event = timeline.add(reply, { kind: 'user', id: 'steer' }, parse);
  const project = () => timeline.project([user, reply], () => user, parse);
  assert.deepEqual(project().map(item => item.content), ['A sentence', 'Steering']);
  reply.content += ' continues.';
  assert.equal(timeline.settle(reply, parse), false);
  assert.equal(event.offset, undefined);
  reply.content += thinking + 'Next answer';
  assert.equal(timeline.settle(reply, parse), true);
  const items = project();
  assert.deepEqual(items.map(item => item.role), ['assistant', 'user', 'assistant']);
  assert.equal(items[0].content, 'A sentence continues.\n');
  assert.match(items[2].content, /Next answer/);
  assert.equal(items[2].model, 'model-a');
  assert.equal(timeline.source(items[2]), reply);
  assert.equal(items.filter(item => item.role === 'assistant').map(item => item.content).join(''), reply.content);
});

test('canonical boundaries ignore fenced, inline, escaped and incomplete marker text, including UTF-16 and CRLF', () => {
  for (const literal of [
    '```txt\n<<<YAAM_THINK>>>\nquoted\n```',
    '~~~txt\n<<<YAAM_THINK>>>\nquoted\n~~~',
    '`<<<YAAM_THINK>>>`', '\\<<<YAAM_THINK>>>',
  ]) {
    const reply = message('🙂 Start\r\n');
    const event = timeline.add(reply, { kind: 'user', id: 'input' }, parse);
    reply.content += literal;
    timeline.settle(reply, parse);
    assert.equal(event.offset, undefined, literal);
    reply.content += thinking;
    timeline.settle(reply, parse);
    assert.equal(event.offset, reply.content.indexOf('\n<<<YAAM_THINK>>>\nReasoning') + 1);
  }
  const reply = message('Before');
  timeline.add(reply, { kind: 'user', id: 'input' }, parse);
  reply.content += '\n<<<YAAM_TH';
  assert.equal(timeline.settle(reply, parse), false);
  reply.content += 'INK>>>\nThinking';
  assert.equal(timeline.settle(reply, parse), true);
});

test('events during a tool wait for its end and updates reuse a compaction position', () => {
  const reply = message('Before' + tool.slice(0, -22));
  const event = timeline.add(reply, { kind: 'provider_compaction', id: 'compact' }, parse);
  assert.equal(event.offset, undefined);
  reply.content = 'Before' + tool;
  timeline.settle(reply, parse);
  assert.equal(event.offset, reply.content.length);
  reply.content += 'After';
  assert.equal(timeline.add(reply, { kind: 'provider_compaction', id: 'compact' }, parse), event);
  assert.equal(reply.timeline.length, 1);
});

test('successive cuts keep global quote, tool and block-time indexes and ordered events after JSON reload', () => {
  const reply = message('First' + tool);
  timeline.add(reply, { kind: 'error', id: 'one' }, parse);
  reply.content += 'Second' + thinking + tool;
  timeline.add(reply, { kind: 'error', id: 'two' }, parse);
  reply.content += 'Third' + tool;
  timeline.settle(reply, parse, { final: true });
  const saved = JSON.parse(JSON.stringify(reply));
  const items = timeline.project([saved], (_, event) => ({ role: 'event', id: event.id }), parse);
  assert.deepEqual(items.map(item => item.role), ['assistant', 'event', 'assistant', 'event', 'assistant']);
  assert.deepEqual(timeline.range(items[4]).indexes, { md: 2, thinking: 1, tool: 2 });
  const html = renderContentSync({ op: 'output', source: items[4].content,
    options: { groupActivity: true, indexOffsets: timeline.range(items[4]).indexes } }).value;
  assert.match(html, /data-chat-output-key="md:2"/);
  assert.match(html, /data-chat-disclosure-key="tool:2"/);
});

test('a terminal result and a replaced transcript never leave a pending cut in a phrase', () => {
  const reply = message('Old partial phrase');
  timeline.add(reply, { kind: 'user', id: 'input' }, parse);
  timeline.replace(reply, 'Different authoritative final text');
  timeline.settle(reply, parse, { final: true });
  assert.equal(reply.timeline[0].offset, reply.content.length);
  assert.equal(reply.content, 'Different authoritative final text');
});

test('mail interrupts plain output, keeps a pending tool or code fence intact and survives a rewrite', () => {
  for (const [prefix, closing] of [
    ['Earlier.', ''],
    ['Earlier.\n<<<YAAM_TOOL:Read>>>\nDetails', '\n<<<END_YAAM_TOOL>>>\n'],
    ['Earlier.\n```js\nconst shown = 1', '\n```'],
  ]) {
    const reply = message(prefix);
    const event = timeline.add(reply, { kind: 'mail', id: 'm' }, parse);
    assert.equal(event.offset, closing ? undefined : prefix.length);
    reply.content += closing + '\nFinal answer.';
    timeline.settle(reply, parse, { final: true });
    assert.equal(event.offset, (prefix + closing).length);
    timeline.replace(reply, 'Revised final answer.', parse);
    assert.equal(event.offset, 0);
    const rows = timeline.project([reply], () => ({ role: 'chat-mail' }), parse);
    assert.deepEqual(rows.map(row => row.role), ['chat-mail', 'assistant']);
    assert.equal(rows[1].content, reply.content);
  }
});

test('a terminal appears once between the two parts of an answer after saving and reopening', () => {
  const reply = message('Apro la shell.\n');
  const card = { role: 'timeline-event', kind: 'terminal', id: 'term-123' };
  timeline.add(reply, { kind: card.kind, id: card.id }, parse);
  reply.content += 'Comando eseguito.';
  reply.status = 'complete';
  timeline.settle(reply, parse, { final: true });
  const copy = JSON.parse(JSON.stringify(reply));
  const rows = timeline.project([copy, card], (_message, event) => event.id === card.id ? card : null, parse);
  assert.deepEqual(rows.map(row => row.content || row.kind), ['Apro la shell.\n', 'terminal', 'Comando eseguito.']);
  assert.equal(timeline.source(rows[2]), copy);
});

test('saved timestamps order legacy mail, standalone errors and messages across turns and timezone offsets', () => {
  const { timeline: mailbox } = require('../src/renderer/js/chat-messaging');
  const user = { role: 'user', queueEntryId: 'turn', sentAt: '2026-01-01T10:00:00Z' };
  const reply = { role: 'assistant', queueEntryId: 'turn', sentAt: '2026-01-01T10:00:05Z' };
  const next = { role: 'user', sentAt: '2026-01-01T10:00:08Z' };
  const mail = { sourceId: 'a', targetId: 'b', sourceQueueEntryId: 'turn', id: 'question', createdAt: '2026-01-01T11:00:02+01:00' };
  const response = { sourceId: 'b', targetId: 'a', replyTo: mail.id, id: 'reply', createdAt: '2026-01-01T10:00:03Z' };
  const late = { ...response, id: 'late', createdAt: '2026-01-01T10:00:07Z' };
  const error = { role: 'timeline-event', kind: 'error', through: 2, at: '2026-01-01T10:00:06Z' };
  const chat = { id: 'a', messages: [user, reply, next], correspondence: [late, response, mail] };
  const projected = timeline.project(mailbox(chat, [error]), () => null, parse);
  assert.deepEqual(projected.map(row => row.transfer?.id || row.kind || row.role),
    ['user', 'question', 'reply', 'assistant', 'error', 'late', 'user']);
  assert.deepEqual(chat.messages, [user, reply, next]);
});

test('equal-time broadcasts keep the request before its reply and a subsequent error after both', () => {
  const reply = message('');
  const at = '2026-01-01T10:00:00Z';
  const transfers = { answer: { id: 'answer', replyTo: 'question' }, question: { id: 'question' } };
  for (const id of ['answer', 'question']) timeline.add(reply, { kind:'mail', id, at }, parse);
  timeline.add(reply, { kind:'error', id:'error', at }, parse);
  reply.content = 'Final';
  const items = timeline.project([reply], (_, event) => ({ id:event.id, transfer:transfers[event.id] }), parse);
  assert.deepEqual(items.map(item => item.id || item.content), ['question', 'answer', 'error', 'Final']);
});
