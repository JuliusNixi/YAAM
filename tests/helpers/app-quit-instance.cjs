// Real main process, with private HOME/profile/project and no account access.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Menu, ipcMain } = require('electron');
const { launch } = require('../code-editor-app.cjs');
const write = value => process.stdout.write(`${JSON.stringify(value)}\n`);
let hangStop = false;
process.on('uncaughtException', error => { write({ type: 'error', message: error.stack }); require('electron').app.exit(1); });
const testApp = launch({ files: { 'quit.txt': 'isolated shutdown test\n' }, beforeMain() {
  const chat = require('../../src/main/chat-run');
  const stopChat = chat.stopChat;
  chat.stopChat = (...args) => hangStop ? new Promise(() => {}) : stopChat(...args);
  // A workflow poll and thumbnail requests may be queued when the main
  // process shuts down Python. Deliver them at that point via real IPC.
  const engine = require('../../src/main/engine-service');
  const close = engine.close;
  engine.close = async () => {
    await close();
    const result = await testApp.page('window.YAAM.listRuns()');
    const preview = await loadPreview();
    write({ type: 'poll-after-close', result, previewOk: preview.ok });
  };
  const processes = require('../../src/main/app-processes');
  const create = processes.createAppProcesses;
  processes.createAppProcesses = (...args) => {
    const api = create(...args);
    for (const name of ['capture', 'stop']) {
      const original = api[name];
      api[name] = async () => { write({ type: 'stage', name }); const result = await original(); write({ type: 'stage', name: `${name}-done` }); return result; };
    }
    return api;
  };
} });

function loadPreview() {
  return testApp.page(`window.YAAM.loadOutputPreview(${JSON.stringify(testApp.at('quit.txt'))})`);
}

async function main() {
  const win = await testApp.start();
  const preview = await loadPreview();
  if (!preview.ok || preview.kind === 'reference') throw new Error('The shutdown fixture must have a working preview.');
  const { resolvePython, spawnWorkflow } = require('../../src/main/engine');
  const python = resolvePython();
  const pidFile = path.join(testApp.scratch, 'descendants.json');
  // Parent exits before Quit. Its new-session Python grandchild ignores TERM.
  const leaf = 'import signal,time; signal.signal(signal.SIGTERM,signal.SIG_IGN); time.sleep(180)';
  const parent = `import subprocess,sys,json; p=subprocess.Popen([sys.executable,'-c',${JSON.stringify(leaf)}],start_new_session=True,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL); open(sys.argv[1],'w').write(json.dumps({'orphan':p.pid}))`;
  const detachedParent = spawn(python, ['-c', parent, pidFile], { env: { ...process.env }, stdio: 'ignore' });
  await new Promise((resolve, reject) => { detachedParent.once('exit', resolve); detachedParent.once('error', reject); });
  const descendants = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
  const stubborn = spawn(python, ['-c', leaf], { detached: true, stdio: 'ignore', env: { ...process.env } });
  descendants.stubborn = stubborn.pid;
  fs.writeFileSync(path.join(testApp.project, 'YAAM-data/workflow/workflow.json'), JSON.stringify({ workflow: {
    agents: [{ type: 'text', name: 'Text', x: 240, y: 180, text: 'Isolated', textIndex: 1 }],
    startPoint: { x: 40, y: 180 }, stopPoint: { x: 460, y: 180 },
    edges: [{ from: { name: '__start__', pin: 'bottom' }, to: { name: 'Text', pin: 'top' } },
      { from: { name: 'Text', pin: 'bottom' }, to: { name: '__stop__', pin: 'top' } }],
  } }));
  const run = spawnWorkflow(testApp.project, 'QuitScheduled', '', '2099-01-01T00:00:00Z');
  if (!run.ok) throw new Error(JSON.stringify(run));
  descendants.workflow = run.pid;
  await testApp.until(() => {
    try { return JSON.parse(fs.readFileSync(path.join(testApp.project, 'YAAM-data/workflow/runs/QuitScheduled.json'))).status === 'scheduled'; }
    catch { return false; }
  }, 'the scheduled workflow');
  const terminal = await testApp.page('window.YAAM.createTerminal({cols:80,rows:24})');
  if (!terminal.ok) throw new Error(`Terminal failed: ${JSON.stringify(terminal)}`);
  descendants.terminal = terminal.pid;
  await testApp.wait(500); // All TERM handlers and the scheduled run are ready.
  const electronPids = testApp.app.getAppMetrics().map(entry => entry.pid).filter(pid => pid !== process.pid);
  write({ type: 'ready', pid: process.pid, python, descendants, electronPids, scratch: testApp.scratch });
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', text => {
    if (!text.includes('quit')) return;
    hangStop = process.env.YAAM_QUIT_ENTRY === 'hung-stop';
    write({ type: 'stage', name: 'quit-requested' });
    setTimeout(() => testApp.app.quit(), 50); // Native reentry cannot skip cleanup.
    if (process.env.YAAM_QUIT_ENTRY === 'ipc') {
      ipcMain.emit('app:exit');
    } else if (process.env.YAAM_QUIT_ENTRY === 'native') {
      testApp.app.quit();
    } else {
      const items = Menu.getApplicationMenu().items.flatMap(item => item.submenu?.items || []);
      const quit = items.find(item => item.id === 'yaam-quit');
      if (!quit) throw new Error('Quit menu entry missing');
      quit.click(quit, win);
      quit.click(quit, win); // Reentrant Quit must share one shutdown.
    }
  });
  setInterval(() => {
    if (testApp.native.dialogs.length) write({ type: 'dialogs', dialogs: testApp.native.dialogs.splice(0) });
  }, 200).unref();
}

main().catch(error => { write({ type: 'error', message: error.stack }); testApp.app.exit(1); });
