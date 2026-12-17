// An external observer must verify shutdown: a process cannot check its own
// death. Every YAAM gets a separate project, HOME and Electron profile.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const electron = require('electron');
const { terminateTree } = require('../src/main/chat-process-tree');
const root = path.resolve(__dirname, '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-quit-test-'));
const children = [], knownPids = new Set();
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
async function until(check, message, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (!check()) { if (Date.now() > deadline) throw new Error(typeof message === 'function' ? message() : message); await wait(50); }
}
function launch(entry) {
  const child = spawn(electron, [path.join(root, 'tests/helpers/app-quit-instance.cjs')], {
    cwd: root, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, YAAM_CODE_TMPDIR: scratch, YAAM_QUIT_ENTRY: entry, YAAM_NOTIFICATIONS_HELPER: 'off' },
  });
  children.push(child);
  const state = { child, done: false, log: '', errors: '' };
  child.on('exit', (code, signal) => { state.done = true; state.code = code; state.signal = signal; });
  child.stderr.on('data', text => { state.errors += text; });
  let pending = '';
  child.stdout.on('data', text => {
    state.log += text;
    pending += text;
    let at;
    while ((at = pending.indexOf('\n')) !== -1) {
      const line = pending.slice(0, at); pending = pending.slice(at + 1);
      try {
        const message = JSON.parse(line);
        if (message.type === 'poll-after-close') {
          state.latePoll = message.result;
          state.previewOk = message.previewOk;
        }
        if (message.type === 'ready') {
          state.ready = message;
          for (const pid of Object.values(message.descendants)) knownPids.add(pid);
        }
      } catch { /* diagnostics */ }
    }
  });
  return state;
}
async function ready(state) {
  await until(() => state.ready || state.done, 'YAAM startup timed out');
  assert.ok(state.ready, state.log + state.errors);
  for (const [name, pid] of Object.entries(state.ready.descendants)) assert.equal(alive(pid), true, `${name} must be alive before Quit`);
  return state.ready;
}
async function quit(state) {
  const started = Date.now();
  state.child.stdin.write('quit\n');
  await until(() => state.done, () => `Quit did not exit: ${state.log} ${state.errors}`);
  assert.equal(state.code, 0, state.log + state.errors);
  assert.deepEqual(state.latePoll, { ok: false, runs: [] }, 'a late workflow poll cannot restart Python');
  assert.equal(state.previewOk, false, 'a late preview cannot launch a renderer during Quit');
  await until(() => Object.values(state.ready.descendants).every(pid => !alive(pid)),
    `Surviving descendants: ${JSON.stringify(state.ready.descendants)}`, 3000);
  await until(() => state.ready.electronPids.every(pid => !alive(pid)), 'Electron helpers survived Quit', 3000);
  console.log(`PASS ${state.child.pid}: ${Date.now() - started} ms; Python, detached orphan, workflow, terminal and Electron helpers all exited`);
}

async function main() {
  const foreign = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  children.push(foreign);
  const second = launch('native');
  await ready(second);
  const foreignPython = spawn(second.ready.python, ['-c', 'import time; time.sleep(180)'], { stdio: 'ignore' });
  children.push(foreignPython);
  for (const entry of ['ipc', 'menu', 'hung-stop']) {
    const app = launch(entry);
    await ready(app);
    await quit(app);
    assert.equal(alive(foreign.pid), true, 'unrelated process was killed');
    assert.equal(alive(foreignPython.pid), true, 'unrelated Python was killed');
    assert.equal(second.done, false, 'the other YAAM was killed');
    for (const [name, pid] of Object.entries(second.ready.descendants)) assert.equal(alive(pid), true, `another YAAM ${name} was killed`);
    console.log(`PASS ${entry}: unrelated process and second YAAM instance survived`);
  }
  await quit(second);
}

main().catch(error => { console.error(error.stack); process.exitCode = 1; }).finally(async () => {
  for (const child of children) await terminateTree(child).catch(error => console.error(error.message));
  for (const pid of knownPids) if (alive(pid)) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* test-owned leftover */ }
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});
