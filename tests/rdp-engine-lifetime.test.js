const test = require("node:test");
const assert = require("node:assert/strict");
const childProcess = require("node:child_process");

test("two desktop sessions keep the shared framed worker alive until the last release", async t => {
  // The stand-in accepts the same line framing without importing Python,
  // discovering a provider or contacting an RDP endpoint.
  const echoWorker = `
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const request = JSON.parse(line);
      process.stdout.write(JSON.stringify({ id: request.id, result: process.pid }) + "\\n");
    });`;
  const children = [];
  const spawn = childProcess.spawn;
  t.mock.method(childProcess, "spawn", (_python, args, options) => {
    assert.deepEqual(args, ["-m", "engine.service", "--frames"]);
    const child = spawn(process.execPath, ["-e", echoWorker], options);
    children.push(child);
    return child;
  });
  t.mock.method(require("../src/main/engine"), "resolvePythonAsync", async () => "test-worker");
  delete process.env.YAAM_ENGINE_URL;
  delete process.env.YAAM_ENGINE_TOKEN;
  const service = require("../src/main/engine-service");
  t.after(() => service.close());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = await service.call("service.describe");
  const releaseA = service.retain(), releaseB = service.retain();
  t.mock.timers.tick(61000);
  assert.equal(await service.call("rdp.request", { op: "screen" }), first);
  releaseA();
  releaseA();
  t.mock.timers.tick(61000);
  assert.equal(await service.call("rdp.request", { op: "disconnect" }), first);
  assert.equal(children.length, 1);
  releaseB();
  t.mock.timers.tick(61000);
  assert.equal(children[0].killed, true);
});
