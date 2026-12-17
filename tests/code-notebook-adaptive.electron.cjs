/* Real application in a dedicated, hidden window with its own profile/project. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const NB = require("../src/shared/notebook");
const { launch } = require("./code-editor-app.cjs");
const cell = (type, source) => ({ ...NB.cell(type), source, metadata: { slideshow: { slide_type: "slide" } } });
const notebook = NB.empty();
notebook.cells = [
  cell("markdown", "# Un primo sguardo a OCaml"),
  // Enough content to require pagination at the smaller window size even
  // when collapsed cell toolbars no longer reserve space in the document.
  cell("markdown", "## Introduzione a OCaml\n\nTitolo e introduzione condividono lo spazio.\n\n" + Array.from({ length: 9 }, (_, i) => `- Proprietà ${i + 1}`).join("\n")),
  cell("code", "value = 41\nprint(value)"),
  cell("markdown", "## Testo lungo\n\n" + Array.from({ length: 60 }, (_, i) => `Paragrafo ${i}.`).join("\n\n")),
  cell("code", "print(value + 1)"),
  cell("markdown", "## Conclusione\n\nUna cella finale."),
];
const fixture = process.env.YAAM_NOTEBOOK_FIXTURE ? NB.parse(fs.readFileSync(process.env.YAAM_NOTEBOOK_FIXTURE, "utf8")) : null;
const images = NB.empty();
images.cells = [cell("markdown", "# Immagini"), cell("markdown", "![Diagramma](attachment:figure.svg)"), cell("markdown", "Testo dopo il diagramma.")];
const svg = height => `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="${height}"><rect width="800" height="${height}" fill="steelblue"/></svg>`;
images.cells[1].attachments = { "figure.svg": { "image/svg+xml": svg(120) } };
const app = launch({ files: { "adaptive.ipynb": NB.serialize(notebook), "images.ipynb": NB.serialize(images), ...(fixture ? {"real.ipynb":NB.serialize(fixture)} : {}) }, width: 1600, height: 1000, language: "it", theme: "dark" });
const { page, until } = app;
const action = name => page(`document.querySelector('[data-notebook-action="${name}"]').click(); 0`);
const settled = async () => {
  await until(() => page(`document.querySelector('.code-notebook').dataset.paginating==='false'`), "pagination");
  await app.wait(180);
};
const visible = () => page(`[...document.querySelectorAll('.notebook-cells > .notebook-cell')].flatMap((e,i)=>e.hidden?[]:[i])`);
const geometry = () => page(`(() => {const s=document.querySelector('.notebook-cells'),r=s.getBoundingClientRect(); return {height:s.clientHeight,scrollHeight:s.scrollHeight,width:s.clientWidth,top:s.scrollTop,overflow:getComputedStyle(s).overflowY,gutter:getComputedStyle(s).scrollbarGutter,cells:[...s.querySelectorAll('.notebook-cell:not([hidden])')].map(c=>({top:c.getBoundingClientRect().top-r.top,bottom:c.getBoundingClientRect().bottom-r.top,height:c.getBoundingClientRect().height}))};})()`);
const idle = () => until(() => page(`document.querySelector('.code-notebook').dataset.kernelState==='idle' && !document.querySelector('[data-notebook-action="run-all"]').disabled`), "kernel idle", 45000);
const edit = (index, source) => page(`(() => {const c=document.querySelectorAll('.notebook-cells > .notebook-cell')[${index}]; c.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true})); const e=monaco.editor.getEditors().find(e=>e.getDomNode()?.closest('.notebook-cell')===c); e.getModel().setValue(${JSON.stringify(source)}); e.focus();})()`);
let passed = 0;
const check = async (name, fn) => { await fn(); console.log(`ok ${++passed} - ${name}`); };
(async () => {
  const watchdog = setTimeout(() => { console.error("Adaptive presentation timeout"); app.app.exit(1); }, 180000);
  try {
    await app.start();
    await page(`document.getElementById('nav-code').click(); window.YAAMCode.open('adaptive.ipynb')`);
    await action("present"); await settled();
    await check("consecutive title, text and executable code share one slide across saved breaks", async () => {
      assert.deepEqual(await visible(), [0, 1, 2]);
      const g = await geometry(); assert.ok(g.scrollHeight <= g.height + 2, JSON.stringify(g));
      assert.equal(await page(`window.YAAMCode.hasUnsavedChanges`), false);
      await action("run-slide"); await idle(); await settled();
      assert.match(await page(`document.querySelectorAll('.notebook-output')[2].textContent`), /41/);
      assert.deepEqual(await visible(), [0, 1, 2]);
    });
    await check("wheel changes page once and consumes momentum before scrolling the incoming long page", async () => {
      const result = await page(`(() => { const s=document.querySelector('.notebook-cells'); const values=[]; for(let i=0;i<8;i++) { const e=new WheelEvent('wheel',{deltaY:180,bubbles:true,cancelable:true}); s.dispatchEvent(e); values.push(e.defaultPrevented); } return values; })()`);
      assert.ok(result.every(Boolean)); await settled();
      assert.deepEqual(await visible(), [3]); assert.equal((await geometry()).top, 0);
      await app.wait(750);
      const pos = await page(`(()=>{const r=document.querySelector('.notebook-cells').getBoundingClientRect(); return {x:Math.round(r.right-45),y:Math.round(r.top+100)};})()`);
      app.win.webContents.sendInputEvent({ type: "mouseWheel", ...pos, deltaY: -200, canScroll: true });
      await until(async () => (await geometry()).top > 0, "native wheel scrolls long content");
      assert.deepEqual(await visible(), [3]);
    });
    await check("scrollbar geometry remains stable at page boundaries during repeated wheel gestures", async () => {
      await page(`document.querySelector('.notebook-cells').scrollTop=1e6; document.querySelector('.notebook-cells').dispatchEvent(new WheelEvent('wheel',{deltaY:180,bubbles:true,cancelable:true})); 0`);
      await settled(); assert.deepEqual(await visible(), [4, 5]);
      const samples = await page(`(async()=>{ const s=document.querySelector('.notebook-cells'),samples=[];
        for(let i=0;i<25;i++){s.dispatchEvent(new WheelEvent('wheel',{deltaY:12,bubbles:true,cancelable:true}));await new Promise(requestAnimationFrame);samples.push([s.clientWidth,s.clientHeight,s.scrollHeight,s.scrollTop,getComputedStyle(s).overflowY]);} return samples;})()`);
      assert.equal(new Set(samples.map(s=>JSON.stringify(s))).size, 1, JSON.stringify(samples));
      assert.equal(samples[0][4], "scroll"); assert.equal(samples[0][3], 0);
      assert.ok(samples[0][2] <= samples[0][1] + 2);
    });
    await check("all code cells on an automatically grouped slide remain executable with shared state", async () => {
      await action("run-slide"); await idle(); await settled();
      assert.match(await page(`document.querySelectorAll('.notebook-output')[4].textContent`), /42/);
    });
    await check("growing output repaginates without hiding the active cell and shrinks again when cleared", async () => {
      await edit(4, "print('output line\\n' * 70)");
      await page(`document.querySelectorAll('.notebook-cell')[4].querySelector('[data-notebook-action="run-cell"]').click(); 0`);
      await idle(); await settled(); assert.deepEqual(await visible(), [4]);
      assert.ok((await geometry()).scrollHeight > (await geometry()).height);
      await edit(4, "print(value + 1)");
      await page(`document.querySelectorAll('.notebook-cell')[4].querySelector('[data-notebook-action="run-cell"]').click(); 0`);
      await idle(); await settled(); assert.deepEqual(await visible(), [4, 5]);
    });
    await check("editor height shrinks after long code is replaced, removing unnecessary scroll", async () => {
      await edit(4, Array.from({length:24},(_,i)=>`# line ${i}`).join("\n")); await settled();
      const tall = await page(`document.querySelectorAll('.notebook-cell-editor')[4].clientHeight`);
      const pos = await page(`(()=>{const r=document.querySelectorAll('.notebook-cell-editor')[4].getBoundingClientRect(); return {x:Math.round(r.left+150),y:Math.round(r.top+60)};})()`);
      app.win.webContents.sendInputEvent({ type: "mouseMove", ...pos });
      app.win.webContents.sendInputEvent({ type: "mouseWheel", ...pos, deltaX: 0, deltaY: -120, wheelTicksX: 0, wheelTicksY: -1, canScroll: true });
      await until(() => page(`monaco.editor.getEditors().some(e=>e.getDomNode()?.closest('.notebook-cell')===document.querySelectorAll('.notebook-cell')[4] && e.getScrollTop()>0)`), "wheel scrolls within a tall code editor");
      assert.ok((await visible()).includes(4));
      await edit(4, "print(value + 1)"); await settled();
      const short = await page(`document.querySelectorAll('.notebook-cell-editor')[4].clientHeight`);
      assert.ok(tall > 400 && short < 100, JSON.stringify({tall,short}));
      assert.deepEqual(await visible(), [4, 5]);
    });
    await check("resizing the window redistributes cells and preserves the visible anchor", async () => {
      await action("previous-slide"); await action("previous-slide"); await settled();
      assert.deepEqual(await visible(), [0, 1, 2]);
      app.win.setSize(1000, 650); await settled();
      const compact = await visible(); assert.equal(compact[0], 0); assert.ok(compact.length < 3, JSON.stringify({compact, geometry:await geometry()}));
      let g = await geometry(); assert.ok(g.scrollHeight <= g.height + 2 || g.cells.length === 1, JSON.stringify(g));
      app.win.setSize(1600, 1000); await settled();
      assert.deepEqual(await visible(), [0, 1, 2]);
    });
    await check("all cells remain reachable once and only oversized individual cells overflow", async () => {
      const seen = [];
      do {
        await settled(); const indices = await visible(), g = await geometry(); seen.push(...indices);
        assert.ok(g.scrollHeight <= g.height + 2 || indices.length === 1, JSON.stringify({indices,g}));
        if (await page(`document.querySelector('[data-notebook-action="next-slide"]').disabled`)) break;
        await action("next-slide");
      } while (seen.length <= notebook.cells.length);
      assert.deepEqual(seen, notebook.cells.map((_,i)=>i));
      await action("slide-save"); await until(() => page(`!window.YAAMCode.hasUnsavedChanges`));
      assert.deepEqual(NB.parse(app.read("adaptive.ipynb")).cells.map(c=>c.metadata), notebook.cells.map(c=>c.metadata));
      await action("exit-presentation"); await action("shutdown");
    });
    await check("late image dimensions repaginate both growing and shrinking attachments", async () => {
      await page(`window.YAAMCode.open('images.ipynb')`);
      await action("present"); await settled(); assert.deepEqual(await visible(), [0, 1, 2]);
      await page(`document.querySelector('.notebook-markdown img').src=${JSON.stringify('data:image/svg+xml,' + encodeURIComponent(svg(1400)))}; 0`);
      await until(() => page(`document.querySelector('.notebook-markdown img').naturalHeight===1400`));
      await settled(); assert.deepEqual(await visible(), [0]);
      await action("next-slide"); await settled(); assert.deepEqual(await visible(), [1]);
      assert.ok((await geometry()).scrollHeight > (await geometry()).height);
      await page(`document.querySelector('.notebook-markdown img').src=${JSON.stringify('data:image/svg+xml,' + encodeURIComponent(svg(120)))}; 0`);
      await until(() => page(`document.querySelector('.notebook-markdown img').naturalHeight===120`));
      await settled(); assert.deepEqual(await visible(), [0, 1, 2]);
      const g = await geometry(); assert.ok(g.scrollHeight <= g.height + 2, JSON.stringify(g));
      await action("exit-presentation");
    });
    if (fixture) await check("the user's OCaml title and introduction fill the same page with bounded editor resources", async () => {
      await page(`window.YAAMCode.open('real.ipynb'); 0`);
      await until(() => page(`document.querySelectorAll('.notebook-cell').length===${fixture.cells.length}`));
      await action("present"); await settled();
      const indices = await visible(); assert.ok(indices.includes(0) && indices.includes(2), JSON.stringify(indices)); assert.ok(!indices.includes(1));
      const g = await geometry(); assert.ok(g.scrollHeight <= g.height + 2, JSON.stringify(g));
      assert.ok(await page(`monaco.editor.getEditors().length <= 12`));
      await app.screenshot(path.join(app.scratch, "ocaml-adaptive.png"));
      console.log("OCAML", JSON.stringify({visible:indices, ...g}));
      await action("exit-presentation");
    });
    assert.deepEqual(app.native.consoleErrors, []);
    console.log(`${passed}/${passed} adaptive presentation scenarios passed; scratch: ${app.scratch}`);
  } catch (error) { console.error(error.stack || error); console.error(app.native.consoleErrors); process.exitCode = 1; }
  finally { clearTimeout(watchdog); app.app.exit(process.exitCode || 0); }
})();
