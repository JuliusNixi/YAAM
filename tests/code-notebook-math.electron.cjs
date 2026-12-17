/* Real renderer/transport, isolated profile and project; no kernels needed. */
const assert = require('node:assert/strict');
const path = require('node:path');
const { launch } = require('./code-editor-app.cjs');
const NB = require('../src/shared/notebook');
const fixture = require('./fixtures/notebook-math.json');
const cell = source => Object.assign(NB.cell('markdown'), { source });
const notebook = NB.empty();
notebook.cells = [cell(fixture.definition), cell(fixture.uses), cell(fixture.steps)];
const lazy = NB.empty();
lazy.cells = [cell('$\\newcommand{\\label}{FIRST}$'),
  ...Array.from({ length: 24 }, (_, i) => cell(`## Section ${i}\n\n` + 'Paragraph.\n\n'.repeat(8))), cell('$\\label$')];
const other = NB.empty(); other.cells = [cell('$\\encode{x}$')];
const app = launch({ files: { 'math.ipynb': NB.serialize(notebook), 'lazy.ipynb': NB.serialize(lazy), 'other.ipynb': NB.serialize(other) }, language: 'it', theme: 'dark', width: 1600, height: 1000 });
const { page, until } = app;
const action = name => page(`document.querySelector('[data-notebook-action="${name}"]').click(); 0`);
const cellAction = (i, name) => page(`document.querySelectorAll('.notebook-cell')[${i}].querySelector('[data-notebook-action="${name}"]').click(); 0`);
const open = name => page(`window.YAAMCode.open(${JSON.stringify(name)})`);
const errors = () => page(`[...document.querySelectorAll('.notebook-markdown .katex-error, .notebook-markdown .katex-fallback, .notebook-markdown [style]')].filter(e=>e.matches('.katex-error, .katex-fallback') || /color:\\s*(?:#cc0000|red)/.test(e.getAttribute('style'))).map(e=>e.textContent)`);
const settled = () => until(() => page(`document.querySelector('.code-notebook').dataset.paginating==='false'`), 'pagination', 30000);
let passed = 0;
const check = async (name, fn) => { await fn(); console.log(`ok ${++passed} - ${name}`); };
(async () => {
  const watchdog = setTimeout(() => { console.error('Notebook math timeout'); app.app.exit(1); }, 120000);
  try {
    await app.start(); await page(`document.getElementById('nav-code').click()`); await open('math.ipynb');
    await until(() => page(`document.querySelectorAll('.notebook-markdown .katex').length>10`));
    await check('the exact OCaml cells render without red TeX errors and with a bold label', async () => {
      assert.deepEqual(await errors(), []);
      assert.equal(await page(`document.querySelector('.notebook-markdown strong').textContent`), 'Definizione [Encoding λ-calcolo in OCaml].');
      assert.equal(await page(`window.YAAMCode.hasUnsavedChanges`), false);
      assert.equal(app.read('math.ipynb'), NB.serialize(notebook));
    });
    await check('formulas remain correct in presentation and after reopening the notebook', async () => {
      await action('present'); await settled();
      assert.deepEqual(await errors(), []);
      await app.screenshot(path.join(app.scratch, 'notebook-math-dark-it.png'));
      await action('exit-presentation'); await open('other.ipynb');
      assert.notDeepEqual(await errors(), [], 'a second notebook cannot inherit encode');
      await open('math.ipynb'); assert.deepEqual(await errors(), []);
    });
    await check('lazy cells can use definitions above the viewport', async () => {
      await open('lazy.ipynb');
      await until(() => page(`(() => {
        const cell = document.querySelectorAll('.notebook-cell')[25];
        cell?.scrollIntoView({ block: 'center' });
        return Boolean(cell?.querySelector('.notebook-markdown .katex'));
      })()`), 'lazy formula');
      assert.equal(await page(`document.querySelectorAll('.notebook-markdown')[25].textContent`), 'FIRST');
      assert.deepEqual(await errors(), []);
    });
    await check('editing a definition refreshes an already rendered dependent cell', async () => {
      await cellAction(0, 'edit-cell');
      await page(`monaco.editor.getEditors().find(e=>e.getDomNode()?.closest('.notebook-cell')===document.querySelector('.notebook-cell')).getModel().setValue('$\\\\newcommand{\\\\label}{EDITED}$'); 0`);
      await until(() => page(`document.querySelectorAll('.notebook-markdown')[25].textContent==='EDITED'`));
      await cellAction(0, 'run-cell'); assert.deepEqual(await errors(), []);
      await page(`window.YAAMCode.saveAll()`);
    });
    await check('moving and deleting the definition invalidates later formulas', async () => {
      for (let i = 0; i < 25; i++) await cellAction(i, 'move-down');
      assert.notDeepEqual(await errors(), [], 'a definition below the use is unavailable');
      await cellAction(25, 'move-up'); assert.deepEqual(await errors(), []);
      await cellAction(24, 'delete-cell'); assert.notDeepEqual(await errors(), []);
      await page(`window.YAAMCode.saveAll()`);
    });
    assert.deepEqual(app.native.consoleErrors, []);
    console.log(`${passed}/${passed} notebook math scenarios passed; scratch: ${app.scratch}`);
  } catch (error) {
    console.error(error.stack || error); console.error(app.native.consoleErrors);
    console.error(await page(`(()=>{const s=document.querySelector('.notebook-cells'),c=document.querySelector('.notebook-cell:last-child');return {scroll:[s?.scrollTop,s?.clientHeight,s?.scrollHeight],last:c?.textContent,rect:c?.getBoundingClientRect().toJSON(),math:document.querySelectorAll('.notebook-markdown .katex').length}})()`));
    process.exitCode = 1;
  }
  finally { clearTimeout(watchdog); app.app.exit(process.exitCode || 0); }
})();
