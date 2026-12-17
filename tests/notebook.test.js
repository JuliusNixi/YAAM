const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { pathToFileURL } = require("node:url");
const NB = require("../src/shared/notebook");

test("presentation groups existing slideshow metadata without modifying cells", () => {
  const types = ["slide", undefined, "fragment", undefined, "notes", "skip", "subslide", "fragment", "slide"];
  const cells = types.map(type => ({ ...NB.cell(), metadata: type ? { slideshow: { slide_type: type } } : {} }));
  const original = JSON.stringify(cells);
  assert.deepEqual(NB.slides(cells), [
    { cells: [{ index: 0, step: 0 }, { index: 1, step: 0 }, { index: 2, step: 1 }, { index: 3, step: 1 }], steps: 1 },
    { cells: [{ index: 6, step: 0 }, { index: 7, step: 1 }], steps: 1 },
    { cells: [{ index: 8, step: 0 }], steps: 0 },
  ]);
  assert.equal(JSON.stringify(cells), original);
  assert.deepEqual(NB.slides([NB.cell(), NB.cell()]).map(s => s.cells[0].index), [0, 1]);
  assert.deepEqual(NB.slides(cells.slice(4, 6)), []);
  assert.deepEqual(NB.slides([]), []);
});
const codebase = require("../src/main/codebase");
const { createNotebookKernels, registerNotebookIpc } = require("../src/main/notebook-kernels");
const settings = require("../src/main/notebook-settings");

test("adaptive slides fill available space across saved breaks, including exact fits", () => {
  const cells = Array.from({ length: 5 }, () => ({ ...NB.cell(), metadata: { slideshow: { slide_type: "slide" } } }));
  const deck = NB.slides(cells), before = JSON.stringify(deck);
  assert.deepEqual(NB.fitSlides(deck, [80, 100, 150, 500, 80], 200, 20).map(s => s.cells.map(c => c.index)), [[0, 1], [2], [3], [4]]);
  assert.deepEqual(NB.fitSlides(deck, [80, 100, 150, 500, 80], 1000, 20).map(s => s.cells.map(c => c.index)), [[0, 1, 2, 3, 4]]);
  assert.equal(JSON.stringify(deck), before);
  assert.deepEqual(NB.fitSlides([], [], 200, 20), []);
});

test("adaptive slides preserve fragments and reveal a fragment that starts a new page", () => {
  const cells = ["slide", "fragment", "fragment", "notes", "skip", "slide"].map(type => ({ ...NB.cell(), metadata: { slideshow: { slide_type: type } } }));
  assert.deepEqual(NB.fitSlides(NB.slides(cells), [80, 80, 80, 10, 10, 80], 200, 20), [
    { cells: [{ index: 0, step: 0 }, { index: 1, step: 1 }], steps: 1 },
    { cells: [{ index: 2, step: 0 }, { index: 5, step: 0 }], steps: 0 },
  ]);
});

test("execution settings validate paths and arguments, remain per-notebook and serialize concurrent saves", async t => {
  const project = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-notebook-settings-"));
  t.after(() => fs.rm(project, { force: true, recursive: true }));
  await fs.mkdir(path.join(project, "codebase"));
  await fs.mkdir(path.join(project, "YAAM-data", "editor"), { recursive: true });
  for (const file of ["one.ipynb", "two.ipynb"]) await fs.writeFile(path.join(project, "codebase", file), NB.serialize(NB.empty()));
  const value = { ...settings.DEFAULT, mode: "interpreter", executable: process.execPath, args: ["--no-warnings"], extension: ".js", language: "javascript" };
  for (const invalid of [{ ...value, executable: "node" }, { ...value, executable: project }, { ...value, executable: "/nonexistent/yaam" }, { ...value, args: "--eval" }, { ...value, extension: "../../x" }]) await assert.rejects(settings.validate(invalid));
  await assert.rejects(settings.save(project, "../escape.ipynb", value));
  await Promise.all([settings.save(project, "one.ipynb", value), settings.save(project, "two.ipynb", { ...value, args: [] })]);
  assert.deepEqual(await settings.load(project, "one.ipynb"), value);
  assert.deepEqual((await settings.load(project, "two.ipynb")).args, []);
  await settings.save(project, "one.ipynb", { mode: "jupyter" });
  assert.deepEqual(await settings.load(project, "one.ipynb"), settings.DEFAULT);
});

test("notebook edits preserve metadata, attachments, unknown fields and MIME data", () => {
  const notebook = NB.empty();
  notebook.vendor = { unknown: true };
  notebook.metadata.widgets = { state: { a: [1, 2] } };
  const cell = notebook.cells[0];
  cell.metadata.tags = ["parameters"];
  cell.source = ["a = 1\n", "a"];
  cell.outputs.push({ output_type: "display_data", data: { "application/custom+json": { a: 1 }, "text/plain": ["one"] }, metadata: { custom: true } });
  const markdown = NB.cell("markdown"); markdown.attachments = { "a.png": { "image/png": "AA==" } }; notebook.cells.push(markdown);
  const before = structuredClone(notebook);
  const parsed = NB.parse(NB.serialize(notebook));
  NB.setSource(parsed.cells[0], "a = 2\na");
  before.cells[0].source = ["a = 2\n", "a"];
  assert.deepEqual(NB.parse(NB.serialize(parsed)), before);
  assert.equal(NB.source(parsed.cells[0].source), "a = 2\na");
  NB.changeType(parsed.cells[0], "markdown");
  assert.equal(parsed.cells[0].outputs, undefined);
  assert.deepEqual(parsed.cells[0].metadata, { tags: ["parameters"] });
  NB.changeType(parsed.cells[0], "code");
  assert.deepEqual(parsed.cells[0].outputs, []);
});

test("invalid and unsupported notebooks are rejected without conversion or silent loss", () => {
  for (const invalid of ["", "{}", "null", '{"nbformat":3,"worksheets":[]}', JSON.stringify({ ...NB.empty(), cells: [{ cell_type: "code", source: 42 }] })]) assert.throws(() => NB.parse(invalid));
});

test("creating an ipynb file produces an editable notebook with unique valid cell ids", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-notebook-schema-"));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  assert.equal((await codebase.createFile(root, "", "new.IPYNB")).ok, true);
  const notebook = NB.parse(await fs.readFile(path.join(root, "new.IPYNB"), "utf8"));
  assert.equal(notebook.cells[0].cell_type, "code");
  assert.match(notebook.cells[0].id, /^[\w-]{1,64}$/);
  assert.notEqual(NB.cell().id, NB.cell().id);
});

test("notebook IPC rejects frames, foreign pages and missing projects; sessions follow navigation", async () => {
  const handlers = new Map(), calls = [];
  const ipcMain = { handle: (name, fn) => handlers.set(name, fn) };
  const page = path.resolve(__dirname, "../src/renderer/project.html");
  let project = "/project";
  const notebooks = Object.fromEntries(["kernels", "start", "command", "stop", "closeAll"].map(name => [name, (...args) => { calls.push([name, ...args]); return { ok: true }; }]));
  registerNotebookIpc({ ipcMain, notebooks, getProjectRoot: () => project, projectPage: page });
  const sender = Object.assign(new EventEmitter(), { id: 42, isDestroyed: () => false, send() {} });
  sender.mainFrame = { url: pathToFileURL(page).href };
  const event = { sender, senderFrame: sender.mainFrame };
  for (const fn of handlers.values()) {
    assert.equal((await fn({ sender, senderFrame: { url: event.senderFrame.url } }, {})).ok, false);
  }
  assert.equal(calls.length, 0);
  assert.equal((await handlers.get("notebook:start")(event, { path: "a.ipynb", kernel: "python3" })).ok, true);
  const isCurrent = calls[0].at(-1);
  assert.equal(isCurrent(), true);
  sender.emit("did-start-navigation", {}, "about:blank", false, true);
  assert.equal(isCurrent(), false);
  assert.ok(calls.some(([name, owner]) => name === "closeAll" && owner === 42));
  project = null;
  assert.equal((await handlers.get("notebook:start")(event, {})).ok, false);
});

test("invalid paths and foreign session ids cannot start or control a kernel", async t => {
  const project = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-notebook-access-"));
  t.after(() => fs.rm(project, { force: true, recursive: true }));
  await fs.mkdir(path.join(project, "codebase"));
  await fs.writeFile(path.join(project, "outside.ipynb"), NB.serialize(NB.empty()));
  await fs.symlink(path.join(project, "outside.ipynb"), path.join(project, "codebase", "escape.ipynb"));
  const notebooks = createNotebookKernels({ getProjectRoot: () => project, python: () => { throw new Error("must not launch"); } });
  for (const file of ["../outside.ipynb", "escape.ipynb", "/tmp/a.ipynb", "notebook.py"]) assert.equal((await notebooks.start(1, { path: file, kernel: "python3" }, () => {})).ok, false);
  assert.equal(notebooks.command(1, { id: "unknown", op: "execute", code: "1" }).ok, false);
  assert.equal((await notebooks.stop(1, "unknown")).ok, false);
  assert.equal(notebooks.size, 0);
});

test("closing while Python is being resolved cancels startup before any process is spawned", async t => {
  const project = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-notebook-cancel-"));
  t.after(() => fs.rm(project, { force: true, recursive: true }));
  await fs.mkdir(path.join(project, "codebase"));
  await fs.writeFile(path.join(project, "codebase", "pending.ipynb"), NB.serialize(NB.empty()));
  let release, began;
  const pending = new Promise(resolve => { release = resolve; });
  const called = new Promise(resolve => { began = resolve; });
  const notebooks = createNotebookKernels({ getProjectRoot: () => project, python: () => { began(); return pending; }, environment: () => { throw new Error("must not spawn"); } });
  const starting = notebooks.start(42, { path: "pending.ipynb", kernel: "python3" }, () => {});
  await called;
  const closed = notebooks.closeAll(42);
  release("python3");
  await closed;
  const result = await starting;
  assert.equal(result.ok, false);
  assert.match(result.detail, /session closed/);
  assert.equal(notebooks.size, 0);
});
