/* Real renderer and Python transport in a hidden, isolated YAAM instance. */
const assert = require('node:assert/strict');
const path = require('node:path');
const { launch } = require('./code-editor-app.cjs');
const NB = require('../src/shared/notebook');
const fixture = require('./fixtures/notebook-fonts.json');
const cell = source => Object.assign(NB.cell('markdown'), { source });
const notebook = NB.empty();
notebook.cells = [cell(fixture.source), cell('`<font color=red>literal</font>`\n\n<font color="red;position:fixed" onmouseover="bad()">safe</font>\n\n<font color=blue>**OCaml** $x^2$ <a href="https://example.org">link</a></font>')];
const app = launch({ files: { 'fonts.ipynb': NB.serialize(notebook), 'other.ipynb': NB.serialize(NB.empty()) }, language: 'it', theme: 'dark', width: 1600, height: 1000 });
const { page, until } = app;
const action = name => page(`document.querySelector('[data-notebook-action="${name}"]').click(); 0`);
const open = name => page(`window.YAAMCode.open(${JSON.stringify(name)})`);
const colors = () => page(`[...document.querySelector('.notebook-markdown').querySelectorAll('span[style]')].map(e=>[e.textContent,getComputedStyle(e).color])`);
const settled = () => until(() => page(`document.querySelector('.code-notebook').dataset.paginating==='false'`), 'pagination', 30000);
const expected = color => [[fixture.title, color], ['cuore funzionale', color]];
let passed = 0;
const check = async (name, fn) => { await fn(); console.log(`ok ${++passed} - ${name}`); };
(async () => {
  const watchdog = setTimeout(() => { console.error('Notebook font timeout'); app.app.exit(1); }, 120000);
  try {
    await app.start(); await page(`document.getElementById('nav-code').click()`); await open('fonts.ipynb');
    await until(() => page(`Boolean(document.querySelector('.notebook-markdown h1'))`));
    await check('the screenshot text is red in document view, with no visible HTML tags', async () => {
      assert.deepEqual(await colors(), expected('rgb(255, 0, 0)'));
      assert.equal(await page(`document.querySelector('.notebook-markdown h1').textContent`), fixture.title);
      assert.doesNotMatch(await page(`document.querySelector('.notebook-markdown').textContent`), /<\/?font/);
      assert.equal(await page(`document.querySelector('.notebook-markdown strong').textContent`), 'ricorsione');
      assert.equal(await page(`window.YAAMCode.hasUnsavedChanges`), false);
      assert.equal(app.read('fonts.ipynb'), NB.serialize(notebook));
    });
    await check('colors survive presentation and light/dark themes', async () => {
      await action('present'); await settled();
      assert.deepEqual(await colors(), expected('rgb(255, 0, 0)'));
      await app.screenshot(path.join(app.scratch, 'notebook-fonts-dark-it.png'));
      await page(`document.documentElement.setAttribute('data-theme','light'); 0`);
      assert.deepEqual(await colors(), expected('rgb(255, 0, 0)'));
      await page(`document.documentElement.setAttribute('data-theme','dark'); 0`);
      await action('exit-presentation');
    });
    await check('code stays literal, unsafe attributes stay inert, and math and links still render', async () => {
      assert.equal(await page(`document.querySelectorAll('.notebook-markdown')[1].querySelector('code').textContent`), '<font color=red>literal</font>');
      assert.equal(await page(`document.querySelectorAll('.notebook-markdown [onmouseover], .notebook-markdown [style*="position"], .notebook-markdown font').length`), 0);
      assert.equal(await page(`document.querySelectorAll('.notebook-markdown')[1].querySelector('span[style="color:blue"] strong').textContent`), 'OCaml');
      assert.equal(await page(`document.querySelectorAll('.notebook-markdown')[1].querySelector('a').getAttribute('href')`), 'https://example.org');
      assert.equal(await page(`document.querySelectorAll('.notebook-markdown .katex').length`), 1);
      assert.equal(await page(`document.querySelectorAll('.katex-error, .markdown-render-fallback').length`), 0);
    });
    await check('editing and saving a color preserves the original notebook markup', async () => {
      const edited = fixture.source.replaceAll('red', '#008000');
      await action('edit-cell');
      await page(`monaco.editor.getEditors().find(e=>e.getDomNode()?.closest('.notebook-cell')===document.querySelector('.notebook-cell')).getModel().setValue(${JSON.stringify(edited)}); 0`);
      await action('run-cell');
      assert.deepEqual(await colors(), expected('rgb(0, 128, 0)'));
      await page(`window.YAAMCode.saveAll()`);
      assert.equal(NB.source(JSON.parse(app.read('fonts.ipynb')).cells[0].source), edited);
      await open('other.ipynb'); await open('fonts.ipynb');
      assert.deepEqual(await colors(), expected('rgb(0, 128, 0)'));
      assert.equal(await page(`window.YAAMCode.hasUnsavedChanges`), false);
    });
    assert.deepEqual(app.native.consoleErrors, []);
    console.log(`${passed}/${passed} notebook font scenarios passed; scratch: ${app.scratch}`);
  } catch (error) {
    console.error(error.stack || error); console.error(app.native.consoleErrors); process.exitCode = 1;
  } finally { clearTimeout(watchdog); app.app.exit(process.exitCode || 0); }
})();
