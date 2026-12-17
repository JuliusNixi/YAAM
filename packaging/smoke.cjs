// A disposable profile and a temporary project. The installed app contains
// no test switch, seeded credentials or test-only IPC handlers.
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { version } = require('../package.json');
const { versionLabel } = require('../src/shared/app-version');

function isolatedEnv(home, temp) {
  const clean = {};
  const allowed = /^(PATH|LANG|LC_ALL|DISPLAY|XAUTHORITY|WAYLAND_DISPLAY|SHELL|SYSTEMROOT|SYSTEMDRIVE|COMSPEC|PATHEXT|PROGRAMFILES.*|PROGRAMW6432|PROGRAMDATA|ALLUSERSPROFILE|WINDIR|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i;
  for (const [key, value] of Object.entries(process.env)) if (allowed.test(key)) clean[key] = value;
  return { ...clean, HOME: home, USERPROFILE: home, TMPDIR: temp, TMP: temp, TEMP: temp,
    APPDATA: path.join(home, 'roaming'), LOCALAPPDATA: path.join(home, 'local'),
    XDG_CONFIG_HOME: path.join(home, 'config'), XDG_CACHE_HOME: path.join(home, 'cache'),
    XDG_DATA_HOME: path.join(home, 'data'), YAAM_NOTIFICATIONS_HELPER: 'off',
    YAAM_DISABLE_STARTUP_STATS: '1', HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' };
}

async function until(label, check, ms = 60000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(200);
  }
  throw Error('Timed out waiting for ' + label);
}

async function desktop(executable, project, env, profile) {
  const child = spawn(executable, ['--user-data-dir=' + profile, '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=0', '--disable-background-networking'], {
    env, cwd: env.HOME, stdio: ['ignore', 'inherit', 'pipe'], windowsHide: true,
  });
  let log = '', launchError, connection, serial = 0;
  child.on('error', error => { launchError = error; });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', data => { log = (log + data).slice(-20000); });
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  const active = () => {
    if (launchError) throw launchError;
    if (child.exitCode !== null || child.signalCode) throw Error('Desktop exited during launch.');
  };
  try {
    const port = await until('isolated desktop', () => {
      active();
      const match = log.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/);
      if (match) return match[1];
      try { return fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split(/\r?\n/)[0]; }
      catch { return false; }
    });
    assert.match(port, /^\d+$/);
    const target = await until('home page', async () => {
      active();
      const list = await (await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(3000) })).json();
      return list.find(item => item.type === 'page' && item.url.endsWith('/renderer/index.html'));
    });
    const address = new URL(target.webSocketDebuggerUrl);
    assert.equal(address.hostname, '127.0.0.1');
    assert.equal(address.port, port);
    connection = new WebSocket(address);
    await new Promise((resolve, reject) => {
      connection.onopen = resolve;
      connection.onerror = () => reject(Error('Desktop debugger unavailable.'));
    });
    const pending = new Map();
    connection.onmessage = event => {
      const row = JSON.parse(event.data), reply = pending.get(row.id);
      if (reply) { pending.delete(row.id); reply(row); }
    };
    function evaluate(expression) {
      return new Promise((resolve, reject) => {
        const id = ++serial;
        const timer = setTimeout(() => { pending.delete(id); reject(Error('Renderer timed out.')); }, 30000);
        pending.set(id, row => {
          clearTimeout(timer);
          if (row.error || row.result.exceptionDetails) reject(Error(JSON.stringify(row.error || row.result.exceptionDetails)));
          else resolve(row.result.result.value);
        });
        connection.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: {
          expression, returnByValue: true, awaitPromise: true,
        } }));
      });
    }
    const ready = expression => until(expression, async () => {
      active();
      try { return await evaluate(expression); } catch { return false; }
    });
    await ready('!!(window.YAAM && document.getElementById("new-project")?.innerText.trim())');
    assert.equal(await evaluate('YAAM.getSettingsSync().version'), version);
    const settings = path.join(env.HOME, '.YAAM/YAAM-general-settings.json');
    assert.ok(fs.existsSync(settings));
    // Exercise the real packaged preload and IPC without checking GitHub or
    // sending launch data from the disposable profile.
    await evaluate('setTimeout(() => { location.href = "settings.html"; }, 50); true');
    await ready('!!document.getElementById("app-version")?.textContent');
    await evaluate('document.querySelector("[data-section=advanced]").click(); true');
    assert.equal(await evaluate('document.getElementById("app-version").textContent'), 'v. ' + versionLabel());
    assert.deepEqual(await evaluate('YAAM.getUpdateInfo()'), { version, label: versionLabel(), installed: true });
    assert.equal(await evaluate('document.getElementById("check-updates").disabled'), false);
    assert.equal(await evaluate('YAAM.getStartupStatsInfo().then(info => info.status)'), 'disabled');
    assert.equal(await evaluate('document.getElementById("startup-stats-enabled").checked'), true);
    await evaluate('document.getElementById("startup-stats-enabled").click(); true');
    await ready('document.querySelector("#startup-stats-enabled:enabled:not(:checked)") !== null');
    assert.equal(JSON.parse(fs.readFileSync(settings, 'utf8')).startupStats, false);
    await evaluate('setTimeout(() => { location.href = "index.html"; }, 50); true');
    await ready('!!(window.YAAM && document.getElementById("new-project")?.innerText.trim())');
    assert.equal(await evaluate('YAAM.getSettingsSync().startupStats'), false);
    console.log('Verified installed version label, update controls and startup statistics opt-out.');
    for (let attempt = 0; attempt < 3; attempt++) {
      const opened = await evaluate('YAAM.openRecentProject(' + JSON.stringify(project) + ')');
      assert.equal(opened?.ok, true, 'Opening the project, attempt ' + (attempt + 1));
      assert.equal(opened.root, project);
      await evaluate('setTimeout(() => { location.href = "project.html"; }, 50); true');
      await ready('!!(window.YAAMCode && window.saveWorkflowProject && document.getElementById("chat-layout"))');
      assert.equal(await evaluate('YAAM.getProject().then(p => p.root)'), project);
      if (attempt < 2) {
        await evaluate('setTimeout(() => { YAAM.closeProject(); }, 50); true');
        await ready('!!document.getElementById("new-project") && !!document.querySelector("#recent-projects-list button")');
      }
    }
    await evaluate('setTimeout(() => YAAM.exit(), 50); true');
    const result = await Promise.race([closed, delay(45000, null, { ref: false })]);
    assert.deepEqual(result, { code: 0, signal: null });
    console.log('Desktop launch, project open/close/reopen and clean exit passed.');
  } catch (error) {
    console.error(log);
    throw error;
  } finally {
    connection?.close();
    if (child.pid && child.exitCode === null && !child.signalCode) {
      child.kill('SIGKILL');
      await closed;
    }
  }
}

async function main() {
  if (!process.argv[2]) throw Error('Pass the installed YAAM.app or installation directory.');
  const bundle = fs.realpathSync(process.argv[2]);
  const mac = process.platform === 'darwin';
  const exe = path.join(bundle, mac ? 'Contents/MacOS/YAAM' : process.platform === 'win32' ? 'YAAM.exe' : 'yaam');
  const app = path.join(bundle, mac ? 'Contents/Resources/app' : 'resources/app');
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yaam-release-')));
  const home = path.join(scratch, 'home'), project = path.join(scratch, 'Project à 01');
  const temp = path.join(scratch, 'tmp'), profile = path.join(scratch, 'profile');
  for (const dir of [home, project, temp, profile]) fs.mkdirSync(dir);
  const env = isolatedEnv(home, temp);
  try {
    execFileSync(exe, [path.join(__dirname, 'verify.cjs'), app, project], {
      env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, cwd: home, windowsHide: true, timeout: 240000, stdio: 'inherit',
    });
    if (!process.argv.includes('--headless')) await desktop(exe, project, env, profile);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 4, retryDelay: 500 });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
