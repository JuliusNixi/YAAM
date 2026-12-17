/* Real hidden YAAM, isolated project/profile. Set YAAM_NOTEBOOK_BENCHMARK=1
 * to collect a baseline without enforcing the responsiveness budgets. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { launch } = require('./code-editor-app.cjs');
const NB = require('../src/shared/notebook');
const benchmark = process.env.YAAM_NOTEBOOK_BENCHMARK === '1';
const fixturePath = process.env.YAAM_NOTEBOOK_FIXTURE;
const fixture = fixturePath ? NB.parse(fs.readFileSync(fixturePath, 'utf8')) : null;
const token = fixture && process.env.YAAM_JUPYTER_TEST_TOKEN;
if (token && process.platform === 'darwin') require('electron').app.commandLine.appendSwitch('use-mock-keychain');
const liveNotebook = fixture && structuredClone(fixture);
if (liveNotebook) for (const source of ['let yaam_performance_value = 41;;', 'yaam_performance_value + 1;;']) {
  const cell = NB.cell(); cell.source = source; liveNotebook.cells.push(cell);
}
const notebook = NB.empty();
notebook.cells = Array.from({ length: 200 }, (_, i) => {
  const cell = NB.cell(i % 3 === 0 ? 'markdown' : 'code');
  cell.source = cell.cell_type === 'markdown' ? `## Section ${i}\n\nA notebook with **text** and code.` : `value_${i} = ${i}\nprint(value_${i})`;
  return cell;
});
const app = launch({ files: { 'large.ipynb': NB.serialize(notebook), 'plain.py': 'print(42)\n', ...(fixture ? {'real.ipynb':NB.serialize(liveNotebook)} : {}) },
  beforeMain({ project }) {
    if (!benchmark) fs.writeFileSync(path.join(project, 'YAAM-data', 'editor', 'notebook-settings.json'), JSON.stringify({ 'large.ipynb': { mode: 'jupyter' },
      ...(fixture ? {'real.ipynb':{ mode:'remote', serverUrl:process.env.YAAM_JUPYTER_TEST_URL, remotePath:'ocaml' }} : {}) }));
  }
});
const { page, until } = app;
let passed = 0;
async function check(name, fn) { await fn(); console.log(`ok ${++passed} - ${name}`); }
const watchdog = setTimeout(() => { console.error('Notebook performance test exceeded 120 seconds'); app.app.exit(1); }, 120000);
(async () => {
  try {
    await app.start();
    if (token) {
      // As in the remote Jupyter UI test, keep the token out of the notebook and settings file.
      const settings = require('../src/main/notebook-settings');
      const config = await settings.load(app.project, 'real.ipynb');
      const saved = await settings.save(app.project, 'real.ipynb', { ...config, token });
      assert.ok(saved.ok, 'save encrypted Jupyter token');
    }
    await check('project opens with notebook-settings.json already present', async () => {
      if (!benchmark) assert.equal((await page(`window.YAAM.notebookSettings('large.ipynb')`)).config.mode, 'jupyter');
    });
    await page(`document.getElementById('nav-code').click(); window.testKernelIds=new Set(); window.YAAM.onNotebookEvent(m=>testKernelIds.add(m.id)); window.perfTasks=[]; window.perfObserver=new PerformanceObserver(list=>perfTasks.push(...list.getEntries().map(e=>({start:e.startTime,duration:e.duration})))); perfObserver.observe({type:'longtask'}); 0`);
    const start = Date.now();
    await page(`window.YAAMCode.open('large.ipynb', {focus:true})`);
    await until(() => page(`document.querySelectorAll('.notebook-cell').length === 200`));
    await app.wait(1000);
    const opening = await page(`({editors:monaco.editor.getEditors().length, longest:Math.max(0,...perfTasks.map(e=>e.duration)), total:perfTasks.reduce((n,e)=>n+e.duration,0)})`);
    console.log('OPEN', JSON.stringify({ ...opening, elapsed: Date.now() - start }));
    await check('large notebook opens with bounded editor count and no multi-second UI stall', async () => {
      if (!benchmark) { assert.ok(opening.editors <= 12, JSON.stringify(opening)); assert.ok(opening.longest < 500, JSON.stringify(opening)); }
    });
    await page(`window.cellEditor = i => { const cell=document.querySelectorAll('.notebook-cell')[i]; cell.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true})); return monaco.editor.getEditors().find(e=>e.getDomNode()?.parentElement===cell.querySelector('.notebook-cell-editor')); }; 0`);
    const typing = await page(`(() => {const e=cellEditor(1); const start=performance.now(); for(let i=0;i<25;i++) e.getModel().setValue('value_1 = '+i); return performance.now()-start;})()`);
    console.log('TYPE_25', typing);
    await check('typing and saving retain all cells and metadata', async () => {
      if (!benchmark) assert.ok(typing < 500, 'typing took '+typing+'ms');
      assert.equal(await page(`window.YAAMCode.hasUnsavedChanges`), true);
      assert.equal(await page(`window.YAAMCode.saveAll()`), true);
      const saved = NB.parse(app.read('large.ipynb'));
      assert.equal(NB.source(saved.cells[1].source), 'value_1 = 24');
      assert.equal(saved.cells.length, 200);
      assert.deepEqual(saved.metadata, notebook.metadata);
    });
    const adding = await page(`(() => { const start=performance.now(); document.querySelectorAll('.notebook-cell')[1].querySelector('[data-notebook-action="insert-code"]').click(); return performance.now()-start; })()`);
    console.log('ADD', adding);
    await check('inserting a cell stays responsive', async () => {
      assert.equal(await page(`document.querySelectorAll('.notebook-cell').length`), 201);
      if (!benchmark) assert.ok(adding < 500, 'insert took '+adding+'ms');
    });
    await check('scrolling releases editors and preserves cell edits and undo history', async () => {
      await page(`document.querySelector('.notebook-cells').scrollTop=1000000; 0`);
      await until(() => page(`Boolean(monaco.editor.getEditors().find(e=>e.getDomNode()?.closest('.notebook-cell') === document.querySelector('.notebook-cell:last-child')))`));
      if (!benchmark) assert.ok(await page(`monaco.editor.getEditors().length <= 12`));
      await page(`cellEditor(200).getModel().setValue('last_value = 42')`);
      await page(`document.querySelector('.notebook-cells').scrollTop=0; 0`);
      await until(() => page(`Boolean(monaco.editor.getEditors().find(e=>e.getDomNode()?.closest('.notebook-cell') === document.querySelectorAll('.notebook-cell')[1]))`));
      assert.equal(await page(`cellEditor(1).getModel().getValue()`), 'value_1 = 24');
      await page(`cellEditor(1).executeEdits('typing', [{range:cellEditor(1).getModel().getFullModelRange(),text:'value_1 = 25'}]); cellEditor(1).getModel().pushStackElement(); 0`);
      await page(`document.querySelector('.notebook-cells').scrollTop=1000000; 0`);
      await app.wait(200);
      await page(`document.querySelector('.notebook-cells').scrollTop=0; 0`);
      await app.wait(200);
      await page(`cellEditor(1).getModel().undo()`);
      assert.equal(await page(`cellEditor(1).getModel().getValue()`), 'value_1 = 24');
      await page(`window.YAAMCode.saveAll()`);
      assert.equal(NB.source(NB.parse(app.read('large.ipynb')).cells[200].source), 'last_value = 42');
    });
    await check('cell insertion and movement reuse unaffected editors', async () => {
      await page(`window.retainedEditor=cellEditor(1); document.querySelectorAll('.notebook-cell')[2].querySelector('[data-notebook-action="move-down"]').click(); 0`);
      assert.equal(await page(`cellEditor(1)===retainedEditor`), true);
    });
    await check('repeated scrolling keeps editor resources bounded', async () => {
      const metrics = await page(`(async () => { const scroll=document.querySelector('.notebook-cells'); let maxEditors=0;
        for(let top=0;top<scroll.scrollHeight;top+=600) {scroll.scrollTop=top; await new Promise(r=>setTimeout(r,60)); maxEditors=Math.max(maxEditors,monaco.editor.getEditors().length);}
        scroll.scrollTop=0; return {maxEditors}; })()`);
      if (!benchmark) assert.ok(metrics.maxEditors <= 12, JSON.stringify(metrics));
    });
    await page(`window.YAAMCode.saveAll()`);
    await check('presentation navigation keeps editors bounded in a large notebook', async () => {
      const metrics = await page(`(async()=>{
        const before=document.querySelector('.notebook-cells').scrollTop;
        document.querySelector('[data-notebook-action="present"]').click();
        let maxEditors=0, longest=0;
        for(let i=0;i<35;i++) { const start=performance.now(); document.querySelector('[data-notebook-action="next-slide"]').click(); longest=Math.max(longest,performance.now()-start); await new Promise(r=>setTimeout(r,50)); maxEditors=Math.max(maxEditors,monaco.editor.getEditors().length); }
        document.querySelector('[data-notebook-action="exit-presentation"]').click();
        return {maxEditors,longest,restored:Math.abs(document.querySelector('.notebook-cells').scrollTop-before)<2};
      })()`);
      console.log('PRESENTATION', JSON.stringify(metrics));
      assert.ok(metrics.maxEditors<=12 && metrics.longest<500 && metrics.restored, JSON.stringify(metrics));
    });
    if (fixture) await check('real OCaml notebook stays responsive during opening, scrolling and Docker execution', async () => {
      await page(`window.perfTasks=[]; window.uiMaxGap=0; window.uiLast=performance.now(); window.uiHeartbeat=setInterval(()=>{const now=performance.now(); uiMaxGap=Math.max(uiMaxGap,now-uiLast); uiLast=now;},16); window.YAAMCode.open('real.ipynb',{focus:true})`);
      await until(() => page(`document.querySelectorAll('.notebook-cell').length===${liveNotebook.cells.length}`));
      await app.wait(300);
      await page(`document.querySelector('.notebook-cells').scrollTop=1000000; 0`);
      await until(() => page(`Boolean(monaco.editor.getEditors().find(e=>e.getDomNode()?.closest('.notebook-cell') === document.querySelector('.notebook-cell:last-child')))`));
      for (const [i, expected] of [[fixture.cells.length, '41'], [fixture.cells.length+1, '42']]) {
        await page(`document.querySelectorAll('.notebook-cell')[${i}].querySelector('[data-notebook-action="run-cell"]').click(); 0`);
        await until(() => page(`document.querySelector('.code-notebook').dataset.kernelState==='idle' && document.querySelectorAll('.notebook-output')[${i}].textContent.includes('${expected}')`), 'OCaml performance result', 45000);
      }
      await page(`window.YAAMCode.saveAll()`);
      const saved = NB.parse(app.read('real.ipynb'));
      assert.deepEqual(saved.cells.slice(0, fixture.cells.length), fixture.cells, 'original notebook cells stay intact');
      await page(`document.querySelector('[data-notebook-action="present"]').click(); 0`);
      assert.equal(await page(`document.querySelector('.notebook-presentation-dialog').matches(':modal')`), true);
      await page(`document.querySelector('[data-notebook-action="exit-presentation"]').click(); 0`);
      const metrics = await page(`({cells:document.querySelectorAll('.notebook-cell').length,editors:monaco.editor.getEditors().length,maxGap:uiMaxGap,longest:Math.max(0,...perfTasks.map(e=>e.duration))})`);
      console.log('REAL_OCAML', JSON.stringify(metrics));
      assert.ok(metrics.editors <= 12 && metrics.maxGap < 500 && metrics.longest < 500, JSON.stringify(metrics));
      await page(`clearInterval(uiHeartbeat); document.querySelector('[data-notebook-action="shutdown"]').click(); 0`);
      await until(() => page(`document.querySelector('.code-notebook').dataset.kernelState==='stopped'`));
    });
    assert.deepEqual(app.native.consoleErrors, []);
    console.log(`${passed}/${passed} notebook performance scenarios passed; scratch: ${app.scratch}`);
  } catch (e) { console.error(e.stack); process.exitCode=1; }
  finally {
    clearTimeout(watchdog);
    try { await page(`Promise.all([...window.testKernelIds || []].map(id=>window.YAAM.stopNotebookKernel(id)))`); } catch {}
    app.app.exit(process.exitCode || 0);
  }
})();
