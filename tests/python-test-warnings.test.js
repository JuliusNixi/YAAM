const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { spawnSync } = require('node:child_process');
const { stripVTControlCharacters } = require('node:util');

const script = path.join(__dirname, '..', 'scripts', 'python-tests.js');
const source = fs.readFileSync(script, 'utf8');
const localRequire = createRequire(script);

function invocation(policy, { live = false, env = {}, status = 0 } = {}) {
  let launched, exitCode;
  vm.runInNewContext(source, {
    __dirname: path.dirname(script), console,
    process: {
      argv: [process.execPath, script, ...(live ? ['--antigravity-slash-live'] : [])],
      platform: process.platform, env: { ...env, ...(policy ? { PYTHONWARNINGS: policy } : {}) },
      exit: code => { exitCode = code; },
    },
    require: name => name === 'child_process' ? {
      spawnSync: (command, args, options) => { launched = { command, args: Array.from(args), env: { ...options.env } }; return { status }; },
    } : localRequire(name),
  }, { filename: script });
  assert.equal(exitCode, status ?? 1);
  const suite = live
    ? ['-m', 'unittest', '-v', 'tests.test_antigravity_slash.AntigravitySlashLiveTests']
    : ['-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py'];
  assert.deepEqual(launched.args.slice(-suite.length), suite);
  return { command: launched.command, args: launched.args.slice(0, -suite.length), env: launched.env };
}

test('Python runner enables the online Antigravity audit only when explicitly requested', () => {
  assert.equal(invocation().env.YAAM_RUN_ANTIGRAVITY_SLASH_LIVE, undefined);
  const env = { YAAM_RUN_ANTIGRAVITY_SLASH_LIVE: '0', YAAM_ANTIGRAVITY_SLASH_AUDIT_PATH: '/fixture/audit.json' };
  const normal = invocation(undefined, { env });
  assert.deepEqual(normal.env, env);
  const live = invocation(undefined, { live: true, env });
  assert.deepEqual(live.env, { ...env, YAAM_RUN_ANTIGRAVITY_SLASH_LIVE: '1' });
  assert.equal(live.command, normal.command);
  assert.deepEqual(live.args, normal.args);
  assert.equal(invocation(undefined, { env: { YAAM_RUN_ANTIGRAVITY_SLASH_LIVE: '1' } }).env.YAAM_RUN_ANTIGRAVITY_SLASH_LIVE, '1');
});

test('Python runner propagates failures from the normal suite and the online audit', () => {
  for (const live of [false, true]) {
    for (const status of [1, 7, null]) invocation(undefined, { live, status });
  }
});

test('Python test runner filters only the three SWIG metadata warnings and keeps other warnings visible', () => {
  const { command, args } = invocation();
  const env = { ...process.env };
  delete env.PYTHONWARNINGS;
  const result = spawnSync(command, [...args, '-c', [
    'import warnings',
    'for name in ("SwigPyPacked", "SwigPyObject", "swigvarlink"):',
    '    warnings.warn("builtin type " + name + " has no __module__ attribute", DeprecationWarning)',
    'warnings.warn("unrelated deprecation", DeprecationWarning)',
    'warnings.warn("real resource leak", ResourceWarning)',
    'warnings.warn("builtin type OtherType has no __module__ attribute", DeprecationWarning)',
  ].join('\n')], { env, encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  const stderr = stripVTControlCharacters(result.stderr);
  assert.doesNotMatch(stderr, /SwigPyPacked|SwigPyObject|swigvarlink/);
  assert.match(stderr, /DeprecationWarning: unrelated deprecation/);
  assert.match(stderr, /ResourceWarning: real resource leak/);
  assert.match(stderr, /DeprecationWarning: builtin type OtherType/);
});

for (const color of ['0', '1']) {
  test(`Python test runner preserves an explicit warning-as-error policy for resource leaks (${color === '1' ? 'colored' : 'plain'} traceback)`, () => {
    const { command, args } = invocation('error');
    const env = { ...process.env, PYTHONWARNINGS: 'error', PYTHON_COLORS: color, FORCE_COLOR: color };
    delete env.NO_COLOR;
    const result = spawnSync(command, [...args, '-c', 'import warnings; warnings.warn("real resource leak", ResourceWarning)'], {
      env, encoding: 'utf8', timeout: 10000,
    });
    assert.equal(result.status, 1, result.error?.message || result.stderr);
    // Python can insert ANSI colors between the warning category and message.
    assert.match(stripVTControlCharacters(result.stderr), /ResourceWarning: real resource leak/);
  });
}
