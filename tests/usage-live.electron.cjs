/* Live and opt-in: the Usage page of a separate, complete YAAM instance with the real CLIs.
 * YAAM's own files (settings, language packs, profile, project) live in a scratch folder;
 * only the CLIs keep the user's real HOME, so they report the signed-in accounts. It reads
 * account usage and changes no account, setting or project of the user.
 * Run: YAAM_USAGE_LIVE=1 node_modules/.bin/electron tests/usage-live.electron.cjs [openai,claude,antigravity,qwen]
 * YAAM_USAGE_SCREENSHOT=<file.png> also saves a screenshot of the page.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');

if (process.env.YAAM_USAGE_LIVE !== '1') {
  // It reads real accounts: never part of the default Electron suite.
  console.log('usage-live skipped: set YAAM_USAGE_LIVE=1 to run it with the real CLIs');
  process.exit(0);
}
const providers = (process.argv.slice(2).find(arg => /^[a-z]+(,[a-z]+)*$/.test(arg)) || 'openai,claude,antigravity,qwen').split(',');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-usage-live-'));
const testHome = path.join(scratch, 'home');
const project = path.join(scratch, 'project');
const realHome = os.homedir();
// The usage readers hand HOME to the CLIs: they get the user's. Everything else is YAAM's own state.
const cliModules = ['/src/shared/connectors.js', '/src/shared/claude-usage.js', '/src/shared/codex-usage.js',
  '/src/shared/cli-capture.js', '/src/main/engine.js', '/src/main/chat-process-tree.js'].map(file => path.normalize(file));
os.homedir = () => (new Error().stack.split('\n').slice(2).some(line => cliModules.some(file => line.includes(file))) ? realHome : testHome);
app.setPath('home', testHome);
app.setPath('userData', path.join(scratch, 'profile'));
app.setPath('sessionData', path.join(scratch, 'session'));
app.commandLine.appendSwitch('disable-background-networking');
// A test window must not take the focus from the instance the user is working in.
BrowserWindow.prototype.show = BrowserWindow.prototype.showInactive;

const settings = require('../src/shared/general-settings');
fs.mkdirSync(path.join(testHome, '.YAAM'), { recursive: true });
const preferences = settings.defaultSettings('it');
for (const id of settings.PROVIDERS) preferences.connectors[id] = providers.includes(id) ? 'connected' : 'not connected';
fs.writeFileSync(settings.settingsPaths(testHome).file, JSON.stringify(preferences, null, 2));
require('../src/main/engine-service').callSync('project.create', { root: project, version: require('../package.json').version });

const report = { scratch, providers, stages: [], consoleErrors: [] };
const begin = Date.now();
let finished = false;
function finish(error) {
  if (finished) return;
  finished = true;
  report.ok = !error;
  if (error) report.error = String(error.stack || error);
  report.totalMs = Date.now() - begin;
  fs.writeFileSync(path.join(scratch, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  app.exit(error ? 1 : 0);
}
setTimeout(() => finish(new Error('120s watchdog')), 120000).unref();
const page = (win, script) => win.webContents.executeJavaScript(script, true);
async function until(win, script, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await page(win, script)) return Date.now();
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('UI condition timed out: ' + script);
}
const summary = `[...document.querySelectorAll('#usage-list [data-usage-provider]')].map(block => ({
  id: block.dataset.usageProvider, busy: block.getAttribute('aria-busy'),
  plan: block.querySelector('.usage-plan')?.textContent || '',
  groups: [...block.querySelectorAll('.usage-group')].map(group => group.textContent),
  limits: [...block.querySelectorAll('.usage-limit')].map(limit => (limit.querySelector('p')?.textContent || '') + ': ' + limit.querySelector('.usage-meta').textContent),
  stats: [...block.querySelectorAll('.usage-stat')].map(stat => stat.textContent),
  errors: [...block.querySelectorAll('.text-error')].map(error => error.textContent),
  updated: block.querySelector('.usage-updated')?.textContent || '' }))`;
const loaded = id => `(() => { const block = document.querySelector('#usage-list [data-usage-provider="${id}"]');
  return Boolean(block && block.getAttribute('aria-busy') === 'false' && block.querySelector('.usage-plan')); })()`;

async function drive(win) {
  win.webContents.on('console-message', details => { if (details.level === 'error') report.consoleErrors.push(details.message); });
  await until(win, 'Boolean(document.getElementById("nav-usage"))', 30000);
  const opened = Date.now();
  await page(win, 'document.getElementById("nav-usage").click()');
  await until(win, `document.querySelectorAll('#usage-list [data-usage-provider]').length === ${providers.length}`, 5000);
  report.blocksShownMs = Date.now() - opened;
  report.firstLoadMs = {};
  await Promise.all(providers.map(async id => { report.firstLoadMs[id] = (await until(win, loaded(id), 60000)) - opened; }));
  await until(win, 'document.getElementById("usage-refresh").getAttribute("aria-busy") === "false"', 10000);
  report.first = await page(win, summary);
  const screenshot = process.env.YAAM_USAGE_SCREENSHOT;
  if (screenshot) {
    fs.writeFileSync(screenshot, (await win.webContents.capturePage()).toPNG());
    // The page scrolls when every provider has several limits: keep its end too.
    if (await page(win, `(() => { const view = document.getElementById("usage-view");
      view.scrollTop = view.scrollHeight; return view.scrollTop > 0; })()`)) {
      await new Promise(resolve => setTimeout(resolve, 200));
      fs.writeFileSync(screenshot.replace(/(\.png)?$/i, '-end.png'), (await win.webContents.capturePage()).toPNG());
      await page(win, 'document.getElementById("usage-view").scrollTop = 0');
    }
  }

  // Coming back within a minute: the reports are shown at once, no CLI starts.
  await page(win, 'document.getElementById("nav-workflow").click()');
  const back = Date.now();
  await page(win, 'document.getElementById("nav-usage").click()');
  await until(win, `${providers.map(id => loaded(id)).join(' && ')}`, 2000);
  report.cachedReturnMs = Date.now() - back;
  assert.equal(await page(win, 'document.querySelectorAll("#usage-list [aria-busy=true]").length'), 0);

  // Refresh: immediate feedback, then every provider again.
  const clicked = Date.now();
  await page(win, 'document.getElementById("usage-refresh").click()');
  report.refreshFeedback = await page(win, `({ busy: document.getElementById("usage-refresh").getAttribute("aria-busy"),
    spinners: document.querySelectorAll("#usage-list .usage-provider-spinner:not(.hidden)").length })`);
  await page(win, 'document.getElementById("usage-refresh").click()');
  await until(win, 'document.getElementById("usage-refresh").getAttribute("aria-busy") === "false"', 60000);
  report.refreshMs = Date.now() - clicked;
  report.afterRefresh = await page(win, summary);
  assert.equal(report.refreshFeedback.busy, 'true');
  assert.equal(report.refreshFeedback.spinners, providers.length);
  for (const item of report.afterRefresh) {
    assert.deepEqual(item.errors, [], `${item.id} reports an error`);
    assert.ok(item.limits.length || item.stats.length, `${item.id} shows usage`);
  }
  assert.deepEqual(report.consoleErrors, []);
  finish();
}

app.on('browser-window-created', (_event, win) => {
  win.webContents.on('render-process-gone', (_e, detail) => finish(new Error(JSON.stringify(detail))));
  win.webContents.on('did-finish-load', () => {
    const url = win.webContents.getURL();
    if (url.endsWith('/index.html')) {
      page(win, `window.YAAM.openRecentProject(${JSON.stringify(project)}).then(result => {
        if (!result.ok) throw new Error('Project open failed'); location.href = 'project.html'; })`).catch(finish);
    } else if (url.endsWith('/project.html')) drive(win).catch(finish);
  });
});
require('../src/main/main');
