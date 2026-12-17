const test = require("node:test");
const assert = require("node:assert/strict");
const {spawn} = require("node:child_process");
const {once} = require("node:events");
const {createInterface} = require("node:readline");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const {randomBytes} = require("node:crypto");
const {resolvePythonAsync} = require("../src/main/engine");
const {ENGINE_CWD} = require("../src/main/paths");

test("desktop and independent JSON clients share a daemon, its active searches and binary editor transport", async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "yaam-server-"));
  t.after(() => fs.rm(folder, {recursive: true, force: true}));
  const token = randomBytes(32).toString("hex");
  const daemon = spawn(await resolvePythonAsync(), ["-u", "-m", "engine.service_http"], {
    cwd: ENGINE_CWD, env: {...process.env, YAAM_ENGINE_TOKEN: token}, stdio: ["ignore", "pipe", "pipe"],
  });
  const exit = once(daemon, "close");
  t.after(async () => { daemon.kill(); await exit; });
  const lines = createInterface({input: daemon.stdout});
  t.after(() => lines.close());
  const ready = await Promise.race([once(lines, "line"), exit.then(() => { throw new Error("Daemon exited before binding"); })]);
  const {url} = JSON.parse(ready[0]);
  process.env.YAAM_ENGINE_URL = url;
  process.env.YAAM_ENGINE_TOKEN = token;
  const desktop = require("../src/main/engine-service");
  t.after(() => desktop.close());
  assert.equal(process.env.YAAM_ENGINE_TOKEN, undefined);

  async function jsonCall(method, params) {
    const reply = await fetch(url, {method: "POST", headers: {"Content-Type": "application/json", Authorization: "Bearer " + token},
      body: JSON.stringify({id: 42, method, params})});
    assert.equal(reply.status, 200);
    return (await reply.json()).result;
  }

  await fs.mkdir(path.join(folder, "sample"));
  await fs.writeFile(path.join(folder, "sample", "sample.json"), JSON.stringify({id: "sample", title: "Città libera"}));
  const started = await desktop.call("history.start", {folder, query: "Città"});
  assert.ok(started.ticket);
  let result;
  do { result = await jsonCall("history.status", {ticket: started.ticket}); } while (!result.done);
  assert.deepEqual(result.ids, ["sample"]);
  assert.equal(desktop.callSync("service.describe").version, 1);

  // A connected UI needs no interpreter installed on the client. The real
  // engine's invalid request path produces a result without invoking a provider.
  const launch = await desktop.streamLauncher("chat", [], () => { throw Error("local interpreter probed"); });
  const session = launch({cwd: folder});
  const records = [];
  createInterface({input: session.stdout}).on("line", line => records.push(JSON.parse(line)));
  session.stderr.resume();
  const exited = once(session, "close");
  session.stdin.end(JSON.stringify({provider: "fixture-invalid", prompt: "fixture", requestId: "fixture"}) + "\n");
  await exited;
  assert.ok(records.some(row => row.type === "result" && !row.result.ok));
  const idle = launch({cwd: folder});
  idle.stderr.resume();
  const closed = once(idle, "close");
  await idle.stopEngineStream();
  await closed;

  const schedule = await desktop.streamLauncher("clock", [], () => { throw Error("local interpreter probed"); });
  const clock = schedule({cwd: folder});
  clock.stderr.resume();
  const deadlines = createInterface({input: clock.stdout});
  const due = once(deadlines, "line", {signal: AbortSignal.timeout(5000)});
  clock.stdin.write(JSON.stringify({command:"arm", id:"cancelled", at:Date.now()+60000}) + "\n");
  clock.stdin.write(JSON.stringify({command:"disarm", id:"cancelled"}) + "\n");
  clock.stdin.write(JSON.stringify({command:"arm", id:"send-now", at:Date.now()}) + "\n");
  assert.deepEqual(JSON.parse((await due)[0]), {id:"send-now"});
  const clockExit = once(clock, "close");
  clock.stdin.end();
  await clockExit;

  const api = require("../src/main/engine");
  const renderer = require("../src/main/content-renderer");
  t.after(() => { renderer.stopContentRenderer(); api.stopTranscribeWorker(); });
  const graph = {agents: [], edges: [], startPoint: null, stopPoint: null};
  const print = await api.configurePrint(graph);
  assert.deepEqual(print, await jsonCall("engine.command", {command: "print-config", payload: {workflow: graph}}));
  const markdown = {op: "markdown", source: "**ciao**"};
  const rendered = await renderer.renderContent(markdown);
  assert.match(rendered.value, /<strong>ciao<\/strong>/);
  assert.deepEqual(rendered, await jsonCall("render.content", {payload: markdown}));
  assert.equal(api.parseTranscript("ciao").answer, "ciao");
  const dictation = await api.transcribeAudio({source: path.join(folder, "missing-recording.wav"), language: "it"});
  assert.equal(dictation.ok, false);
  assert.ok(dictation.detail.includes("missing-recording"), dictation.detail);
  assert.equal(dictation.text, "");
  const missingNode = await api.runEngine(["run", "--project", folder, "--node", "missing"]);
  assert.equal(missingNode.ok, false);
  assert.equal(missingNode.code, 2);
  assert.ok(missingNode.stderr || missingNode.stdout);

  const code = path.join(folder, "codebase");
  await fs.mkdir(code);
  await fs.writeFile(path.join(code, "file.txt"), "initial");
  const content = "日本語🙂\n".repeat(100_000);
  const written = await desktop.call("code.write", {root: code, rel: "file.txt", content});
  assert.equal(written.ok, true);
  assert.equal((await desktop.call("code.read", {root: code, rel: "file.txt"})).content, content);
});
