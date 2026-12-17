/* Real application, isolated profile/project/window and dedicated kernels. */
const assert = require("node:assert/strict");
const path = require("node:path");
const { launch } = require("./code-editor-app.cjs");
const NB = require("../src/shared/notebook");
const notebook = NB.empty();
function cell(type, source, slide) {
  const c = NB.cell(type); c.source = source;
  if (slide) c.metadata.slideshow = { slide_type: slide };
  return c;
}
notebook.cells = [
  cell("markdown", '# OCaml links\n\n<A href="https://dev.realworldocaml.org/" onclick="window.bad=1">Real World OCaml</A>\n\n[a Markdown link](https://ocaml.org)\n\n`<a href="https://example.org">literal</a>`\n\n<a href="javascript:alert(1)">unsafe</a>', "slide"),
  cell("code", "shared_value = 41\nprint(shared_value)"),
  cell("code", "print(shared_value + 1)", "fragment"),
  cell("markdown", "Private speaker notes", "notes"),
  cell("code", "raise Exception('must not run')", "skip"),
  cell("markdown", "## A long slide\n\n" + Array.from({ length: 65 }, (_, i) => `Paragraph ${i}.`).join("\n\n"), "subslide"),
  cell("code", "name = input('Name: ')\nprint(name, shared_value + 2)", "slide"),
];
const plain = NB.empty(); plain.cells.push(NB.cell());
const notes = NB.empty(); notes.cells[0].metadata.slideshow = { slide_type: "notes" };
const app = launch({ files: { "slides.ipynb": NB.serialize(notebook), "plain.ipynb": NB.serialize(plain), "notes.ipynb": NB.serialize(notes), "normal.py": "print(42)" }, language: "it", theme: "dark", width: 1600, height: 1000 });
const { page, until } = app;
const settled = async () => { await until(() => page(`document.querySelector('.code-notebook').dataset.paginating==='false'`), "slide pagination"); await app.wait(120); };
const action = async name => {
  await page(`document.querySelector('[data-notebook-action="${name}"]').click(); 0`);
  if (name === "present") await settled();
};
const visible = () => page(`[...document.querySelectorAll('.notebook-cell')].flatMap((c,i)=>c.hidden ? [] : [i])`);
const output = i => page(`document.querySelectorAll('.notebook-output')[${i}].textContent`);
const idle = () => until(() => page(`document.querySelector('.code-notebook').dataset.kernelState==='idle' && !document.querySelector('[data-notebook-action="run-all"]').disabled`), "idle", 45000);
const key = async (name, modifiers = []) => {
  app.win.webContents.sendInputEvent({ type: "keyDown", keyCode: name, modifiers });
  app.win.webContents.sendInputEvent({ type: "keyUp", keyCode: name, modifiers });
  await app.wait(80);
};
let passed = 0;
const check = async (name, fn) => { await fn(); console.log(`ok ${++passed} - ${name}`); };
(async () => {
  const watchdog = setTimeout(() => { console.error("Presentation test timeout"); app.app.exit(1); }, 180000);
  try {
    await app.start();
    await page(`document.getElementById('nav-code').click(); window.YAAMCode.open('slides.ipynb')`);
    await until(() => page(`document.querySelectorAll('.notebook-cell').length===7`));
    await check("HTML and Markdown links render with safe labels while code stays literal", async () => {
      const links = await page(`[...document.querySelectorAll('.notebook-markdown a')].map(a=>({href:a.getAttribute('href'),label:a.textContent,onclick:a.getAttribute('onclick')}))`);
      assert.deepEqual(links, [{ href: "https://dev.realworldocaml.org/", label: "Real World OCaml", onclick: null }, { href: "https://ocaml.org", label: "a Markdown link", onclick: null }]);
      assert.equal(await page(`document.querySelector('.notebook-markdown code').textContent`), '<a href="https://example.org">literal</a>');
      assert.equal(await page(`Boolean(window.bad)`), false);
    });
    await check("each cell has a single action toggle at the right and expands independently", async () => {
      assert.equal(await page(`[...document.querySelectorAll('.notebook-cell-actions')].every(e=>getComputedStyle(e).display==='none')`), true);
      const pos = await page(`(()=>{const c=document.querySelector('.notebook-cell'), b=c.querySelector('[data-notebook-action="toggle-cell-actions"]'); return {right:c.getBoundingClientRect().right-b.getBoundingClientRect().right,label:b.getAttribute('aria-label')};})()`);
      assert.ok(pos.right < 20); assert.equal(pos.label, "Comandi della cella");
      await action("toggle-cell-actions");
      assert.equal(await page(`document.querySelector('[data-notebook-action="toggle-cell-actions"]').getAttribute('aria-expanded')`), "true");
      assert.equal(await page(`document.querySelector('.notebook-cell-actions').getClientRects().length > 0`), true);
      assert.equal(await page(`document.querySelectorAll('.notebook-cell-actions')[1].getClientRects().length`), 0);
      await action("toggle-cell-actions");
      assert.equal(await page(`window.YAAMCode.hasUnsavedChanges`), false);
    });
    await check("presentation covers the window and retains the same cells and editors", async () => {
      await page(`window.firstCell=document.querySelector('.notebook-cell'); window.beforeEditors=monaco.editor.getEditors().map(e=>e.getId()); document.querySelector('.notebook-cells').scrollTop=35; window.oldScroll=document.querySelector('.notebook-cells').scrollTop; 0`);
      await action("present");
      assert.equal(await page(`document.querySelector('.notebook-cell')===firstCell`), true);
      assert.equal(await page(`document.querySelector('.notebook-presentation-dialog').matches(':modal')`), true);
      const bounds = await page(`(()=>{const r=document.querySelector('.notebook-presentation-dialog').getBoundingClientRect();return [r.x,r.y,r.width===innerWidth,r.height===innerHeight]})()`);
      assert.deepEqual(bounds, [0, 0, true, true]);
      assert.deepEqual(await visible(), [0, 1]);
      assert.equal(await page(`document.querySelector('.notebook-edit-toolbar').getClientRects().length`), 0);
      assert.match(await page(`document.querySelector('.notebook-slide-counter').textContent`), /Slide 1 di 3/);
      assert.equal(await page(`window.YAAMCode.hasUnsavedChanges`), false);
    });
    await check("run slide executes visible code and preserves state for the next fragment", async () => {
      await action("run-slide"); await idle();
      assert.match(await output(1), /41/); assert.equal(await output(2), ""); assert.equal(await output(4), "");
      await action("next-slide"); assert.deepEqual(await visible(), [0, 1, 2]);
      await page(`document.querySelectorAll('.notebook-cell')[2].querySelector('[data-notebook-action="toggle-cell-actions"]').click(); document.querySelectorAll('.notebook-cell')[2].querySelector('[data-notebook-action="run-cell"]').click(); 0`);
      await idle(); assert.match(await output(2), /42/);
      await action("slide-save"); await until(() => page(`!window.YAAMCode.hasUnsavedChanges`));
      assert.deepEqual(JSON.parse(app.read("slides.ipynb")).cells.map(c=>c.metadata), notebook.cells.map(c=>c.metadata));
    });
    await check("editor arrows do not navigate slides and Ctrl+Enter still executes", async () => {
      await page(`(()=>{const c=document.querySelectorAll('.notebook-cell')[2];c.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true})); const e=monaco.editor.getEditors().find(e=>e.getDomNode()?.closest('.notebook-cell')===c); e.getModel().setValue('print(shared_value + 9)');e.focus();})()`);
      await key("ArrowRight"); assert.deepEqual(await visible(), [0, 1, 2]);
      await key("Return", ["meta"]); await idle();
      assert.match(await output(2), /50/);
    });
    await check("navigation respects fragments and long slides scroll before the wheel advances", async () => {
      app.win.setSize(1000, 650); await settled();
      assert.ok((await visible()).includes(2), "resizing retains the active revealed fragment");
      app.win.setSize(1600, 1000); await settled();
      assert.deepEqual(await visible(), [0, 1, 2], "merging pages keeps the active fragment revealed");
      await action("previous-slide"); assert.deepEqual(await visible(), [0, 1]);
      await action("next-slide"); await action("next-slide"); assert.deepEqual(await visible(), [5]);
      await until(() => page(`document.querySelector('.notebook-cells').scrollHeight > document.querySelector('.notebook-cells').clientHeight+500`));
      await page(`document.querySelector('.notebook-cells').scrollTop=300; document.querySelector('.notebook-cells').dispatchEvent(new WheelEvent('wheel',{deltaY:180,bubbles:true,cancelable:true})); 0`);
      assert.deepEqual(await visible(), [5]);
      await page(`const sc=document.querySelector('.notebook-cells'); sc.scrollTop=sc.scrollHeight; sc.dispatchEvent(new WheelEvent('wheel',{deltaY:180,bubbles:true,cancelable:true})); 0`);
      assert.deepEqual(await visible(), [6]);
    });
    await check("kernel input and shared variables work on another slide", async () => {
      await action("run-slide"); await until(() => page(`Boolean(document.querySelector('.notebook-input input'))`));
      await page(`(()=>{const f=document.querySelector('.notebook-input input'); f.value='Ada';f.closest('form').requestSubmit();})()`);
      await idle(); assert.match(await output(6), /Ada 43/);
      await action("slide-save"); await until(() => page(`!window.YAAMCode.hasUnsavedChanges`));
      await app.screenshot(path.join(app.scratch, "presentation-dark-it.png"));
    });
    await check("Escape restores the notebook layout and scroll position without losing output", async () => {
      await page(`document.querySelector('.notebook-cells').focus()`); await key("Escape");
      assert.equal(await page(`Boolean(document.querySelector('.notebook-presentation-dialog'))`), false);
      assert.equal(await page(`document.querySelector('.code-pane-body > .code-notebook')!==null`), true);
      assert.deepEqual(await visible(), [0, 1, 2, 3, 4, 5, 6]);
      assert.equal(await page(`Math.abs(document.querySelector('.notebook-cells').scrollTop-oldScroll)<2`), true);
      assert.match(await output(2), /50/);
      await action("shutdown");
    });
    await check("a notebook without slide metadata packs cells together and cleans up on file changes", async () => {
      await page(`window.YAAMCode.open('plain.ipynb')`); await action("present");
      assert.deepEqual(await visible(), [0, 1]);
      await action("toggle-cell-actions"); await action("insert-code");
      await settled(); assert.deepEqual(await visible(), [0, 1, 2]);
      await page(`document.querySelectorAll('.notebook-cell')[1].querySelector('[data-notebook-action="toggle-cell-actions"]').click(); document.querySelectorAll('.notebook-cell')[1].querySelector('[data-notebook-action="delete-cell"]').click(); 0`);
      assert.equal(await page(`document.querySelectorAll('.notebook-cell').length`), 2);
      await settled(); assert.deepEqual(await visible(), [0, 1]);
      assert.equal(await page(`document.querySelector('[data-notebook-action="next-slide"]').disabled`), true);
      await page(`window.YAAMCode.saveAll()`);
      await page(`window.YAAMCode.open('normal.py')`);
      assert.equal(await page(`Boolean(document.querySelector('.notebook-presentation-dialog'))`), false);
      assert.equal(await page(`document.querySelector('.code-editor-host').hidden`), false);
    });
    await check("a notes-only notebook can exit an empty presentation", async () => {
      await page(`window.YAAMCode.open('notes.ipynb')`); await action("present");
      assert.deepEqual(await visible(), []);
      assert.equal(await page(`document.querySelector('.notebook-slide-empty').textContent`), "Nessuna slide da presentare.");
      assert.equal(await page(`document.querySelector('[data-notebook-action="run-slide"]').disabled`), true);
      await action("exit-presentation"); assert.deepEqual(await visible(), [0]);
    });
    assert.deepEqual(app.native.consoleErrors, []);
    console.log(`${passed}/${passed} notebook presentation scenarios passed; scratch: ${app.scratch}`);
  } catch (error) { console.error(error.stack || error); console.error(app.native.consoleErrors); process.exitCode = 1; }
  finally { clearTimeout(watchdog); app.app.exit(process.exitCode || 0); }
})();
