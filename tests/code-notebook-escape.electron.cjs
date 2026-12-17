/* Real keyboard events in an isolated YAAM window/profile/project; no kernels. */
const assert = require("node:assert/strict");
const { launch } = require("./code-editor-app.cjs");
const NB = require("../src/shared/notebook");
const notebook = NB.empty();
notebook.metadata.language_info = { name: "ocaml" };
notebook.cells = [
  ["code", "let answer = 41;;"],
  ["markdown", "# Original heading"],
  ["raw", "Original raw text"],
  ["code", "answer + 1;;"],
].map(([type, source]) => Object.assign(NB.cell(type), { source }));
notebook.cells[0].outputs = [{ output_type: "stream", name: "stdout", text: "Existing output\n" }];
let starts = 0;
const app = launch({ files: { "escape.ipynb": NB.serialize(notebook) }, language: "it", theme: "dark", width: 1600, height: 1000,
  beforeMain() {
    const kernels = require("../src/main/notebook-kernels");
    const create = kernels.createNotebookKernels;
    kernels.createNotebookKernels = (...args) => {
      const manager = create(...args);
      manager.kernels = async () => ({ ok: true, kernels: [] });
      manager.start = async () => { starts++; throw new Error("Editing must not start a kernel"); };
      return manager;
    };
  },
});
const { page, until } = app;
const key = async name => {
  app.win.webContents.sendInputEvent({ type: "keyDown", keyCode: name });
  app.win.webContents.sendInputEvent({ type: "keyUp", keyCode: name });
  await app.wait(80);
};
const focus = async i => {
  await page(`fx.focus(${i}); 0`);
  await until(() => page(`fx.editor(${i})?.hasTextFocus()`), "cell focus");
};
const replace = (i, text) => page(`(() => { const e=fx.editor(${i}); e.pushUndoStop(); e.executeEdits('test', [{range:e.getModel().getFullModelRange(),text:${JSON.stringify(text)}}]); e.pushUndoStop(); })()`);
const presenting = () => page(`Boolean(document.querySelector('.notebook-presentation-dialog[open]'))`);
const present = async () => {
  await page(`document.querySelector('[data-notebook-action="present"]').click(); 0`);
  await until(() => page(`document.querySelector('.code-notebook').dataset.paginating==='false'`), "pagination");
};
const exited = async i => {
  assert.equal(await page(`fx.editor(${i}).hasTextFocus()`), false);
  assert.equal(await page(`fx.editor(${i}).hasWidgetFocus()`), false);
  assert.equal(await page(`fx.cell(${i}).contains(document.activeElement)`), true);
  if (i === 1) assert.equal(await page(`fx.cell(1).querySelector('.notebook-cell-editor').hidden`), true);
};
let passed = 0;
const check = async (name, run) => { await run(); console.log(`ok ${++passed} - ${name}`); };
(async () => {
  const watchdog = setTimeout(() => { console.error("Notebook Escape test timeout"); app.app.exit(1); }, 90000);
  try {
    await app.start();
    // Give the hidden renderer focus so Monaco's widget shortcuts are active.
    app.win.webContents.focus();
    await page(`document.getElementById('nav-code').click(); window.YAAMCode.open('escape.ipynb')`);
    await until(() => page(`document.querySelectorAll('.notebook-cell').length===4 && Boolean(window.monaco)`));
    await page(`window.fx = {
      cell(i) { return document.querySelectorAll('.notebook-cell')[i]; },
      editor(i) { return monaco.editor.getEditors().find(e=>e.getDomNode()?.closest('.notebook-cell')===this.cell(i)); },
      focus(i) {
        const c=this.cell(i); c.scrollIntoView({block:'nearest'});
        if (c.dataset.cellType==='markdown') c.querySelector('.notebook-markdown').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));
        else { c.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true})); this.editor(i).focus(); }
      }
    }; 0`);
    await check("Escape leaves only the focused code cell and preserves edits, output and undo", async () => {
      await focus(3); await focus(0);
      await replace(0, "let answer = 42;;");
      await key("Escape"); await exited(0);
      await app.win.webContents.insertText("must not enter the cell");
      assert.equal(await page(`fx.editor(0).getValue()`), "let answer = 42;;");
      assert.equal(await page(`fx.editor(3).getValue()`), "answer + 1;;");
      assert.equal(await page(`window.YAAMCode.hasUnsavedChanges`), true);
      assert.equal(app.read("escape.ipynb"), NB.serialize(notebook), "Escape does not save to disk");
      await focus(0); await page(`fx.editor(0).trigger('test','undo')`);
      assert.equal(await page(`fx.editor(0).getValue()`), "let answer = 41;;");
      await page(`fx.editor(0).trigger('test','redo')`);
      await key("Escape"); await exited(0);
      assert.match(await page(`fx.cell(0).querySelector('.notebook-output').textContent`), /Existing output/);
    });
    await check("Escape renders the updated Markdown and leaves raw-cell editing", async () => {
      await focus(1); await replace(1, "# Updated heading\n\n**Kept text**");
      await key("Escape"); await exited(1);
      assert.equal(await page(`fx.cell(1).querySelector('.notebook-markdown h1').textContent`), "Updated heading");
      await focus(1);
      assert.equal(await page(`fx.editor(1).getValue()`), "# Updated heading\n\n**Kept text**");
      await key("Escape");
      await focus(2); await replace(2, "Updated raw text"); await key("Escape"); await exited(2);
      await page(`window.YAAMCode.saveAll()`);
      const saved = JSON.parse(app.read("escape.ipynb"));
      assert.deepEqual(saved.cells.map(c=>NB.source(c.source)), ["let answer = 42;;", "# Updated heading\n\n**Kept text**", "Updated raw text", "answer + 1;;"]);
      assert.deepEqual(saved.cells[0].outputs, notebook.cells[0].outputs);
    });
    for (const [i, type] of [[0, "code"], [1, "Markdown"], [2, "raw"]]) await check(`Escape leaves ${type} editing before a second Escape exits presentation`, async () => {
      await present(); await focus(i); await key("Escape"); await exited(i);
      assert.equal(await presenting(), true);
      await key("Escape"); assert.equal(await presenting(), false);
    });
    await check("Escape closes editor search before leaving editing or presentation", async () => {
      await present(); await focus(0);
      await page(`fx.editor(0).getAction('actions.find').run()`);
      await until(() => page(`Boolean(fx.cell(0).querySelector('.find-widget.visible'))`), "find widget");
      await key("Escape");
      assert.equal(await page(`Boolean(fx.cell(0).querySelector('.find-widget.visible'))`), false);
      assert.equal(await page(`fx.editor(0).hasTextFocus()`), true);
      assert.equal(await presenting(), true);
      await key("Escape"); await exited(0); assert.equal(await presenting(), true);
      await key("Escape"); assert.equal(await presenting(), false);
    });
    assert.equal(starts, 0);
    assert.deepEqual(app.native.consoleErrors, []);
    console.log(`${passed}/${passed} notebook Escape scenarios passed; scratch: ${app.scratch}`);
  } catch (error) {
    console.error(error.stack || error); console.error(app.native.consoleErrors);
    console.error(await page(`({active:document.activeElement?.tagName, presentation:Boolean(document.querySelector('.notebook-presentation-dialog[open]')), editors:monaco.editor.getEditors().map(e=>({id:e.getId(),text:e.hasTextFocus(),widget:e.hasWidgetFocus()}))})`));
    process.exitCode = 1;
  }
  finally { clearTimeout(watchdog); app.app.exit(process.exitCode || 0); }
})();
