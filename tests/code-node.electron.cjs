/* Exercise the real Node.js interpreter, PTY and editor in a temporary project. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { resolveCandidate } = require("../src/shared/shells");
const { launch } = require("./code-editor-app.cjs");

const script = "nested folder/run 'quoted' $file.js";
const source = `const fs = require("node:fs");
const path = require("node:path");
console.log("DATA=" + fs.readFileSync("local.txt", "utf8"));
console.log("NODE=" + path.basename(process.execPath));
process.stdin.once("data", chunk => {
  console.log("HELLO=" + chunk.toString().trim());
  process.exit(0);
});
`;
const node = resolveCandidate("node");
assert.ok(node, "Node.js must be on PATH to run this test");
const app = launch({ language: "it", files: {
  [script]: source, "nested folder/local.txt": "42",
  "module.mjs": 'import { basename } from "node:path"; console.log(basename(import.meta.url));\n',
  "error.cjs": 'console.error("CJS_ERROR"); process.exitCode = 7;\n',
  "note.txt": "text",
} });
const { page, until } = app;
const open = file => page(`window.YAAMCode.open(${JSON.stringify(file)}, {focus:true})`);
const click = selector => page(`document.querySelector(${JSON.stringify(selector)}).click(); 0`);
const sessions = () => page("window.YAAMCode.terminals()");
const output = id => page(`window.YAAMCode.terminalText(${JSON.stringify(id)}).join("\\n")`);
const settingsOpen = () => until(() => page("Boolean(document.querySelector('.code-node-settings-dialog[open]'))"), "Node settings");
const exited = id => until(async () => (await sessions()).find(s => s.id === id)?.exited, "Node exit");

(async () => {
  try {
    await app.start();
    await click("#nav-code");
    await open("note.txt");
    assert.equal(await page("document.querySelector('.code-node-run').hidden"), true);
    await open(script);
    assert.deepEqual(await page(`[...document.querySelectorAll('.code-pane-header .code-runner-button')]
      .filter(e => e.getBoundingClientRect().width).map(e => e.getAttribute('aria-label'))`),
      ["Esegui file JavaScript", "Impostazioni interprete Node.js"]);
    await click(".code-node-run");
    await settingsOpen();
    await click('[data-node-action="cancel"]');
    await until(() => page("!document.querySelector('.code-node-run').disabled"));
    assert.deepEqual(await sessions(), []);

    const edited = source.replace("HELLO=", "EDITED=");
    await page(`monaco.editor.getEditors().find(e => e.getDomNode()?.closest('.code-pane')).getModel().setValue(${JSON.stringify(edited)}); 0`);
    await click(".code-node-run");
    await settingsOpen();
    await page("document.querySelector('[name=executable]').value='missing-node'");
    await click('[data-node-action="apply"]');
    await until(() => page("document.querySelector('.code-node-settings-dialog [role=alert]').textContent.length > 0"));
    app.native.openResponses.push([node]);
    await click('[data-node-action="browse"]');
    await until(() => page(`document.querySelector('[name=executable]').value === ${JSON.stringify(node)}`));
    await click('[data-node-action="apply"]');
    const session = await until(async () => (await sessions())[0], "JavaScript terminal");
    await until(async () => (await output(session.id)).includes("NODE=" + path.basename(node)), "selected Node.js");
    assert.match(await output(session.id), /DATA=42/);
    assert.equal(app.read(script), edited);
    assert.equal(JSON.parse(fs.readFileSync(path.join(app.project, "YAAM-data", "editor", "node-settings.json"))).executable, node);
    await page(`window.YAAM.writeTerminal(${JSON.stringify(session.id)}, "Ada\\r")`);
    await exited(session.id);
    await until(async () => (await output(session.id)).includes("EDITED=Ada"));
    assert.match(await output(session.id), /codice 0/);

    for (const [file, expected, status] of [["module.mjs", "module.mjs", 0], ["error.cjs", "CJS_ERROR", 7]]) {
      await open(file);
      const before = new Set((await sessions()).map(s => s.id));
      await click(".code-node-run");
      const run = await until(async () => (await sessions()).find(s => !before.has(s.id)), file);
      await exited(run.id);
      await until(async () => (await output(run.id)).includes(expected), file);
      assert.match(await output(run.id), new RegExp("codice " + status));
    }

    await page("window.YAAMCode.flush()");
    assert.deepEqual((await page("window.YAAM.loadTerminalSessions()")).state.sessions, []);
    assert.equal((await page(`window.YAAM.openRecentProject(${JSON.stringify(app.project)})`)).ok, true);
    await Promise.all([new Promise(resolve => app.win.webContents.once("did-finish-load", resolve)), page("location.reload(); 0")]);
    await until(() => page("Boolean(window.YAAMCode && window.saveWorkflowProject)"));
    await click("#nav-code");
    await open(script);
    await click(".code-node-settings");
    await settingsOpen();
    assert.equal(await page("document.querySelector('[name=executable]').value"), node);
    await click('[data-node-action="cancel"]');
    assert.deepEqual(await sessions(), []);
    assert.deepEqual(app.native.consoleErrors, []);
    console.log("JavaScript editor passed for .js, .mjs and .cjs with project-specific Node.js settings");
  } catch (error) {
    console.error(error, app.native.dialogs);
    process.exitCode = 1;
  } finally { app.app.exit(process.exitCode || 0); }
})();
