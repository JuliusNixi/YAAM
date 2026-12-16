// Transport for the Python PTY manager, shared by all terminal tabs.
const {randomUUID} = require("node:crypto");
const {createInterface} = require("node:readline");
const {ENGINE_CWD} = require("./paths");
const {resolvePythonAsync} = require("./engine");
const {cliEnv} = require("../shared/connectors");

let broker;
function start(launch) {
  const child = launch({
    cwd: ENGINE_CWD, env: cliEnv({ engineRoot: ENGINE_CWD }), windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
  });
  const sessions = new Map();
  const state = {child, sessions};
  let idle;
  function send(cmd) {
    if (child.stdin.writable && !child.stdin.writableEnded) child.stdin.write(JSON.stringify(cmd) + "\n");
  }
  function arm() {
    if (sessions.size) return;
    clearTimeout(idle);
    idle = setTimeout(() => {
      if (broker === state) broker = undefined;
      child.stdin.end();
    }, 1000);
    idle.unref();
  }
  function failed(error) {
    clearTimeout(idle);
    if (broker === state) broker = undefined;
    for (const session of sessions.values()) {
      session.reject(error);
      session.exited({exitCode: null, signal: null});
    }
    sessions.clear();
    child.stdin.destroy();
  }
  child.once("error", failed);
  child.once("close", () => failed(new Error("The terminal could not be started.")));
  child.stdin.on("error", failed);
  createInterface({input: child.stdout}).on("line", line => {
    let event;
    try { event = JSON.parse(line); } catch { child.stdin.end(); return; }
    const session = sessions.get(event.id);
    if (!session) return;
    if (event.event === "open") {
      session.api.pid = event.pid;
      session.resolve(session.api);
    } else if (event.event === "process") {
      session.api.pid = event.pid;
    } else if (event.event === "data") {
      session.output(event.data);
      send({op: "ack", id: event.id, count: event.count});
    } else if (event.event === "exit" || event.event === "error" && !session.api.pid) {
      sessions.delete(event.id);
      if (event.event === "error") session.reject(new Error(event.detail));
      else session.exited({exitCode: event.exitCode, signal: event.signal});
      arm();
    }
  });
  state.open = (file, args, options) => new Promise((resolve, reject) => {
    clearTimeout(idle);
    const id = randomUUID(), waiting = [];
    let onData, onExit, exit;
    const api = {
      onData(listener) { onData = listener; for (const data of waiting.splice(0)) listener(data); },
      onExit(listener) { onExit = listener; if (exit) listener(exit); },
      write: data => send({op: "write", id, data}),
      resize: (cols, rows) => send({op: "resize", id, cols, rows}),
      kill: signal => send({op: "kill", id, force: signal === "SIGKILL"}),
      pause: () => send({op: "pause", id}),
      resume: () => send({op: "resume", id}),
    };
    sessions.set(id, {api, resolve, reject, output(data) { if (onData) onData(data); else waiting.push(data); },
      exited(event) { exit = event; onExit?.(event); }});
    send({op: "open", id, file, args, cwd: options.cwd, env: options.env, cols: options.cols, rows: options.rows, build: options.build});
  });
  return state;
}
async function open(file, args, options) {
  if (!broker) {
    const launch = await require("./engine-service").streamLauncher("terminal", ["-u", "-m", "engine.pty_service"], resolvePythonAsync);
    if (!launch) throw new Error("Python 3 was not found.");
    broker ||= start(launch);
  }
  return broker.open(file, args, options);
}
module.exports = {spawn: open, managesBuild: true};
