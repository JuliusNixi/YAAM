const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { runStage, runStages } = require('../scripts/tests');
const { waitForReady } = require('./helpers/process-ready');

const stage = (name, source) => ({ name, command: process.execPath, args: ['-e', source] });

test('test runner executes later suites after a failure and retains a failing exit code', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'YAAM-test-runner-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const marker = path.join(dir, 'second-suite');
  const result = await runStages([
    stage('failing fixture', 'process.exit(7)'),
    stage('remaining fixture', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`),
  ], { cwd: dir, stdio: 'ignore', timeoutMs: 10000 });
  assert.equal(result, 7);
  assert.equal(await fs.readFile(marker, 'utf8'), 'ran');
  assert.equal(await runStage(stage('passing fixture', ''), { stdio: 'ignore' }), 0);
});

test('test runner reports a missing executable and still executes the following suite', async t => {
  const errors = t.mock.method(console, 'error', () => {});
  assert.equal(await runStages([
    { name: 'missing fixture', command: path.join(__dirname, 'nonexistent-test-executable'), args: [] },
    stage('following fixture', 'process.exit(0)'),
  ], { stdio: 'ignore', timeoutMs: 10000 }), 1);
  assert.equal(errors.mock.callCount(), 1);
  assert.match(errors.mock.calls[0].arguments[0], /^missing fixture tests could not start: .*ENOENT$/);
});

test('test runner terminates a hung suite and its detached descendant before returning', { skip: process.platform === 'win32', timeout: 10000 }, async t => {
  const errors = t.mock.method(console, 'error', () => {});
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'YAAM-test-timeout-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const marker = path.join(dir, 'descendant.pid');
  const descendant = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)";
  const source = `const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], {detached:true, stdio:'ignore'}); require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(child.pid)); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);`;
  assert.equal(await runStage(stage('hung fixture', source), { stdio: 'ignore', timeoutMs: 1500 }), 124);
  assert.deepEqual(errors.mock.calls.map(call => call.arguments), [['hung fixture tests timed out after 1500 ms.']]);
  const pid = Number(await fs.readFile(marker, 'utf8'));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('fixture readiness rejects an early exit, a launch failure and a missing marker', async () => {
  const pending = new Promise(() => {});
  await assert.rejects(waitForReady(pending, Promise.resolve({ ok: false, stderr: 'missing dependency' })), /missing dependency/);
  const child = spawn(path.join(__dirname, 'nonexistent-fixture-executable'));
  const completion = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  await assert.rejects(waitForReady(pending, completion), /ENOENT/);
  await assert.rejects(waitForReady(pending, pending, 20), /did not become ready/);
  assert.equal(await waitForReady(Promise.resolve('ready'), pending), 'ready');
});

test('interrupting the runner stops the current suite and leaves the remaining suite unstarted', { timeout: 10000 }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'YAAM-test-interrupt-'));
  const pidFile = path.join(dir, 'suite.pid'), nextFile = path.join(dir, 'remaining');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort('SIGINT'), 1000);
  t.after(() => { clearTimeout(timer); controller.abort('SIGINT'); });
  const code = await runStages([
    stage('interrupted fixture', `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`),
    stage('unstarted fixture', `require('node:fs').writeFileSync(${JSON.stringify(nextFile)}, 'ran')`),
  ], { cwd: dir, stdio: 'ignore', timeoutMs: 5000, signal: controller.signal });
  assert.equal(code, 130);
  assert.throws(() => process.kill(Number(require('node:fs').readFileSync(pidFile, 'utf8')), 0), { code: 'ESRCH' });
  await assert.rejects(fs.stat(nextFile), { code: 'ENOENT' });
});
