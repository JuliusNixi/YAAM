/* Real renderer geometry and divider input, with synthetic project/IPC only.
 * Run: node_modules/.bin/electron tests/sidebar-layout.electron.cjs
 * YAAM_CHAT_UI_TMPDIR selects the isolated profile and fixture directory.
 */
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '../src/renderer');
const scratch = fs.mkdtempSync(path.join(process.env.YAAM_CHAT_UI_TMPDIR || os.tmpdir(), 'YAAM-sidebar-layout-'));
app.setPath('userData', path.join(scratch, 'profile'));
app.setPath('sessionData', path.join(scratch, 'session'));
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
const shared = fs.readFileSync(path.join(__dirname, 'chat-ui.electron.cjs'), 'utf8');
const begin = shared.indexOf('function mocks() {');
const end = shared.indexOf('\nfunction page(script)', begin);
assert.ok(begin >= 0 && end > begin);
let win, total = 0;
const failures = [], network = [], samples = [];
const page = script => win.webContents.executeJavaScript(script, true);
const settle = () => page('new Promise(resolve => setTimeout(resolve, 220))');

function setup() {
  YAAM.getProject = async () => ({ ok: true, root: '/offline/sidebar-project', workflow: { agents: [], edges: [] } });
  YAAM.saveProject = async () => ({ ok: true });
  YAAM.setProjectDirty = () => {};
  YAAM.listRuns = async () => ({ ok: true, runs: [] });
  YAAM.listKnowledgeBase = async () => ({ ok: true, resources: [] });
  YAAM.listShells = async () => ({ ok: true, shells: [] });
  YAAM.getUsage = async () => ({ ok: true, providers: [] });
  YAAM.configureRole = async () => ({ ok: true, booleanOptions: [], timeoutOptions: [], textOptions: [], colorOptions: [] });
  YAAM.getSettingsSync = () => ({ theme: 'dark', connectors: { openai: 'connected' } });
  fixture.data.chats = Object.fromEntries(['a', 'b', 'c'].map(id => [id, {
    id, title: 'Cronologia progetto: verifica dei pannelli laterali',
    provider: 'openai', model: 'gpt-5.4', effort: 'high', messages: [], kb: [],
    createdAt: '2026-01-01T10:00:00.000Z', updatedAt: '2026-01-01T10:00:00.000Z',
  }]));
}
async function load() {
  let html = fs.readFileSync(path.join(root, 'project.html'), 'utf8');
  html = html.replace('<head>', () => `<head><base href="${pathToFileURL(root + path.sep).href}"><script>${shared.slice(begin, end)};mocks();(${setup})();</script>`);
  const filename = path.join(scratch, 'project.html');
  fs.writeFileSync(filename, html);
  await win.loadFile(filename);
  await page(`document.getElementById('nav-chat').click()`);
  await page(`fixture.until(() => document.querySelector('.chat-history-title') && !document.getElementById('chat-view').classList.contains('hidden'))`);
  await settle();
}
async function width(value, height = 900) {
  // Device metrics allow ultrawide/5K coverage even on a laptop test runner.
  await win.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: value, height, deviceScaleFactor: 1, mobile: false });
  await settle();
  assert.equal(await page('document.documentElement.clientWidth'), value);
}
async function geometry(label) {
  const value = await page(`(() => {
    const rect = selector => { const node = document.querySelector(selector), r = node.getBoundingClientRect(); return { width: r.width, left: r.left, right: r.right, height: r.height }; };
    return { viewport: innerWidth, left: rect('#project-sidebar'), right: rect('#chat-history'), center: rect('#chat-view'), title: rect('.chat-history-title-line'), overflow: document.body.scrollWidth > innerWidth };
  })()`);
  samples.push({ label, ...value });
  assert.equal(value.overflow, false, label + ': no page overflow');
  assert.ok(value.center.width >= 352 - 1, label + ': conversation remains usable');
  assert.ok(value.left.right <= value.center.left && value.center.right <= value.right.left, label + ': no overlapping panels');
  assert.ok(value.right.right <= value.viewport + 1, label + ': history stays inside window');
  return value;
}
async function drag(id, delta) {
  const point = await page(`(() => { const r = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: 160 }; })()`);
  win.webContents.sendInputEvent({ type: 'mouseMove', ...point });
  win.webContents.sendInputEvent({ type: 'mouseDown', ...point, button: 'left', clickCount: 1 });
  win.webContents.sendInputEvent({ type: 'mouseMove', x: point.x + delta, y: point.y, button: 'left', movementX: delta });
  win.webContents.sendInputEvent({ type: 'mouseUp', x: point.x + delta, y: point.y, button: 'left', clickCount: 1 });
  await settle();
}
async function toggle(id) {
  // Include the down/up pair so a preceding drag does not count as a double click.
  await drag(id, 0);
  await page(`document.getElementById(${JSON.stringify(id)}).dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, button: 0 }))`);
  await settle();
}
async function test(name, run) {
  total++;
  try { await run(); console.log('PASS ' + name); }
  catch (error) { failures.push(name); console.error('FAIL ' + name + ': ' + error.stack); }
}
async function main() {
  console.log('Starting isolated sidebar test');
  await app.whenReady();
  console.log('Electron ready');
  win = new BrowserWindow({ width: 1440, height: 900, useContentSize: true, show: false,
    webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false } });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (request, done) => { network.push(request.url); done({ cancel: true }); });
  await win.loadURL('about:blank');
  console.log('Renderer ready');
  win.webContents.debugger.attach('1.3');
  await width(3440);
  await load();

  await test('ultrawide startup expands both panels and exposes the history title', async () => {
    const g = await geometry('startup 3440');
    assert.ok(g.left.width >= 450 && g.left.width <= 500);
    assert.ok(g.right.width >= 640 && g.right.width <= 720);
    assert.ok(g.right.width > g.left.width);
    assert.ok(g.center.width > 2200);
    assert.ok(g.title.width > 450);
    assert.equal(await page(`document.querySelector('.chat-history-title').scrollWidth <= document.querySelector('.chat-history-title').clientWidth`), true);
  });
  await test('window resizing grows and shrinks both panels without overflow', async () => {
    let previous;
    for (const value of [720, 900, 1440, 1920, 2560, 3440, 5120]) {
      await width(value);
      const g = await geometry('resize ' + value);
      if (previous) {
        assert.ok(g.left.width >= previous.left.width);
        assert.ok(g.right.width >= previous.right.width);
      }
      assert.ok(g.left.width <= 480 && g.right.width <= 720, 'sensible ultrawide caps');
      previous = g;
    }
    await width(900);
    const small = await geometry('shrink back');
    assert.ok(small.left.width < 300 && small.right.width < 300);
  });
  await test('native window resize also recalculates the layout', async () => {
    await win.webContents.debugger.sendCommand('Emulation.clearDeviceMetricsOverride');
    win.setContentSize(1200, 800);
    await settle();
    const small = await geometry('native 1200');
    win.setContentSize(1900, 900);
    await settle();
    const large = await geometry('native 1900');
    assert.equal(large.viewport, 1900);
    assert.ok(large.left.width > small.left.width && large.right.width > small.right.width);
  });
  await test('manual dragging keeps responsive proportions and does not jump at 480px', async () => {
    await width(3440);
    const before = await geometry('before drag');
    await drag('chat-history-divider', -40);
    const right = await geometry('right drag');
    assert.ok(Math.abs(right.right.width - before.right.width - 40) <= 2);
    await drag('sidebar-divider', 60);
    const both = await geometry('both dragged');
    assert.ok(Math.abs(both.left.width - before.left.width - 60) <= 2);
    await width(1720);
    const scaled = await geometry('manual scaled down');
    assert.ok(Math.abs(scaled.left.width * 2 - both.left.width) <= 2);
    assert.ok(Math.abs(scaled.right.width * 2 - both.right.width) <= 2);
    await width(720);
    await geometry('manual narrow');
    await width(3440);
    const restored = await geometry('manual restored');
    assert.ok(Math.abs(restored.left.width - both.left.width) <= 2);
    assert.ok(Math.abs(restored.right.width - both.right.width) <= 2);
  });
  await test('collapsed panels stay closed through resizing and reopen at the current width', async () => {
    await toggle('sidebar-divider');
    await toggle('chat-history-divider');
    await width(1720);
    let g = await geometry('collapsed');
    assert.equal(g.left.width, 60);
    assert.equal(g.right.width, 60);
    await toggle('sidebar-divider');
    await page(`document.getElementById('chat-history-expand').click()`);
    await settle();
    g = await geometry('reopened');
    assert.ok(g.left.width > 260 && g.left.width < 280);
    assert.ok(g.right.width > 350 && g.right.width < 380);
    await width(3440);
    g = await geometry('reopened wide');
    assert.ok(g.left.width > 500 && g.right.width > 700);
  });
  await test('default collapsed panels reopen responsively after a resize', async () => {
    await load();
    await toggle('sidebar-divider');
    await toggle('chat-history-divider');
    await width(1440);
    await toggle('sidebar-divider');
    await toggle('chat-history-divider');
    const g = await geometry('default reopened');
    assert.equal(g.left.width, 240);
    assert.ok(Math.abs(g.right.width - 288) <= 1);
  });
  await test('right settings and explorer panels also adapt when shown', async () => {
    await width(3440);
    const measure = () => page(`(() => { const ids = ['agent-settings','kb-editor','code-explorer']; return ids.map(id => { const section = { 'agent-settings': 'workflow', 'kb-editor': 'kb', 'code-explorer': 'code' }[id]; document.getElementById('nav-' + section).click(); const panel = document.getElementById(id); panel.classList.remove('hidden'); const width = panel.getBoundingClientRect().width; panel.classList.add('hidden'); return width; }); })()`);
    const wide = await measure();
    await width(1440);
    const normal = await measure();
    wide.forEach((value, i) => { assert.ok(value >= 640); assert.ok(value > normal[i]); });
    assert.deepEqual(await page('fixture.data.errors'), [], 'no renderer exceptions');
    assert.deepEqual(network, [], 'no network or provider access');
  });
  fs.writeFileSync(path.join(scratch, 'geometry.json'), JSON.stringify(samples, null, 2));
  console.log(`${total - failures.length}/${total} sidebar layout checks passed; geometry: ${path.join(scratch, 'geometry.json')}`);
  win.destroy();
  app.exit(failures.length ? 1 : 0);
}
const watchdog = setTimeout(() => { console.error('Sidebar layout test timed out'); app.exit(1); }, 60000);
watchdog.unref();
main().catch(error => { console.error(error); app.exit(1); });
