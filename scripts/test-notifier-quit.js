// Compile and exercise the real native service on a private socket. Never
// connect to, rebuild or kill the notification helper serving the live YAAM.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const net = require('node:net');
const { createMacNotifierClient } = require('../src/main/macos-notifier');
const { terminateTree } = require('../src/main/chat-process-tree');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  if (process.platform !== 'darwin') { console.log('SKIP native macOS helper'); return; }
  // Unix socket paths on macOS are limited to 103 bytes; the checkout can be deeper.
  const scratch = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'yn-'));
  const bundle = path.join(scratch, 'Notifier.app');
  const executable = path.join(bundle, 'Contents/MacOS/YAAMNotifications');
  const socketPath = path.join(scratch, 'notify.sock');
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  fs.writeFileSync(path.join(bundle, 'Contents/Info.plist'), `<?xml version="1.0"?><plist version="1.0"><dict>
    <key>CFBundleExecutable</key><string>YAAMNotifications</string><key>CFBundleIdentifier</key><string>com.yaam.quit-test</string>
    <key>CFBundlePackageType</key><string>APPL</string><key>LSUIElement</key><true/></dict></plist>`);
  let child;
  let launcher;
  const clients = [];
  try {
    execFileSync('cc', ['-fobjc-arc', '-O2', '-mmacosx-version-min=11.0', '-framework', 'Cocoa',
      '-framework', 'UserNotifications', '-framework', 'CoreGraphics', '-o', executable,
      path.resolve(__dirname, 'macos-notifier.m')], { stdio: 'pipe', timeout: 60000 });
    assert.equal(execFileSync(executable, ['--version'], { encoding: 'utf8' }).trim(), '3');
    for (const abrupt of [false, true]) {
      child = spawn(executable, ['--socket', socketPath], { detached: true, stdio: 'pipe' });
      let errors = '', exited = false;
      child.stderr.on('data', text => { errors += text; });
      child.on('exit', () => { exited = true; });
      const start = Date.now();
      while (!fs.existsSync(socketPath) && !exited && Date.now() - start < 5000) await wait(30);
      assert.equal(exited, false, errors);
      assert.equal(fs.existsSync(socketPath), true, errors);
      const sockets = [];
      const api = id => createMacNotifierClient({ bundle, socketPath, clientId: id,
        launch: async () => { throw new Error('Must not use LaunchServices in this test'); },
        createConnection: target => { const connection = net.createConnection(target); sockets.push(connection); return connection; },
      });
      const a = api('one'), b = api('two');
      clients.push(a, b);
      assert.equal(await a.reconnect(), true, errors);
      assert.equal(await b.reconnect(), true, errors);
      a.close();
      await wait(200);
      assert.equal(exited, false, 'the helper must survive for the other YAAM');
      assert.equal(b.connected, true);
      if (abrupt) sockets.at(-1).destroy(); else b.close();
      const closing = Date.now();
      while (!exited && Date.now() - closing < 2000) await wait(20);
      assert.equal(exited, true, `helper survived its last client: ${errors}`);
      assert.equal(fs.existsSync(socketPath), false, 'socket should be removed');
      b.close();
      console.log(`PASS native helper: first client preserved; last ${abrupt ? 'disconnect' : 'Quit'} exited in ${Date.now() - closing} ms`);
    }
    // The app can exit while LaunchServices is still starting the helper,
    // before any hello/bye is possible. The native process watcher handles it.
    launcher = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
    child = spawn(executable, ['--socket', socketPath, '--launch-owner', String(launcher.pid)], { detached: true, stdio: 'ignore' });
    let exited = false;
    child.on('exit', () => { exited = true; });
    const started = Date.now();
    while (!fs.existsSync(socketPath) && !exited && Date.now() - started < 5000) await wait(20);
    assert.equal(exited, false);
    assert.equal(fs.existsSync(socketPath), true);
    await terminateTree(launcher);
    const closing = Date.now();
    while (!exited && Date.now() - closing < 2000) await wait(20);
    assert.equal(exited, true, 'helper survived the launcher without any client');
    console.log('PASS native helper: a launcher exiting before hello leaves no process');
  } finally {
    for (const client of clients) client.close();
    if (child) await terminateTree(child);
    if (launcher) await terminateTree(launcher);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
