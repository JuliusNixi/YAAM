/* Opt-in against a real Jupyter server with OCaml and Python; an isolated YAAM
 * project owns its test kernels. Existing server kernels are never reused. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { launch } = require("./code-editor-app.cjs");
const NB = require("../src/shared/notebook");
const { JupyterServer } = require("../src/main/notebook-jupyter");
const url = process.env.YAAM_JUPYTER_TEST_URL;
const token = process.env.YAAM_JUPYTER_TEST_TOKEN || "";
if (!url) { console.log("Jupyter live UI test skipped: set YAAM_JUPYTER_TEST_URL to a test server with OCaml and Python."); require("electron").app.exit(0); }
else {
  // Keep the temporary server token in the isolated Electron test keychain.
  if (token && process.platform === "darwin") require("electron").app.commandLine.appendSwitch("use-mock-keychain");
  const notebook = NB.empty(); notebook.cells.push(NB.cell("code"));
  for (const cell of notebook.cells) cell.metadata.slideshow = { slide_type: "slide" };
  const app = launch({ files: { "docker.ipynb": NB.serialize(notebook) }, language: "it", theme: "dark" });
  const { page, until } = app;
  const action = name => page(`document.querySelector('[data-notebook-action="${name}"]').click()`);
  const source = async (i, code) => {
    await page(`(() => {
      const cell = document.querySelectorAll('.notebook-cells > .notebook-cell')[${i}];
      cell.scrollIntoView({ block: 'nearest' });
      cell.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      fx.editor(${i}).getModel().setValue(${JSON.stringify(code)});
    })()`);
  };
  const output = i => page(`document.querySelectorAll('.notebook-output')[${i}].textContent`);
  const idle = () => until(() => page(`document.querySelector('.code-notebook').dataset.kernelState === 'idle'`), "remote execution", 45000);
  const run = async i => { await page(`document.querySelectorAll('.notebook-cell')[${i}].querySelector('[data-notebook-action="run-cell"]').click()`); await idle(); };
  const selectKernel = async name => {
    await page(`(() => { const select = document.querySelector('.notebook-kernel-select'); select.value = ${JSON.stringify(name)}; select.dispatchEvent(new Event('change')); })()`);
    await until(() => page(`document.querySelector('.notebook-kernel-select').value === ${JSON.stringify(name)} && document.querySelector('.code-notebook').dataset.kernelState === 'stopped'`));
  };
  const setup = () => page(`window.fx = {editor(i) { const host = document.querySelectorAll('.notebook-cell-editor')[i]; return monaco.editor.getEditors().find(e=>e.getDomNode()?.parentElement===host); }}; 0`);
  const server = new JupyterServer({ serverUrl: url, token });
  let passed = 0;
  const check = async (name, fn) => { await fn(); console.log('ok ' + ++passed + ' - ' + name); };
  (async () => {
    let initial;
    const watchdog = setTimeout(() => { console.error("Remote notebook UI test exceeded 180 seconds"); app.app.exit(1); }, 180000);
    try {
      console.log("Starting isolated YAAM for Jupyter UI tests");
      await app.start();
      initial = (await server.request("api/kernels")).map(k => k.id);
      console.log("Jupyter baseline read; opening notebook");
      await page(`document.getElementById('nav-code').click(); void window.YAAMCode.open('docker.ipynb'); 0`);
      await until(() => page(`Boolean(document.querySelector('.notebook-cell'))`), "notebook cells"); console.log("Notebook opened"); await setup();
      await check("Italian settings accept a complete notebook URL and discover Docker kernels", async () => {
        await action("settings"); await until(() => page(`Boolean(document.querySelector('.notebook-settings[open]'))`)); console.log("Settings opened");
        await page(`(() => {const f = document.querySelector('.notebook-settings form'); f.elements.mode.value='remote'; f.elements.mode.dispatchEvent(new Event('change')); f.elements.serverUrl.value=${JSON.stringify(url.replace(/\/$/, "") + "/notebooks/ocaml/01_OCaml%20-%20Primo%20Sguardo.ipynb")}; f.elements.token.value=${JSON.stringify(token)}; })()`);
        assert.equal(await page(`document.querySelector('[name="executable"]').parentElement.hidden`), true);
        assert.equal(await page(`document.querySelector('[name="token"]').type`), "password");
        await action("test-connection"); await until(() => page(`document.querySelector('.notebook-settings [role="status"]').textContent.includes('OCaml')`)); console.log("Connection tested");
        assert.match(await page(`document.querySelector('.notebook-settings [role="status"]').textContent`), /Kernel disponibili/);
        await app.screenshot(path.join(app.scratch, "docker-settings-dark-it.png")); console.log("Settings captured");
        await action("apply-settings"); await until(() => page(`!document.querySelector('.notebook-settings')`));
        const saved = (await page(`window.YAAM.notebookSettings('docker.ipynb')`)).config;
        assert.equal(saved.mode, "remote"); assert.equal(saved.remotePath, "ocaml");
        assert.equal(saved.serverUrl, url.replace(/\/$/, "") + "/");
        await selectKernel("ocaml-jupyter");
      });
      await check("OCaml executes in Docker with persistent variables, working directory and visible errors", async () => {
        await source(0, "let yaam_number = 41;;"); await run(0); assert.match(await output(0), /yaam_number.*41/);
        await source(1, "yaam_number + 1;;\nSys.getcwd ();;"); await run(1);
        await until(async () => (await output(1)).includes("/ocaml"), "remote working directory");
        assert.match(await output(1), /42/); assert.match(await output(1), /\/ocaml/);
        await source(1, "yaam_missing_name;;"); await run(1); assert.match(await output(1), /Unbound value/);
        await source(1, "yaam_number + 1;;"); await run(1); assert.match(await output(1), /42/);
        await page(`window.YAAMCode.saveAll()`);
        assert.equal(JSON.parse(app.read("docker.ipynb")).metadata.kernelspec.name, "ocaml-jupyter");
        await app.screenshot(path.join(app.scratch, "docker-ocaml-dark-it.png"));
      });
      await check("OCaml runs in full-window slides and preserves the Docker namespace on exit", async () => {
        await source(1, "yaam_number + 10;;");
        await page(`document.querySelectorAll('.notebook-cell')[0].dispatchEvent(new PointerEvent('pointerdown', {bubbles:true})); 0`);
        await action("present");
        assert.equal(await page(`document.querySelector('.notebook-presentation-dialog').matches(':modal')`), true);
        await until(() => page(`document.querySelector('.code-notebook').dataset.paginating === 'false'`), "slide pagination");
        await action("next-slide");
        await until(() => page(`!document.querySelectorAll('.notebook-cell')[1].hidden`), "second slide");
        await action("run-slide");
        await until(async () => /51/.test(await output(1)), "OCaml slide result");
        await idle();
        assert.match(await output(1), /51/);
        await action("exit-presentation");
        await source(1, "yaam_number + 1;;"); await run(1); assert.match(await output(1), /42/);
      });
      await check("interrupt and restart work against the remote OCaml kernel", async () => {
        await source(0, "while true do () done;;");
        await page(`document.querySelectorAll('.notebook-cell')[0].querySelector('[data-notebook-action="run-cell"]').click()`);
        await until(() => page(`document.querySelector('.code-notebook').dataset.kernelState==='busy'`));
        await app.wait(400); await action("interrupt"); await idle();
        await source(0, "21 * 2;;"); await run(0); assert.match(await output(0), /42/);
        app.native.dialogResponses.push(1); await action("restart"); await idle();
        await source(0, "yaam_number;;"); await run(0); assert.match(await output(0), /Unbound value/);
      });
      await check("the same server supports Python input and rich MIME outputs", async () => {
        await selectKernel("python3");
        await source(0, "value = input('Name: ')\nprint('Hello ' + value)\nfrom IPython.display import display, HTML\ndisplay(HTML('<b>Docker HTML</b>'))");
        await page(`document.querySelectorAll('.notebook-cell')[0].querySelector('[data-notebook-action="run-cell"]').click()`);
        await until(() => page(`Boolean(document.querySelector('.notebook-input input'))`));
        await page(`(() => { const field = document.querySelector('.notebook-input input'); field.value='Ada'; field.closest('form').requestSubmit(); })()`); await idle();
        assert.match(await output(0), /Hello Ada/);
        assert.ok(await page(`document.querySelector('.notebook-output-frame').srcdoc.includes('Docker HTML')`));
      });
      await check("navigation removes only YAAM's kernel and restores saved remote settings without executing", async () => {
        await page(`window.YAAMCode.saveAll()`); await page(`location.reload(); 0`);
        await until(async () => (await server.request("api/kernels")).map(k => k.id).sort().join() === initial.sort().join(), "remote cleanup");
        await until(() => page(`Boolean(window.YAAMCode && document.getElementById('nav-code'))`));
        await page(`document.getElementById('nav-code').click(); window.YAAMCode.open('docker.ipynb')`); await setup();
        await until(() => page(`Boolean(document.querySelector('.notebook-cell'))`));
        assert.equal(await page(`document.querySelector('.code-notebook').dataset.kernelState`), "stopped");
        assert.equal((await page(`window.YAAM.notebookSettings('docker.ipynb')`)).config.mode, "remote");
        const settingsText = fs.readFileSync(path.join(app.project, "YAAM-data", "editor", "notebook-settings.json"), "utf8"); assert.ok(settingsText.includes(url));
      });
      assert.deepEqual(app.native.consoleErrors, []);
      console.log(`${passed}/${passed} remote notebook UI scenarios passed; scratch: ${app.scratch}`);
    } catch (error) {
      console.error(error.stack || error); console.error(app.native.consoleErrors); process.exitCode = 1;
      try { console.error(await page(`({error:document.querySelector('.notebook-error')?.textContent,state:document.querySelector('.code-notebook')?.dataset.kernelState,output:[...document.querySelectorAll('.notebook-output')].map(x=>x.textContent)})`)); } catch {}
    } finally {
      clearTimeout(watchdog);
      try { await action("shutdown"); await until(async () => (await server.request("api/kernels")).every(k => initial.includes(k.id)), "final cleanup"); } catch {}
      app.app.exit(process.exitCode || 0);
    }
  })();
}
