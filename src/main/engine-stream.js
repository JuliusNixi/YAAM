// Stream the same Python entry points used by the private desktop instance.
const http = require("node:http");
const {EventEmitter, once} = require("node:events");
const {PassThrough, Writable} = require("node:stream");

const CHUNK = 64 * 1024;
const PROTOCOL = "yaam-stdio-v1";
const BRIDGES = ["YAAM_CHAT_TEMP_DIR", "YAAM_CHAT_MESSAGE_URL", "YAAM_CHAT_MESSAGE_TOKEN",
  "YAAM_CHAT_MESSAGE_TARGETS_FILE", "YAAM_CHAT_CHILD_MESSAGE_TOKEN", "YAAM_CHAT_MESSAGE_TARGETS",
  "YAAM_STUDY_DOCS_URL", "YAAM_STUDY_DOCS_TOKEN"];

function open(endpoint, token, service, options, args = []) {
  const child = new EventEmitter();
  const bridge = {};
  if (service === "chat") {
    for (const key of BRIDGES) if (typeof options.env?.[key] === "string") bridge[key] = options.env[key];
  }
  const body = Buffer.from(JSON.stringify({service, cwd: options.cwd, args, bridge}));
  const request = http.request(new URL("/session", endpoint), {method: "POST", agent: false, headers: {
    Authorization: "Bearer " + token, Connection: "Upgrade", Upgrade: PROTOCOL,
    "Content-Type": "application/json", "Content-Length": body.length,
  }});
  let socket, resolveReady, rejectReady, ended = false;
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  ready.catch(() => {});
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  if (options.stdio?.[2] === "ignore") child.stderr.resume();
  child.exitCode = child.signalCode = null;

  async function frame(kind, data) {
    const stream = await ready;
    const packet = Buffer.allocUnsafe(5 + data.length);
    packet[0] = kind;
    packet.writeUInt32BE(data.length, 1);
    data.copy(packet, 5);
    await new Promise((resolve, reject) => stream.write(packet, error => error ? reject(error) : resolve()));
  }
  child.stdin = new Writable({
    write(data, encoding, callback) {
      (async () => {
        for (let start = 0; start < data.length; start += CHUNK) {
          await frame(1, data.subarray(start, start + CHUNK));
        }
      })().then(() => callback(), callback);
    },
    final(callback) { frame(2, Buffer.alloc(0)).then(() => callback(), callback); },
  });

  function finish(error, status) {
    if (ended) return;
    ended = true;
    if (error) { child.killed = true; rejectReady(error); }
    socket?.destroy();
    child.stdout.end();
    child.stderr.end();
    child.stdin.destroy();
    child.exitCode = status?.code ?? null;
    child.signalCode = status?.signal ?? null;
    if (error) child.emit("error", error);
    child.emit("exit", child.exitCode, child.signalCode);
    child.emit("close", child.exitCode, child.signalCode);
  }

  async function receive(stream, head) {
    let tail = Buffer.alloc(0);
    if (head.length) stream.unshift(head);
    for await (const chunk of stream) {
      const bytes = tail.length ? Buffer.concat([tail, chunk]) : chunk;
      let start = 0;
      while (bytes.length - start >= 5) {
        const kind = bytes[start], size = bytes.readUInt32BE(start + 1);
        if (size > CHUNK || kind < 1 || kind > 3) throw new Error("Invalid engine frame.");
        const end = start + 5 + size;
        if (end > bytes.length) break;
        const data = bytes.subarray(start + 5, end);
        if (kind === 3) { finish(null, JSON.parse(data)); return; }
        const output = kind === 1 ? child.stdout : child.stderr;
        if (!output.write(data)) await once(output, "drain");
        start = end;
      }
      tail = bytes.subarray(start);
    }
    throw new Error("Execution engine closed.");
  }
  request.once("upgrade", (response, stream, head) => {
    socket = stream;
    if (response.statusCode !== 101 || response.headers.upgrade !== PROTOCOL) {
      finish(new Error("Unexpected engine response.")); return;
    }
    stream.setNoDelay(true);
    resolveReady(stream);
    receive(stream, head).catch(error => finish(error));
  });
  request.once("response", response => {
    response.resume();
    finish(new Error("Local engine request failed (" + response.statusCode + ")."));
  });
  request.once("error", error => finish(error));
  request.end(body);
  child.stopEngineStream = async () => {
    if (ended) return;
    child.stdout.resume();
    child.stderr.resume();
    const closed = new Promise(resolve => child.once("close", resolve));
    const timeout = setTimeout(() => {
      request.destroy();
      finish(new Error("Execution engine closed."));
    }, 8000);
    timeout.unref();
    try {
      await frame(3, Buffer.alloc(0));
      await closed;
    } finally { clearTimeout(timeout); }
  };
  child.kill = () => {
    if (child.killed || ended) return false;
    child.killed = true;
    child.stopEngineStream().catch(error => finish(error));
    return true;
  };
  return child;
}

module.exports = {open};
