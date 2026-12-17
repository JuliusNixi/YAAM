const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { EventEmitter } = require("node:events");
const settings = require("../src/main/code-python-settings");
const { createTerminals } = require("../src/main/terminals");

async function fixture(t) {
  const project = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-python-")));
  t.after(() => fs.rm(project, { recursive: true, force: true }));
  await fs.mkdir(path.join(project, "codebase", "nested folder"), { recursive: true });
  await fs.mkdir(path.join(project, "YAAM-data", "editor"), { recursive: true });
  const executable = path.join(project, "python with spaces");
  await fs.writeFile(executable, "fake executable", { mode: 0o755 });
  const relative = "nested folder/a 'quoted' $file.py";
  await fs.writeFile(path.join(project, "codebase", relative), "print(42)");
  return { project, executable, relative };
}

test("Python settings persist per project and validate the executable again before running", async t => {
  const { project, executable, relative } = await fixture(t);
  assert.deepEqual(await settings.load(project), { executable: "" });
  await assert.rejects(settings.prepare(project, relative), /Choose a Python interpreter/);
  assert.deepEqual(await settings.save(project, { executable }), { ok: true, config: { executable } });
  assert.deepEqual(await settings.load(project), { executable });
  assert.deepEqual(await settings.prepare(project, relative), { executable, args: ["-u", path.join(project, "codebase", relative)], cwd: path.join(project, "codebase", "nested folder") });
  for (const value of ["python3", project, "/missing/python", "bad\0path"]) await assert.rejects(settings.save(project, { executable: value }), /absolute path/);
  await fs.unlink(executable);
  await assert.rejects(settings.prepare(project, relative), /absolute path/);
  await fs.writeFile(path.join(project, "YAAM-data", "editor", settings.FILE), "{ broken");
  assert.deepEqual(await settings.load(project), { executable: "" });
});

test("only Python scripts confined to the codebase can run, including through symlinks", async t => {
  const { project, executable, relative } = await fixture(t);
  await settings.save(project, { executable });
  const outside = path.join(project, "outside.py");
  await fs.writeFile(outside, "print('outside')");
  await fs.symlink(outside, path.join(project, "codebase", "link.py"));
  for (const file of ["../outside.py", outside, "link.py", "hello.js", null]) await assert.rejects(settings.prepare(project, file));
  assert.equal((await settings.prepare(project, relative)).executable, executable);
});

test("Python runs directly in the PTY with literal arguments, input, output, exit and page ownership", async t => {
  const { project, executable, relative } = await fixture(t);
  await settings.save(project, { executable });
  const child = new EventEmitter();
  Object.assign(child, { pid: 1234, onData: fn => child.on("data", fn), onExit: fn => child.on("exit", fn), write: text => { child.input = text; }, kill: () => child.emit("exit", { exitCode: 0 }), pause() {}, resume() {} });
  let spawned;
  const terminals = createTerminals({ getProjectRoot: () => project, loadPty: () => ({ spawn: (...args) => { spawned = args; return child; } }),
    findShells: () => { throw new Error("Python must not start a shell"); } });
  const events = [];
  const run = await terminals.create(7, { pythonFile: relative }, { data: (id, text) => events.push(text), exit: (id, info) => events.push(info) });
  assert.equal(run.ok, true); assert.equal(run.persistent, false);
  assert.deepEqual(spawned.slice(0, 2), [executable, ["-u", path.join(project, "codebase", relative)]]);
  assert.equal(spawned[2].cwd, path.join(project, "codebase", "nested folder"));
  assert.equal(terminals.write(8, run.id, "not allowed"), false);
  assert.equal(terminals.write(7, run.id, "Ada\n"), true); assert.equal(child.input, "Ada\n");
  child.emit("data", "Hello Ada\r\n"); child.emit("exit", { exitCode: 3 });
  assert.deepEqual(events, ["Hello Ada\r\n", { exitCode: 3, signal: null }]);
  assert.deepEqual(terminals.list(), []);
});

test("closing the page while Python settings load cancels the pending launch", async t => {
  const { project, executable, relative } = await fixture(t);
  await settings.save(project, { executable });
  let spawned = false;
  const terminals = createTerminals({ getProjectRoot: () => project, loadPty: () => ({ spawn: () => { spawned = true; throw new Error(); } }) });
  const pending = terminals.create(7, { pythonFile: relative }, {});
  terminals.closeAll(7);
  assert.equal((await pending).ok, false);
  assert.equal(spawned, false);
});
