/* Inline HTML sizing: real isolated iframes and preload IPC, synthetic files. */
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createOutputPreviews, guardOutputPreviewNavigation } = require('../src/main/output-preview');

const scratch = fs.mkdtempSync(path.join(process.env.YAAM_TEST_TMP || os.tmpdir(), 'YAAM-preview-height-'));
app.setPath('userData', path.join(scratch, 'user-data'));
app.setPath('sessionData', path.join(scratch, 'session-data'));
app.commandLine.appendSwitch('disable-background-networking');
app.on('window-all-closed', () => {});
let win;
const page = code => win.webContents.executeJavaScript(code, true);
const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
async function until(check, message, timeout = 8000) {
  const end = Date.now() + timeout;
  while (!await check()) {
    if (Date.now() > end) throw new Error(message);
    await pause(25);
  }
}
const frame = () => win.webContents.mainFrame.frames.find(item => item.name.startsWith('YAAM-output-preview-'));
const height = () => page(`document.querySelector('.markdown-artifact-frame')?.getBoundingClientRect().height || 0`);

app.whenReady().then(async () => {
  const project = path.join(scratch, 'project');
  fs.mkdirSync(project);
  const load = createOutputPreviews({ getProjectRoot: () => project });
  ipcMain.handle('output:preview', (event, source) => {
    assert.equal(event.senderFrame, event.sender.mainFrame);
    return load(source);
  });
  const renderer = path.resolve(__dirname, '../src/renderer');
  const script = process.env.YAAM_HEIGHT_RENDERER || path.join(renderer, 'js/output-preview.js');
  fs.writeFileSync(path.join(scratch, 'preview.html'), `<!doctype html><html data-theme="light"><head><base href="${pathToFileURL(renderer + path.sep)}"><link rel="stylesheet" href="styles.css"><style>body{margin:0}#surface{width:100%;min-width:0}.markdown-artifact-preview{margin:0}</style></head><body><main id="surface" class="markdown-body"></main><script src="${pathToFileURL(script)}"></script></body></html>`);
  win = new BrowserWindow({ show: false, width: 700, height: 850, useContentSize: true, webPreferences: {
    preload: path.resolve(__dirname, '../src/main/preload.js'), contextIsolation: true,
    nodeIntegration: false, sandbox: true, backgroundThrottling: false,
  } });
  guardOutputPreviewNavigation(win.webContents);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  await win.loadFile(path.join(scratch, 'preview.html'));

  async function show(name, contents, width = 700, extension = 'html') {
    win.setContentSize(width, 850);
    const source = path.join(project, `${name}.${extension}`);
    fs.writeFileSync(source, contents);
    await page(`(() => {
      const figure = document.createElement('figure');
      figure.className = 'markdown-artifact-preview'; figure.dataset.previewPath = ${JSON.stringify(source)};
      figure.innerHTML = '<figcaption>Fixture</figcaption><div class="markdown-artifact-stage"><p class="markdown-preview-status" role="status">Loading...</p></div>';
      document.getElementById('surface').replaceChildren(figure);
      scrollTo(0,0);
    })()`);
    await until(() => page(`Boolean(document.querySelector('.markdown-artifact-frame') && document.querySelector('.markdown-artifact-preview').getAttribute('aria-busy') === 'false' && document.querySelector('.markdown-preview-status').hidden)`), `${name}: ready`);
    assert.equal(await page(`document.querySelector('iframe').contentDocument === null`), true);
    assert.equal(fs.readFileSync(source, 'utf8'), contents, 'The original file must not be rewritten');
  }
  async function stable(label, max = 1400) {
    const values = [];
    for (let attempt = 0; attempt < 40; attempt += 1) {
      values.push(await height());
      if (values.length >= 6) {
        const tail = values.slice(-6);
        if (tail.every(value => value > 0 && Math.abs(value - tail[0]) <= 1)) {
          assert.ok(tail[0] <= max, `${label}: excessive blank height ${tail[0]} > ${max}`);
          return tail[0];
        }
      }
      await pause(75);
    }
    assert.fail(`${label}: height keeps expanding: ${values.join(', ')}`);
  }
  async function noClipping(selector = '#content') {
    const metrics = await frame().executeJavaScript(`(() => {const el=document.querySelector(${JSON.stringify(selector)});const rect=el.getBoundingClientRect();return {top:rect.top,bottom:rect.bottom,innerHeight,scrollHeight:document.scrollingElement.scrollHeight,scrollWidth:document.scrollingElement.scrollWidth,innerWidth};})()`);
    assert.ok(metrics.top >= -1, JSON.stringify(metrics));
    assert.ok(metrics.bottom <= metrics.innerHeight + 1, `Content clipped: ${JSON.stringify(metrics)}`);
    assert.ok(metrics.scrollWidth <= metrics.innerWidth + 1, `Horizontal overflow: ${JSON.stringify(metrics)}`);
  }
  const failures = [];
  async function test(name, run) {
    try { await run(); process.stdout.write(`PASS ${name}\n`); }
    catch (error) {
      failures.push({ name, error });
      process.stderr.write(`FAIL ${name}: ${error.stack || error}\n`);
      if (!process.env.YAAM_HEIGHT_COLLECT) throw error;
    }
  }

  await test('wide CSV headers stay readable and the last cell is reachable within the preview', async () => {
    const headers = ['id', 'codice_record', 'nome', 'cognome', 'email', 'telefono', 'eta',
      'citta', 'regione', 'cap', 'data_registrazione', 'categoria', 'prodotto', 'quantita',
      'prezzo_unitario', 'sconto_percentuale', 'importo_totale', 'metodo_pagamento', 'stato_ordine', 'valutazione'];
    const rows = Array.from({ length: 100 }, (_, i) => headers.map(key => `${key}_${i + 1}`));
    rows[0][4] = 'cliente.esempio@example.org';
    rows[1][12] = 'x'.repeat(500);
    const csv = [headers, ...rows].map(row => row.join(',')).join('\n');
    for (const width of [700, 320]) {
      await show('dati_casuali', csv, width, 'csv');
      const layout = await frame().executeJavaScript(`(() => {
        const scroll = document.querySelector('.YAAM-table-scroll');
        const table = scroll.querySelector('table');
        const singleLine = cell => {
          const range = document.createRange();
          range.selectNodeContents(cell);
          return range.getClientRects().length === 1;
        };
        scroll.scrollTo(scroll.scrollWidth, scroll.scrollHeight);
        const last = table.rows[100].cells[19];
        const cell = last.getBoundingClientRect(), box = scroll.getBoundingClientRect();
        return {
          readable: [...table.rows[0].cells, table.rows[1].cells[4]].every(singleLine),
          longValueWraps: !singleLine(table.rows[2].cells[12]) && table.rows[2].cells[12].offsetWidth <= innerWidth,
          innerScroll: scroll.scrollLeft > 0 && scroll.scrollTop > 0,
          fitsFrame: document.documentElement.scrollWidth <= innerWidth,
          lastVisible: cell.left >= box.left && cell.right <= box.right + 1 &&
            cell.top >= box.top && cell.bottom <= box.bottom + 1,
          lastValue: last.textContent,
        };
      })()`);
      assert.deepEqual(layout, { readable: true, longValueWraps: true, innerScroll: true,
        fitsFrame: true, lastVisible: true, lastValue: 'valutazione_100' }, `CSV layout at ${width}px`);
    }
  });

  for (const [name, css] of [
    ['min-height-viewport', 'body{min-height:100vh}'],
    ['height-percent', 'html,body{height:100%}'],
    ['viewport-padding', 'body{min-height:100vh;box-sizing:content-box;padding:28px}'],
    ['nested-viewport', 'body{padding:20px}#content{min-height:100vh;padding:12px}'],
  ]) await test(`${name}: no self-amplifying height`, async () => {
    await show(name, `<style>${css}</style><main id="content"><p>Short visualization</p><button>Working control</button></main>`);
    await stable(name, 650);
    await noClipping('#content button');
    const first = await height(); await pause(500);
    assert.ok(Math.abs(await height() - first) <= 1, 'A settled preview must remain settled');
  });

  if (process.env.YAAM_HEIGHT_REAL_HTML) await test('reported valley HTML stays stable with animations, at 700px and 320px', async () => {
    const html = fs.readFileSync(process.env.YAAM_HEIGHT_REAL_HTML, 'utf8');
    for (const width of [700, 320]) {
      await show(`reported-${width}`, html, width);
      await stable(`reported-${width}`, 650);
      await noClipping('.card');
      const before = await height(); await pause(700);
      assert.ok(Math.abs(await height() - before) <= 1, 'Decorative animations must not grow the iframe');
    }
    assert.equal(fs.readFileSync(process.env.YAAM_HEIGHT_REAL_HTML, 'utf8'), html);
  });

  await test('natural content uses its height, preserving body margins and padding', async () => {
    await show('natural', '<style>body{margin:12px;padding:20px}#content{height:220px;background:lightblue}</style><main id="content">Natural-height visualization</main>');
    const actual = await stable('natural', 330);
    assert.ok(actual >= 284, `Bottom padding/margins missing: ${actual}`);
    await noClipping();
  });

  await test('real content growth and shrinkage continue after initial settlement', async () => {
    await show('dynamic', '<style>body{padding:16px}#content{height:210px}</style><main id="content"><button id="grow">Grow</button></main><script>document.querySelector("#grow").onclick=()=>{document.querySelector("#content").style.height="650px"}</script>');
    const before = await stable('dynamic-initial', 300);
    await frame().executeJavaScript('document.querySelector("#grow").click()');
    await until(async () => await height() > before + 350, 'Dynamic content must expand the preview');
    const expanded = await stable('dynamic-expanded', 720);
    await noClipping();
    await frame().executeJavaScript('document.querySelector("#content").style.height="180px"');
    await until(async () => await height() < expanded - 350, 'Dynamic content must shrink the preview');
    await stable('dynamic-shrunk', 250); await noClipping();
  });

  await test('content changes still resize after a viewport feedback loop is stopped', async () => {
    await show('dynamic-viewport', '<style>body{min-height:100vh;box-sizing:content-box;padding:20px}#content{height:100px}</style><main id="content">Dynamic viewport visualization</main>');
    const before = await stable('dynamic-viewport-initial', 650);
    await frame().executeJavaScript('document.querySelector("#content").style.height="900px"');
    await until(async () => await height() > before + 300, 'A previous feedback loop must not disable later content resizing');
    await stable('dynamic-viewport-expanded', 1000); await noClipping();
    await frame().executeJavaScript('document.body.style.minHeight="0";document.querySelector("#content").style.height="180px"');
    await until(async () => await height() < 300, 'Switching back to natural sizing must shrink the frame');
    await stable('dynamic-viewport-natural', 250); await noClipping();
    const natural = await height();
    await page('window.parked=document.querySelector("figure");window.parked.remove()'); await pause(75);
    await page('document.getElementById("surface").append(window.parked)');
    await until(() => page('document.querySelector("figure").getAttribute("aria-busy")==="false" && Boolean(document.querySelector("iframe"))'), 'Reattached preview must hydrate again');
    const reopened = await stable('dynamic-viewport-reopened', 650);
    assert.ok(reopened > natural, 'Reopening loads the original viewport-sized document, not obsolete geometry');
  });

  await test('long content stays bounded and its end remains scrollable', async () => {
    await show('long', '<style>body{padding:16px}#content{height:2300px;position:relative}#end{position:absolute;bottom:0;height:30px}</style><main id="content">Long visualization<div id="end">Last content</div></main>');
    assert.equal(await stable('long'), 1400);
    const atEnd = await frame().executeJavaScript('scrollTo(0,document.scrollingElement.scrollHeight); new Promise(resolve=>requestAnimationFrame(()=>resolve({top:document.querySelector("#end").getBoundingClientRect().top,bottom:document.querySelector("#end").getBoundingClientRect().bottom,innerHeight,scrollY})))');
    assert.ok(atEnd.scrollY > 500); assert.ok(atEnd.top >= 0 && atEnd.bottom <= atEnd.innerHeight, JSON.stringify(atEnd));
  });

  await test('narrow wrapping expands and widening contracts without a feedback loop', async () => {
    await show('responsive', `<style>body{padding:16px}#content{font:20px/1.5 system-ui}</style><main id="content">${'A responsive visualization keeps all its labels readable. '.repeat(18)}</main>`);
    const wide = await stable('responsive-wide'); await noClipping();
    win.setContentSize(320, 850);
    await until(async () => await frame().executeJavaScript('innerWidth') < 330, 'Frame must follow the 320px pane');
    const narrow = await stable('responsive-narrow');
    assert.ok(narrow > wide + 100, `Text must wrap into additional lines: ${wide}, ${narrow}`); await noClipping();
    win.setContentSize(700, 850);
    await until(async () => await height() < narrow - 100, 'Wider pane must shrink wrapped content');
    assert.ok(Math.abs(await stable('responsive-wide-again') - wide) <= 2); await noClipping();
  });

  await test('reopening a parked viewport layout starts at the same stable size', async () => {
    await show('reopen', '<style>body{min-height:100vh;padding:24px}#content{min-height:180px}</style><main id="content">Retained visualization</main>', 320);
    const before = await stable('reopen-initial', 650);
    await page('window.parked=document.querySelector("figure");window.parked.remove()'); await pause(75);
    await page('document.getElementById("surface").append(window.parked)');
    await until(() => page('document.querySelector("figure").getAttribute("aria-busy")==="false" && Boolean(document.querySelector("iframe"))'), 'Reattached preview must hydrate again');
    const after = await stable('reopen-again', 650);
    assert.ok(Math.abs(after - before) <= 2, `${before} vs ${after}`); await noClipping();
  });

  assert.equal(failures.length, 0, `${failures.length} preview-height regressions failed`);
  win.destroy();
  await fsp.rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  app.exit(0);
}).catch(async error => {
  process.stderr.write(`${error.stack || error}\n`);
  if (win && !win.isDestroyed()) win.destroy();
  await fsp.rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  app.exit(1);
});
