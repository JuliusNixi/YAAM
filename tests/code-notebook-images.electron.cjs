/* Real renderer/IPC, isolated project and hidden window. Optional real fixture
 * is read only and copied with its images into the test project. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { launch } = require('./code-editor-app.cjs');
const NB = require('../src/shared/notebook');
const cell = source => Object.assign(NB.cell('markdown'), { source });
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ioAAAAASUVORK5CYII=', 'base64');
const notebook = NB.empty();
notebook.cells = [cell('Date `lis1 = [1; 2; 3]` e `lis2 = [4; 5; 6]`:\n\n![Lista3](files/images/Lista3.png)'),
  cell('Ecco il risultato di `let lis3 = lis1 @ lis2`:\n\n![Lista4](files/images/Lista4.png)'),
  cell('`![literal](files/images/Lista3.png)`\n\n![encoded](images/caff%C3%A8%20%26%20diagram.png)\n\n![missing](images/missing.png)\n\n![escape](../../private.png)'),
  cell('![attached](attachment:dot.png)')];
notebook.cells[3].attachments = { 'dot.png': { 'image/png': pixel.toString('base64') } };
const files = { 'ocaml/lists.ipynb': NB.serialize(notebook), 'other.ipynb': NB.serialize(NB.empty()),
  'ocaml/images/Lista3.png': pixel, 'ocaml/images/Lista4.png': pixel, 'ocaml/images/caffè & diagram.png': pixel };
const real = process.env.YAAM_NOTEBOOK_IMAGE_FIXTURE;
if (real) {
  files['real/lists.ipynb'] = fs.readFileSync(real, 'utf8');
  const folder = path.join(path.dirname(real), 'images');
  for (const name of fs.readdirSync(folder)) if (/\.(png|jpe?g|svg|gif|webp)$/i.test(name)) files[`real/images/${name}`] = fs.readFileSync(path.join(folder, name));
}
const app = launch({ files, language: 'it', theme: 'dark', width: 1600, height: 1000 });
const { page, until } = app;
const open = name => page(`window.YAAMCode.open(${JSON.stringify(name)})`);
const action = name => page(`document.querySelector('[data-notebook-action="${name}"]').click(); 0`);
const settled = () => until(() => page(`document.querySelector('.code-notebook').dataset.paginating === 'false'`), 'pagination', 30000);
const loaded = alt => until(() => page(`(() => { const img = [...document.querySelectorAll('.notebook-markdown img')].find(i=>i.alt===${JSON.stringify(alt)}); return img?.complete && img.naturalWidth>0; })()`), `image ${alt}`);
let passed = 0;
const check = async (name, fn) => { await fn(); console.log(`ok ${++passed} - ${name}`); };
(async () => {
  const watchdog = setTimeout(() => { console.error('Notebook images timeout'); app.app.exit(1); }, 150000);
  try {
    await app.start(); await page(`document.getElementById('nav-code').click()`); await open('ocaml/lists.ipynb');
    await check('Lista3 and Lista4 load through the native bridge without changing the notebook', async () => {
      await loaded('Lista3'); await loaded('Lista4');
      assert.equal(await page(`window.YAAMCode.hasUnsavedChanges`), false);
      assert.equal(app.read('ocaml/lists.ipynb'), NB.serialize(notebook));
      assert.equal((await page(`window.YAAM.readNotebookImage('ocaml/lists.ipynb','files/images/Lista3.png')`)).src, `data:image/png;base64,${pixel.toString('base64')}`);
    });
    await check('encoded paths and attachments load; missing/outside images retain alt text and code remains literal', async () => {
      await loaded('encoded'); await loaded('attached');
      await until(() => page(`document.querySelectorAll('.notebook-markdown .markdown-image-unavailable').length === 2`));
      assert.deepEqual(await page(`[...document.querySelectorAll('.notebook-markdown .markdown-image-unavailable')].map(e=>e.textContent)`), ['missing', 'escape']);
      assert.equal(await page(`document.querySelectorAll('.notebook-markdown')[2].querySelector('code').textContent`), '![literal](files/images/Lista3.png)');
    });
    await check('presentation keeps loaded images and recalculates slide layout', async () => {
      await action('present'); await settled(); await loaded('Lista3'); await loaded('Lista4');
      assert.equal(await page(`document.querySelector('.notebook-presentation-dialog').matches(':modal')`), true);
      await action('exit-presentation'); await loaded('Lista3');
    });
    await check('editing a reference and returning from another document resolve the current image', async () => {
      await action('edit-cell');
      await page(`monaco.editor.getEditors().find(e=>e.getDomNode()?.closest('.notebook-cell')===document.querySelector('.notebook-cell')).getModel().setValue('![Changed](images/Lista4.png)'); 0`);
      await action('run-cell'); await loaded('Changed'); await page(`window.YAAMCode.saveAll()`);
      await open('other.ipynb'); await open('ocaml/lists.ipynb'); await loaded('Changed');
      assert.equal(NB.source(JSON.parse(app.read('ocaml/lists.ipynb')).cells[0].source), '![Changed](images/Lista4.png)');
    });
    if (real) await check('the original OCaml notebook renders every referenced image, including Lista3/Lista4 in slides', async () => {
      await open('real/lists.ipynb'); await action('present'); await settled();
      // Presentation prepares off-screen Markdown too; force eager decoding for verification.
      await page(`document.querySelectorAll('.notebook-markdown img').forEach(i=>i.loading='eager'); 0`);
      await loaded('Lista3'); await loaded('Lista4');
      await until(() => page(`(() => { const images=[...document.querySelectorAll('.notebook-markdown img[data-notebook-image]')]; return images.length===12 && images.every(i=>i.complete&&i.naturalWidth>0); })()`), 'all OCaml images', 30000);
      assert.equal(await page(`document.querySelectorAll('.notebook-markdown .markdown-image-unavailable').length`), 0);
      assert.equal(await page(`window.YAAMCode.hasUnsavedChanges`), false);
      assert.equal(app.read('real/lists.ipynb'), files['real/lists.ipynb']);
      await action('exit-presentation');
    });
    assert.deepEqual(app.native.consoleErrors, []);
    console.log(`${passed}/${passed} notebook image scenarios passed; scratch: ${app.scratch}`);
  } catch (error) { console.error(error.stack || error); console.error(app.native.consoleErrors); process.exitCode = 1; }
  finally { clearTimeout(watchdog); app.app.exit(process.exitCode || 0); }
})();
