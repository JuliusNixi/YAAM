const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const settings = require("../src/main/code-c-settings");
const { createTerminals } = require("../src/main/terminals");

async function fixture(t) {
  const project = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-c-test-")));
  t.after(() => fs.rm(project, { recursive: true, force: true }));
  await fs.mkdir(path.join(project, "codebase", "nested folder"), { recursive: true });
  await fs.mkdir(path.join(project, "YAAM-data", "editor"), { recursive: true });
  const executable = path.join(project, "compiler 'quoted' $path");
  await fs.writeFile(executable, "compiler", { mode: 0o755 });
  const relative = "nested folder/a 'quoted' $file.c";
  await fs.writeFile(path.join(project, "codebase", relative), "int main(void) { return 0; }");
  return { project, executable, relative };
}

async function manager(t, spawnError = 0) {
  const data = await fixture(t);
  await settings.save(data.project, { executable: data.executable });
  const children = [], events = [];
  const terminals = createTerminals({ getProjectRoot: () => data.project,
    findShells: () => { throw new Error("C must not start a shell"); },
    loadPty: () => ({ spawn(file, args, options) {
      if (children.length + 1 === spawnError) throw new Error("expected spawn failure");
      const child = new EventEmitter();
      Object.assign(child, { file, args, options, pid: 4000 + children.length, input: [], sizes: [], signals: [],
        onData: fn => child.on("data", fn), onExit: fn => child.on("exit", fn),
        write: text => child.input.push(text), resize: (...size) => child.sizes.push(size),
        kill: signal => child.signals.push(signal), pause() {}, resume() {} });
      children.push(child); return child;
    } }),
  });
  const sink = { data: (id, text) => events.push(text), exit: (id, info) => events.push(info) };
  const run = await terminals.create(7, { cFile: data.relative }, sink);
  t.after(() => terminals.closeAll());
  const directory = children[0] ? path.dirname(children[0].args.at(-1)) : null;
  if (directory) t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return { ...data, terminals, children, events, run, sink, directory };
}

async function removed(directory) {
  for (let i = 0; i < 100; i++) {
    try { await fs.stat(directory); } catch (error) { if (error.code === "ENOENT") return; throw error; }
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail("temporary build was not removed");
}

test("C compiler persists separately from Python, validates paths and confines source files", async t => {
  const { project, executable, relative } = await fixture(t);
  assert.deepEqual(await settings.load(project), { executable: "" });
  await assert.rejects(settings.prepare(project, relative), /Choose a C compiler/);
  await fs.writeFile(path.join(project, "YAAM-data", "editor", "python-settings.json"), '{"executable":"python"}');
  assert.equal((await settings.save(project, { executable })).ok, true);
  assert.deepEqual(await settings.load(project), { executable });
  assert.equal(JSON.parse(await fs.readFile(path.join(project, "YAAM-data", "editor", "python-settings.json"))).executable, "python");
  for (const value of ["clang", project, "/missing/clang", "bad\0path"]) await assert.rejects(settings.save(project, { executable: value }));
  const outside = path.join(project, "outside.c");
  await fs.writeFile(outside, "int main(){}");
  await fs.symlink(outside, path.join(project, "codebase", "link.c"));
  for (const file of ["../outside.c", outside, "link.c", "main.py", "missing.c", null]) await assert.rejects(settings.prepare(project, file));
  const builds = await Promise.all([settings.prepare(project, relative), settings.prepare(project, relative)]);
  try {
    assert.notEqual(builds[0].program, builds[1].program);
    assert.deepEqual(builds[0].args, ["-x", "c", path.join(project, "codebase", relative), "-o", builds[0].program]);
  } finally { await Promise.all(builds.map(settings.cleanup)); }
  await fs.unlink(executable);
  await assert.rejects(settings.prepare(project, relative), /absolute path/);
  await fs.writeFile(path.join(project, "YAAM-data", "editor", settings.FILE), "{ damaged");
  assert.deepEqual(await settings.load(project), { executable: "" });
});

test("successful C compilation starts the binary in the same terminal with literal paths and current dimensions", async t => {
  const { project, executable, relative, terminals, children, events, run, directory } = await manager(t);
  assert.equal(run.ok, true); assert.equal(run.persistent, false);
  assert.equal(children[0].file, executable);
  assert.equal(children[0].args[2], path.join(project, "codebase", relative));
  assert.equal(terminals.write(8, run.id, "denied"), false);
  terminals.resize(7, run.id, 110, 35);
  children[0].emit("data", "compiler warning\r\n");
  children[0].emit("exit", { exitCode: 0, signal: 0 });
  assert.equal(children.length, 2);
  assert.equal(children[1].file, children[0].args.at(-1));
  assert.deepEqual(children[1].args, []);
  assert.equal(children[1].options.cwd, path.join(project, "codebase", "nested folder"));
  assert.equal(children[1].options.cols, 110); assert.equal(children[1].options.rows, 35);
  assert.equal(terminals.list()[0].pid, children[1].pid);
  assert.equal(terminals.write(7, run.id, "Ada\r"), true);
  assert.deepEqual(children[1].input, ["Ada\r"]);
  children[1].emit("data", "Hello Ada\r\n");
  children[1].emit("exit", { exitCode: 7 });
  assert.deepEqual(events, ["compiler warning\r\n", "Hello Ada\r\n", { exitCode: 7, signal: null }]);
  assert.deepEqual(terminals.list(), []);
  await removed(directory);
});

test("failed compilation, interruption and closing the terminal cannot start a binary", async t => {
  for (const mode of ["error", "interrupt", "close", "page", "signal"]) {
    await t.test(mode, async t => {
      const { terminals, children, events, run, directory } = await manager(t);
      if (mode === "interrupt") terminals.write(7, run.id, "\x03");
      if (mode === "close") terminals.kill(7, run.id);
      if (mode === "page") terminals.closeAll(7);
      children[0].emit("data", "compile output");
      children[0].emit("exit", { exitCode: mode === "error" ? 1 : 0, signal: mode === "signal" ? 2 : 0 });
      assert.equal(children.length, 1);
      assert.equal(events[0], "compile output");
      assert.equal(typeof events.at(-1).exitCode, "number");
      await removed(directory);
    });
  }
});

test("a program spawn failure is visible and cleans up the build", async t => {
  const { children, events, directory } = await manager(t, 2);
  children[0].emit("exit", { exitCode: 0, signal: 0 });
  assert.match(events[0], /expected spawn failure/);
  assert.equal(events.at(-1).exitCode, 1);
  await removed(directory);
});

test("closing the page while C settings load prevents compilation", async t => {
  const { project, executable, relative } = await fixture(t);
  await settings.save(project, { executable });
  let spawned = false;
  const terminals = createTerminals({ getProjectRoot: () => project, loadPty: () => ({ spawn() { spawned = true; throw new Error(); } }) });
  const pending = terminals.create(7, { cFile: relative }, {});
  terminals.closeAll(7);
  assert.equal((await pending).ok, false);
  assert.equal(spawned, false);
});
