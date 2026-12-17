/* Real YAAM in a hidden window, scratch project and isolated HOME/profile.
 * Real Jupyter kernels: no messages, settings or processes of a running YAAM
 * instance are touched. Run via npm run test:notebooks. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { launch } = require("./code-editor-app.cjs");
const NB = require("../src/shared/notebook");
const notebook = NB.empty();
notebook.metadata.custom = { retained: [1, "two"] };
notebook.vendor = { untouched: true };
const markdown = NB.cell("markdown"); markdown.source = ["# Notebook demo\n", "\n**Rich** text."];
const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==";
markdown.attachments = { "dot.png": { "image/png": pixel } };
markdown.source.push("\n\n![dot](attachment:dot.png)\n\n`attachment:dot.png`");
notebook.cells.unshift(markdown);
notebook.cells[1].source = ["answer = 40\n", "print('hello notebook')\n", "answer + 2"];
notebook.cells[1].metadata.tags = ["parameters"];
notebook.cells[1].outputs = [{ output_type: "display_data", metadata: {}, data: { "text/html": "<b>saved output</b><script>parent.savedOutputRan=true</script>" } }];
const app = launch({ files: { "demo.ipynb": NB.serialize(notebook), "second.ipynb": NB.serialize(NB.empty()), "invalid.ipynb": "{ broken json", "normal.py": "print('ordinary editor')\n" } });
const { page, until, native } = app;
let passed = 0;
async function check(name, run) { await run(); passed++; console.log(`ok ${passed} - ${name}`); }
const action = name => page(`document.querySelector('.code-notebook [data-notebook-action="${name}"]').click()`);
const cellAction = (index, name) => page(`document.querySelectorAll('.notebook-cell')[${index}].querySelector('[data-notebook-action="${name}"]').click()`);
const source = (index, text) => page(`document.querySelectorAll('.notebook-cell')[${index}].dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); fx.editor(${index}).focus(); fx.editor(${index}).getModel().setValue(${JSON.stringify(text)})`);
const outputs = index => page(`document.querySelectorAll('.notebook-output')[${index}].textContent`);
const idle = () => until(() => page(`document.querySelector('.code-notebook')?.dataset.kernelState === 'idle' && !document.querySelector('[data-notebook-action="run-all"]').disabled`), "kernel idle", 45000);
async function run(index) {
  await cellAction(index, "run-cell");
  await until(() => page(`['starting','busy'].includes(document.querySelector('.code-notebook').dataset.kernelState) || document.querySelectorAll('.notebook-cell')[${index}].querySelector('.notebook-execution-count').textContent !== '[ ]'`), "execution starts");
  await idle();
}

(async () => {
  try {
    await app.start();
    await page(`document.getElementById('nav-code').click()`);
    await page(`window.YAAMCode.open('demo.ipynb', { focus: true })`);
    await page(`window.fx = {
      editor(index) { const host = document.querySelectorAll('.notebook-cell-editor')[index]; return monaco.editor.getEditors().find(editor => editor.getDomNode()?.parentElement === host); },
      data() { return JSON.parse(monaco.editor.getModels().find(model => model.uri.scheme === 'YAAM-code' && model.uri.path.endsWith('/demo.ipynb')).getValue()); },
    }; window.kernelIds = new Set(); window.YAAM.onNotebookEvent(message => window.kernelIds.add(message.id)); 0;`);

    await check("opens cells and saved output without executing code or scripts", async () => {
      assert.equal(await page(`document.querySelectorAll('.notebook-cell').length`), 2);
      assert.equal(await page(`document.querySelector('.code-notebook').dataset.kernelState`), "stopped");
      assert.equal(await page(`document.querySelector('.notebook-markdown h1').textContent`), "Notebook demo");
      assert.equal(await page(`document.querySelector('.notebook-markdown img').getAttribute('src')`), `data:image/png;base64,${pixel}`);
      assert.equal(await page(`document.querySelector('.notebook-markdown code').textContent`), "attachment:dot.png");
      assert.equal(await page(`document.querySelector('.notebook-output iframe').getAttribute('sandbox')`), "");
      assert.equal(await page(`Boolean(window.savedOutputRan)`), false);
      assert.equal(await page(`window.YAAMCode.hasUnsavedChanges`), false);
      await until(() => page(`document.querySelector('.notebook-kernel-select option[value="python3"]') && !document.querySelector('.notebook-error').textContent`), "kernel discovery");
    });

    await check("editing and saving retains notebook metadata, cells and unknown fields", async () => {
      await source(1, "answer = 40\nprint('hello notebook')\nanswer + 2");
      await cellAction(1, "duplicate-cell");
      assert.equal(await page(`document.querySelectorAll('.notebook-cell').length`), 3);
      await cellAction(2, "move-up");
      await cellAction(1, "delete-cell");
      assert.equal(await page(`window.YAAMCode.hasUnsavedChanges`), true);
      assert.equal(await page(`window.YAAMCode.saveAll()`), true);
      const saved = JSON.parse(app.read("demo.ipynb"));
      assert.deepEqual(saved.metadata, notebook.metadata);
      assert.deepEqual(saved.vendor, notebook.vendor);
      assert.deepEqual(saved.cells[1].metadata.tags, ["parameters"]);
      assert.equal(saved.cells[1].id, notebook.cells[1].id);
    });

    await check("real kernel streams output, evaluates expressions and persists variables between cells", async () => {
      await run(1);
      assert.match(await outputs(1), /hello notebook/);
      assert.match(await outputs(1), /42/);
      await source(1, "print(answer + 3)"); await run(1);
      assert.match(await outputs(1), /43/);
      assert.equal(await page(`fx.data().cells[1].execution_count`), 2);
      await page(`window.YAAMCode.saveAll()`);
      assert.match(JSON.stringify(JSON.parse(app.read("demo.ipynb")).cells[1].outputs), /43/);
    });

    await check("stdin input is interactive and does not become source or metadata", async () => {
      await source(1, "name = input('Your name: ')\nprint('Welcome', name)");
      await cellAction(1, "run-cell");
      await until(() => page(`Boolean(document.querySelector('.notebook-input input'))`), "stdin prompt");
      await page(`(() => { const input = document.querySelector('.notebook-input input'); input.value = 'Ada'; input.closest('form').requestSubmit(); })()`);
      await idle(); assert.match(await outputs(1), /Welcome Ada/);
      assert.equal(await page(`document.querySelector('.notebook-input input') === null`), true);
    });

    await check("two input requests in one execution each receive their own answer", async () => {
      await source(1, "first = input('First: ')\nsecond = input('Second: ')\nprint(first + '-' + second)");
      await cellAction(1, "run-cell");
      for (const [prompt, answer] of [["First", "one"], ["Second", "two"]]) {
        await until(() => page(`document.querySelector('.notebook-input label')?.textContent.includes(${JSON.stringify(prompt)})`), prompt);
        await page(`(() => { const field = document.querySelector('.notebook-input input'); field.value = ${JSON.stringify(answer)}; field.closest('form').requestSubmit(); })()`);
      }
      await idle(); assert.match(await outputs(1), /one-two/);
    });

    await check("rich display updates, clear_output and isolated interactive HTML", async () => {
      await source(1, "from IPython.display import display, HTML, clear_output\nprint('removed')\nclear_output(wait=True)\nh = display(HTML('<b>old</b>'), display_id=True)\nh.update(HTML('<button onclick=\\\"this.textContent=123\\\">click</button><b>updated</b>'))");
      await run(1);
      assert.doesNotMatch(await outputs(1), /removed/);
      assert.equal(await page(`document.querySelectorAll('.notebook-output iframe').length`), 1);
      assert.equal(await page(`document.querySelector('.notebook-output iframe').srcdoc.includes('updated')`), true);
      assert.equal(await page(`document.querySelector('.notebook-output iframe').getAttribute('sandbox')`), "allow-scripts");
      assert.equal(await page(`document.querySelector('.notebook-output iframe').srcdoc.includes("connect-src 'none'")`), true);
      const frame = await until(async () => {
        for (const candidate of app.win.webContents.mainFrame.frames) {
          try { if (await candidate.executeJavaScript("Boolean(document.querySelector('button'))")) return candidate; } catch {}
        }
      }, "interactive output loads");
      assert.equal(await frame.executeJavaScript("document.querySelector('button').click(); document.querySelector('button').textContent"), "123");
      assert.equal(await frame.executeJavaScript("typeof window.YAAM"), "undefined");
      assert.equal(await frame.executeJavaScript("(() => { try { void parent.document; return false; } catch { return true; } })()"), true);
    });

    await check("display updates from a later cell repaint their original output", async () => {
      await source(1, "from IPython.display import display, HTML\nshared_display = display(HTML('<b>before update</b>'), display_id=True)"); await run(1);
      await action("add-code");
      await source(2, "shared_display.update(HTML('<b>updated from another cell</b>'))"); await run(2);
      assert.equal(await page(`document.querySelectorAll('.notebook-output')[1].querySelector('iframe').srcdoc.includes('updated from another cell')`), true);
      await cellAction(2, "delete-cell");
    });

    await check("PNG, SVG and structured JSON outputs render from the real kernel", async () => {
      await source(1, `import base64\nfrom IPython.display import display, Image, SVG, JSON\ndisplay(Image(data=base64.b64decode('${pixel}')))\ndisplay(SVG('<svg xmlns="http://www.w3.org/2000/svg"><circle r="10"/></svg>'))\ndisplay(JSON({'value': 42}))`);
      await run(1);
      assert.equal(await page(`document.querySelectorAll('.notebook-output img').length`), 1);
      assert.equal(await page(`document.querySelector('.notebook-output iframe').getAttribute('sandbox')`), "");
      assert.match(await outputs(1), /"value": 42/);
    });

    await check("password input masks typing and does not save the password", async () => {
      await source(1, "import getpass\nsecret = getpass.getpass('Password: ')\nprint(len(secret))");
      await cellAction(1, "run-cell");
      await until(() => page(`Boolean(document.querySelector('.notebook-input input[type="password"]'))`), "password prompt");
      await page(`(() => { const input = document.querySelector('.notebook-input input'); input.value = 'test-secret-value'; input.closest('form').requestSubmit(); })()`);
      await idle(); assert.match(await outputs(1), /17/);
      assert.equal(await page(`JSON.stringify(fx.data()).includes('test-secret-value')`), false);
    });

    await check("interrupt stops a busy kernel and the same kernel remains usable", async () => {
      await source(1, "import time\nprint('interrupt-ready', flush=True)\nwhile True: time.sleep(0.1)");
      await cellAction(1, "run-cell");
      // The renderer enters 'busy' before Jupyter receives the execution.
      // Wait for the loop to start so SIGINT cannot precede the request.
      await until(async () => (await outputs(1)).includes('interrupt-ready'), "kernel executing the loop");
      await action("interrupt"); await idle();
      assert.match(await outputs(1), /KeyboardInterrupt/);
      await source(1, "print(answer)"); await run(1); assert.match(await outputs(1), /40/);
    });

    await check("oversized output is bounded and reports why execution was interrupted", async () => {
      await source(1, "print('x' * (17 * 1024 * 1024))"); await run(1);
      assert.match(await page(`document.querySelector('.notebook-error').textContent`), /16 MB/);
      assert.ok((await outputs(1)).length < 16 * 1024 * 1024);
      await source(1, "print('after output limit')"); await run(1); assert.match(await outputs(1), /after output limit/);
    });

    await check("switching to a text file and back keeps notebook state and the kernel", async () => {
      await page(`window.YAAMCode.saveAll()`);
      await page(`window.YAAMCode.open('normal.py')`);
      assert.equal(await page(`document.querySelector('.code-notebook') === null`), true);
      assert.equal(await page(`document.querySelector('.code-editor-host').hidden`), false);
      await page(`window.YAAMCode.open('demo.ipynb')`);
      await source(1, "print(answer + 4)"); await run(1); assert.match(await outputs(1), /44/);
    });

    await check("separate notebooks have separate namespaces", async () => {
      await page(`window.YAAMCode.open('second.ipynb')`);
      await source(0, "print(answer)"); await run(0); assert.match(await outputs(0), /NameError/);
      await action("shutdown");
      await until(() => page(`document.querySelector('.code-notebook').dataset.kernelState === 'stopped'`));
      await page(`window.YAAMCode.open('demo.ipynb')`);
      await source(1, "print(answer + 5)"); await run(1); assert.match(await outputs(1), /45/);
    });

    await check("run all executes in order and stops on an error", async () => {
      await source(1, "order = ['first']");
      await action("add-code"); await source(2, "order.append('second')\nprint(order)\nraise ValueError('stop here')");
      await action("add-code"); await source(3, "print('must not run')");
      assert.deepEqual(await page(`fx.data().cells.map(cell => Array.isArray(cell.source) ? cell.source.join('') : cell.source)`), [markdown.source.join(""), "order = ['first']", "order.append('second')\nprint(order)\nraise ValueError('stop here')", "print('must not run')"]);
      await action("run-all"); await idle();
      assert.match(await outputs(2), /first.*second/);
      assert.match(await outputs(2), /stop here/);
      assert.doesNotMatch(await outputs(3), /must not run/);
      assert.equal(await page(`fx.data().cells[3].execution_count`), null);
    });

    await check("JSON mode preserves edits and blocks returning to cells with invalid JSON", async () => {
      await action("json");
      assert.equal(await page(`document.querySelector('.code-pane').classList.contains('notebook-json-mode')`), true);
      await page(`window.savedJSON = fx.data(); monaco.editor.getModels().find(model => model.uri.scheme === 'YAAM-code' && model.uri.path.endsWith('/demo.ipynb')).setValue('{ invalid')`);
      await action("json");
      assert.equal(await page(`document.querySelector('.code-pane').classList.contains('notebook-json-mode')`), true);
      await page(`monaco.editor.getModels().find(model => model.uri.scheme === 'YAAM-code' && model.uri.path.endsWith('/demo.ipynb')).setValue(JSON.stringify(window.savedJSON))`);
      await action("json");
      assert.equal(await page(`document.querySelectorAll('.notebook-cell').length`), 4);
    });

    await check("restart clears the namespace and shutdown terminates the kernel process", async () => {
      native.dialogResponses.push("Yes");
      await action("restart"); await idle();
      await source(1, "print(answer)"); await run(1); assert.match(await outputs(1), /NameError/);
      await source(1, "import os\nprint(os.getpid())"); await run(1);
      const pid = Number((await outputs(1)).trim()); assert.ok(pid > 1);
      await action("shutdown");
      await until(() => { try { process.kill(pid, 0); return false; } catch (error) { return error.code === "ESRCH"; } }, "kernel process exits", 10000);
    });

    await check("new notebooks are valid and malformed files stay editable as JSON", async () => {
      assert.equal((await page(`window.YAAM.createCodebaseFile('', 'new.ipynb')`)).ok, true);
      await page(`window.YAAMCode.open('new.ipynb')`);
      assert.equal(await page(`document.querySelectorAll('.notebook-cell').length`), 1);
      await page(`window.YAAMCode.open('invalid.ipynb')`);
      assert.equal(await page(`document.querySelector('.code-notebook') === null`), true);
      assert.equal(await page(`document.querySelector('.code-pane-status').hidden`), false);
      assert.equal(app.read("invalid.ipynb"), "{ broken json");
      await page(`monaco.editor.getModels().find(model => model.uri.scheme === 'YAAM-code' && model.uri.path.endsWith('/invalid.ipynb')).setValue(${JSON.stringify(NB.serialize(NB.empty()))})`);
      await page(`window.YAAMCode.saveAll()`);
      assert.equal(await page(`document.querySelectorAll('.notebook-cell').length`), 1, "saving a repair opens the cells");
    });

    await check("Markdown editing, cell types and structural undo preserve the document", async () => {
      await action("add-markdown");
      await cellAction(1, "edit-cell");
      await source(1, "# Edited Markdown\n\n$x^2$");
      await cellAction(1, "run-cell");
      assert.equal(await page(`document.querySelectorAll('.notebook-markdown')[1].querySelector('h1').textContent`), "Edited Markdown");
      assert.equal(await page(`Boolean(document.querySelectorAll('.notebook-markdown')[1].querySelector('.katex'))`), true);
      await page(`(() => { const select = document.querySelectorAll('.notebook-cell-toolbar select')[1]; select.value = 'raw'; select.dispatchEvent(new Event('change')); })()`);
      assert.equal(await page(`document.querySelectorAll('.notebook-cell')[1].dataset.cellType`), "raw");
      await action("undo");
      assert.equal(await page(`document.querySelectorAll('.notebook-cell')[1].dataset.cellType`), "markdown");
      await action("redo");
      assert.equal(await page(`document.querySelectorAll('.notebook-cell')[1].dataset.cellType`), "raw");
    });

    await check("notebook labels and cell editors follow Italian and the dark theme", async () => {
      await page(`(async () => { await window.YAAM.setLanguage('it'); window.dispatchEvent(new Event('YAAM:language-changed')); document.documentElement.setAttribute('data-theme', 'dark'); })()`);
      assert.equal(await page(`document.querySelector('[data-notebook-action="run-all"]').textContent`), "Esegui tutte le celle");
      assert.equal(await page(`document.querySelector('.notebook-kernel-status').textContent`), "Kernel arrestato");
      assert.equal(await page(`document.querySelector('.notebook-kernel-select').getAttribute('aria-label')`), "Kernel del notebook");
      await app.screenshot(path.join(app.scratch, "notebook-dark-it.png"));
      await page(`(async () => { await window.YAAM.setLanguage('en'); window.dispatchEvent(new Event('YAAM:language-changed')); document.documentElement.setAttribute('data-theme', 'light'); })()`);
    });

    await check("saving an external conflict preserves both versions until the user chooses", async () => {
      await page(`window.YAAMCode.open('demo.ipynb')`);
      await page(`window.YAAMCode.saveAll()`);
      await source(1, "print('local change')");
      const external = JSON.parse(app.read("demo.ipynb")); external.metadata.external = true;
      fs.writeFileSync(app.at("demo.ipynb"), NB.serialize(external));
      native.dialogResponses.push("No");
      assert.equal(await page(`window.YAAMCode.saveAll()`), false);
      assert.equal(JSON.parse(app.read("demo.ipynb")).metadata.external, true);
      native.dialogResponses.push("Yes");
      assert.equal(await page(`window.YAAMCode.saveAll()`), true);
      assert.equal(JSON.parse(app.read("demo.ipynb")).metadata.external, undefined);
    });

    await check("an invalid external edit opens JSON repair without overwriting it with stale cells", async () => {
      const saved = app.read("demo.ipynb");
      fs.writeFileSync(app.at("demo.ipynb"), "{ external invalid JSON");
      await until(() => page(`document.querySelector('.code-pane').classList.contains('notebook-json-mode')`), "external invalid JSON");
      assert.equal(app.read("demo.ipynb"), "{ external invalid JSON");
      assert.equal(await page(`document.querySelector('[data-notebook-action="run-all"]').disabled`), true);
      await page(`monaco.editor.getModels().find(model => model.uri.scheme === 'YAAM-code' && model.uri.path.endsWith('/demo.ipynb')).setValue(${JSON.stringify(saved)})`);
      await page(`window.YAAMCode.saveAll()`);
      await action("json");
      assert.equal(await page(`document.querySelectorAll('.notebook-cell').length`), 4);
    });

    await check("kernel crashes are reported and execution can start a fresh kernel", async () => {
      await source(1, "import os\nos._exit(7)"); await cellAction(1, "run-cell");
      await until(() => page(`document.querySelector('.code-notebook').dataset.kernelState === 'stopped' && document.querySelector('.notebook-error').textContent.includes('unexpectedly')`), "kernel crash", 45000);
      await source(1, "print('recovered')"); await run(1); assert.match(await outputs(1), /recovered/);
    });

    await check("closing the project stops a busy kernel without affecting any other YAAM instance", async () => {
      await source(1, "import os\nprint(os.getpid())"); await run(1);
      const pid = Number((await outputs(1)).trim()); assert.ok(pid > 1);
      await source(1, "import time\nwhile True: time.sleep(0.1)"); await cellAction(1, "run-cell");
      await until(() => page(`document.querySelector('.code-notebook').dataset.kernelState === 'busy'`));
      native.dialogResponses.push("No");
      // Await navigation from the main process: a promise inside the old
      // renderer loses its execution context when the home page loads.
      const { Menu } = require("electron");
      Menu.getApplicationMenu().items.flatMap(item => item.submenu?.items || []).find(item => item.label === "Close project").click();
      await until(() => !app.win.webContents.isLoading() && app.win.webContents.getURL().endsWith("index.html"), "project closes", 15000);
      await until(() => { try { process.kill(pid, 0); return false; } catch (error) { return error.code === "ESRCH"; } }, "project kernel exits", 10000);
    });

    console.log(`${passed}/${passed} notebook scenarios passed; scratch: ${app.scratch}`);
    const unexpected = native.consoleErrors.filter(message => !message.startsWith("Blocked script execution in 'about:srcdoc'"));
    assert.deepEqual(unexpected, [], "no unexpected renderer errors");
  } catch (error) {
    console.error(error.stack || error);
    console.error("Scratch:", app.scratch);
    try { console.error(await page(`({error: document.querySelector('.notebook-error')?.textContent, state: document.querySelector('.code-notebook')?.dataset.kernelState, output: [...document.querySelectorAll('.notebook-output')].map(el => el.textContent)})`)); } catch {}
    process.exitCode = 1;
  } finally {
    try { await page(`Promise.all([...window.kernelIds || []].map(id => window.YAAM.stopNotebookKernel(id)))`); } catch {}
    app.app.exit(process.exitCode || 0);
  }
})();
