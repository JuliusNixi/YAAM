const { spawn } = require("node:child_process");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { StringDecoder } = require("node:string_decoder");
const { listShellsAsync } = require("../shared/shells");
const { terminateTree } = require("./chat-process-tree");

const MAX_CODE_BYTES = 128 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const TIMEOUT_MS = 5 * 60 * 1000;
const REQUEST_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

const service = require("./engine-service");
const { createInterface } = require("node:readline");

async function runSession(run, code, tempRoot, onEvent) {
  const launch = await service.streamLauncher("snippet", ["-u", "-m", "engine.snippet"], require("./engine").resolvePythonAsync);
  if (run.reason) return {ok: false, cancelled: true};
  if (!launch) throw new Error("Python 3 was not found.");
  const child = launch({stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    cwd: require("./paths").ENGINE_CWD, env: {...process.env, PYTHONIOENCODING: "utf-8"}});
  run.child = child;
  let result, detail = "";
  const lines = createInterface({input: child.stdout});
  const done = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", () => {
      lines.close();
      if (result) resolve(result);
      else reject(new Error(detail.trim() || "Execution engine closed."));
    });
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", chunk => { detail = (detail + chunk).slice(-4096); });
  child.stdin.on("error", () => {});
  lines.on("line", line => {
    try {
      const record = JSON.parse(line);
      if (record.result) result = record.result;
      else if (record.requestId === run.requestId) onEvent?.(record);
    } catch { /* the owning window may have closed */ }
  });
  child.stdin.write(JSON.stringify({root: run.cwd, requestId: run.requestId, language: run.language, code, tempRoot}) + "\n");
  return done;
}

function createChatCodeRunner(deps = {}) {
  // Embedders can supply their own filesystem, shell and process lifecycle.
  // The normal desktop and independent clients execute inside the Python session.
  const engineSession = !["spawn", "terminateTree", "listShells", "fileSystem", "env", "platform", "timeoutMs", "maxOutputBytes"]
    .some(key => deps[key] !== undefined);
  const getProjectRoot = deps.getProjectRoot || (() => null);
  const findShells = deps.listShells || listShellsAsync;
  const launch = deps.spawn || spawn;
  const terminate = deps.terminateTree || terminateTree;
  const fileSystem = deps.fileSystem || fs;
  const platform = deps.platform || process.platform;
  const tempRoot = deps.tempRoot || os.tmpdir();
  const environment = deps.env || process.env;
  const timeoutMs = deps.timeoutMs ?? TIMEOUT_MS;
  const outputLimit = deps.maxOutputBytes ?? MAX_OUTPUT_BYTES;
  const closeWaitMs = deps.closeWaitMs ?? 500;
  const owners = new Map();
  const observedOwners = new WeakSet();
  let closingAll = 0;

  function alive(owner) {
    return (typeof owner === "object" && owner !== null || Number.isSafeInteger(owner) && owner > 0)
      && !(typeof owner?.isDestroyed === "function" && owner.isDestroyed());
  }

  async function capabilities() {
    try {
      return await service.call("snippet.capabilities", engineSession ? {} : {platform, catalog: await findShells()});
    } catch {
      return { ok: false, platform, languages: [], shells: [], errorKey: "The requested shell is not available." };
    }
  }

  async function clean(run) {
    if (!run.tempDir) return;
    await fileSystem.rm(run.tempDir, { recursive: true, force: true });
    run.tempDir = null;
  }

  function beginTermination(run) {
    if (!run.child || run.termination) return;
    if (engineSession) {
      run.child.stdin.end();
      const timer = setTimeout(() => run.child.kill(), 5000);
      timer.unref?.();
      run.child.once("close", () => clearTimeout(timer));
      return;
    }
    run.termination = Promise.resolve().then(() => terminate(run.child));
    // Observe a rejection immediately even if the process keeps its pipes open.
    run.termination.catch(error => { run.stopError = error.message; });
  }

  function cancel(run, reason = "cancelled") {
    if (!run.reason) run.reason = reason;
    run.notifyCancelled();
    if (run.finished) {
      if (!run.retrying) {
        run.termination = null;
        beginTermination(run);
        run.retrying = Promise.resolve(run.termination).then(async () => {
          await clean(run);
          delete run.stopError;
          if (owners.get(run.owner) === run) owners.delete(run.owner);
          return { ...run.result, stopError: undefined };
        }, error => ({ ...run.result, stopError: error.message }))
          .catch(error => ({ ...run.result, stopError: error.message }))
          .finally(() => { run.retrying = null; });
      }
      return run.retrying;
    }
    beginTermination(run);
    return run.done;
  }

  async function stop(owner, requestId) {
    const run = owners.get(owner);
    if (!run || run.requestId !== requestId) return { ok: true, requestId, stopped: false };
    const result = await cancel(run);
    return { ok: !result.stopError, requestId, stopped: true,
      ...(result.stopError ? { errorKey: "Could not stop the code.", detail: result.stopError } : {}) };
  }

  async function closeOwner(owner) {
    const run = owners.get(owner);
    return run ? stop(owner, run.requestId) : { ok: true, stopped: false };
  }

  async function closeAll() {
    closingAll++;
    try {
      const results = await Promise.all([...owners.keys()].map(owner => closeOwner(owner)));
      const failed = results.filter(result => !result.ok);
      return { ok: failed.length === 0, ...(failed.length ? { errorKey: "Could not stop the code.", detail: failed.map(item => item.detail).join("\n") } : {}) };
    } finally { closingAll--; }
  }

  function observe(owner) {
    if (!owner || typeof owner !== "object" || typeof owner.once !== "function" || observedOwners.has(owner)) return;
    observedOwners.add(owner);
    owner.once("destroyed", () => { void closeOwner(owner); });
    owner.on("did-start-navigation", (_event, _url, inPlace, mainFrame) => {
      if (mainFrame && !inPlace) void closeOwner(owner);
    });
  }

  function run(owner, payload, onEvent) {
    const requestId = payload?.requestId;
    const language = typeof payload?.language === "string" ? payload.language.trim().toLowerCase() : "";
    const empty = { ok: false, requestId, language, shellId: null, stdout: "", stderr: "", exitCode: null, signal: null, cancelled: false, timedOut: false, truncated: false };
    if (!alive(owner) || !REQUEST_ID.test(typeof requestId === "string" ? requestId : "") || typeof payload?.code !== "string"
      || !payload.code.trim() || payload.code.includes("\0") || Buffer.byteLength(payload.code, "utf8") > MAX_CODE_BYTES || !language) {
      return Promise.resolve({ ...empty, errorKey: "Invalid code block." });
    }
    if (closingAll || owners.has(owner)) return Promise.resolve({ ...empty, errorKey: "A code block is already running.", ...(owners.get(owner)?.stopError ? { detail: owners.get(owner).stopError } : {}) });
    let cwd;
    try { cwd = getProjectRoot(); } catch { /* no open project */ }
    if (typeof cwd !== "string" || !path.isAbsolute(cwd)) return Promise.resolve({ ...empty, errorKey: "No project is open." });
    const execution = { owner, requestId, language, cwd, reason: "", child: null, termination: null, tempDir: null, finished: false, sequence: 0, rawBytes: 0, outputBytes: 0, stdout: [], stderr: [] };
    execution.cancelSignal = new Promise(resolve => { execution.notifyCancelled = resolve; });
    execution.done = new Promise(resolve => { execution.resolveDone = resolve; });
    owners.set(owner, execution);
    observe(owner);
    const timer = engineSession ? null : setTimeout(() => { void cancel(execution, "timeout"); }, timeoutMs);
    const code = payload.code;

    function emit(stream, text) {
      if (!text || execution.finished) return;
      const bytes = Buffer.from(text, "utf8");
      const remaining = Math.max(0, outputLimit - execution.outputBytes);
      if (bytes.length > remaining) {
        // StringDecoder omits an incomplete UTF-8 suffix, preserving characters.
        text = new StringDecoder("utf8").write(bytes.subarray(0, remaining));
        execution.truncated = true;
        void cancel(execution, "output-limit");
      }
      if (!text) return;
      execution.outputBytes += Buffer.byteLength(text, "utf8");
      execution[stream].push(text);
      const event = { requestId, sequence: ++execution.sequence, stream, text };
      if (typeof onEvent === "function" && alive(owner)) {
        try { onEvent(event); } catch { /* the originating renderer may close */ }
      }
    }

    async function execute() {
      let result = { ...empty };
      try {
        if (engineSession) return await runSession(execution, code, deps.tempRoot, event => { if (alive(owner)) onEvent?.(event); });
        const catalog = await Promise.race([Promise.resolve().then(findShells), execution.cancelSignal.then(() => null)]);
        if (execution.reason) return result;
        const shell = (await service.call("snippet.languages", {platform, catalog}))[language];
        if (!shell) return { ...result, errorKey: "The requested shell is not available." };
        execution.shellId = shell.id;
        const status = await fileSystem.stat(cwd);
        if (!status.isDirectory()) return { ...result, errorKey: "No project is open." };
        if (execution.reason) return result;
        execution.tempDir = await fileSystem.mkdtemp(path.join(tempRoot, "YAAM-chat-code-"));
        if (execution.reason) return result;
        const suffix = shell.id === "cmd" ? ".cmd" : ["powershell", "pwsh"].includes(shell.id) ? ".ps1" : ".sh";
        const filename = path.join(execution.tempDir, `snippet${suffix}`);
        const script = await service.call("snippet.script", {shell: shell.id, code, filename});
        const env = {...environment};
        if (script.setFile) env.YAAM_CHAT_CODE_FILE = filename;
        else { delete env.BASH_ENV; delete env.ENV; }
        await fileSystem.writeFile(filename, script.source, { flag: "wx", mode: 0o600 });
        if (script.bootstrap && !execution.reason) await fileSystem.writeFile(script.bootstrap.filename, script.bootstrap.source, { flag: "wx", mode: 0o600 });
        if (execution.reason) return result;
        const child = launch(shell.path, script.args, { cwd, env, shell: false,
          stdio: ["ignore", "pipe", "pipe"], detached: platform !== "win32", windowsHide: true,
          ...(script.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}) });
        execution.child = child;
        let exitCode = null, signal = null, spawnError = null;
        let resolveExited, resolveClosed;
        const exited = new Promise(resolve => { resolveExited = resolve; });
        const closed = new Promise(resolve => { resolveClosed = resolve; });
        child.once("error", error => { spawnError = error; resolveExited(); });
        child.once("exit", (code, value) => { exitCode = code; signal = value; beginTermination(execution); resolveExited(); });
        child.once("close", (code, value) => { exitCode ??= code; signal ??= value; resolveExited(); resolveClosed(); });
        const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
        const listeners = [];
        for (const stream of ["stdout", "stderr"]) {
          const listener = chunk => {
            const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            const remaining = Math.max(0, outputLimit - execution.rawBytes);
            const accepted = bytes.subarray(0, remaining);
            execution.rawBytes += accepted.length;
            emit(stream, decoders[stream].write(accepted));
            if (bytes.length > remaining) { execution.truncated = true; void cancel(execution, "output-limit"); }
          };
          child[stream]?.on("data", listener);
          listeners.push([stream, listener]);
        }
        execution.disposeOutput = () => {
          for (const [stream, listener] of listeners) {
            child[stream]?.off("data", listener);
            child[stream]?.resume();
          }
        };
        await Promise.race([exited, execution.cancelSignal]);
        beginTermination(execution);
        try { await execution.termination; } catch (error) { execution.stopError = error.message; }
        if (!execution.stopError) {
          // Descendants can inherit stdout after the shell exits. Termination
          // above closes their pipes; a bounded drain preserves buffered output.
          let drainTimer;
          await Promise.race([closed, new Promise(resolve => { drainTimer = setTimeout(resolve, closeWaitMs); })]);
          clearTimeout(drainTimer);
        }
        for (const stream of ["stdout", "stderr"]) emit(stream, decoders[stream].end());
        result = { ...result, exitCode: child.exitCode ?? exitCode, signal: child.signalCode ?? signal };
        if (spawnError) Object.assign(result, { errorKey: "Could not run the code.", detail: spawnError.message });
        else if (result.exitCode === 0 && !result.signal) result.ok = true;
        else result.errorKey = "The code exited with an error.";
        return result;
      } catch (error) {
        beginTermination(execution);
        return { ...result, errorKey: "Could not run the code.", detail: error.message };
      } finally {
        clearTimeout(timer);
        if (execution.termination) {
          try { await execution.termination; } catch (error) { execution.stopError = error.message; }
        }
        execution.disposeOutput?.();
        if (!execution.stopError) {
          try { await clean(execution); } catch (error) { execution.stopError = error.message; }
        }
      }
    }

    execute().then(result => {
      const reason = execution.reason;
      execution.result = engineSession ? {...empty, ...result} : { ...result, shellId: execution.shellId || null,
        stdout: execution.stdout.join(""), stderr: execution.stderr.join(""),
        cancelled: reason === "cancelled", timedOut: reason === "timeout", truncated: Boolean(execution.truncated) };
      if (reason || execution.stopError) execution.result.ok = false;
      if (reason === "cancelled") { execution.result.cancelled = true; delete execution.result.errorKey; }
      if (reason === "timeout") execution.result.errorKey = "Code execution timed out.";
      if (reason === "output-limit") execution.result.errorKey = "Code output exceeded the limit.";
      if (execution.stopError) Object.assign(execution.result, { errorKey: "Could not stop the code.", detail: execution.stopError, stopError: execution.stopError });
      execution.finished = true;
      if (!execution.stopError && owners.get(owner) === execution) owners.delete(owner);
      execution.resolveDone(execution.result);
    });
    return execution.done;
  }

  return { capabilities, run, stop, closeOwner, closeAll };
}

module.exports = { createChatCodeRunner, MAX_CODE_BYTES, MAX_OUTPUT_BYTES, TIMEOUT_MS };
