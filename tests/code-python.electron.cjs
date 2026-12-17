/* Real Python, PTY, IPC and renderer in an isolated project and hidden window. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { launch } = require("./code-editor-app.cjs");
const script = "src/run 'quoted' $file.py";
const source = `import sys, os\nfrom helper import answer\nprint('INTERPRETER=' + sys.executable)\nprint('FOLDER=' + os.getcwd())\nprint('ANSWER=' + str(answer))\nname = input('Your name: ')\nprint('HELLO=' + name)\n`;
const app = launch({ files: { [script]: source, "src/helper.py": "answer = 42\n", "note.txt": "text", "fast.py": "print('FAST_OUTPUT')\n", "error.py": "raise RuntimeError('EXPECTED_ERROR')\n", "wait.py": "import time\nprint('WAITING', flush=True)\ntime.sleep(60)\n" }, language: "it", theme: "dark",
  beforeMain() {
    const terminals = require("../src/main/terminals"), create = terminals.createTerminals;
    terminals.createTerminals = (...args) => {
      const manager = create(...args), start = manager.create;
      manager.create = async (...options) => {
        const result = await start(...options);
        // Exercise output and exit arriving before the IPC creation response.
        await new Promise(resolve=>setTimeout(resolve,150)); return result;
      };
      return manager;
    };
  },
});
const python = path.resolve(__dirname, "../engine/.venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
const selected = path.join(app.scratch, "python selected" + (process.platform === "win32" ? ".exe" : ""));
fs.symlinkSync(python, selected);
const { page, until } = app;
const action = selector => page(`document.querySelector(${JSON.stringify(selector)}).click(); 0`);
const sessions = () => page(`window.YAAMCode.terminals()`);
const text = id => page(`window.YAAMCode.terminalText(${JSON.stringify(id)}).join(${JSON.stringify("\n")})`);
const open = async file => { await page(`window.YAAMCode.open(${JSON.stringify(file)},{focus:true})`); await until(() => page(`Boolean(document.querySelector('.code-python-run'))`)); };
const settings = () => action(".code-python-settings");
const dialog = () => until(() => page(`Boolean(document.querySelector('.code-python-settings-dialog[open]'))`), "interpreter settings");
const apply = () => action('[data-python-action="apply"]');
const closeSettings = () => action('[data-python-action="cancel"]');
const run = async () => {
  const before = new Set((await sessions()).map(s=>s.id));
  await action(".code-python-run");
  return until(async () => (await sessions()).find(s=>!before.has(s.id)), "Python terminal");
};
const ended = id => until(async () => (await sessions()).find(s=>s.id===id)?.exited, "Python exit");
let passed = 0;
const check = async (label, fn) => { await fn(); console.log(`ok ${++passed} - ${label}`); };
(async () => {
  const watchdog = setTimeout(() => { console.error("Python editor test timeout"); app.app.exit(1); }, 120000);
  try {
    await app.start(); app.win.webContents.focus();
    await page(`document.getElementById('nav-code').click()`); await open(script);
    await check("the Python header has Icons8 run/settings before the existing close button", async () => {
      const icons = await page(`['.code-python-run','.code-python-settings','.code-pane-header > .chat-pane-close'].map(s=>{const e=document.querySelector(s),r=e.getBoundingClientRect();return {x:r.x,w:r.width,label:e.getAttribute('aria-label'),mask:getComputedStyle(e.firstElementChild).maskImage};})`);
      assert.ok(icons.every(i=>i.w>0)); assert.ok(icons[0].x < icons[1].x && icons[1].x < icons[2].x);
      assert.equal(icons[0].label, "Esegui file Python"); assert.equal(icons[1].label, "Impostazioni interprete Python");
      assert.match(icons[0].mask, /play\.png/); assert.match(icons[1].mask, /settings\.png/);
      await open("note.txt"); assert.equal(await page(`document.querySelector('.code-python-run').hidden`), true);
      await open(script);
    });
    await check("Run requests the first interpreter and Cancel does not execute anything", async () => {
      await action(".code-python-run"); await dialog(); await closeSettings();
      await until(() => page(`!document.querySelector('.code-python-run').disabled`));
      assert.deepEqual(await sessions(), []);
    });
    await check("settings reject missing executables and save the file-picker selection", async () => {
      await settings(); await dialog();
      await page(`document.querySelector('[name="executable"]').value='/missing/python'`); await apply();
      await until(() => page(`document.querySelector('.code-python-settings-dialog [role="alert"]').textContent.length>0`));
      app.native.openResponses.push([selected]); await action('[data-python-action="browse"]');
      await until(() => page(`document.querySelector('[name="executable"]').value===${JSON.stringify(selected)}`));
      await apply(); await until(() => page(`!document.querySelector('.code-python-settings-dialog')`));
      assert.equal(JSON.parse(fs.readFileSync(path.join(app.project,"YAAM-data","editor","python-settings.json"))).executable, selected);
      await settings(); await dialog();
      assert.equal(await page(`document.querySelector('[name="executable"]').value`), selected); await closeSettings();
    });
    await check("Run saves edits, uses the selected Python and script folder, and supports stdin", async () => {
      const edited = source.replace("'HELLO='", "'EDITED_HELLO='");
      await page(`monaco.editor.getEditors().find(e=>e.getDomNode()?.closest('.code-pane:not(.code-terminal-pane)')).getModel().setValue(${JSON.stringify(edited)}); 0`);
      const session = await run();
      await until(async () => (await text(session.id)).includes("Your name:"), "Python input prompt");
      assert.equal(app.read(script), edited);
      const output = await text(session.id);
      assert.ok(output.replace(/\n/g, "").includes("INTERPRETER="+selected), output);
      assert.ok(output.replace(/\n/g, "").includes("FOLDER="+path.join(app.codebase,"src")), output); assert.match(output,/ANSWER=42/);
      await page(`window.YAAM.writeTerminal(${JSON.stringify(session.id)},${JSON.stringify("Ada\r")})`); await ended(session.id);
      await until(async () => (await text(session.id)).includes("EDITED_HELLO=Ada"));
      await app.screenshot(path.join(app.scratch,"python-run-dark-it.png"));
    });
    await check("fast output and Python errors remain visible after the process exits", async () => {
      for (const [file, expected] of [["fast.py","FAST_OUTPUT"],["error.py","EXPECTED_ERROR"]]) {
        await open(file); const session = await run(); await ended(session.id);
        await until(async () => (await text(session.id)).includes(expected), file);
        const output = await text(session.id);
        assert.match(output, file==="error.py" ? /codice 1/ : /codice 0/);
      }
    });
    await check("a save conflict cancelled by the user prevents execution", async () => {
      await open("fast.py");
      await page(`monaco.editor.getEditors().find(e=>e.getDomNode()?.closest('.code-pane:not(.code-terminal-pane)')).getModel().setValue("print('UNSAVED')"); 0`);
      fs.writeFileSync(app.at("fast.py"), "print('EXTERNAL')\n");
      const count = (await sessions()).length;
      app.native.dialogResponses.push("No"); await action(".code-python-run");
      await until(() => page(`!document.querySelector('.code-python-run').disabled`));
      assert.equal((await sessions()).length, count); assert.match(app.read("fast.py"), /EXTERNAL/);
      // Keep the conflict out of the later project-reopen check.
      app.native.dialogResponses.push("Sì"); assert.equal(await page(`window.YAAMCode.saveAll()`), true);
    });
    await check("running Python is not persisted as a shell and can be interrupted with Ctrl+C", async () => {
      await open("wait.py"); const session = await run();
      await until(async () => (await text(session.id)).includes("WAITING"));
      await page(`window.YAAMCode.flush()`);
      const saved = await page(`window.YAAM.loadTerminalSessions()`);
      assert.equal(saved.ok, true);
      assert.equal(saved.state.sessions.some(s=>s.id===session.id), false);
      await page(`window.YAAM.writeTerminal(${JSON.stringify(session.id)},${JSON.stringify("\x03")})`); await ended(session.id);
      await until(async () => (await text(session.id)).includes("KeyboardInterrupt"));
    });
    await check("interpreter selection survives project reopening without rerunning scripts", async () => {
      await page(`window.YAAMCode.flush()`);
      assert.equal((await page(`window.YAAM.openRecentProject(${JSON.stringify(app.project)})`)).ok, true);
      await Promise.all([new Promise(resolve=>app.win.webContents.once('did-finish-load',resolve)), page(`location.reload(); 0`)]);
      await until(() => page(`Boolean(window.YAAMCode && window.saveWorkflowProject)`));
      await page(`document.getElementById('nav-code').click()`); await open(script);
      assert.deepEqual(await sessions(), []);
      await settings(); await dialog(); assert.equal(await page(`document.querySelector('[name="executable"]').value`), selected); await closeSettings();
      await until(() => page(`document.querySelector('.code-editor-host .view-lines')?.textContent.includes('INTERPRETER')`), "restored Python editor");
      const darkBackground = await page(`getComputedStyle(document.querySelector('.code-python-run')).color`);
      await page(`document.documentElement.setAttribute('data-theme','light')`);
      await until(async () => (await page(`getComputedStyle(document.querySelector('.code-python-run')).color`))!==darkBackground, "light header icons");
      await app.wait(150);
      await app.screenshot(path.join(app.scratch,"python-header-light-it.png"));
    });
    assert.deepEqual(app.native.consoleErrors, []);
    console.log(`${passed}/${passed} Python editor scenarios passed; scratch: ${app.scratch}`);
  } catch (error) { console.error(error.stack||error); console.error(app.native.consoleErrors); console.error(app.native.dialogs); process.exitCode=1; }
  finally { clearTimeout(watchdog); app.app.exit(process.exitCode||0); }
})();
