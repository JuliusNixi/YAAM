/* Real workflow UI (project.html + workflow.js) with memory-only project and
 * engine APIs: the start time of the Run workflow dialog, its validation
 * against the system clock, the executions list and the Start-node lights for
 * scheduled runs. No provider, Python engine or user project is touched.
 * Run: node_modules/.bin/electron tests/workflow-run-schedule.electron.cjs
 */
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const defaults = require('./flat-translations.cjs');
const renderer = path.resolve(__dirname, '../src/renderer');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-run-schedule-ui-'));
app.setPath('userData', path.join(scratch, 'data')); app.setPath('sessionData', path.join(scratch, 'sessions'));
app.commandLine.appendSwitch('disable-background-networking');
const base = fs.readFileSync(path.join(__dirname, 'chat-ui.electron.cjs'), 'utf8');
const start = base.indexOf('function mocks() {'), end = base.indexOf('\nfunction page(script)', start);
assert.ok(start >= 0 && end > start);
const workflow = fs.readFileSync(path.join(renderer, 'js/workflow.js'), 'utf8');
const hook = workflow.lastIndexOf('\n}');
assert.ok(hook > workflow.indexOf('function confirmRunDialog'));
const instrumented = workflow.slice(0, hook) + `\n  fixture.workflow={find:findNodeByName,runDialog:openRunDialog,poll:pollWorkflowRuns,openRuns:openRunsDialog,stopPolling:()=>{clearInterval(runPollTimer);runPollTimer=null;}};\n` + workflow.slice(hook);
let win, total = 0; const failures = [], networkRequests = [];
const page = script => win.webContents.executeJavaScript(script, true);
async function test(name, run) { total++; try { await run(); process.stdout.write(`PASS ${name}\n`); } catch (error) { failures.push({ name, message: error.message }); process.stdout.write(`FAIL ${name}: ${error.stack}\n`); } }
async function key(keyCode) { win.webContents.focus(); win.webContents.sendInputEvent({ type: 'keyDown', keyCode }); if (keyCode === 'Enter') win.webContents.sendInputEvent({ type: 'char', keyCode: '\r' }); win.webContents.sendInputEvent({ type: 'keyUp', keyCode }); await page('fixture.settle()'); }

function setup(defaults) {
  document.addEventListener("DOMContentLoaded", () => document.getElementById("nav-workflow").click());
  fixture.errorDetails = [];
  window.addEventListener('error', event => fixture.errorDetails.push(event.message));
  window.addEventListener('unhandledrejection', event => fixture.errorDetails.push(event.reason?.stack || String(event.reason)));
  fixture.language = 'it'; fixture.workflowRuns = []; fixture.stops = []; fixture.runs = []; fixture.errorDialogs = [];
  fixture.seed = {
    agents: [{ type: 'text', name: 'Text', x: 240, y: 180, text: 'Offline fixture', textIndex: 1 }],
    startPoint: { x: 40, y: 180 }, stopPoint: { x: 460, y: 180 },
    edges: [
      { from: { name: '__start__', pin: 'bottom' }, to: { name: 'Text', pin: 'top' } },
      { from: { name: 'Text', pin: 'bottom' }, to: { name: '__stop__', pin: 'top' } },
    ], view: { x: 0, y: 0, zoom: 1 },
  };
  YAAM.getI18nSync = () => ({ language: fixture.language, translations: { ...(fixture.language === 'it' ? { Cancel: 'Annulla', Confirm: 'Conferma', Executions: 'Esecuzioni', 'Execution ID': 'ID esecuzione', 'Label color': 'Colore etichetta', 'Run workflow': 'Esegui workflow', 'Running...': 'Esecuzione in corso...', Completed: 'Completata', 'Execution failed.': 'Esecuzione non riuscita.' } : {}), ...(defaults[fixture.language] || {}) }, languages: [] });
  YAAM.getProject = async () => ({ ok: true, root: '/offline/run-schedule-project', workflow: JSON.parse(JSON.stringify(fixture.seed)) });
  YAAM.saveProject = async () => ({ ok: true });
  YAAM.setProjectDirty = () => {};
  YAAM.listRuns = async () => ({ ok: true, runs: JSON.parse(JSON.stringify(fixture.runs)) });
  YAAM.runWorkflow = async (...args) => { fixture.workflowRuns.push(args.map(value => value === undefined ? '<undefined>' : value)); return { ok: true }; };
  YAAM.stopRun = async id => { fixture.stops.push(id); return { ok: true }; };
  YAAM.clearRuns = async () => ({ ok: true });
  YAAM.listKnowledgeBase = async () => ({ ok: true, resources: [] });
  YAAM.listShells = async () => ({ ok: true, default: 'fixture', shells: [{ id: 'fixture', name: 'Offline shell' }] });
  YAAM.getUsage = async () => ({ ok: true, providers: [] });
  YAAM.showWarning = async () => {};
  YAAM.showError = async (...args) => fixture.errorDialogs.push(args);
  const pad = value => String(value).padStart(2, '0');
  fixture.local = date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  fixture.dialog = () => document.getElementById('run-dialog');
  fixture.startInput = () => document.getElementById('run-start-input');
  fixture.openDialog = async () => { await fixture.workflow.runDialog(); await fixture.until(() => fixture.dialog().open); };
  fixture.closeDialog = async () => { fixture.dialog().close(); await fixture.until(() => !fixture.dialog().open); };
  fixture.setStart = value => { const input = fixture.startInput(); input.value = value; input.dispatchEvent(new Event('input', { bubbles: true })); return input.value; };
  fixture.confirm = async () => { document.getElementById('run-dialog-confirm').click(); for (let i = 0; i < 6; i++) await fixture.settle(); };
  fixture.startError = () => { const el = document.getElementById('run-start-error'); return el.classList.contains('hidden') ? '' : el.textContent; };
  fixture.row = id => document.querySelector('[data-run-id="' + CSS.escape(id) + '"]');
  fixture.lights = name => [...(fixture.workflow.find(name)?.querySelectorAll('.workflow-run-light') || [])].map(light => ({ title: light.title, color: light.style.background }));
}

async function main() {
  await app.whenReady();
  win = new BrowserWindow({ width: 1200, height: 860, useContentSize: true, show: false,
    webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false, partition: 'run-schedule-' + Date.now() } });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (request, done) => { networkRequests.push(request.url); done({ cancel: true }); });
  let html = fs.readFileSync(path.join(renderer, 'project.html'), 'utf8');
  html = html.replace('<script src="js/workflow.js"></script>', () => '<script>' + instrumented + '</script>');
  html = html.replace('<head>', () => `<head><base href="${pathToFileURL(renderer + path.sep).href}"><script>${base.slice(start, end)};mocks();(${setup})(${JSON.stringify(defaults).replaceAll('<', '\\u003c')});</script>`);
  const filename = path.join(scratch, 'fixture.html'); fs.writeFileSync(filename, html); await win.loadFile(filename);
  await page(`fixture.until(()=>fixture.workflow&&document.querySelector('.workflow-node[data-name="Text"]')&&fixture.workflow.find('__start__'))`);
  await page('fixture.workflow.stopPolling()');
  assert.deepEqual(await page('fixture.errorDetails.length?fixture.errorDetails:fixture.data.errors'), [], 'workflow initialization');

  await test('the run dialog offers an empty start time with seconds whose native minimum is the current second', async () => {
    const result = await page(`(async()=>{const before=Date.now();await fixture.openDialog();const input=fixture.startInput();const label=document.querySelector('label[for="run-start-input"]');const hint=document.querySelector('[data-i18n="Leave empty to start immediately."]');const clear=document.getElementById('run-start-clear');const min=input.min;const after=Date.now();return{open:fixture.dialog().open,type:input.type,step:input.step,value:input.value,min,minLocal:fixture.local(new Date(before)),minParsed:new Date(min).getTime(),before,after,label:label.textContent.trim(),hint:hint.textContent.trim(),clear:clear.textContent.trim(),clearType:clear.type,error:fixture.startError(),id:document.getElementById('run-id-input').value,color:document.getElementById('run-color-input').value,order:[...fixture.dialog().querySelectorAll('label,input,p,button')].map(el=>el.id||el.getAttribute('for')||el.dataset.i18n||el.tagName)}})()`);
    assert.equal(result.open, true); assert.equal(result.type, 'datetime-local'); assert.equal(result.step, '1'); assert.equal(result.value, '');
    assert.match(result.min, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
    assert.ok(result.minParsed >= result.before - 1000 && result.minParsed <= result.after, `min ${result.min} not within [${result.before}, ${result.after}]`);
    assert.equal(result.label, 'Ora di avvio'); assert.equal(result.hint, 'Lascia vuoto per avviare subito.'); assert.equal(result.clear, 'Azzera'); assert.equal(result.clearType, 'button');
    assert.equal(result.error, ''); assert.match(result.id, /^\d+$/); assert.match(result.color, /^#[0-9a-f]{6}$/);
    const order = result.order.join(',');
    assert.ok(order.indexOf('run-color-input') < order.indexOf('run-start-input') && order.indexOf('run-start-input') < order.indexOf('run-dialog-cancel'), order);
  });
  await test('confirming without a start time keeps the immediate start', async () => {
    const result = await page(`(async()=>{const id=document.getElementById('run-id-input').value;const color=document.getElementById('run-color-input').value;await fixture.confirm();await fixture.until(()=>fixture.workflowRuns.length===1);return{id,color,runs:fixture.workflowRuns,open:fixture.dialog().open,errors:fixture.errorDialogs}})()`);
    assert.deepEqual(result.runs, [[result.id, result.color, '<undefined>']]); assert.equal(result.open, false); assert.deepEqual(result.errors, []);
  });
  await test('a past start time is refused with a localized message and no execution starts', async () => {
    const result = await page(`(async()=>{await fixture.openDialog();const value=fixture.setStart(fixture.local(new Date(Date.now()-60000)));await fixture.confirm();return{value,error:fixture.startError(),open:fixture.dialog().open,runs:fixture.workflowRuns.length,focused:document.activeElement===fixture.startInput(),errors:fixture.errorDialogs.length,idError:document.getElementById('run-id-error').classList.contains('hidden')}})()`);
    assert.match(result.value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/); assert.equal(result.error, 'L\u2019ora di avvio deve essere nel futuro.'); assert.equal(result.open, true); assert.equal(result.runs, 1); assert.equal(result.focused, true); assert.equal(result.errors, 0); assert.equal(result.idError, true);
  });
  await test('the current second counts as past and typing clears the message', async () => {
    const result = await page(`(async()=>{fixture.setStart(fixture.local(new Date()));await fixture.confirm();const error=fixture.startError();fixture.setStart(fixture.local(new Date(Date.now()+3600000)));return{error,cleared:fixture.startError(),runs:fixture.workflowRuns.length,open:fixture.dialog().open}})()`);
    assert.equal(result.error, 'L\u2019ora di avvio deve essere nel futuro.'); assert.equal(result.cleared, ''); assert.equal(result.runs, 1); assert.equal(result.open, true);
  });
  await test('Clear empties the field, hides a pending error and refocuses the input', async () => {
    const result = await page(`(async()=>{fixture.setStart(fixture.local(new Date(Date.now()-5000)));await fixture.confirm();const before=fixture.startError();document.getElementById('run-start-clear').click();await fixture.settle();return{before,value:fixture.startInput().value,error:fixture.startError(),focused:document.activeElement===fixture.startInput(),open:fixture.dialog().open}})()`);
    assert.notEqual(result.before, ''); assert.equal(result.value, ''); assert.equal(result.error, ''); assert.equal(result.focused, true); assert.equal(result.open, true);
  });
  await test('a future start time with seconds is sent to the engine as UTC ISO text without milliseconds', async () => {
    const result = await page(`(async()=>{const target=new Date(Date.now()+90000);target.setMilliseconds(0);const local=fixture.local(target);fixture.setStart(local);const id=document.getElementById('run-id-input').value;const color=document.getElementById('run-color-input').value;await fixture.confirm();await fixture.until(()=>fixture.workflowRuns.length===2);return{local,expected:target.toISOString().replace(/\\.000Z$/,'Z'),call:fixture.workflowRuns[1],id,color,open:fixture.dialog().open,errors:fixture.errorDialogs}})()`);
    assert.deepEqual(result.call, [result.id, result.color, result.expected]); assert.match(result.call[2], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/); assert.equal(result.open, false); assert.deepEqual(result.errors, []);
  });
  await test('reopening the dialog starts from an empty field with a refreshed minimum', async () => {
    const result = await page(`(async()=>{await fixture.openDialog();const first=fixture.startInput().min;fixture.setStart(fixture.local(new Date(Date.now()+120000)));await fixture.closeDialog();await new Promise(resolve=>setTimeout(resolve,1100));await fixture.openDialog();return{first,second:fixture.startInput().min,value:fixture.startInput().value,error:fixture.startError()}})()`);
    assert.ok(result.second > result.first, `${result.second} > ${result.first}`); assert.equal(result.value, ''); assert.equal(result.error, '');
  });
  await test('Enter inside the start time field confirms the dialog', async () => {
    await page(`(()=>{fixture.setStart(fixture.local(new Date(Date.now()+300000)));fixture.startInput().focus();})()`);
    await key('Enter');
    const result = await page(`(async()=>{await fixture.until(()=>fixture.workflowRuns.length===3);return{open:fixture.dialog().open,startAt:fixture.workflowRuns[2][2]}})()`);
    assert.equal(result.open, false); assert.match(result.startAt, /Z$/);
  });
  await test('scheduled executions show their start time, can be stopped and light up the Start node', async () => {
    const result = await page(`(async()=>{fixture.runs=[{id:'Later',status:'scheduled',color:'#3b82f6',node:null,nodes:[],start_at:'2030-01-01T09:30:15Z',agents:{}},{id:'Active',status:'running',color:'#22c55e',node:'Text',nodes:['Text'],agents:{}},{id:'Done',status:'ok',color:'#a855f7'}];await fixture.workflow.poll();await fixture.workflow.openRuns();await fixture.until(()=>document.getElementById('runs-dialog').open&&fixture.row('Later'));const status=fixture.row('Later').querySelector('.run-list-status').textContent;const expected=new Date('2030-01-01T09:30:15Z').toLocaleString('it',{dateStyle:'medium',timeStyle:'medium'});const stop=fixture.row('Later').querySelector('.run-stop-icon')?.closest('button');const activeStop=fixture.row('Active').querySelector('.run-stop-icon')?.closest('button');const doneStop=fixture.row('Done').querySelector('.run-stop-icon');stop.click();await fixture.settle();await fixture.until(()=>fixture.stops.length===1);return{status,expected,stopLabel:stop.getAttribute('aria-label'),activeStop:!!activeStop,doneStop:!!doneStop,stops:fixture.stops,startLights:fixture.lights('__start__'),textLights:fixture.lights('Text'),activeStatus:fixture.row('Active').querySelector('.run-list-status').textContent}})()`);
    assert.equal(result.status, `Programmata per ${result.expected}`); assert.match(result.expected, /2030/); assert.match(result.expected, /15/);
    assert.equal(result.stopLabel, 'Stop'); assert.equal(result.activeStop, true); assert.equal(result.doneStop, false); assert.deepEqual(result.stops, ['Later']);
    assert.equal(result.startLights.length, 1); assert.equal(result.startLights[0].color, 'rgb(59, 130, 246)'); assert.equal(result.startLights[0].title, `Later \u00b7 ${result.expected}`);
    assert.deepEqual(result.textLights.map(light => light.title), ['Active']); assert.equal(result.activeStatus, 'Esecuzione in corso...');
  });
  await test('a scheduled run whose process died is shown as a failure without a Start light', async () => {
    const result = await page(`(async()=>{fixture.runs=[{id:'Later',status:'error',color:'#3b82f6',error:'Process ended unexpectedly.',start_at:'2030-01-01T09:30:15Z'}];await fixture.workflow.poll();await fixture.until(()=>fixture.row('Later')&&!fixture.row('Later').querySelector('.run-stop-icon'));return{status:fixture.row('Later').querySelector('.run-list-status').textContent,info:!!fixture.row('Later').querySelector('.run-error-info'),startLights:fixture.lights('__start__')}})()`);
    assert.equal(result.status, 'Esecuzione non riuscita.'); assert.equal(result.info, true); assert.deepEqual(result.startLights, []);
  });
  await test('switching the language re-labels the dialog and the executions list', async () => {
    const result = await page(`(async()=>{fixture.runs=[{id:'Later',status:'scheduled',color:'#3b82f6',start_at:'2030-01-01T09:30:15Z',agents:{}}];fixture.language='en';window.dispatchEvent(new Event('YAAM:language-changed'));await fixture.settle();await fixture.workflow.poll();await fixture.until(()=>fixture.row('Later')&&fixture.row('Later').querySelector('.run-list-status').textContent.startsWith('Scheduled'));const status=fixture.row('Later').querySelector('.run-list-status').textContent;const expected=new Date('2030-01-01T09:30:15Z').toLocaleString('en',{dateStyle:'medium',timeStyle:'medium'});document.getElementById('runs-dialog').close();await fixture.openDialog();const label=document.querySelector('label[for="run-start-input"]').textContent.trim();const hint=document.querySelector('[data-i18n="Leave empty to start immediately."]').textContent.trim();const clear=document.getElementById('run-start-clear').textContent.trim();fixture.setStart(fixture.local(new Date(Date.now()-60000)));await fixture.confirm();const error=fixture.startError();await fixture.closeDialog();fixture.language='it';window.dispatchEvent(new Event('YAAM:language-changed'));await fixture.settle();return{status,expected,label,hint,clear,error}})()`);
    assert.equal(result.status, `Scheduled for ${result.expected}`); assert.equal(result.label, 'Start time'); assert.equal(result.hint, 'Leave empty to start immediately.'); assert.equal(result.clear, 'Clear'); assert.equal(result.error, 'The start time must be in the future.');
  });
  await test('the start time field fits the dialog in light and dark themes', async () => {
    await page(`(async()=>{await fixture.openDialog();fixture.setStart(fixture.local(new Date(Date.now()+60000)));})()`);
    const result = await page(`(()=>{const box=document.querySelector('#run-dialog .modal-box').getBoundingClientRect();const input=fixture.startInput().getBoundingClientRect();const clear=document.getElementById('run-start-clear').getBoundingClientRect();const error=document.getElementById('run-start-error');return{fits:input.left>=box.left&&input.right<=box.right&&clear.right<=box.right&&clear.left>=input.right,overflow:document.querySelector('#run-dialog .modal-box').scrollWidth>document.querySelector('#run-dialog .modal-box').clientWidth+1,inputHeight:input.height,visible:fixture.startInput().checkVisibility(),errorHidden:error.classList.contains('hidden')}})()`);
    assert.equal(result.fits, true); assert.equal(result.overflow, false); assert.ok(result.inputHeight >= 28); assert.equal(result.visible, true); assert.equal(result.errorHidden, true);
    for (const theme of ['light', 'dark']) {
      await page(`(async()=>{document.documentElement.dataset.theme='${theme}';await fixture.settle();await new Promise(resolve=>setTimeout(resolve,300));})()`);
      fs.writeFileSync(path.join(scratch, `run-schedule-${theme}.png`), (await win.webContents.capturePage()).toPNG());
      // The native calendar icon must contrast with the field in the app theme, whatever the OS appearance.
      const rect = await page(`(()=>{const r=fixture.startInput().getBoundingClientRect();return{x:Math.round(r.left),y:Math.round(r.top),width:Math.round(r.width),height:Math.round(r.height)}})()`);
      const image = await win.webContents.capturePage(rect), size = image.getSize(), bitmap = image.toBitmap();
      const pixel = (x, y) => { const i = (y * size.width + x) * 4; return [bitmap[i], bitmap[i + 1], bitmap[i + 2]]; };
      const background = pixel(Math.round(size.width * 0.5), Math.round(size.height * 0.5));
      let differing = 0, sampled = 0;
      for (let y = Math.round(size.height * 0.2); y < Math.round(size.height * 0.8); y++) for (let x = Math.round(size.width * 0.86); x < Math.round(size.width * 0.98); x++) { sampled++; const p = pixel(x, y); if (Math.max(...p.map((v, i) => Math.abs(v - background[i]))) > 60) differing++; }
      assert.ok(sampled > 100 && differing / sampled > 0.02, `calendar icon not visible in ${theme} theme (${differing}/${sampled})`);
    }
    await page('fixture.closeDialog()');
  });
  await test('no scripts, provider processes, external resources or renderer errors were triggered', async () => {
    assert.deepEqual(await page('fixture.errorDetails'), []); assert.deepEqual(await page('fixture.data.errors'), []); assert.deepEqual(await page('fixture.data.calls'), []); assert.deepEqual(networkRequests, []);
  });
  process.stdout.write(JSON.stringify({ total, passed: total - failures.length, failures, screenshots: scratch }, null, 2) + '\n');
  win.destroy(); app.exit(failures.length ? 1 : 0);
}

main().catch(error => { process.stderr.write(`${error.stack}\n`); app.exit(1); });
