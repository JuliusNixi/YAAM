#!/usr/bin/env node
// Independent watchdog for the full-app loading regression. Unlike an
// Electron timer, this still fires if its main thread blocks synchronously.
// Usage: node scripts/test-chat-loading.js [path/to/chat.json] [instances=1]
const { spawn, spawnSync } = require('node:child_process');
const path = require('node:path');
const electron = require('electron');
const root = path.resolve(__dirname, '..');
const fixture = process.argv[2];
const instances = Number(process.argv[3] || 1);
if (!Number.isSafeInteger(instances) || instances < 1 || instances > 10) throw new Error('Invalid instance count');

function run(index) {
  return new Promise(resolve => {
    const child = spawn(electron, [path.join(root, 'tests/chat-large-history.electron.cjs')], {
      cwd: root, detached: process.platform !== 'win32', stdio: 'inherit',
      env: { ...process.env, YAAM_NOTIFICATIONS_HELPER: 'off',
        ...(fixture ? { YAAM_LARGE_CHAT_FIXTURE: path.resolve(fixture) } : {}) },
    });
    let timedOut = false;
    const stop = () => {
      if (!child.pid) return;
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { timeout: 5000, stdio: 'ignore' });
      else { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
    };
    const timer = setTimeout(() => { timedOut = true; console.error('45s watchdog: stopping the test instance'); stop(); }, 45000);
    const interrupted = () => { stop(); process.exit(130); };
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, interrupted);
    const finish = code => {
      clearTimeout(timer);
      for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.removeListener(signal, interrupted);
      stop();
      const ok = !timedOut && code === 0;
      console.log(`${ok ? 'ok' : 'not ok'} separate instance ${index}`);
      resolve(ok);
    };
    child.once('error', error => { console.error(error.message); finish(1); });
    child.once('exit', finish);
  });
}
(async () => {
  for (let index = 1; index <= instances; index++) if (!await run(index)) { process.exitCode = 1; return; }
})().catch(error => { console.error(error); process.exitCode = 1; });
