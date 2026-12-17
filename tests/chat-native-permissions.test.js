const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const permissions = require('../src/shared/chat-permissions');

const native = {
  qwen: { modes: ['default', 'plan', 'auto-edit', 'auto', 'yolo'], sandboxes: [], reviewers: [],
    default: 'qwen:default', automatic: 'qwen:yolo' },
  antigravity: { modes: ['request-review', 'proceed-in-sandbox', 'always-proceed', 'strict'], sandboxes: ['off', 'on'], reviewers: [],
    executions: ['default', 'accept-edits', 'auto', 'plan'],
    default: 'antigravity:request-review', automatic: 'antigravity:always-proceed' },
  openai: { modes: ['on-request', 'never'], sandboxes: ['read-only', 'workspace-write', 'danger-full-access'], reviewers: ['user', 'auto_review'],
    default: 'openai:on-request:read-only:user', automatic: 'openai:never:danger-full-access:user' },
  claude: { modes: ['manual', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'], sandboxes: [], reviewers: ['host', 'none'],
    default: 'claude:manual', automatic: 'claude:bypassPermissions' },
  grok: { modes: ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'], sandboxes: ['configured', 'off', 'workspace', 'devbox', 'read-only', 'strict'], reviewers: [],
    default: 'grok:default:configured', automatic: 'grok:bypassPermissions:off' },
};
const configurations = [];
for (const [provider, spec] of Object.entries(native)) {
  for (const mode of spec.modes) for (const sandbox of spec.sandboxes.length ? spec.sandboxes : [undefined])
    for (const reviewer of spec.reviewers.length ? spec.reviewers : [undefined])
      for (const execution of spec.executions || [undefined]) {
        const selection = { mode, ...(sandbox && { sandbox }), ...(reviewer && { reviewer }), ...(execution && { execution }) };
        configurations.push({ provider, selection, value: permissions.encode(provider, selection) });
      }
}

test('catalog exposes only the verified native modes and independent sandbox/reviewer axes', () => {
  for (const [provider, expected] of Object.entries(native)) {
    const spec = permissions.catalog(provider);
    for (const key of ['modes', 'sandboxes', 'reviewers', 'executions']) {
      assert.deepEqual(spec[key].map(option => option.value), expected[key] || [], provider + ':' + key);
      assert.ok(Object.isFrozen(spec[key]));
      for (const option of spec[key]) {
        assert.ok(option.label && option.description); assert.ok(Object.isFrozen(option));
      }
    }
    assert.ok(Object.isFrozen(spec)); assert.equal(permissions.encode(provider), expected.default);
  }
  assert.equal(permissions.catalog('unknown'), null);
});

test('all native configurations round-trip without coupling approval and sandbox', () => {
  assert.equal(configurations.length, 97);
  assert.equal(new Set(configurations.map(item => item.value)).size, configurations.length);
  for (const { provider, selection, value } of configurations) {
    assert.equal(permissions.encode(provider, selection), value);
    assert.deepEqual(permissions.decode(provider, value), { ...selection, value });
    assert.equal(permissions.normalize(provider, value), value);
    assert.equal(permissions.isValid(provider, value), true);
  }
  assert.equal(permissions.encode('grok', { mode: 'bypassPermissions', sandbox: 'strict' }), 'grok:bypassPermissions:strict');
  assert.equal(permissions.encode('openai', { mode: 'never', sandbox: 'read-only', reviewer: 'auto_review' }), 'openai:never:read-only:auto_review');
});

test('legacy ask/auto migrate explicitly and never become the native classifier auto mode', () => {
  for (const [provider, spec] of Object.entries(native)) {
    for (const legacy of [undefined, null, 'ask']) assert.equal(permissions.normalize(provider, legacy), spec.default);
    assert.equal(permissions.decode(provider, 'auto').value, spec.automatic);
    assert.equal(permissions.normalize(provider, 'auto'), spec.automatic);
    assert.equal(permissions.isValid(provider, 'ask'), true);
    assert.equal(permissions.isValid(provider, 'auto'), true);
  }
  assert.deepEqual(permissions.decode('antigravity', 'antigravity:plan'),
    { mode: 'strict', sandbox: 'off', execution: 'plan', value: 'antigravity:plan' });
  assert.equal(permissions.decode('antigravity', 'antigravity:proceed-in-sandbox').sandbox, 'on');
  assert.equal(permissions.normalize('claude', 'claude:auto'), 'claude:auto');
  assert.equal(permissions.normalize('grok', 'grok:auto:configured'), 'grok:auto:configured');
});

test('foreign prefixes, omitted axes, obsolete policies and malformed tokens are rejected at strict boundaries', () => {
  const invalid = [false, 1, {}, [], '', 'plan', 'manual', 'unknown', 'Openai:on-request:read-only:user',
    'openai:untrusted:workspace-write:user', 'openai:on-failure:workspace-write:user',
    'openai:on-request', 'openai:on-request:read-only', 'openai:on-request:read-only:user:extra',
    'openai:on-request:configured:user', 'openai:on-request:read-only:guardian',
    'claude:default', 'claude:manual:configured', 'grok:manual:configured', 'grok:plan', 'grok:plan:unknown',
    'grok:plan:configured\n', 'claude:PLAN', 'claude:plan\0'];
  for (const provider of Object.keys(native)) {
    for (const value of invalid) {
      assert.equal(permissions.isValid(provider, value), false, provider + ' ' + JSON.stringify(value));
      assert.throws(() => permissions.decode(provider, value));
      assert.equal(permissions.normalize(provider, value), native[provider].default);
    }
    for (const other of Object.keys(native).filter(value => value !== provider)) {
      assert.equal(permissions.isValid(provider, native[other].default), false);
      assert.throws(() => permissions.decode(provider, native[other].default));
    }
  }
});

test('JavaScript and Python resolve all native configurations and legacy aliases identically', () => {
  const cases = configurations.map(({ provider, value }) => [provider, value]);
  for (const provider of Object.keys(native)) cases.push([provider, 'ask'], [provider, 'auto'], [provider, null]);
  const source = 'import json,sys\nfrom engine.permission_modes import resolve_permission_mode\nprint(json.dumps([resolve_permission_mode(*item) for item in json.load(sys.stdin)]))\n';
  const child = spawnSync('python3', ['-c', source], { cwd: path.resolve(__dirname, '..'), input: JSON.stringify(cases), encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), cases.map(([provider, value]) => permissions.decode(provider, value)));
});

test('all native configurations persist unchanged in draft, queued entry and edit snapshots', () => {
  const { normalizeComposerState } = require('../src/main/chat-composer-state');
  for (const { provider, value: permissionMode } of configurations) {
    const draft = { text: 'Preserved draft', quotes: [], attachments: [], kb: [], provider, model: 'offline', effort: 'high', permissionMode };
    const queued = { ...draft, id: 'queued' };
    const input = { version: 1, draft, queue: { paused: true, pending: [queued] }, edit: { entry: { ...queued, id: 'editing' }, index: 1, draft } };
    const normalized = normalizeComposerState(input);
    assert.ok(normalized, permissionMode);
    for (const item of [normalized.draft, normalized.queue.pending[0], normalized.edit.entry, normalized.edit.draft]) assert.equal(item.permissionMode, permissionMode);
    assert.deepEqual(normalizeComposerState(JSON.parse(JSON.stringify(normalized))), normalized);
  }
});
