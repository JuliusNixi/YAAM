/* Jupyter HTTP/WebSocket transport. Each connection owns only the kernel it
 * creates; no browser session or notebook on the server is modified. */
const readline = require("node:readline");
const {ENGINE_CWD} = require("./paths");
const {cliEnv} = require("../shared/connectors");
const {resolvePythonAsync} = require("./engine");
const CONNECT = "Could not connect to Jupyter. Check the server address and that the container is running.";

function normalizeServer(value) {
  return require("./engine-service").callSync("notebook.normalizeServer", {value});
}

class JupyterServer {
  constructor(config) {
    this.normalized = require("./engine-service").call("notebook.normalizeServer", {value: config});
    this.cookies = {};
  }
  url(route) { return new URL(route, this.config.serverUrl); }
  async request(route, method = "GET", body) {
    this.config = await this.normalized;
    const reply = await require("./engine-service").call("jupyter.request",
      {config: this.config, route, method, body, cookies: this.cookies});
    this.cookies = reply.cookies;
    if (reply.errorKey) throw Object.assign(new Error(reply.errorKey), {status: reply.status});
    return reply.data;
  }
  async kernels() {
    return require("./engine-service").call("jupyter.kernels", {config: await this.normalized, cookies: this.cookies});
  }
  async prepare() {
    this.config = await this.normalized;
    this.cookies = await require("./engine-service").call("jupyter.prepare", {config: this.config, cookies: this.cookies});
  }
}

class JupyterKernel {
  constructor(config, receive) {
    this.config = config;
    this.receive = receive;
    this.pending = new Map();
    this.sequence = 0;
    this.closed = false;
    this.exited = Promise.resolve();
  }
  async start(name, current = () => true) {
    const launch = await require("./engine-service").streamLauncher("jupyter", ["-u", "-m", "engine.notebook_remote_kernel"], resolvePythonAsync);
    if (this.closed || !current()) throw new Error("Notebook session closed");
    if (!launch) throw new Error("Python 3 is unavailable");
    const child = this.child = launch({
      cwd: ENGINE_CWD, env: cliEnv({ engineRoot: ENGINE_CWD }), windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
    });
    this.exited = new Promise(resolve => child.once("close", resolve));
    const ready = new Promise((resolve, reject) => {
      child.once("error", () => reject(new Error(CONNECT)));
      child.stdin.on("error", () => {});
      readline.createInterface({input: child.stdout}).on("line", line => {
        let message;
        try { message = JSON.parse(line); } catch { reject(new Error(CONNECT)); child.stdin.end(); return; }
        if (Object.hasOwn(message, "reply")) {
          const request = this.pending.get(message.reply);
          this.pending.delete(message.reply);
          if (message.error) request?.reject(new Error(message.error));
          else request?.resolve();
        } else if (message.type === "cleanup_error") this.cleanupError = message.errorKey;
        else if (message.type === "ready") {
          if (this.closed || !current()) { reject(new Error("Notebook session closed")); void this.stop(); }
          else resolve(message.kernel);
        } else {
          if (message.type === "fatal") {
            reject(new Error(message.errorKey));
            child.stdin.end();
          }
          if (!this.closed) this.receive(message);
        }
      });
      child.once("close", () => {
        reject(new Error(this.closed ? "Notebook session closed" : CONNECT));
        for (const request of this.pending.values()) request.reject(new Error(CONNECT));
        this.pending.clear();
      });
    });
    child.stdin.write(JSON.stringify({config: this.config, kernel: name}) + "\n");
    try { return await ready; }
    catch (error) { await this.stop(); throw error; }
  }
  command(payload) {
    if (this.closed || !this.child?.stdin.writable) return Promise.reject(new Error(CONNECT));
    const request = ++this.sequence;
    return new Promise((resolve, reject) => {
      this.pending.set(request, {resolve, reject});
      this.child.stdin.write(JSON.stringify({...payload, request}) + "\n", error => {
        if (error) { this.pending.delete(request); reject(new Error(CONNECT)); }
      });
    });
  }
  stop() {
    this.closed = true;
    if (this.child?.stdin.writable && !this.child.stdin.writableEnded) this.child.stdin.end('{"op":"shutdown"}\n');
    return this.exited;
  }
}

module.exports = { normalizeServer, JupyterServer, JupyterKernel };
