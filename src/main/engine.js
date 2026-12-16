const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { randomUUID } = require("crypto");
const { cliEnv } = require("../shared/connectors");
const { ENGINE_CWD, BUNDLED_PYTHON } = require("./paths");

let resolvedPython;
let resolvingPython;
let currentChild = null;

function pythonCandidates() {
  // Never run an unrelated system interpreter if a packaged install is damaged.
  if (BUNDLED_PYTHON) return [BUNDLED_PYTHON];
  const venv =
    process.platform === "win32"
      ? path.join(ENGINE_CWD, "engine", ".venv", "Scripts", "python.exe")
      : path.join(ENGINE_CWD, "engine", ".venv", "bin", "python");
  return (
    process.platform === "win32"
      ? [venv, "python", "python3"]
      : [venv, "python3", "python"]
  );
}

function resolvePython() {
  if (resolvedPython) return resolvedPython;
  for (const bin of pythonCandidates()) {
    const probe = spawnSync(bin, ["-c", "import sys; print(sys.version_info[0])"], {
      encoding: "utf8",
      env: cliEnv({ engineRoot: ENGINE_CWD }),
      windowsHide: true,
    });
    if (probe.status === 0 && String(probe.stdout || "").trim() === "3") {
      resolvedPython = bin;
      return resolvedPython;
    }
  }
  return null;
}

function probePython(bin) {
  return new Promise(resolve => {
    let child, timer, settled = false, stdout = "";
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    try {
      child = spawn(bin, ["-c", "import sys; print(sys.version_info[0])"], {
        env: cliEnv({ engineRoot: ENGINE_CWD }), stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
      });
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", text => {
        stdout += text;
        if (stdout.length > 4096) {
          try { child.kill("SIGKILL"); } catch { /* process already exited */ }
          finish(false);
        }
      });
      child.on("error", () => finish(false));
      child.on("close", code => finish(code === 0 && stdout.trim() === "3"));
      timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* process already exited */ }
        finish(false);
      }, 3000);
    } catch { finish(false); }
  });
}

async function resolvePythonAsync() {
  if (resolvedPython) return resolvedPython;
  if (!resolvingPython) {
    resolvingPython = (async () => {
      for (const candidate of pythonCandidates()) {
        if (await probePython(candidate)) {
          resolvedPython = candidate;
          return candidate;
        }
      }
      return null;
    })().finally(() => { resolvingPython = null; });
  }
  return resolvingPython;
}

function printConfigurationError(key = "Could not configure Print.", detail) {
  return { ok: false, options: [], errors: [{ key, vars: {} }], ...(detail ? { detail } : {}) };
}

function validReferenceContext(context) {
  const object = value => value && typeof value === "object" && !Array.isArray(value);
  return object(context) && typeof context.name === "string" && typeof context.type === "string" &&
    object(context.edge) && ["from", "to"].every(side => object(context.edge[side]) &&
      ["name", "pin"].every(key => typeof context.edge[side][key] === "string"));
}

function configurePrint(workflow, source, asyncPrint, nodeName, context) {
  return configureModule("print-config", {
    workflow, ...(source === undefined ? {} : { source }), ...(asyncPrint === undefined ? {} : { asyncPrint }),
    ...(nodeName === undefined ? {} : { nodeName }), ...(context === undefined ? {} : { context }),
  }, {
    error: printConfigurationError,
    timeoutKey: "Print configuration timed out.",
    validResult: result => (!Object.hasOwn(result, "source") || typeof result.source === "string") &&
      (!Object.hasOwn(result, "asyncPrint") || typeof result.asyncPrint === "string") &&
      (!Object.hasOwn(result, "asyncOptions") || (Array.isArray(result.asyncOptions) && result.asyncOptions.every(item =>
        item && typeof item === "object" && !Array.isArray(item) && typeof item.value === "string" && typeof item.label === "string"))) &&
      (!Object.hasOwn(result, "context") || validReferenceContext(result.context)) &&
      (!result.ok || ((context === undefined || Object.hasOwn(result, "context")) &&
        (source === undefined || Object.hasOwn(result, "source")) &&
        (asyncPrint === undefined || (Object.hasOwn(result, "asyncPrint") && Object.hasOwn(result, "asyncOptions"))))),
  });
}

function computeConfigurationError(key = "Could not configure Compute expression.", detail) {
  return { ok: false, options: [], operators: [], errors: [{ key, vars: {} }], ...(detail ? { detail } : {}) };
}

function shellConfigurationError(key = "Could not configure Shell.", detail) {
  return { ok: false, options: [], commandOptions: [], timeoutOptions: [{ value: "0", label: "0" }], errors: [{ key, vars: {} }], ...(detail ? { detail } : {}) };
}

function configureShell(workflow, config, nodeName) {
  const payload = typeof config === "string" ? { shell: config } : config;
  return configureModule("shell-config", {
    workflow, ...(payload === undefined ? {} : payload), ...(nodeName === undefined ? {} : { nodeName }),
  }, {
    error: shellConfigurationError,
    timeoutKey: "Shell configuration timed out.",
    validResult: result => {
      const choice = item => item && typeof item === "object" && !Array.isArray(item) &&
        typeof item.value === "string" && typeof item.label === "string";
      if (!Array.isArray(result.options) || !result.options.every(choice)) return false;
      if (!Array.isArray(result.commandOptions) || !result.commandOptions.every(choice)) return false;
      if (!Array.isArray(result.timeoutOptions) || !result.timeoutOptions.every(choice)) return false;
      if (Object.hasOwn(result, "config")) {
        if (!result.config || typeof result.config !== "object" || Array.isArray(result.config)) return false;
        if (Object.hasOwn(result.config, "shell") && typeof result.config.shell !== "string") return false;
        if (Object.hasOwn(result.config, "command") && typeof result.config.command !== "string") return false;
        if (Object.hasOwn(result.config, "timeout") &&
            !(typeof result.config.timeout === "string" || (typeof result.config.timeout === "number" && Number.isFinite(result.config.timeout)))) {
          return false;
        }
      }
      return !result.ok || payload === undefined || Object.hasOwn(result, "config");
    },
  });
}

function evaluateConfigurationError(key = "Could not configure Evaluate expression.", detail) {
  return {
    ok: false, types: [], options: [], operators: [], errors: [{ key, vars: {} }],
    ...(detail ? { detail } : {}),
  };
}

function configureEvaluate(workflow, config, nodeName) {
  return configureModule("evaluate-config", {
    workflow, ...(config === undefined ? {} : { config }), ...(nodeName === undefined ? {} : { nodeName }),
  }, {
    error: evaluateConfigurationError,
    timeoutKey: "Evaluate configuration timed out.",
    validResult: result => {
      const choice = item => item && typeof item === "object" && !Array.isArray(item) &&
        typeof item.value === "string" && typeof item.label === "string";
      if (!Array.isArray(result.types) || !result.types.every(choice)) return false;
      if (!Array.isArray(result.options) || !result.options.every(choice)) return false;
      if (!Array.isArray(result.operators) || !result.operators.every(item => choice(item) &&
        (typeof item.disabled === "boolean" || item.disabled == null))) return false;
      if (Object.hasOwn(result, "config")) {
        if (!result.config || typeof result.config !== "object" || Array.isArray(result.config)) return false;
        for (const key of ["valueType", "left", "operator", "right"]) {
          if (Object.hasOwn(result.config, key) && typeof result.config[key] !== "string") return false;
        }
      }
      return !result.ok || config === undefined || Object.hasOwn(result, "config");
    },
  });
}

function ifConfigurationError(key = "Could not configure If.", detail) {
  return { ok: false, options: [], errors: [{ key, vars: {} }], ...(detail ? { detail } : {}) };
}

function configureIf(workflow, config, nodeName) {
  return configureModule("if-config", {
    workflow, ...(config === undefined ? {} : { config }), ...(nodeName === undefined ? {} : { nodeName }),
  }, {
    error: ifConfigurationError,
    timeoutKey: "If configuration timed out.",
    validResult: result => {
      const choice = item => item && typeof item === "object" && !Array.isArray(item) &&
        typeof item.value === "string" && typeof item.label === "string";
      if (!Array.isArray(result.options) || !result.options.every(choice)) return false;
      if (Object.hasOwn(result, "config")) {
        if (!result.config || typeof result.config !== "object" || Array.isArray(result.config)) return false;
        if (Object.hasOwn(result.config, "source") && typeof result.config.source !== "string") return false;
      }
      return !result.ok || config === undefined || Object.hasOwn(result, "config");
    },
  });
}

function filePathConfigurationError(key = "Could not configure file path.", detail) {
  return { ok: false, options: [], errors: [{ key, vars: {} }], ...(detail ? { detail } : {}) };
}

function configureFilePath(workflow, config, nodeName) {
  return configureModule("file-path-config", {
    workflow, ...(config === undefined ? {} : { config }), ...(nodeName === undefined ? {} : { nodeName }),
  }, {
    error: filePathConfigurationError,
    timeoutKey: "File path configuration timed out.",
    validResult: result => {
      const choice = item => item && typeof item === "object" && !Array.isArray(item) &&
        typeof item.value === "string" && typeof item.label === "string";
      if (!Array.isArray(result.options) || !result.options.every(choice)) return false;
      if (Object.hasOwn(result, "config")) {
        if (!result.config || typeof result.config !== "object" || Array.isArray(result.config)) return false;
        if (Object.hasOwn(result.config, "path") && typeof result.config.path !== "string") return false;
      }
      return !result.ok || config === undefined || Object.hasOwn(result, "config");
    },
  });
}

function configureCompute(workflow, config, nodeName, context) {
  return configureModule("compute-config", {
    workflow, ...(config === undefined ? {} : { config }), ...(nodeName === undefined ? {} : { nodeName }),
    ...(context === undefined ? {} : { context }),
  }, {
    error: computeConfigurationError,
    timeoutKey: "Compute expression configuration timed out.",
    validResult: result => Array.isArray(result.operators) && result.operators.every(value => typeof value === "string") &&
      (!Object.hasOwn(result, "config") || (result.config && typeof result.config === "object" && !Array.isArray(result.config) &&
        ["left", "operator", "right"].every(key => typeof result.config[key] === "string"))) &&
      (!Object.hasOwn(result, "context") || validReferenceContext(result.context)) &&
      (!result.ok || ((context === undefined || Object.hasOwn(result, "context")) &&
        (config === undefined || Object.hasOwn(result, "config")))),
  });
}

function roleConfigurationError(key = "Could not configure agent role.", detail) {
  return { ok: false, options: [], textOptions: [], colorOptions: [], booleanOptions: [], timeoutOptions: [], errors: [{ key, vars: {} }], ...(detail ? { detail } : {}) };
}

function configureRole(workflow, config, nodeName) {
  const choices = value => Array.isArray(value) && value.every(item =>
    item && typeof item === "object" && !Array.isArray(item) &&
    typeof item.value === "string" && typeof item.label === "string");
  return configureModule("role-config", {
    workflow, ...(config === undefined ? {} : { config }), ...(nodeName === undefined ? {} : { nodeName }),
  }, {
    error: roleConfigurationError,
    timeoutKey: "Agent role configuration timed out.",
    validResult: result => choices(result.textOptions) && choices(result.colorOptions) && choices(result.booleanOptions) && choices(result.timeoutOptions) &&
      (!Object.hasOwn(result, "config") || (result.config && typeof result.config === "object" && !Array.isArray(result.config) &&
        ["role", "roleValue", "roleColor"].every(key => typeof result.config[key] === "string") &&
        ["includeName", "includeRole", "provider", "providerValue", "model", "effort"].every(key => !Object.hasOwn(result.config, key) || typeof result.config[key] === "string") &&
        (!Object.hasOwn(result.config, "timeout") || typeof result.config.timeout === "string" || typeof result.config.timeout === "number"))) &&
      (!result.ok || config === undefined || Object.hasOwn(result, "config")),
  });
}

function agentConfigurationError(key = "Could not configure agent.", detail) {
  return { ok: false, options: [], errors: [{ key, vars: {} }], ...(detail ? { detail } : {}) };
}

function outputOptions(workflow, nodeName) {
  return configureModule("output-options", { workflow, nodeName }, {
    error: (key = "Could not load output references.", detail) => ({
      ok: false, options: [], errors: [{ key, vars: {} }], ...(detail ? { detail } : {}),
    }),
    timeoutKey: "Loading output references timed out.",
    validResult: () => true,
  });
}

function configureTemplateRefs(workflow, nodeName, fields) {
  return configureModule("template-refs-config", { workflow, nodeName, fields }, {
    error: (key = "Could not validate output references.", detail) => ({
      ok: false, options: [], errors: [{ key, vars: {} }], ...(detail ? { detail } : {}),
    }),
    timeoutKey: "Validating output references timed out.",
    validResult: () => true,
  });
}

function providerQuery(command, provider, validResult, failureKey = "Could not load models.", timeoutMs = 45000) {
  return configureModule(command, { provider }, {
    error: (key = failureKey, detail) => ({ ok: false, errorKey: key, ...(detail ? { detail } : {}) }),
    timeoutKey: failureKey, timeoutMs, requireOptions: false, requireErrors: false,
    validResult: result => !result.ok || validResult(result),
  });
}
// Multiple panes can request the same native listing while it is still running.
const pendingCatalogs = new Map();
const stalledCatalogs = new Set();
function queryCatalog(provider) {
  // Retry independently if the shared engine still owes us an expired reply.
  if (stalledCatalogs.has(provider)) {
    return providerQuery("provider-catalog", provider, result => Array.isArray(result.models));
  }
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      stalledCatalogs.add(provider);
      resolve({ok: false, errorKey: "Execution timed out."});
    }, 45000);
    require("./engine-service").call("providers.models", {provider})
      .then(resolve, error => resolve({ok: false, errorKey: "Could not load models.", detail: error.message}))
      .finally(() => {
        clearTimeout(timer);
        stalledCatalogs.delete(provider);
      });
  });
}
function providerCatalog(provider) {
  if (!pendingCatalogs.has(provider)) {
    const query = queryCatalog(provider).finally(() => {
      if (pendingCatalogs.get(provider) === query) pendingCatalogs.delete(provider);
    });
    pendingCatalogs.set(provider, query);
  }
  return pendingCatalogs.get(provider);
}
// A query from a previous connection must not satisfy a fresh request.
function invalidateProviderCatalog(provider) {
  pendingCatalogs.delete(provider);
}
function providerStatus(provider) {
  const failureKey = "Could not determine whether {name} is logged in.";
  return providerQuery("provider-status", provider, () => true, failureKey).then(result => {
    if (!result.ok && result.errorKey === failureKey) {
      const name = require("../shared/provider-catalog").labels[provider] || String(provider || "");
      return { ...result, vars: { name, ...(result.vars || {}) } };
    }
    return result;
  });
}
function providerUsage(provider) {
  // Below the Usage page's own deadline, so the engine's answer still arrives.
  return providerQuery("provider-usage", provider, result => Array.isArray(result.bars), "Could not load usage.", 40000);
}

function slashCommands(provider, cwd, query, probe) {
  return configureModule("slash-commands", {
    provider, ...(cwd === undefined ? {} : { cwd }), ...(query === undefined ? {} : { query }),
    ...(probe === undefined ? {} : { probe }),
  }, {
    error: (key = "Could not load commands.", detail) => ({
      ok: false, commands: [], errors: [{ key, vars: {} }], ...(detail ? { detail } : {}),
    }),
    timeoutKey: "Loading commands timed out.",
    timeoutMs: 25000,
    requireOptions: false,
    validResult: result => Array.isArray(result.commands) && result.commands.every(item =>
      item && typeof item === "object" && !Array.isArray(item) &&
      typeof item.name === "string" && typeof item.usage === "string" &&
      typeof item.description === "string" && Array.isArray(item.parameters)),
  });
}

function chatAccess(payload) {
  // The chat's file-access list: what the user granted and approved, and removals.
  return configureModule("chat-access", payload, {
    error: (key = "Could not update the chat's access.", detail) => ({ ok: false, entries: [], errorKey: key, ...(detail ? { detail } : {}) }),
    timeoutKey: "Could not update the chat's access.",
    timeoutMs: 30000,
    requireOptions: false,
    requireErrors: false,
    validResult: result => Array.isArray(result.entries) && result.entries.every(item =>
      item && typeof item === "object" && !Array.isArray(item) && typeof item.source === "string" &&
      (typeof item.path === "string" || typeof item.chat === "string")),
  });
}

function audioExtension(mime) {
  const type = String(mime || "").split(";")[0].trim().toLowerCase();
  if (type === "audio/wav" || type === "audio/x-wav" || type === "audio/wave") return ".wav";
  if (type === "audio/ogg" || type === "audio/oga" || type === "audio/opus") return ".ogg";
  if (type === "audio/mp4" || type === "audio/m4a" || type === "audio/aac") return ".m4a";
  if (type === "audio/mpeg" || type === "audio/mp3") return ".mp3";
  if (type === "audio/flac") return ".flac";
  return ".webm";
}

const transcribeFailure = (key = "Could not transcribe the audio.", detail) => ({
  ok: false, text: "", errors: [{ key, vars: {} }], ...(detail ? { detail } : {}),
});

let transcribeWorker = null;
let transcribeChain = Promise.resolve();
let transcribeGeneration = 0;
let transcribePending = 0;
let transcribeIdleTimer;
const TRANSCRIBE_IDLE_MS = 120000;
// The first use may download the model; CPU transcription can also exceed 2 minutes.
const TRANSCRIBE_TIMEOUT_MS = 15 * 60 * 1000;
const TRANSCRIBE_MAX_BYTES = 24 * 1024 * 1024;

function retireTranscribeWorker(child) {
  if (!child) return;
  if (transcribeWorker === child) transcribeWorker = null;
  child.cancelTranscription?.();
  if (child.transcribeRetired || child.transcribeClosed) return;
  child.transcribeRetired = true;
  try { child.stdin.end(); } catch { /* already closed */ }
  try { child.kill("SIGTERM"); } catch { /* already exited */ }
  const killTimer = setTimeout(() => {
    if (!child.transcribeClosed) {
      try { child.kill("SIGKILL"); } catch { /* already exited */ }
    }
  }, 5000);
  killTimer.unref?.();
  child.once("close", () => clearTimeout(killTimer));
}

function stopTranscribeWorker() {
  transcribeGeneration += 1;
  clearTimeout(transcribeIdleTimer);
  retireTranscribeWorker(transcribeWorker);
}

function ensureTranscribeWorker(launch) {
  if (transcribeWorker && transcribeWorker.exitCode === null && !transcribeWorker.killed) return transcribeWorker;
  const child = launch({
    cwd: ENGINE_CWD,
    env: {
      ...cliEnv({ engineRoot: ENGINE_CWD }),
      PYTHONUNBUFFERED: "1",
      PYTHONIOENCODING: "utf-8",
      HF_HUB_DISABLE_PROGRESS_BARS: "1",
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  child.buffer = "";
  child.diagnostic = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", text => {
    // Bound diagnostic storage; never mix library progress into the JSON protocol.
    child.diagnostic = (child.diagnostic + text).slice(-4096);
  });
  // A pipe may report EPIPE after cancellation has detached request listeners.
  child.stdin.on("error", () => {});
  const drop = () => { if (transcribeWorker === child) transcribeWorker = null; };
  child.on("close", () => { child.transcribeClosed = true; drop(); });
  child.on("error", drop);
  transcribeWorker = child;
  return child;
}

function transcribeOnce(payload, generation) {
  return require("./engine-service").streamLauncher("transcribe", ["-m", "engine", "transcribe-loop"], resolvePythonAsync, spawn).then(launch => {
    if (generation !== transcribeGeneration) return transcribeFailure();
    if (!launch) return transcribeFailure("Python 3 was not found.");
    const child = ensureTranscribeWorker(launch);
    return new Promise(resolve => {
      let settled = false;
      const finish = result => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdout.removeListener("data", onData);
        child.removeListener("close", onClose);
        child.removeListener("error", onError);
        child.stdin.removeListener("error", onError);
        child.cancelTranscription = null;
        resolve(result);
      };
      const fail = detail => {
        finish(transcribeFailure("Could not transcribe the audio.", detail || child.diagnostic));
        retireTranscribeWorker(child);
      };
      const onClose = () => fail(child.diagnostic);
      const onError = error => fail(error?.message);
      const onData = text => {
        child.buffer += text;
        if (child.buffer.length > 2 * 1024 * 1024) return fail("Invalid transcription response.");
        const nl = child.buffer.indexOf("\n");
        if (nl < 0) return;
        const line = child.buffer.slice(0, nl).trim();
        child.buffer = child.buffer.slice(nl + 1);
        try {
          const result = JSON.parse(line);
          const object = value => value && typeof value === "object" && !Array.isArray(value);
          if (!object(result) || typeof result.ok !== "boolean" || typeof result.text !== "string" ||
              !Array.isArray(result.errors) || !result.errors.every(item => object(item) && typeof item.key === "string")) {
            fail("Invalid transcription response.");
            return;
          }
          finish(result.ok ? result : transcribeFailure(result.errors[0]?.key, result.detail));
        } catch { fail("Invalid transcription response."); }
      };
      const timer = setTimeout(() => {
        fail("Transcription timed out while preparing the model or processing audio.");
      }, TRANSCRIBE_TIMEOUT_MS);
      child.stdout.on("data", onData);
      child.once("close", onClose);
      child.once("error", onError);
      child.stdin.once("error", onError);
      child.cancelTranscription = () => finish(transcribeFailure());
      try { child.stdin.write(JSON.stringify(payload) + "\n"); }
      catch (error) { onError(error); }
    });
  }).catch(error => transcribeFailure("Could not start the execution engine.", error.message));
}

function transcribeRequest(payload, generation = transcribeGeneration, clip = null) {
  clearTimeout(transcribeIdleTimer);
  transcribePending += 1;
  // Reserve the queue before writing bytes. A Stop/cancel issued while that write
  // is pending must follow its audio, or it could leave a live Python session.
  const execute = async () => {
    if (generation !== transcribeGeneration) return transcribeFailure();
    if (!clip) return transcribeOnce(payload, generation);
    if (require("./engine-service").attachedLauncher("transcribe")) {
      return transcribeOnce({ ...payload, audioBase64: clip.bytes.toString("base64") }, generation);
    }
    const file = path.join(os.tmpdir(), `YAAM-dictation-${randomUUID()}${audioExtension(clip.mime)}`);
    try {
      await fs.promises.writeFile(file, clip.bytes, { mode: 0o600 });
      return await transcribeOnce({ ...payload, source: file }, generation);
    } catch (error) {
      return transcribeFailure("Could not transcribe the audio.", error.message);
    } finally {
      await fs.promises.unlink(file).catch(() => { /* private audio chunk */ });
    }
  };
  const run = transcribeChain.then(execute, execute);
  transcribeChain = run.then(() => {}, () => {});
  return run.finally(() => {
    transcribePending -= 1;
    if (!transcribePending && transcribeWorker) {
      const child = transcribeWorker;
      transcribeIdleTimer = setTimeout(() => retireTranscribeWorker(child), TRANSCRIBE_IDLE_MS);
      transcribeIdleTimer.unref?.();
    }
  });
}

function transcribeAudio(payload) {
  const language = typeof payload?.language === "string" && payload.language.trim() ? payload.language.trim() : undefined;
  const request = { ...(language ? { language } : {}) };
  const streaming = payload?.streamId !== undefined;
  if (streaming) {
    if (typeof payload.streamId !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(payload.streamId) ||
        (payload.cancel !== undefined && typeof payload.cancel !== "boolean") ||
        (payload.final !== undefined && typeof payload.final !== "boolean")) {
      return Promise.resolve(transcribeFailure());
    }
    request.streamId = payload.streamId;
    if (payload.cancel === true) {
      // Cancellation is idempotent and never needs to load an unused model.
      if (!transcribeWorker && !transcribePending) return Promise.resolve({ ok: true, text: "", errors: [] });
      return transcribeRequest({ streamId: payload.streamId, cancel: true });
    }
    if (!Number.isSafeInteger(payload.sequence) || payload.sequence < 0 || payload.sequence > 10000) {
      return Promise.resolve(transcribeFailure());
    }
    request.sequence = payload.sequence;
    request.final = payload.final === true;
  } else if (payload?.sequence !== undefined || payload?.final !== undefined || payload?.cancel !== undefined) {
    return Promise.resolve(transcribeFailure());
  }
  if (typeof payload?.source === "string" && payload.source.trim()) {
    return transcribeRequest({ ...request, source: payload.source });
  }
  const raw = payload?.bytes;
  let bytes;
  try { bytes = raw ? Buffer.from(raw) : null; } catch { bytes = null; }
  if (!bytes || !bytes.byteLength) {
    return streaming && request.final && (raw === undefined || bytes)
      ? transcribeRequest(request) : Promise.resolve(transcribeFailure());
  }
  if (bytes.byteLength > TRANSCRIBE_MAX_BYTES) return Promise.resolve(transcribeFailure("The recording is too large."));
  return transcribeRequest(request, transcribeGeneration, { bytes, mime: payload?.mime });
}

function insertionOptions(workflow, kind, name) {
  return configureModule("insertion-options", { workflow, kind, name }, {
    error: (key = "Could not load insertion points.", detail) => ({
      ok: false, options: [], errors: [{ key, vars: {} }], ...(detail ? { detail } : {}),
    }),
    timeoutKey: "Loading insertion points timed out.",
    validResult: () => true,
  });
}

function configureAgent(workflow, config, catalog, providers) {
  return configureModule("agent-config", { workflow, config, catalog, providers }, {
    error: agentConfigurationError,
    timeoutKey: "Agent configuration timed out.",
    validResult: result => (!Object.hasOwn(result, "config") || (result.config &&
      typeof result.config === "object" && !Array.isArray(result.config) &&
      ["name", "provider", "model", "effort"].every(key => typeof result.config[key] === "string"))) &&
      (!result.ok || Object.hasOwn(result, "config")),
  });
}

function configureModule(command, payload, { error: configurationError, timeoutKey, validResult, timeoutMs = 15000, requireOptions = true, requireErrors = true }) {
  // Python owns source/reference validation. JavaScript checks transport shape
  // only, and keeps this read-only request separate from active executions.
  let input;
  try {
    input = JSON.stringify(payload);
  } catch { return Promise.resolve(configurationError()); }
  return require("./engine-service").streamLauncher("command", ["-m", "engine"], resolvePythonAsync, spawn).then(launch => {
    if (!launch) return configurationError("Python 3 was not found.");
    return new Promise(resolve => {
      let child, timer, settled = false, stdout = "", stderr = "", bytes = 0;
      const finish = result => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const fail = (key, detail) => {
        try { child?.kill("SIGKILL"); } catch { /* process already exited */ }
        finish(configurationError(key, detail));
      };
      const append = (stream, text) => {
        if (settled) return;
        bytes += Buffer.byteLength(text, "utf8");
        if (bytes > 16 * 1024 * 1024) { fail(); return; }
        if (stream === "stdout") stdout += text;
        else stderr += text;
      };
      try {
        child = launch({
          cwd: ENGINE_CWD, env: { ...cliEnv({ engineRoot: ENGINE_CWD }), PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8" },
          stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
        }, [command]);
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", text => append("stdout", text));
        child.stderr.on("data", text => append("stderr", text));
        child.on("error", error => fail("Could not start the execution engine.", error.message));
        child.stdin.on("error", error => fail(undefined, error.message));
        child.on("close", (code, signal) => {
          if (settled) return;
          try {
            const result = JSON.parse(stdout);
            const object = value => value && typeof value === "object" && !Array.isArray(value);
            if (signal || ![0, 1].includes(code) || !object(result) || typeof result.ok !== "boolean" ||
                (requireOptions && (!Array.isArray(result.options) || !result.options.every(item => object(item) && typeof item.value === "string" && typeof item.label === "string"))) ||
                (requireErrors && (!Array.isArray(result.errors) || !result.errors.every(item => object(item) && typeof item.key === "string" && object(item.vars)))) ||
                !validResult(result) || (result.ok && (code !== 0 || result.errors?.length))) {
              finish(configurationError(undefined, stderr.trim()));
              return;
            }
            finish(result);
          } catch { finish(configurationError(undefined, stderr.trim())); }
        });
        timer = setTimeout(() => fail(timeoutKey), timeoutMs);
        child.stdin.end(input, "utf8");
      } catch (error) { fail("Could not start the execution engine.", error.message); }
    });
  }).catch(error => configurationError("Could not start the execution engine.", error.message));
}

function stopChild(child) {
  if (!child || child.killed || child.exitCode !== null) return;
  try {
    child.kill("SIGTERM");
  } catch {
    /* ignore */
  }
  setTimeout(() => {
    if (child.exitCode !== null || child.killed) return;
    try {
      child.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  }, 800);
}

function abortEngine() {
  const child = currentChild;
  currentChild = null;
  stopChild(child);
}

function runEngine(args, onChunk) {
  return new Promise((resolve) => {
    abortEngine();
    const remote = require("./engine-service").attachedLauncher("node");
    const python = remote ? null : resolvePython();
    if (!remote && !python) {
      resolve({
        ok: false,
        spawnError: true,
        errorKey: "Python 3 was not found.",
      });
      return;
    }
    const launch = remote || ((options, args) => spawn(python, ["-m", "engine", ...args], options));
    const child = launch({
      cwd: ENGINE_CWD,
      env: { ...cliEnv({ engineRoot: ENGINE_CWD }), PYTHONUNBUFFERED: "1" },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    }, args);
    currentChild = child;
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (currentChild === child) currentChild = null;
      resolve(result);
    };
    const emit = (stream, text) => {
      if (!text) return;
      if (stream === "stdout") stdout += text;
      else stderr += text;
      if (typeof onChunk === "function") onChunk({ stream, text });
    };
    child.stdout.on("data", (chunk) => {
      emit("stdout", chunk.toString());
    });
    child.stderr.on("data", (chunk) => {
      emit("stderr", chunk.toString());
    });
    child.on("error", (error) => {
      finish({
        ok: false,
        spawnError: true,
        errorKey: "Could not start the execution engine.",
        detail: error.message,
      });
    });
    child.on("close", (code, signal) => {
      if (signal === "SIGTERM" || signal === "SIGKILL") {
        finish({
          ok: false,
          cancelled: true,
          code,
          signal,
          stdout,
          stderr,
        });
        return;
      }
      finish({
        ok: code === 0,
        code,
        stdout,
        stderr,
      });
    });
  });
}

// Legacy synchronous module API. The project page uses the asynchronous client.
function normalizeStartAt(value) {
  return require("./engine-service").callSync("runs.normalizeStart", {value});
}
function workflowRunArgs(root, id, color, startAt) {
  return require("./engine-service").callSync("runs.arguments", {root, id, color, startAt});
}
function spawnWorkflow(root, id, color, startAt) {
  return require("./engine-service").callSync("runs.start", {root, id, color, startAt});
}
function queryRunStatus(root, id) { return require("./engine-service").callSync("runs.status", {root, id}); }
function listRuns(root) { return require("./engine-service").callSync("runs.list", {root}); }
function stopRun(root, id) { return require("./engine-service").callSync("runs.stop", {root, id}); }
function clearFinishedRuns(root) { return require("./engine-service").callSync("runs.clear", {root}); }

function validationResult(method, params, key) {
  try { return require("./engine-service").repeatedSync(method, params); }
  catch (error) { return {ok: false, errors: [{key: error.message === "Python 3 was not found." ? error.message : key, vars: {}}]}; }
}

function validateWorkflow(workflow, {draft = false, background = false} = {}) {
  if (background) return require("./engine-service").call("workflow.validate", {workflow, draft});
  return validationResult("workflow.validate", {workflow: workflow?.workflow ?? workflow ?? {}, draft}, "Could not save the project.");
}

function validateProject(projectDir) {
  return validationResult("project.validate", {root: projectDir}, "This folder is not a valid YAAM project.");
}

function parseTranscript(text) {
  try {
    return require("./engine-service").repeatedSync("engine.command", {command: "parse-transcript", payload: {text: String(text ?? "")}});
  } catch { return {ok: false, chunks: [], answer: ""}; }
}

module.exports = {
  resolvePython,
  resolvePythonAsync,
  runEngine,
  abortEngine,
  spawnWorkflow,
  workflowRunArgs,
  normalizeStartAt,
  queryRunStatus,
  listRuns,
  validateWorkflow,
  configurePrint,
  configureCompute,
  configureEvaluate,
  configureIf,
  configureFilePath,
  configureShell,
  configureRole,
  configureAgent,
  outputOptions,
  configureTemplateRefs,
  insertionOptions,
  slashCommands,
  chatAccess,
  providerCatalog,
  invalidateProviderCatalog,
  providerStatus,
  providerUsage,
  transcribeAudio,
  stopTranscribeWorker,
  parseTranscript,
  validateProject,
  stopRun,
  clearFinishedRuns,
};
