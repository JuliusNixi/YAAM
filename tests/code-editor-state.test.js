const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { STATE_FILE, stateFile, defaultState, loadCodeEditorState, normalizeState, saveCodeEditorState } = require("../src/main/code-editor-state");

async function project(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-code-state-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, "YAAM-data", "editor"), { recursive: true });
  return { root, file: path.join(root, "YAAM-data", "editor", STATE_FILE) };
}

test("a new project starts with an empty code workspace", async (t) => {
  const { root, file } = await project(t);
  assert.equal(stateFile(root), file);
  await fs.writeFile(file, "{}");
  assert.deepEqual(await loadCodeEditorState(root), { version: 1, expanded: [], layout: null, active: "", activeTerminal: "", terminalShell: "", views: {}, git: { open: true, height: 0, collapsed: [] } });
  assert.deepEqual(defaultState(), await loadCodeEditorState(root));
});

test("panels, expanded folders and per-file views survive a restart", async (t) => {
  const { root, file } = await project(t);
  const state = {
    version: 1,
    expanded: ["src", "src/lib"],
    layout: { axis: "horizontal", ratio: 0.65, first: { file: "src/main.c" }, second: { axis: "vertical", first: { file: "README.md" }, second: { file: "src/lib/util.py" } } },
    active: "README.md",
    activeTerminal: "",
    terminalShell: "",
    views: { "src/main.c": { cursorState: [{ position: { lineNumber: 12, column: 4 } }], viewState: { scrollTop: 480 }, contributionsState: {} } },
    git: { open: false, height: 320, collapsed: ["commits"] },
  };
  assert.deepEqual(await saveCodeEditorState(root, state), { ok: true });
  assert.deepEqual(await loadCodeEditorState(root), state);
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), state);
  assert.deepEqual((await fs.readdir(path.dirname(file))).sort(), [STATE_FILE]);
});

test("damaged or hostile state is reduced to safe relative paths", () => {
  const state = normalizeState({
    version: 99,
    expanded: ["src", "src", "../outside", "/etc", "a/./b", 7, "", "ok//dir/"],
    layout: { axis: "horizontal",
      first: { axis: "diagonal", first: { file: "x.js" }, second: { file: "y.js" } },
      second: { axis: "vertical", first: { file: "../../secret" }, second: { axis: "vertical", first: { file: "a.py" }, second: { file: "a.py" } } } },
    active: "not-open.js",
    views: { "a.py": { viewState: { scrollTop: 3 } }, "../leak": { x: 1 }, "b.py": "text", "c.py": [1], "d.py": { blob: "x".repeat(40000) } },
    extra: "ignored",
  });
  assert.deepEqual(state, { version: 1, expanded: ["src", "etc", "ok/dir"], layout: { file: "a.py" }, active: "a.py", activeTerminal: "", terminalShell: "",
    views: { "a.py": { viewState: { scrollTop: 3 } } }, git: { open: true, height: 0, collapsed: [] } });
  assert.deepEqual(normalizeState({ git: { open: 0, height: -5, collapsed: ["commits", "nope", 3] } }).git, { open: true, height: 0, collapsed: ["commits"] });
  assert.deepEqual(normalizeState({ git: { open: false, height: 240, collapsed: "all" } }).git, { open: false, height: 240, collapsed: [] });
  assert.deepEqual(normalizeState({ git: "text" }).git, { open: true, height: 0, collapsed: [] });
  for (const junk of [null, 1, "text", [], { layout: "x", expanded: {}, views: [] }]) assert.deepEqual(normalizeState(junk), defaultState());
  const split = { axis: "horizontal", first: { file: "a.py" }, second: { file: "b.py" } };
  for (const ratio of [0, 1, -2, "0.5", true]) {
    assert.deepEqual(normalizeState({ layout: { ...split, ratio } }).layout, split);
  }
});

test("layout, expanded folders and views are bounded", () => {
  let layout = { file: "f0.js" };
  for (let index = 1; index < 40; index += 1) layout = { axis: "horizontal", first: { file: `f${index}.js` }, second: layout };
  const views = Object.fromEntries(Array.from({ length: 150 }, (_, index) => [`v${index}.js`, { index }]));
  const state = normalizeState({ layout, expanded: Array.from({ length: 3000 }, (_, index) => `dir${index}`), views });
  const leaves = (node) => (!node ? [] : node.file ? [node.file] : [...leaves(node.first), ...leaves(node.second)]);
  assert.ok(leaves(state.layout).length > 0 && leaves(state.layout).length <= 12);
  assert.equal(state.expanded.length, 2000);
  assert.equal(Object.keys(state.views).length, 100);
  assert.deepEqual(Object.keys(state.views).at(-1), "v149.js");
  assert.equal(state.active, leaves(state.layout)[0]);
});

test("an unreadable state file never blocks the editor and is replaced on the next save", async (t) => {
  const { root, file } = await project(t);
  await fs.writeFile(file, "{ not json");
  assert.deepEqual(await loadCodeEditorState(root), defaultState());
  assert.deepEqual(await saveCodeEditorState(root, { expanded: ["docs"] }), { ok: true });
  assert.deepEqual((await loadCodeEditorState(root)).expanded, ["docs"]);
});

test("concurrent saves are written in order and a missing settings folder reports failure", async (t) => {
  const { root } = await project(t);
  const saves = Array.from({ length: 12 }, (_, index) => saveCodeEditorState(root, { expanded: [`step${index}`] }));
  assert.deepEqual(await Promise.all(saves), Array(12).fill({ ok: true }));
  assert.deepEqual((await loadCodeEditorState(root)).expanded, ["step11"]);
  await fs.rm(path.join(root, "YAAM-data", "editor"), { recursive: true });
  assert.deepEqual(await saveCodeEditorState(root, { expanded: ["lost"] }), { ok: false });
});

test("terminal panels keep their sessions, active tab and preferred shell beside the files", async (t) => {
  const { root } = await project(t);
  const state = {
    version: 1,
    expanded: [],
    layout: { axis: "vertical", first: { file: "src/main.c" }, second: { terminal: true, sessions: ["tabc123", "tdef456"], active: "tdef456" } },
    active: "src/main.c",
    activeTerminal: "tdef456",
    terminalShell: "bash",
    views: {},
    git: { open: true, height: 0, collapsed: [] },
  };
  assert.deepEqual(await saveCodeEditorState(root, state), { ok: true });
  assert.deepEqual(await loadCodeEditorState(root), state);
  // Junk: unknown ids, repeated sessions, an active tab that is not in the panel, an empty panel, a hostile shell id.
  const cleaned = normalizeState({ layout: { axis: "horizontal",
    first: { terminal: true, sessions: ["tabc123", "bad id", "tabc123", 5], active: "nope" },
    second: { axis: "vertical", first: { terminal: true, sessions: [] }, second: { terminal: true, sessions: ["tabc123", "tzzz999"], active: "tzzz999" } } },
    activeTerminal: "tmissing", terminalShell: "rm -rf /" });
  assert.deepEqual(cleaned.layout, { axis: "horizontal", first: { terminal: true, sessions: ["tabc123"], active: "tabc123" }, second: { terminal: true, sessions: ["tzzz999"], active: "tzzz999" } });
  assert.deepEqual([cleaned.active, cleaned.activeTerminal, cleaned.terminalShell], ["", "", ""]);
  assert.equal(normalizeState({ layout: { terminal: true, sessions: ["tabc123"] }, activeTerminal: "tabc123", terminalShell: "pwsh" }).activeTerminal, "tabc123");
  assert.equal(normalizeState({ terminalShell: "pwsh" }).terminalShell, "pwsh");
  const many = normalizeState({ layout: { terminal: true, sessions: Array.from({ length: 40 }, (_, index) => `tsess${String(index).padStart(3, "0")}`) } });
  assert.equal(many.layout.sessions.length, 12);
});
