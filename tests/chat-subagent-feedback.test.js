const { test } = require('node:test');
const assert = require('node:assert/strict');
const { describe } = require('../src/renderer/js/chat-subagent-feedback');

test('an interrupted run with assertion diagnostics has a brief accurate summary', () => {
  const raw = 'Parent turn ended before this subagent reported completion. ' +
    'cancelled 0 skipped 0 failing tests: AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal ' +
    "actual: [ '.YAAM', 'chats', 'outputs', 'tmp' ], expected: [ 'chats' ] at TestContext (/code/test.js:50:10)".repeat(10);
  const result = describe(raw);
  assert.ok(result.summary.length < 180);
  assert.match(result.summary, /parent turn ended/);
  assert.match(result.summary, /also contains failed tests/);
  assert.equal(result.detail, raw);
  assert.equal(result.expandable, true);
});

test('fallback output never turns a tool error into a confirmed failure cause', () => {
  const raw = 'Last captured output (failure cause not independently confirmed): quota exceeded, then recovered';
  const result = describe(raw);
  assert.match(result.summary, /does not confirm the cause/);
  assert.doesNotMatch(result.summary, /quota/);
  assert.equal(result.detail, raw);
});

test('short messages remain intact and technical categories are localizable', () => {
  assert.deepEqual(describe('CLI disconnected'), {summary:'CLI disconnected',detail:'CLI disconnected',expandable:false});
  const translated = describe('Error: ENOENT file /private/report.pdf', key => ({'A required file could not be found.':'File necessario non trovato.'})[key] || key);
  assert.equal(translated.summary, 'File necessario non trovato.');
  assert.match(translated.detail, /report.pdf/);
});

test('long unstructured diagnostics stay in details without pretending to explain the cause', () => {
  const result = describe('X'.repeat(1500) + '<script>alert(1)</script>');
  assert.ok(result.summary.length < 100);
  assert.equal(result.expandable, true);
  assert.equal(result.detail.length, 1525);
});

test('a child whose authenticated call never ran is summarized in the interface language', () => {
  const raw = 'Call not executed: create_task. The model did not repeat it with the authentication YAAM requires.';
  assert.deepEqual(describe(raw), { summary: raw, detail: raw, expandable: false });
  const italian = {
    'Call not executed: {tools}. The model did not repeat it with the authentication YAAM requires.':
      'Chiamata non eseguita: {tools}. Il modello non l’ha ripetuta con l’autenticazione richiesta da YAAM.',
    'Calls not executed: {tools}. The model did not repeat them with the authentication YAAM requires.':
      'Chiamate non eseguite: {tools}. Il modello non le ha ripetute con l’autenticazione richiesta da YAAM.',
  };
  const t = (key, vars = {}) => Object.entries(vars).reduce((text, [name, value]) => text.replaceAll(`{${name}}`, value), italian[key] || key);
  const single = describe(raw, t);
  assert.equal(single.summary, 'Chiamata non eseguita: create_task. Il modello non l’ha ripetuta con l’autenticazione richiesta da YAAM.');
  assert.equal(single.detail, raw);
  assert.equal(single.expandable, true);
  const plural = describe('Calls not executed: create_task, complete_task. The model did not repeat them with the authentication YAAM requires.', t);
  assert.equal(plural.summary, 'Chiamate non eseguite: create_task, complete_task. Il modello non le ha ripetute con l’autenticazione richiesta da YAAM.');
});
