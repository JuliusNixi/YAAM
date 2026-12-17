const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { STATE_FILE, MAX_HISTORY, defaultState, normalizeState, loadTerminalState, saveTerminalState } = require("../src/main/terminal-state");

async function project(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-terminal-state-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, "YAAM-data", "editor"), { recursive: true });
  return { root, file: path.join(root, "YAAM-data", "editor", STATE_FILE) };
}

test("terminal sessions are remembered in YAAM-data/editor with shell, name, folder, size and output", async (t) => {
  const { root, file } = await project(t);
  const state = { version: 1, sessions: [
    { id: "tabc123", shell: "zsh", name: "zsh", cwd: "codebase/src", cols: 120, rows: 30, history: "$ ls\r\nmain.c\r\n" },
    { id: "tdef456", shell: "bash", name: "bash 2", cwd: "/tmp", cols: 80, rows: 24, history: "" },
  ] };
  assert.deepEqual(await saveTerminalState(root, state), { ok: true });
  assert.deepEqual(await loadTerminalState(root), state);
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), state);
  assert.deepEqual((await fs.readdir(path.dirname(file))).sort(), [STATE_FILE]);
});

test("damaged or hostile session data is reduced to safe values", () => {
  const state = normalizeState({ version: 3, sessions: [
    { id: "tabc123", shell: "zsh", name: 7, cwd: 9, cols: "80", rows: -1, history: 4 },
    { id: "tabc123", shell: "zsh" },
    { id: "not an id", shell: "zsh" },
    { id: "tdef456", shell: "zsh; rm -rf /" },
    { id: "tghi789", shell: "pwsh", name: `  ${"n".repeat(100)}  `, cwd: "c".repeat(5000), cols: 5000, rows: 5000, history: "ok" },
    "text", null,
  ] });
  assert.deepEqual(state, { version: 1, sessions: [
    { id: "tabc123", shell: "zsh", name: "", cwd: "", cols: 0, rows: 0, history: "" },
    { id: "tghi789", shell: "pwsh", name: "", cwd: "", cols: 0, rows: 0, history: "ok" },
  ] });
  for (const junk of [null, 1, "text", [], { sessions: {} }]) assert.deepEqual(normalizeState(junk), defaultState());
  const many = normalizeState({ sessions: Array.from({ length: 50 }, (_, index) => ({ id: `tsess${String(index).padStart(3, "0")}`, shell: "sh" })) });
  assert.equal(many.sessions.length, 32);
});

test("oversized output keeps its most recent lines", () => {
  const lines = Array.from({ length: 6000 }, (_, index) => `line ${index} ${"x".repeat(60)}`).join("\n");
  const [session] = normalizeState({ sessions: [{ id: "tabc123", shell: "zsh", history: lines }] }).sessions;
  assert.ok(session.history.length <= MAX_HISTORY);
  assert.ok(session.history.startsWith("line "), "cut at a line boundary");
  assert.ok(session.history.endsWith(`line 5999 ${"x".repeat(60)}`));
});

test("an unreadable file never blocks the terminals", async (t) => {
  const { root, file } = await project(t);
  await fs.writeFile(file, "{ not json");
  assert.deepEqual(await loadTerminalState(root), defaultState());
  assert.deepEqual(await loadTerminalState(path.join(root, "missing")), defaultState());
  assert.deepEqual(await saveTerminalState(root, { sessions: [{ id: "tabc123", shell: "sh" }] }), { ok: true });
  assert.equal((await loadTerminalState(root)).sessions.length, 1);
});

test("empty terminal settings load the default state and follow subsequent session changes", async (t) => {
  const { root, file } = await project(t);
  assert.deepEqual(await saveTerminalState(root, { sessions: [] }), { ok: true });
  assert.deepEqual(await fs.readdir(path.dirname(file)), []);
  await fs.writeFile(file, "{}");
  assert.deepEqual(await loadTerminalState(root), defaultState());
  assert.deepEqual(await saveTerminalState(root, { sessions: [{ id: "tabc123", shell: "zsh" }] }), { ok: true });
  assert.equal((await loadTerminalState(root)).sessions.length, 1);
  assert.deepEqual(await saveTerminalState(root, { sessions: [] }), { ok: true });
  assert.deepEqual(await loadTerminalState(root), defaultState());
  assert.deepEqual(await fs.readdir(path.dirname(file)), [STATE_FILE]);
});
