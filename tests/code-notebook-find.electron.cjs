/* Global and cell-local search use real keyboard events in an isolated app. */
const assert = require('node:assert/strict');
const path = require('node:path');
const { launch } = require('./code-editor-app.cjs');
const NB = require('../src/shared/notebook');
const cell = (type, source) => Object.assign(NB.cell(type), { source });
const notebook = NB.empty(); notebook.metadata.language_info = { name: 'ocaml' };
notebook.cells = Array.from({ length: 200 }, (_, i) => cell('markdown', `Paragrafo ${i}. Testo di riempimento.`));
notebook.cells[0] = cell('markdown', '# Needle\n\nTesto **needle** e Unicode: caffè.');
notebook.cells[1] = cell('code', 'let needle = 1;;\nneedle + 1;;');
notebook.cells[2] = cell('raw', 'needle raw');
notebook.cells[3] = cell('markdown', '[Link](https://example.test/needle-target)');
notebook.cells[198] = cell('markdown', 'needle nelle note'); notebook.cells[198].metadata.slideshow = { slide_type: 'notes' };
notebook.cells[199] = cell('code', `${Array.from({length:180}, (_, i)=>`// line ${i}`).join('\n')}\nneedle distant`);
const second = NB.empty(); second.cells = [cell('markdown', '# Second notebook\n\nIsolated search.')];
const app = launch({ files: { 'search.ipynb': NB.serialize(notebook), 'second.ipynb': NB.serialize(second), 'plain.txt': 'ordinary file' }, language:'it', theme:'dark', width:1500, height:950,
  beforeMain() {
    const kernels=require('../src/main/notebook-kernels'), create=kernels.createNotebookKernels;
    kernels.createNotebookKernels=(...args)=>{const manager=create(...args);manager.kernels=async()=>({ok:true,kernels:[]});return manager;};
  },
});
const { page, until } = app;
const key = async (keyCode, modifiers=[]) => { for (const type of ['keyDown','keyUp']) app.win.webContents.sendInputEvent({ type,keyCode,modifiers }); await app.wait(80); };
const count = () => page(`fx.bar().querySelector('.code-find-count').textContent`);
const query = async (value, expected) => {
  await page(`(() => { const input=fx.bar().querySelector('input'); input.focus(); input.value=${JSON.stringify(value)}; input.dispatchEvent(new Event('input',{bubbles:true})); })()`);
  await app.wait(180);
  await until(async()=>await count()===expected, `search ${value}: ${expected}`);
};
const focusCell = i => page(`(() => { const c=fx.cell(${i}); c.scrollIntoView({block:'nearest'}); if(c.dataset.cellType==='markdown') c.querySelector('.notebook-markdown').dispatchEvent(new MouseEvent('dblclick',{bubbles:true})); else c.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));fx.editor(${i}).focus();})()`);
let passed=0;
const check=async(name,run)=>{await run();console.log(`ok ${++passed} - ${name}`);};
(async()=>{
  const watchdog=setTimeout(()=>{console.error('Notebook find timeout');app.app.exit(1);},120000);
  try {
    await app.start();app.win.webContents.focus();
    await page(`document.getElementById('nav-code').click();window.YAAMCode.open('search.ipynb')`);
    await until(()=>page(`document.querySelectorAll('.notebook-cell').length===200`));
    await page(`window.fx={
      root:document.querySelector('.code-notebook'),
      bar(){return this.root.querySelector('.notebook-find')},
      cell(i){return this.root.querySelectorAll('.notebook-cells > .notebook-cell')[i]},
      editor(i){return monaco.editor.getEditors().find(e=>e.getDomNode()?.closest('.notebook-cell')===this.cell(i))},
      outside(){this.root.querySelector('.notebook-cells').focus()},
      input(){return this.bar().querySelector('input')}
    }; fx.outside();0`);
    await check('Ctrl and Cmd+F outside editing open a localized whole-notebook search',async()=>{
      for(const modifier of ['control','meta']) {
        await key('f',[modifier]);
        assert.equal(await page(`!fx.bar().hidden && document.activeElement===fx.input()`),true);
        assert.equal(await page(`fx.input().placeholder`),'Cerca nel notebook');
        assert.equal(await page(`Boolean(document.querySelector('.find-widget.visible'))`),false);
        await key('Escape');assert.equal(await page(`fx.bar().hidden`),true);
      }
      await key('f',['meta']);
    });
    await check('search indexes every cell and highlights rendered Markdown without entering editing',async()=>{
      await query('needle','1 / 8');
      assert.equal(await page(`fx.cell(0).querySelector('.notebook-cell-editor').hidden`),true);
      assert.equal(await page(`CSS.highlights.get('YAAM-notebook-find-current').size`),1);
      assert.equal(await page(`document.activeElement===fx.input()`),true);
      await key('Enter');assert.equal(await count(),'2 / 8');
      await key('Enter');assert.equal(await count(),'3 / 8');
      await until(()=>page(`Boolean(fx.cell(1).querySelector('.code-find-match-current'))`),'code highlight');
      await key('Enter');await key('Enter');assert.equal(await count(),'5 / 8');
      await until(()=>page(`Boolean(fx.cell(2).querySelector('.code-find-match-current'))`),'raw highlight');
    });
    await check('syntax and URLs can be found in source and restore Markdown when leaving the result',async()=>{
      await key('Enter');assert.equal(await count(),'6 / 8');
      assert.equal(await page(`fx.cell(3).querySelector('.notebook-cell-editor').hidden`),false);
      assert.equal(await page(`document.activeElement===fx.input()`),true);
      await key('Enter');assert.equal(await count(),'7 / 8');
      assert.equal(await page(`fx.cell(3).querySelector('.notebook-cell-editor').hidden`),true);
    });
    await check('navigation reveals offscreen cells and long-cell matches with bounded editor count',async()=>{
      await key('Enter');assert.equal(await count(),'8 / 8');
      await until(()=>page(`fx.editor(199)?.getScrollTop()>0`),'last line revealed');
      const geometry=await page(`(()=>{const s=fx.root.querySelector('.notebook-cells'),e=fx.editor(199),r=e.getDomNode().getBoundingClientRect(),v=s.getBoundingClientRect();const y=r.top+e.getTopForLineNumber(181)-e.getScrollTop();return{y,top:v.top,bottom:v.bottom,count:monaco.editor.getEditors().length}})()`);
      assert.ok(geometry.y>=geometry.top&&geometry.y<geometry.bottom,JSON.stringify(geometry));assert.ok(geometry.count<15,JSON.stringify(geometry));
      await key('Enter');assert.equal(await count(),'1 / 8');
      await key('Enter',['shift']);assert.equal(await count(),'8 / 8');
      await query('absent query','Nessun risultato');
      assert.equal(await page(`fx.bar().querySelector('.code-find-next').disabled`),true);
      await query('caffè','1 / 1');
      await app.screenshot(path.join(app.scratch,'notebook-find-dark.png'));
      await key('Escape');
      assert.equal(await page(`fx.bar().hidden && CSS.highlights.get('YAAM-notebook-find').size===0`),true);
      assert.equal(await page(`window.YAAMCode.hasUnsavedChanges`),false);
      assert.equal(app.read('search.ipynb'),NB.serialize(notebook));
    });
    await check('Ctrl/Cmd+F stays local while editing, then becomes global after Escape',async()=>{
      for(const index of [0,1,2]) {
        await focusCell(index);await key('f',['meta']);
        assert.equal(await page(`Boolean(fx.cell(${index}).querySelector('.find-widget.visible')) && fx.bar().hidden`),true);
        await key('Escape');await key('Escape');
        await key('f',['meta']);
        await until(()=>page(`!fx.bar().hidden && document.activeElement===fx.input()`),'global find after editing');
        await key('Escape');
      }
    });
    await check('unsaved edits and structural changes update the global results',async()=>{
      await focusCell(1);await page(`fx.editor(1).getModel().setValue('let changed = 1;;')`);await key('Escape');await key('f',['meta']);
      await query('needle','1 / 6');
      await page(`fx.cell(0).querySelector('[data-notebook-action="duplicate-cell"]').click();0`);
      await until(async()=>await count()==='1 / 8','duplicate updates count');
      await page(`fx.cell(1).querySelector('[data-notebook-action="delete-cell"]').click();0`);
      await until(async()=>await count()==='1 / 6','delete updates count');
      await key('Escape');
    });
    await check('presentation searches other slides, Escape closes search first, and notes remain searchable',async()=>{
      await page(`document.documentElement.dataset.theme='light';fx.outside();fx.root.querySelector('[data-notebook-action="present"]').click();0`);
      await until(()=>page(`fx.root.dataset.paginating==='false'`),'presentation pagination');
      await key('f',['meta']);await query('distant','1 / 1');
      assert.equal(await page(`!fx.cell(199).hidden && document.activeElement===fx.input()`),true);
      await key('Escape');assert.equal(await page(`Boolean(document.querySelector('.notebook-presentation-dialog[open]'))`),true);
      await key('f',['meta']);await query('nelle note','1 / 1');
      assert.equal(await page(`Boolean(document.querySelector('.notebook-presentation-dialog[open]'))`),false);
      assert.equal(await page(`!fx.bar().hidden`),true);
      await key('Escape');
    });
    await check('JSON mode retains its own find bar and closing a notebook clears highlights',async()=>{
      await page(`fx.root.querySelector('[data-notebook-action="json"]').click();0`);
      await key('f',['meta']);
      assert.equal(await page(`!document.querySelector('.code-pane > .code-find').hidden && fx.bar().hidden`),true);
      await key('Escape');
      await page(`fx.root.querySelector('[data-notebook-action="json"]').click();fx.outside();0`);
      await key('f',['meta']);await query('needle','1 / 6');
      await page(`window.YAAMCode.open('second.ipynb')`);
      assert.equal(await page(`document.querySelector('.notebook-find').hidden`),true);
      assert.equal(await page(`CSS.highlights.get('YAAM-notebook-find').size`),0);
    });
    assert.deepEqual(app.native.consoleErrors,[]);
    console.log(`${passed}/${passed} notebook find scenarios passed; scratch: ${app.scratch}`);
  }catch(error){console.error(error.stack||error);console.error(app.native.consoleErrors); console.error(await page(`({active:document.activeElement?.outerHTML?.slice(0,200),bar:fx.bar().hidden,editors:monaco.editor.getEditors().map(e=>({widget:e.hasWidgetFocus(),text:e.hasTextFocus(),find:Boolean(e.getDomNode()?.querySelector('.find-widget.visible'))}))})`));process.exitCode=1;}
  finally{clearTimeout(watchdog);app.app.exit(process.exitCode||0);}
})();
