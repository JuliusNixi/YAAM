/* Real pointer events in an isolated YAAM project/profile, including the
 * one-pixel movements that used to repeatedly hide and recreate the tooltip. */
const assert = require('node:assert/strict');
const path = require('node:path');
const { launch } = require('./code-editor-app.cjs');
const NB = require('../src/shared/notebook');
const notebook = NB.empty();
notebook.cells = [
  Object.assign(NB.cell('markdown'), { source: "## Introduzione a OCaml\n\nPer introdurre OCaml è bene partire dai suoi antenati:\n\n**ML (Meta Language)** prodotto da Robin Milner nel 1972 e sviluppato negli anni '80\n\n- linguaggio funzionale *fortemente tipato* con avanzate funzionalità di \"type inference\"\n- prevede funzionalità caratteristiche della programmazione funzionale: funzioni come valori, variabili immutabili, polimorfismo, pattern matching, ..." }),
  Object.assign(NB.cell('code'), { source: 'let answer = 42;;\nprint_int answer;;' }),
];
notebook.metadata.language_info = { name: 'ocaml' };
const app = launch({ files: { 'hover.ipynb': NB.serialize(notebook) }, language: 'it', theme: 'dark', width: 1250, height: 900,
  beforeMain() {
    const kernels = require('../src/main/notebook-kernels'), create = kernels.createNotebookKernels;
    kernels.createNotebookKernels = (...args) => { const manager = create(...args); manager.kernels = async () => ({ ok: true, kernels: [] }); return manager; };
  },
});
const { page, until } = app;
const mouse = (type, point) => app.win.webContents.sendInputEvent({ type, ...point, ...(type === 'mouseMove' ? {} : { button: 'left', clickCount: 1 }) });
let passed = 0;
async function check(name, index = 0) {
  mouse('mouseMove', { x: 20, y: 20 });
  await page(`(() => {
    window.cell = document.querySelectorAll('.notebook-cells > .notebook-cell')[${index}];
    cell.scrollIntoView({block:'nearest'});
    if (cell.querySelector('.notebook-cell-editor').hidden) cell.querySelector('.notebook-markdown').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));
    cell.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));
    window.editor = monaco.editor.getEditors().find(e=>e.getDomNode()?.closest('.notebook-cell')===cell);
    editor.focus(); editor.getAction('actions.find').run();
  })()`);
  await until(() => page(`Boolean(cell.querySelector('.find-widget.visible'))`), 'find widget');
  await app.wait(350);
  const point = await page(`(() => { const r=cell.querySelector('.find-widget .codicon-widget-close').getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}; })()`);
  mouse('mouseMove', point);
  await until(() => page(`Array.from(document.querySelectorAll('.workbench-hover')).some(n=>n.clientHeight && n.textContent.includes('Escape'))`), 'close tooltip');
  await app.wait(200);
  const geometry = await page(`cell.getBoundingClientRect().toJSON()`);
  await page(`window.tip=Array.from(document.querySelectorAll('.workbench-hover')).find(n=>n.clientHeight && n.textContent.includes('Escape'));window.tipRect=tip.getBoundingClientRect().toJSON(); 0`);
  for (let i = 0; i < 24; i++) {
    const position = { x: point.x + i % 2, y: point.y };
    mouse('mouseMove', position); await app.wait(50);
    const state = await page(`(() => {
      const close=cell.querySelector('.find-widget .codicon-widget-close'),r=close.getBoundingClientRect(),t=tip.getBoundingClientRect();
      return {hit:close.contains(document.elementFromPoint(${position.x},${position.y})),same:tip.isConnected && tip.clientHeight>0,
        clear:t.bottom<=r.top || t.top>=r.bottom || t.right<=r.left || t.left>=r.right,
        rect:t.toJSON(),cell:cell.getBoundingClientRect().toJSON()};
    })()`);
    assert.equal(state.hit, true, `${name}: tooltip must never intercept the close button`);
    assert.equal(state.same, true, `${name}: tooltip must not disappear and get recreated`);
    assert.equal(state.clear, true, `${name}: tooltip must not overlap its trigger`);
    assert.deepEqual(state.rect, await page('tipRect'), `${name}: tooltip size and position must remain stable`);
    assert.deepEqual(state.cell, geometry, `${name}: hover must not move notebook content`);
  }
  if (passed === 0 || name.includes('presentation')) await app.screenshot(path.join(app.scratch, `${passed ? 'presentation' : 'dark'}-hover.png`));
  mouse('mouseDown', point); mouse('mouseUp', point);
  await until(() => page(`!cell.querySelector('.find-widget.visible')`), 'search closed with one click');
  assert.equal(await page(`cell.querySelector('.notebook-cell-actions').hidden`), !name.includes('expanded'));
  console.log(`ok ${++passed} - ${name}`);
}
(async () => {
  const watchdog = setTimeout(() => { console.error('Notebook hover test timeout'); app.app.exit(1); }, 90000);
  try {
    await app.start(); app.win.webContents.focus();
    await page(`document.getElementById('nav-code').click(); window.YAAMCode.open('hover.ipynb')`);
    await until(() => page(`Boolean(document.querySelector('.notebook-markdown h2'))`));
    await check('dark Markdown search at the right edge');
    await page(`cell.querySelector('[data-notebook-action="toggle-cell-actions"]').click(); 0`);
    await check('expanded toolbar anchors the tooltip to the editor');
    await page(`cell.querySelector('[data-notebook-action="toggle-cell-actions"]').click(); 0`);
    await check('short code cell search', 1);
    await page(`document.documentElement.dataset.theme='light'; 0`);
    await check('light Markdown search');
    app.win.setSize(1000, 900); await app.wait(250);
    await check('narrow notebook search');
    app.win.setSize(1250, 900); await app.wait(250);
    await page(`document.querySelector('[data-notebook-action="present"]').click(); 0`);
    await until(() => page(`document.querySelector('.code-notebook').dataset.paginating==='false'`), 'pagination');
    await check('presentation search');
    await page(`document.querySelector('[data-notebook-action="exit-presentation"]').click(); 0`);
    assert.equal(await page('window.YAAMCode.hasUnsavedChanges'), false);
    assert.equal(app.read('hover.ipynb'), NB.serialize(notebook));
    assert.deepEqual(app.native.consoleErrors, []);
    console.log(`${passed}/${passed} notebook hover scenarios passed; scratch: ${app.scratch}`);
  } catch (error) { console.error(error.stack || error); console.error(app.native.consoleErrors); process.exitCode = 1; }
  finally { clearTimeout(watchdog); app.app.exit(process.exitCode || 0); }
})();
