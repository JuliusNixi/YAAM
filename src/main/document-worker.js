const path = require("node:path");
const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");

if (!isMainThread) {
  const { parseDocument } = require("./document-content");
  Promise.resolve().then(() => parseDocument({ ...workerData, bytes: Buffer.from(workerData.bytes) }))
    .then(content => parentPort.postMessage({ ok: true, content }))
    .catch(() => parentPort.postMessage({ ok: false }));
}

function parseDocumentInWorker(payload, { signal, timeoutMs = 15000, workerPath = __filename } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("Cancelled"));
    const worker = new Worker(path.resolve(workerPath), {
      workerData: payload,
      resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32 },
    });
    let settled = false;
    const finish = (error, content) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      worker.terminate().catch(() => {});
      if (error) reject(error);
      else resolve(content);
    };
    const cancel = () => finish(new Error("Cancelled"));
    const timer = setTimeout(() => finish(new Error("Document preview timed out")), timeoutMs);
    signal?.addEventListener("abort", cancel, { once: true });
    worker.once("message", result => result?.ok ? finish(null, result.content) : finish(new Error("Invalid document")));
    worker.once("error", error => finish(error));
    worker.once("exit", () => finish(new Error("Document parser exited")));
    if (signal?.aborted) cancel();
  });
}

module.exports = { parseDocumentInWorker };
