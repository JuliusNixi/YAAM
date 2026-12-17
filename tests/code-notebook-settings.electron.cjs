/* Real UI, processes and files in an isolated HOME/project; never the running app. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { launch } = require("./code-editor-app.cjs");
const NB = require("../src/shared/notebook");
const notebook = NB.empty();
notebook.cells.push(NB.cell("markdown"));
const app = launch({ files: { "settings.ipynb": NB.serialize(notebook), "other.ipynb": NB.serialize(NB.empty()) } });
const { page, until, native } = app;
const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==";
const image = path.join(app.scratch, "test image.png"); fs.writeFileSync(image, Buffer.from(pixel, "base64"));
const python = path.resolve(__dirname, "../engine/.venv/bin/python");
const wrapper = path.join(app.scratch, "custom python with spaces");
fs.writeFileSync(wrapper, `#!/bin/sh\nexport YAAM_NOTEBOOK_TEST_INTERPRETER=custom-python\nexec '${python.replaceAll("'", "'\\''")}' "$@"\n`, { mode: 0o755 });
const action = name => page(`document.querySelector('[data-notebook-action="${name}"]').click()`);
const cellAction = (index, name) => page(`document.querySelectorAll('.notebook-cell')[${index}].querySelector('[data-notebook-action="${name}"]').click()`);
const source = (index, value) => page(`document.querySelectorAll('.notebook-cell')[${index}].dispatchEvent(new PointerEvent('pointerdown', { bubbles:true })); fx.editor(${index}).getModel().setValue(${JSON.stringify(value)})`);
const output = index => page(`document.querySelectorAll('.notebook-output')[${index}].textContent`);
const data = () => page(`fx.data()`);
const idle = () => until(() => page(`document.querySelector('.code-notebook')?.dataset.kernelState === 'idle' && !document.querySelector('[data-notebook-action="run-all"]').disabled`), "execution idle", 45000);
const run = async index => { await cellAction(index, "run-cell"); await idle(); };
const input = async value => {
  await until(() => page(`Boolean(document.querySelector('.notebook-input input'))`), "program input");
  await page(`(() => { const field = document.querySelector('.notebook-input input'); field.value = ${JSON.stringify(value)}; field.closest('form').requestSubmit(); })()`);
};
const setup = () => page(`window.fx = {
  editor(index) { const host = document.querySelectorAll('.notebook-cell-editor')[index]; return monaco.editor.getEditors().find(editor => editor.getDomNode()?.parentElement === host); },
  data() { return JSON.parse(monaco.editor.getModels().find(model => model.uri.scheme === 'YAAM-code' && model.uri.path.endsWith('/settings.ipynb')).getValue()); }
}; window.kernelIds = new Set(); window.YAAM.onNotebookEvent(message => kernelIds.add(message.id)); 0;`);
async function configure(config, browsePath) {
  await action("settings");
  await until(() => page(`Boolean(document.querySelector('.notebook-settings[open]'))`));
  await page(`(() => { const form = document.querySelector('.notebook-settings form'); const value = ${JSON.stringify(config)}; form.elements.mode.value = value.mode; form.elements.mode.dispatchEvent(new Event('change')); for (const key of ['executable','extension','language']) if (value[key] != null) form.elements[key].value = value[key]; form.elements.args.value = JSON.stringify(value.args || []); })()`);
  if (browsePath) { native.openResponses.push([browsePath]); await action("browse-executable"); await until(() => page(`document.querySelector('[name="executable"]').value === ${JSON.stringify(browsePath)}`)); }
  await action("apply-settings");
  await until(() => page(`!document.querySelector('.notebook-settings')`), "settings applied");
}
const gone = async pid => until(() => { try { process.kill(pid, 0); return false; } catch (error) { return error.code === "ESRCH"; } }, "process exits", 10000);
let passed = 0;
const check = async (name, fn) => { await fn(); console.log(`ok ${++passed} - ${name}`); };

(async () => {
  try {
    await app.start();
    await page(`document.getElementById('nav-code').click(); window.YAAMCode.open('settings.ipynb')`);
    await setup();
    await until(() => page(`Boolean(document.querySelector('.notebook-cell'))`));
    await check("insert/delete cells at the selected position, including the last cell, with undo", async () => {
      await cellAction(0, "insert-markdown");
      assert.deepEqual((await data()).cells.map(cell => cell.cell_type), ["code", "markdown", "markdown"]);
      assert.equal(await page(`document.querySelectorAll('.notebook-cell-editor')[1].hidden`), false, "new text cell is immediately editable");
      await source(1, "# Text and images\n\nSome **bold** text.");
      await cellAction(1, "delete-cell"); await action("undo");
      assert.match(NB.source((await data()).cells[1].source), /bold/);
      await cellAction(1, "delete-cell");
      await cellAction(1, "delete-cell"); await cellAction(0, "delete-cell");
      assert.equal((await data()).cells.length, 0);
      await action("add-code"); await action("add-markdown");
      assert.equal((await data()).cells.length, 2);
    });

    await check("native image picker embeds images without filename collisions and supports undo/save", async () => {
      await source(1, "# Notes");
      for (let i = 0; i < 2; i++) {
        native.openResponses.push([image]); await cellAction(1, "insert-image");
        await until(async () => Object.keys((await data()).cells[1].attachments || {}).length === i + 1);
      }
      await cellAction(1, "run-cell");
      await until(() => page(`document.querySelectorAll('.notebook-markdown img').length === 2`), "both embedded images rendered");
      await action("undo"); assert.equal(Object.keys((await data()).cells[1].attachments).length, 1);
      await action("redo"); await page(`window.YAAMCode.saveAll()`);
      const saved = JSON.parse(app.read("settings.ipynb"));
      assert.equal(Object.keys(saved.cells[1].attachments).length, 2);
      assert.equal(Object.values(saved.cells[1].attachments)[0]["image/png"], pixel);
      await cellAction(1, "insert-image"); // canceled chooser
      assert.equal(await page(`window.YAAMCode.hasUnsavedChanges`), false);
    });

    await check("paste and drop embed images in text cells while preserving the Markdown text", async () => {
      for (const type of ["paste", "drop"]) {
        await page(`(() => { const transfer = new DataTransfer(); transfer.items.add(new File([Uint8Array.from(atob(${JSON.stringify(pixel)}), c => c.charCodeAt(0))], 'pasted.png', {type:'image/png'})); const event = ${type === "paste" ? "new ClipboardEvent('paste', {clipboardData:transfer,bubbles:true,cancelable:true})" : "new DragEvent('drop', {dataTransfer:transfer,bubbles:true,cancelable:true})"}; document.querySelectorAll('.notebook-markdown')[1].dispatchEvent(event); })()`);
        await until(async () => Object.keys((await data()).cells[1].attachments).length === (type === "paste" ? 3 : 4));
      }
      assert.match(NB.source((await data()).cells[1].source), /# Notes/);
      assert.equal(await page(`document.querySelectorAll('.notebook-markdown img').length`), 4);
    });

    await check("settings reject missing executables and malformed argument arrays without closing", async () => {
      await action("settings"); await until(() => page(`Boolean(document.querySelector('.notebook-settings[open]'))`));
      await page(`(() => { const f=document.querySelector('.notebook-settings form'); f.elements.mode.value='python'; f.elements.mode.dispatchEvent(new Event('change')); f.elements.executable.value='/does/not/exist'; })()`);
      await action("apply-settings");
      await until(() => page(`document.querySelector('.notebook-settings .notebook-error').textContent.includes('existing executable')`));
      await page(`document.querySelector('[name="args"]').value='not JSON'`); await action("apply-settings");
      assert.match(await page(`document.querySelector('.notebook-settings .notebook-error').textContent`), /JSON array/);
      await action("cancel-settings");
    });

    await check("gear and browse choose the actual Python executable, with persistent variables", async () => {
      await configure({ mode: "python" }, wrapper);
      assert.equal((await page(`window.YAAM.notebookSettings('settings.ipynb')`)).config.executable, wrapper);
      await source(0, "import os\nprint(os.environ['YAAM_NOTEBOOK_TEST_INTERPRETER'])\nvalue = 41"); await run(0);
      assert.match(await output(0), /custom-python/);
      await cellAction(0, "insert-code"); await source(1, "print(value + 1)"); await run(1);
      assert.match(await output(1), /42/);
      await cellAction(1, "delete-cell");
      assert.equal((await page(`window.YAAM.notebookSettings('other.ipynb')`)).config.mode, "jupyter");
      await source(0, "import os\nprint(os.getpid())"); await run(0);
      const pid = Number((await output(0)).trim());
      await configure({ mode: "interpreter", executable: "/bin/sh", args: [], extension: ".sh", language: "shell" });
      await gone(pid);
    });

    await check("interpreter cells stream stdout, accept stdin and use the notebook directory", async () => {
      await source(0, 'read answer\nprintf "hello %s\\n" "$answer"\npwd'); await cellAction(0, "run-cell");
      await input("Ada"); await idle();
      assert.match(await output(0), /hello Ada/);
      assert.ok((await output(0)).includes(app.codebase));
      await source(0, 'printf "αβγ\\n"'); await run(0);
      assert.match(await output(0), /αβγ/);
    });

    await check("execution settings survive a renderer reload and are not written into portable notebook data", async () => {
      await page(`window.YAAMCode.saveAll()`); await action("shutdown");
      assert.doesNotMatch(app.read("settings.ipynb"), /custom python with spaces/);
      assert.equal(JSON.parse(fs.readFileSync(path.join(app.project, "YAAM-data", "editor", "notebook-settings.json")))["settings.ipynb"].mode, "interpreter");
      assert.equal((await page(`window.YAAM.openRecentProject(${JSON.stringify(app.project)})`)).ok, true);
      await page(`location.reload(); 0`);
      await until(() => page(`Boolean(window.YAAMCode && document.getElementById('nav-code'))`));
      await page(`document.getElementById('nav-code').click(); window.YAAMCode.open('settings.ipynb')`); await setup();
      await action("settings"); await until(() => page(`Boolean(document.querySelector('.notebook-settings[open]'))`));
      assert.equal(await page(`document.querySelector('[name="mode"]').value`), "interpreter");
      assert.equal(await page(`document.querySelector('[name="executable"]').value`), "/bin/sh");
      await action("cancel-settings"); await source(0, 'printf "after reload\\n"'); await run(0);
      assert.match(await output(0), /after reload/);
    });

    await check("compiler path compiles and runs a C cell with interactive stdin and reports compilation errors", async () => {
      await configure({ mode: "compiler", executable: "/usr/bin/clang", args: ["-std=c11"], extension: ".c", language: "c" });
      await source(0, '#include <stdio.h>\nint main(void) { int x; if (scanf("%d", &x) != 1) return 1; printf("C result: %d\\n", x * 2); return 0; }');
      await cellAction(0, "run-cell"); await input("21"); await idle();
      assert.match(await output(0), /C result: 42/);
      await source(0, "this is not valid C;"); await run(0);
      assert.match(await output(0), /Compiler exited with status/);
      assert.equal((await data()).cells[0].outputs.at(-1).output_type, "error");
    });

    await check("interrupt terminates an interpreter and its child process, allowing another run", async () => {
      await configure({ mode: "interpreter", executable: "/bin/sh", args: [], extension: ".sh", language: "shell" });
      await source(0, "sleep 120 &\necho $!\nwait"); await cellAction(0, "run-cell");
      await until(async () => /^\d+\s*$/.test(await output(0)), "child pid");
      const pid = Number((await output(0)).trim());
      await action("interrupt"); await idle(); await gone(pid);
      await source(0, 'printf "recovered\\n"'); await run(0); assert.match(await output(0), /recovered/);
    });

    await check("settings and image actions are translated and usable in the dark theme", async () => {
      await page(`(async () => { await window.YAAM.setLanguage('it'); window.dispatchEvent(new Event('YAAM:language-changed')); document.documentElement.setAttribute('data-theme','dark'); })()`);
      assert.equal(await page(`document.querySelector('[data-notebook-action="insert-image"]').textContent`), "Inserisci immagine");
      await action("settings"); await until(() => page(`Boolean(document.querySelector('.notebook-settings[open]'))`));
      assert.equal(await page(`document.querySelector('.notebook-settings h2').textContent`), "Impostazioni di esecuzione del notebook");
      assert.equal(await page(`document.querySelector('[data-notebook-action="settings"]').textContent`), "⚙");
      await page(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
      await app.wait(200);
      assert.ok(await page(`document.querySelector('.notebook-settings').getBoundingClientRect().height > 300`));
      await app.screenshot(path.join(app.scratch, "notebook-settings-dark-it.png"));
      await action("cancel-settings");
    });

    await check("standalone output limits interrupt the process and shutdown closes a program waiting for input", async () => {
      await source(0, "yes notebook-output"); await cellAction(0, "run-cell"); await idle();
      assert.ok(await page(`document.querySelector('.notebook-error').textContent.includes('16 MB')`));
      await source(0, "echo $$\nread answer"); await cellAction(0, "run-cell");
      await until(async () => /^\d+\s*$/.test(await output(0)), "waiting program pid");
      const pid = Number((await output(0)).trim());
      await action("shutdown"); await gone(pid);
      assert.equal(await page(`document.querySelector('.code-notebook').dataset.kernelState`), "stopped");
    });

    assert.deepEqual(native.consoleErrors, []);
    console.log(`${passed}/${passed} notebook settings scenarios passed; scratch: ${app.scratch}`);
  } catch (error) {
    console.error(error.stack || error); console.error("Scratch:", app.scratch); process.exitCode = 1;
    try { console.error(await page(`({errors:[...document.querySelectorAll('.notebook-error')].map(el=>el.textContent),state:document.querySelector('.code-notebook')?.dataset.kernelState,output:[...document.querySelectorAll('.notebook-output')].map(el=>el.textContent)})`)); } catch {}
  } finally {
    try { await page(`Promise.all([...window.kernelIds || []].map(id => window.YAAM.stopNotebookKernel(id)))`); } catch {}
    app.app.exit(process.exitCode || 0);
  }
})();
