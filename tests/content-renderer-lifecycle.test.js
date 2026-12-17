const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const source = fs.readFileSync(path.join(__dirname, "../src/main/content-renderer.js"), "utf8");
const settle = () => new Promise(setImmediate);

function fixture(t, { resolvePython = async () => "/synthetic/python", engineCwd = "/synthetic/project" } = {}) {
  const children = [], module = { exports: {} };
  const spawn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stdout.setEncoding = () => {};
    child.stderr = new EventEmitter(); child.stdin = new EventEmitter();
    child.requests = []; child.exitCode = null; child.killed = false;
    child.stdin.end = () => {};
    child.stdin.write = raw => { child.requests.push(JSON.parse(raw)); };
    child.respond = result => child.stdout.emit("data", `${JSON.stringify(result)}\n`);
    child.kill = () => {
      if (child.killed) return;
      child.killed = true;
      setImmediate(() => { child.exitCode = 0; child.emit("close", 0); });
    };
    children.push(child); return child;
  };
  vm.runInNewContext(source, { module, process: { execPath: "/synthetic/node" }, Buffer, setTimeout, clearTimeout,
    require(name) {
      if (name === "./engine-service") return require("../src/main/engine-service");
      if (name === "node:child_process") return { spawn, spawnSync: () => { throw Error("Unexpected sync renderer"); } };
      if (name === "node:path") return path;
      if (["node:fs", "node:fs/promises", "node:os", "node:crypto"].includes(name)) return require(name);
      if (name === "./paths") return { ENGINE_CWD: engineCwd };
      if (name === "../shared/connectors") return { cliEnv: () => ({}) };
      if (name === "./engine") return { resolvePythonAsync: resolvePython };
      throw Error(`Unexpected dependency: ${name}`);
    },
  });
  t.after(() => module.exports.stopContentRenderer());
  return { ...module.exports, children };
}

test("stopping context work cancels queued requests without spawning another process", async t => {
  const f = fixture(t);
  const active = f.renderContent({ op: "chat_context", messages: [] });
  const queued = f.renderContent({ op: "chat_context", messages: [] });
  await settle(); assert.equal(f.children.length, 1);
  f.stopContentRenderer();
  assert.equal((await active).ok, false); assert.equal((await queued).ok, false);
  assert.equal(f.children.length, 1, "queued work cannot restart Python after Stop");
  const fresh = f.renderContent({ op: "chat_context", messages: [] });
  await settle(); assert.equal(f.children.length, 2);
  f.children[1].respond({ ok: true, value: "new generation" });
  assert.equal((await fresh).value, "new generation");
});

test("stopping during Python discovery prevents a late context process launch", async t => {
  let release;
  const python = new Promise(resolve => { release = resolve; });
  const f = fixture(t, { resolvePython: () => python });
  const pending = f.renderContent({ op: "chat_context", messages: [] });
  await settle(); assert.equal(f.children.length, 0);
  f.stopContentRenderer(); release("/synthetic/python");
  assert.equal((await pending).ok, false); assert.equal(f.children.length, 0);
});

test("context work uses a separate serialized queue and does not hold visible previews", async t => {
  const f = fixture(t);
  const context = f.renderContent({ op: "chat_context", messages: [] });
  const queued = f.renderContent({ op: "chat_context", messages: [], entry: { text: "next" } });
  const preview = f.renderContent({ op: "markdown", source: "visible" });
  await settle(); assert.equal(f.children.length, 2);
  const contextChild = f.children.find(child => child.requests[0].op === "chat_context");
  const previewChild = f.children.find(child => child.requests[0].op === "markdown");
  assert.equal(contextChild.requests.length, 1);
  previewChild.respond({ ok: true, value: "preview" });
  assert.equal((await preview).value, "preview");
  contextChild.respond({ ok: true, value: "first" }); await context;
  await settle(); assert.equal(contextChild.requests.length, 2);
  contextChild.respond({ ok: true, value: "second" }); assert.equal((await queued).value, "second");
  assert.equal(f.children.length, 2, "both workers remain persistent within their own queue");
});

test("queued context is serialized once and cannot change while awaiting its worker", async t => {
  const f = fixture(t);
  const active = f.renderContent({ op: "chat_context", messages: [] });
  let serializations = 0;
  const entry = { text: "original", toJSON() { serializations++; return { text: this.text }; } };
  const queued = f.renderContent({ op: "chat_context", messages: [], entry });
  entry.text = "changed after queue";
  await settle(); f.children[0].respond({ ok: true }); await active;
  await settle(); assert.equal(f.children[0].requests[1].entry.text, "original");
  f.children[0].respond({ ok: true }); await queued;
  assert.equal(serializations, 1);
  const circular = { op: "chat_context", messages: [] }; circular.self = circular;
  assert.equal((await f.renderContent(circular)).ok, false);
});

test("a canonical parser change invalidates previously cached HTML on restart", async t => {
  const scratch = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "YAAM-parser-cache-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  fs.mkdirSync(path.join(scratch, "engine", "rendering"), { recursive: true });
  const parser = path.join(scratch, "engine", "transcript.py");
  fs.writeFileSync(parser, "old parser");
  const first = fixture(t, { engineCwd: scratch });
  first.configureRenderCache(scratch);
  const payload = { op: "output", source: "legacy hook transcript" };
  const pending = first.renderContent(payload);
  for (let attempt = 0; attempt < 100 && !first.children.length; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(first.children.length, 1);
  first.children[0].respond({ ok: true, value: "cached hook JSON" });
  await pending;
  await first.stopContentRenderer();
  const cache = path.join(scratch, "YAAM-data", ".render-cache");
  assert.ok(fs.readdirSync(cache).some(bucket => fs.readdirSync(path.join(cache, bucket)).some(name => !name.endsWith(".tmp"))));
  const modified = new Date(fs.statSync(parser).mtimeMs + 1000);
  fs.writeFileSync(parser, "new parser"); // Same size: its timestamp must matter too.
  fs.utimesSync(parser, modified, modified);
  const second = fixture(t, { engineCwd: scratch });
  second.configureRenderCache(scratch);
  const refreshed = second.renderContent(payload);
  for (let attempt = 0; attempt < 100 && !second.children.length; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(second.children.length, 1, "old disk HTML must not survive a parser update");
  second.children[0].respond({ ok: true, value: "clean answer" });
  assert.equal((await refreshed).value, "clean answer");
  await second.stopContentRenderer();
});

test("switching projects during rendering preserves cache ownership and another client's write", async t => {
  const scratch = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "YAAM-cache-switch-"));
  const f = fixture(t);
  const second = path.join(scratch, "second");
  const cache = path.join(second, "YAAM-data", ".render-cache");
  const bucket = path.join(cache, "ab");
  fs.mkdirSync(bucket, { recursive: true });
  const temporary = path.join(bucket, "publishing.tmp");
  fs.writeFileSync(temporary, "in progress");
  try {
    f.configureRenderCache(scratch);
    const pending = f.renderContent({ op: "output", source: "first project" });
    for (let attempt = 0; attempt < 100 && !f.children.length; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
    f.configureRenderCache(second);
    f.children[0].respond({ ok: true, value: "first project's HTML" });
    assert.equal((await pending).ok, true);
    await f.stopContentRenderer();
    assert.deepEqual(fs.readdirSync(cache), ["ab"]);
    assert.deepEqual(fs.readdirSync(bucket), ["publishing.tmp"]);
  } finally {
    await f.stopContentRenderer();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
