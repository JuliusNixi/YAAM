const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { parseDocumentInWorker } = require("../src/main/document-worker");

test("document parsers time out and can be cancelled without blocking the application", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-parser-worker-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const workerPath = path.join(dir, "busy.cjs");
  await fs.writeFile(workerPath, "while (true) {}\n");
  await assert.rejects(parseDocumentInWorker({}, { workerPath, timeoutMs: 100 }), /timed out/);
  const controller = new AbortController();
  const pending = parseDocumentInWorker({}, { workerPath, signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, /Cancelled/);
  await assert.rejects(parseDocumentInWorker({}, { workerPath, signal: controller.signal }), /Cancelled/);
});

test("parser failure is isolated and a later preview still succeeds", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-parser-recovery-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const workerPath = path.join(dir, "fixture.cjs");
  await fs.writeFile(workerPath, "throw new Error('Broken parser');\n");
  await assert.rejects(parseDocumentInWorker({}, { workerPath }), /Broken parser/);
  await fs.writeFile(workerPath, "require('node:worker_threads').parentPort.postMessage({ok:true,content:{kind:'text',text:'Recovered'}});\n");
  assert.deepEqual(await parseDocumentInWorker({}, { workerPath }), { kind: "text", text: "Recovered" });
});
