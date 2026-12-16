// Local stdio client. Closing stdin also stops the worker if the UI exits.
const { spawn, spawnSync } = require("node:child_process");
const { readFrames } = require("./engine-frames");
const { bundledPythonEnv, cliEnv } = require("../shared/connectors");
const { BUNDLED_PYTHON, ENGINE_CWD } = require("./paths");

const args = ["-m", "engine.service"];
function options() {
  return { cwd: ENGINE_CWD, env: { ...cliEnv({ engineRoot: ENGINE_CWD }), PYTHONIOENCODING: "utf-8" }, windowsHide: true };
}

const externalUrl = process.env.YAAM_ENGINE_URL;
const externalToken = externalUrl ? process.env.YAAM_ENGINE_TOKEN : undefined;
if (externalUrl) {
  delete process.env.YAAM_ENGINE_URL;
  delete process.env.YAAM_ENGINE_TOKEN;
}
let remote;
let worker;
let nextId = 0;
let forward;
let leases = 0;

// Some clients own state in the interpreter across periods without traffic.
function retain() {
  leases++;
  worker?.activate();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    leases--;
    if (!leases) worker?.scheduleIdle();
  };
}

function start(python) {
  const child = spawn(python, [...args, "--frames"], { ...options(), stdio: ["pipe", "pipe", "ignore"] });
  const pending = new Map();
  let idle;
  const state = { child, pending, stop, scheduleIdle, activate() { clearTimeout(idle); } };
  function scheduleIdle() {
    if (pending.size || worker !== state) return;
    clearTimeout(idle);
    if (!leases) {
      idle = setTimeout(stop, 60000);
      idle.unref();
    }
    child.unref();
    child.stdin.unref();
    child.stdout.unref();
  }
  function stop(error = new Error("Execution engine closed.")) {
    clearTimeout(idle);
    if (worker === state) worker = undefined;
    for (const request of pending.values()) request.reject(error);
    pending.clear();
    child.stdout.destroy();
    child.stdin.destroy();
    if (child.exitCode === null && !child.killed) child.kill();
  }
  child.once("error", stop);
  child.once("close", () => stop());
  child.stdin.on("error", stop);
  readFrames(child.stdout, reply => {
    const request = pending.get(reply.id);
    if (!request) throw new Error("Unexpected engine response.");
    pending.delete(reply.id);
    if (Object.hasOwn(reply, "error")) request.reject(new Error(reply.error));
    else request.resolve(reply.result);
    scheduleIdle();
  }, stop);
  return state;
}

function call(method, params = {}) {
  return forward ? forward(method, params) : send(method, params);
}

async function send(method, params, encoded) {
  const id = ++nextId;
  const frame = {id, method, params};
  let body;
  if (encoded) {
    if (encoded.byteLength > 192 * 1024 * 1024) throw new Error("Invalid engine frame.");
    body = Buffer.from(encoded);
    frame.paramsBytes = body.length;
  } else if (method === "study.trace" && Buffer.isBuffer(params.body)) {
    const {body: raw, ...fields} = params;
    body = raw;
    frame.params = fields;
    frame.bodyBytes = body.length;
  } else if (method === "media.storePng" && Buffer.isBuffer(params.data)) {
    const {data, ...fields} = params;
    body = data;
    frame.params = fields;
    frame.bodyBytes = body.length;
  } else if (method === "media.read" && typeof params.source === "string" && params.source.slice(0, 5).toLowerCase() === "data:") {
    if (params.source.length > 45 * 1024 * 1024) throw new Error("Image is too large");
    body = Buffer.from(params.source);
    frame.params = {};
    frame.bodyBytes = body.length;
  } else if (method === "code.write" && typeof params.content === "string") {
    const {content, ...fields} = params;
    body = Buffer.from(content, "utf16le");
    frame.params = fields;
    frame.bodyBytes = body.length;
  }
  const line = JSON.stringify(frame) + "\n";
  if (externalUrl) {
    remote ||= require("./engine-http").connect(externalUrl, externalToken);
    return remote.send(id, line, body);
  }
  const python = await require("./engine").resolvePythonAsync();
  if (!python) throw new Error("Python 3 was not found.");
  worker ||= start(python);
  const {child, pending, stop, activate} = worker;
  activate();
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    child.ref();
    child.stdin.ref();
    child.stdout.ref();
    child.stdin.write(line, error => { if (error) stop(error); });
    if (body?.length) child.stdin.write(body, error => { if (error) stop(error); });
  });
}

// Compatibility for synchronous Node callers. UI handlers use the shared worker.
let syncWorker;
function repeatedSync(method, params) {
  const {Worker, MessageChannel, receiveMessageOnPort} = require("node:worker_threads");
  if (!syncWorker) {
    const env = {...process.env};
    if (externalUrl) Object.assign(env, {YAAM_ENGINE_URL: externalUrl, YAAM_ENGINE_TOKEN: externalToken});
    syncWorker = new Worker(require.resolve("./engine-sync-worker"), {env});
    syncWorker.on("error", () => { syncWorker = undefined; });
    syncWorker.unref();
  }
  const signal = new Int32Array(new SharedArrayBuffer(4));
  const {port1, port2} = new MessageChannel();
  try {
    syncWorker.postMessage({method, params, port: port2, signal}, [port2]);
    if (Atomics.wait(signal, 0, 0, 30000) === "timed-out") {
      void syncWorker.terminate();
      syncWorker = undefined;
      throw new Error("Execution timed out.");
    }
    const {value, error} = receiveMessageOnPort(port1).message;
    if (error !== undefined) throw new Error(error);
    return value;
  } finally { port1.close(); }
}

function callSync(method, params = {}) {
  const program = externalUrl ? process.execPath : require("./engine").resolvePython();
  if (!program) throw new Error("Python 3 was not found.");
  const config = options();
  if (externalUrl) config.env.ELECTRON_RUN_AS_NODE = "1";
  const input = externalUrl ? {url: externalUrl, token: externalToken, method, params} : {id: 1, method, params};
  const probe = spawnSync(program, externalUrl ? [require.resolve("./engine-http")] : args, {
    ...config, encoding: "utf8", timeout: 30000, maxBuffer: (method === "composer.normalize" ? 192 : 32) * 1024 * 1024,
    input: JSON.stringify(input) + "\n",
  });
  if (probe.error) throw probe.error;
  if (probe.status !== 0) throw new Error(probe.stderr || "Execution engine closed.");
  const reply = JSON.parse(probe.stdout);
  if (reply.error) throw new Error(reply.error);
  return reply.result;
}

// A worker encodes its own potentially large request. The main process relays
// transferred buffers through its single Python service and never parses them.
function attachWorker(port) {
  const requests = new Map();
  forward = (method, params) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const data = new TextEncoder().encode(JSON.stringify(params));
    requests.set(id, {resolve, reject});
    try { port.postMessage({engineRequest: id, method, data: data.buffer}, [data.buffer]); }
    catch (error) { requests.delete(id); reject(error); }
  });
  port.on("message", reply => {
    const request = requests.get(reply.engineReply);
    if (!request) return;
    requests.delete(reply.engineReply);
    if (reply.error) { request.reject(new Error(reply.error)); return; }
    try { request.resolve(JSON.parse(Buffer.from(reply.data).toString("utf8"))); }
    catch (error) { request.reject(error); }
  });
}

async function relay(port, request) {
  const engineReply = request.engineRequest;
  try {
    const data = await send(request.method, {}, request.data);
    port.postMessage({engineReply, data: data.buffer}, [data.buffer]);
  } catch (error) { port.postMessage({engineReply, error: error.message}); }
}
function attachedLauncher(service) {
  if (!externalUrl) return null;
  const endpoint = remote ||= require("./engine-http").connect(externalUrl, externalToken);
  return (options, args = []) => endpoint.openStream(service,
    options.cwd === ENGINE_CWD ? {...options, cwd: undefined} : options, args);
}

async function streamLauncher(service, localArgs, resolvePython, launch = spawn, useShared = true) {
  if (externalUrl && useShared && launch === spawn) {
    return attachedLauncher(service);
  }
  const python = await resolvePython();
  if (!python) return null;
  return (options = {}, args = []) => {
    if (python === BUNDLED_PYTHON) {
      options = { ...options, env: bundledPythonEnv(options.env || process.env, ENGINE_CWD) };
    }
    return launch(python, [...localArgs, ...args], options);
  };
}

module.exports = { attachedLauncher, streamLauncher, call, callSync, repeatedSync, attachWorker, relay, retain, close() { if (syncWorker) { void syncWorker.terminate(); syncWorker = undefined; } worker?.stop(); remote?.close(); remote = undefined; } };
