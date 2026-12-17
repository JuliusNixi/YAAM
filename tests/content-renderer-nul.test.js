const test = require('node:test');
const assert = require('node:assert/strict');
const { renderContent, renderContentSync, stopContentRenderer } = require('../src/main/content-renderer');

test.after(() => stopContentRenderer());

test('real renderer IPC preserves the final answer after NUL bytes in tool output', async () => {
  const source = '<<<YAAM_TOOL:Result · run_command>>>\n```\nPDF stream (\0)Tj 😀\n```\n<<<END_YAAM_TOOL>>>\nHo verificato il risultato.';
  const payload = { op: 'output', source, options: { groupActivity: true } };
  const sync = renderContentSync(payload);
  const asyncResult = await renderContent(payload);
  assert.equal(sync.ok, true);
  assert.deepEqual(asyncResult, sync);
  assert.ok(sync.value.slice(sync.value.lastIndexOf('</details>')).includes('Ho verificato il risultato.'));
  const answer = await renderContent({ op: 'answer', source });
  assert.equal(answer.value, 'Ho verificato il risultato.');
  const parsed = await renderContent({ op: 'transcript', source, options: { sourceRanges: true } });
  assert.equal(parsed.value.length, 2);
  assert.ok(parsed.value[0].text.includes('\0'));
  const last = parsed.value.at(-1);
  assert.equal(source.slice(last.sourceRange.start, last.sourceRange.end), last.text);
});
