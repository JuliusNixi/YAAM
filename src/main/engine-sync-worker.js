// Synchronous compatibility calls on imported documents reuse an interpreter.
// Interactive storage and rendering use the asynchronous client.
const {parentPort} = require("node:worker_threads");
const service = require("./engine-service");

parentPort.on("message", async ({method, params, port, signal}) => {
  try { port.postMessage({value: await service.call(method, params)}); }
  catch (error) { port.postMessage({error: error.message}); }
  finally {
    Atomics.store(signal, 0, 1);
    Atomics.notify(signal, 0);
    port.close();
  }
});
