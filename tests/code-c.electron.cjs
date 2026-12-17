/* Real compiler, executable, PTY and UI, in a separate hidden YAAM instance. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { resolveCandidate } = require("../src/shared/shells");
const { launch } = require("./code-editor-app.cjs");
const sourceFile = "src/run 'quoted' $file.c";
const source = '#include <stdio.h>\n#include "answer.h"\nint main(void) {\n  char name[64];\n  FILE *f = fopen("local.txt", "r");\n  if (!f) return 9;\n  fclose(f);\n  printf("ANSWER=%d\\nYour name: ", ANSWER);\n  fflush(stdout);\n  if (scanf("%63s", name) != 1) return 8;\n  printf("HELLO=%s\\n", name);\n  return 0;\n}\n';
const fast = '#include <stdio.h>\nint main(void) { puts("FAST_OUTPUT"); return 0; }\n';
const app = launch({ language: "it", theme: "dark", files: {
  [sourceFile]: source, "src/answer.h": "#define ANSWER 42\n", "src/local.txt": "local data",
  "fast.c": fast, "error.c": '#include <stdio.h>\nint main(void) { puts("MUST_NOT_RUN") return 0; }\n',
  "exit.c": "int main(void) { return 7; }\n", "wait.c": '#include <stdio.h>\nint main(void) { puts("WAITING"); fflush(stdout); getchar(); return 0; }\n',
  "note.txt": "text", "python.py": "print(42)\n", "header.h": "#define N 1\n",
}, beforeMain() {
  const terminals = require("../src/main/terminals"), create = terminals.createTerminals;
  terminals.createTerminals = (...args) => {
    const manager = create(...args), start = manager.create;
    manager.create = async (...options) => {
      const result = await start(...options);
      // Compiler output and fast exits can precede the IPC creation response.
      await new Promise(resolve => setTimeout(resolve, 250)); return result;
    };
    return manager;
  };
} });
const compiler = process.env.YAAM_TEST_CC || (process.platform === "win32"
  ? resolveCandidate("clang.exe") || resolveCandidate("gcc.exe")
  : process.platform === "darwin" ? "/usr/bin/clang" : "/usr/bin/cc");
if (!compiler) throw new Error("Install GCC/Clang or set YAAM_TEST_CC to its absolute executable path.");
const selected = process.platform === "win32" ? compiler : path.join(app.scratch, "compiler 'selected' $file");
if (process.platform !== "win32") fs.writeFileSync(selected, '#!/bin/sh\nprintf "SELECTED_COMPILER\\n"\nexec ' + "'" + compiler.replace(/'/g, "'\\''") + "'" + ' "$@"\n', { mode: 0o755 });
const { page, until } = app;
const action = selector => page(`document.querySelector(${JSON.stringify(selector)}).click(); 0`);
const sessions = () => page("window.YAAMCode.terminals()");
const output = id => page(`window.YAAMCode.terminalText(${JSON.stringify(id)}).join(${JSON.stringify("\n")})`);
const open = file => page(`window.YAAMCode.open(${JSON.stringify(file)}, {focus:true})`);
const dialog = () => until(() => page("Boolean(document.querySelector('.code-c-settings-dialog[open]'))"), "compiler settings");
const closeDialog = () => action('[data-c-action="cancel"]');
const edit = text => page(`monaco.editor.getEditors().find(e=>e.getDomNode()?.closest('.code-pane:not(.code-terminal-pane)')).getModel().setValue(${JSON.stringify(text)}); 0`);
const run = async () => {
  const before = new Set((await sessions()).map(s => s.id));
  await action(".code-c-run");
  return until(async () => (await sessions()).find(s => !before.has(s.id)), "C terminal");
};
const ended = id => until(async () => (await sessions()).find(s => s.id === id)?.exited, "program exit");
let passed = 0;
const check = async (label, fn) => { await fn(); console.log(`ok ${++passed} - ${label}`); };
(async () => {
  const watchdog = setTimeout(() => { console.error("C editor test timeout"); app.app.exit(1); }, 120000);
  try {
    await app.start(); app.win.webContents.focus();
    await page("document.getElementById('nav-code').click()"); await open(sourceFile);
    await check("C headers show the translated Icons8 run/settings controls only for C sources", async () => {
      const icons = await page(`['.code-c-run','.code-c-settings','.code-pane-header > .chat-pane-close'].map(s=>{const e=document.querySelector(s),r=e.getBoundingClientRect();return {x:r.x,w:r.width,label:e.getAttribute('aria-label'),mask:getComputedStyle(e.firstElementChild).maskImage};})`);
      assert.ok(icons.every(i => i.w > 0)); assert.ok(icons[0].x < icons[1].x && icons[1].x < icons[2].x);
      assert.equal(icons[0].label, "Compila ed esegui file C"); assert.equal(icons[1].label, "Impostazioni compilatore C");
      assert.match(icons[0].mask, /play\.png/); assert.match(icons[1].mask, /settings\.png/);
      assert.equal(await page("document.querySelector('.code-python-run').hidden"), true);
      for (const file of ["note.txt", "header.h", "python.py"]) {
        await open(file); assert.equal(await page("document.querySelector('.code-c-run').hidden"), true);
      }
      assert.equal(await page("document.querySelector('.code-python-run').hidden"), false);
      await open(sourceFile);
    });
    await check("first Run requests a compiler and cancellation does not start a process", async () => {
      await action(".code-c-run"); await dialog(); await closeDialog();
      await until(() => page("!document.querySelector('.code-c-run').disabled"));
      assert.deepEqual(await sessions(), []);
    });
    await check("settings reject invalid paths and remember the compiler chosen with Browse", async () => {
      await action(".code-c-settings"); await dialog();
      await page("document.querySelector('[name=executable]').value='/missing/clang'"); await action('[data-c-action="apply"]');
      await until(() => page("document.querySelector('.code-c-settings-dialog [role=alert]').textContent.length>0"));
      app.native.openResponses.push([selected]); await action('[data-c-action="browse"]');
      await until(() => page(`document.querySelector('[name=executable]').value===${JSON.stringify(selected)}`));
      await action('[data-c-action="apply"]'); await until(() => page("!document.querySelector('.code-c-settings-dialog')"));
      assert.equal(JSON.parse(fs.readFileSync(path.join(app.project, "YAAM-data", "editor", "c-settings.json"))).executable, selected);
      assert.equal((await page("window.YAAM.pythonSettings()")).config.executable, "");
    });
    await check("Run saves edits, invokes the selected compiler and supports includes, local files and stdin", async () => {
      const edited = source.replace("HELLO=", "EDITED_HELLO="); await edit(edited);
      const session = await run();
      await until(async () => (await output(session.id)).includes("Your name:"));
      assert.equal(app.read(sourceFile), edited);
      if (process.platform !== "win32") assert.match(await output(session.id), /SELECTED_COMPILER/);
      assert.match(await output(session.id), /ANSWER=42/);
      await page(`window.YAAM.writeTerminal(${JSON.stringify(session.id)}, "Ada\\r")`);
      await ended(session.id); await until(async () => (await output(session.id)).includes("EDITED_HELLO=Ada"));
      assert.match(await output(session.id), /codice 0/);
    });
    await check("compiler errors never run a program and runtime exit codes stay visible", async () => {
      for (const [file, expected] of [["fast.c", /FAST_OUTPUT/], ["error.c", /error:/], ["exit.c", /codice 7/]]) {
        await open(file); const session = await run(); await ended(session.id);
        await until(async () => expected.test(await output(session.id)), file);
        if (file === "error.c") { assert.doesNotMatch(await output(session.id), /^MUST_NOT_RUN$/m); assert.match(await output(session.id), /codice 1/); }
      }
    });
    await check("a failed recompile cannot run the previous binary or overwrite a source-folder executable", async () => {
      const sibling = app.at("fast"); fs.writeFileSync(sibling, "existing program");
      await open("fast.c"); await edit("int main(void) { syntax error; }\n");
      const session = await run(); await ended(session.id);
      await until(async () => (await output(session.id)).includes("error:"));
      assert.doesNotMatch(await output(session.id), /FAST_OUTPUT/);
      assert.equal(fs.readFileSync(sibling, "utf8"), "existing program");
    });
    await check("cancelling a save conflict prevents compilation", async () => {
      await open("fast.c"); await edit(fast);
      fs.writeFileSync(app.at("fast.c"), "int main(void) { return 3; }\n");
      const count = (await sessions()).length;
      app.native.dialogResponses.push("No"); await action(".code-c-run");
      await until(() => page("!document.querySelector('.code-c-run').disabled"));
      assert.equal((await sessions()).length, count);
      app.native.dialogResponses.push("Sì"); assert.equal(await page("window.YAAMCode.saveAll()"), true);
    });
    await check("running C programs accept Ctrl+C and are not restored as shell sessions", async () => {
      await open("wait.c"); const session = await run();
      await until(async () => (await output(session.id)).includes("WAITING"));
      await page("window.YAAMCode.flush()");
      const saved = await page("window.YAAM.loadTerminalSessions()");
      assert.equal(saved.state.sessions.some(s => s.id === session.id), false);
      await page(`window.YAAM.writeTerminal(${JSON.stringify(session.id)}, ${JSON.stringify("\x03")})`); await ended(session.id);
    });
    await check("compiler settings survive project reopening and icons follow the light theme", async () => {
      await page("window.YAAMCode.flush()");
      assert.equal((await page(`window.YAAM.openRecentProject(${JSON.stringify(app.project)})`)).ok, true);
      await Promise.all([new Promise(resolve => app.win.webContents.once("did-finish-load", resolve)), page("location.reload(); 0")]);
      await until(() => page("Boolean(window.YAAMCode && window.saveWorkflowProject)"));
      await page("document.getElementById('nav-code').click()"); await open(sourceFile);
      assert.deepEqual(await sessions(), []);
      await action(".code-c-settings"); await dialog();
      assert.equal(await page("document.querySelector('[name=executable]').value"), selected); await closeDialog();
      const dark = await page("getComputedStyle(document.querySelector('.code-c-run')).color");
      await page("document.documentElement.setAttribute('data-theme','light')");
      await until(async () => (await page("getComputedStyle(document.querySelector('.code-c-run')).color")) !== dark);
    });
    assert.deepEqual(app.native.consoleErrors, []);
    console.log(`${passed}/${passed} C editor scenarios passed; scratch: ${app.scratch}`);
  } catch (error) { console.error(error.stack || error); console.error(app.native.consoleErrors); console.error(app.native.dialogs); process.exitCode = 1; }
  finally { clearTimeout(watchdog); app.app.exit(process.exitCode || 0); }
})();
