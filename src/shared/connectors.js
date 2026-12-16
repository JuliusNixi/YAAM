const { execFile } = require("child_process");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { promisify, stripVTControlCharacters } = require("util");
const { captureCli } = require("./cli-capture");
const { readClaudeUsage } = require("./claude-usage");
const { readCodexUsage } = require("./codex-usage");
const { createUsageCache } = require("./usage-cache");

const execFileAsync = promisify(execFile);

function cliSearchPath() {
  const home = os.homedir();
  const extra = [
    path.join(home, ".local", "bin"),
    path.join(home, ".grok", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  const current = process.env.PATH || "";
  return [...extra, current].filter(Boolean).join(path.delimiter);
}

// A stream (clock, notebook, snippet, etc.) can supply its own environment.
// Apply these settings after that choice without modifying the caller's env.
function bundledPythonEnv(source, engineRoot) {
  const env = { ...source };
  for (const key of Object.keys(env)) {
    if (/^(PYTHON(HOME|PATH|USERBASE|PYCACHEPREFIX|NOUSERSITE|SAFEPATH|DONTWRITEBYTECODE|UTF8)|__PYVENV_LAUNCHER__|VIRTUAL_ENV)$/i.test(key)) delete env[key];
  }
  return Object.assign(env, {
    PYTHONPATH: engineRoot, PYTHONNOUSERSITE: "1", PYTHONSAFEPATH: "1",
    PYTHONDONTWRITEBYTECODE: "1", PYTHONUTF8: "1", YAAM_RENDER_NODE: process.execPath,
  });
}

function cliEnv({ engineRoot, project } = {}) {
  const env = {
    ...process.env,
    HOME: os.homedir(),
    PATH: cliSearchPath(),
  };
  if (engineRoot && require("../../package.json").yaamBundledRuntime === true) {
    // Neither an activated venv nor a project's working directory may
    // redirect the installed interpreter to a different engine or module.
    return bundledPythonEnv(env, engineRoot);
  } else if (project && engineRoot) {
    env.PYTHONPATH = [engineRoot, env.PYTHONPATH].filter(Boolean).join(path.delimiter);
  }
  return env;
}

async function resolveBinary(name, { executableOnly = false } = {}) {
  const env = cliEnv();
  const exe = process.platform === "win32" ? `${name}.exe` : name;
  const fallbacks = [
    path.join(os.homedir(), ".local", "bin", exe),
    path.join(os.homedir(), ".grok", "bin", exe),
  ];

  if (process.platform === "win32") {
    try {
      const { stdout } = await execFileAsync("where", [name], {
        env,
        timeout: 5000,
        windowsHide: true,
      });
      const candidates = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      // npm's extensionless POSIX shim can precede its Windows launcher.
      const found = executableOnly
        ? candidates.find(file => /\.(exe|com)$/i.test(file)) || candidates.find(file => /\.(cmd|bat)$/i.test(file))
        : candidates[0];
      if (found) return found;
    } catch {
      // continue
    }
  } else {
    try {
      const { stdout } = await execFileAsync("/usr/bin/which", [name], {
        env,
        timeout: 5000,
      });
      const found = stdout.trim();
      if (found) return found;
    } catch {
      // continue
    }
  }

  for (const candidate of fallbacks) {
    try {
      await fs.access(candidate, process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
      if (!(await fs.stat(candidate)).isFile()) continue;
      return candidate;
    } catch {
      // continue
    }
  }

  return null;
}

async function runCli(bin, args, timeout = 20000) {
  const { stdout, stderr } = await execFileAsync(bin, args, {
    env: cliEnv(),
    timeout,
    windowsHide: true,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return `${stdout || ""}\n${stderr || ""}`;
}

async function runCliCapture(bin, args, timeout = 20000) {
  try {
    return { ok: true, text: await runCli(bin, args, timeout) };
  } catch (error) {
    return {
      ok: false,
      text: `${error.stdout || ""}\n${error.stderr || ""}\n${error.message}`,
    };
  }
}

function extractJson(text) {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

function parseGrokAuthOutput(text) {
  text = stripVTControlCharacters(text);
  if (/\byou are (?:not authenticated|not logged in)\b/i.test(text)) return false;
  if (/\byou are logged in\b/i.test(text)) return true;
  return null;
}

function parseClaudeAuthOutput(text) {
  const json = extractJson(stripVTControlCharacters(text));
  if (json && typeof json.loggedIn === "boolean") {
    return json.loggedIn;
  }
  return null;
}

function parseCodexAuthOutput(text) {
  text = stripVTControlCharacters(text);
  if (/\bnot logged in\b/i.test(text)) return false;
  if (/^\s*logged in\b/im.test(text)) return true;
  return null;
}

async function checkCliInstallation(command, displayName) {
  const bin = await resolveBinary(command);
  if (bin) return { ok: true, bin };
  return {
    ok: false,
    errorKey: 'The "{command}" command was not found. Install the {name} CLI and try again.',
    vars: { command, name: displayName },
  };
}

async function connectCli({
  command,
  displayName,
  versionArgs,
  authArgs,
  parseAuth,
  loginHint,
  beforeAuth,
}) {
  const installation = await checkCliInstallation(command, displayName);
  if (!installation.ok) return installation;
  const { bin } = installation;

  try {
    await runCli(bin, versionArgs);
  } catch (error) {
    return {
      ok: false,
      errorKey:
        'The "{command}" command was not found or failed to run. Install the {name} CLI and try again.',
      vars: { command, name: displayName },
      detail: error.message,
    };
  }

  if (beforeAuth) await beforeAuth();
  const auth = await runCliCapture(bin, authArgs);
  const output = auth.text;
  const authed = parseAuth(output);
  // A partial success message from a failed or timed-out process is not proof
  // of a working login. Both the exit status and the native report must agree.
  if (auth.ok && authed === true) {
    return { ok: true };
  }
  if (authed === false) {
    return {
      ok: false,
      errorKey:
        '{name} is installed but you are not logged in. Run "{hint}" in a terminal and try again.',
      vars: { name: displayName, hint: loginHint },
    };
  }

  return {
    ok: false,
    errorKey: "Could not determine whether {name} is logged in.",
    vars: { name: displayName },
    detail: output.trim(),
  };
}

async function connectGrok() {
  // The stored session lives six hours and "grok models" never renews it:
  // renew it first through the CLI's own lock protocol (engine/grok_auth.py),
  // or a valid login would be reported as expired.
  return connectCli({
    command: "grok",
    displayName: "Grok",
    versionArgs: ["version"],
    authArgs: ["models"],
    parseAuth: parseGrokAuthOutput,
    loginHint: "grok login",
    beforeAuth: async () => {
      try { await require("../main/engine").providerStatus("grok"); } catch { /* the CLI check below reports */ }
    },
  });
}

function connectClaude() {
  return connectCli({
    command: "claude",
    displayName: "Claude",
    versionArgs: ["--version"],
    authArgs: ["auth", "status"],
    parseAuth: parseClaudeAuthOutput,
    loginHint: "claude auth login",
  });
}

function connectOpenAI() {
  return connectCli({
    command: "codex",
    displayName: "OpenAI",
    versionArgs: ["--version"],
    authArgs: ["login", "status"],
    parseAuth: parseCodexAuthOutput,
    loginHint: "codex login",
  });
}

// The new provider probes stay in Python together with transports and MCPs.
// Lazy import avoids the existing engine -> cliEnv dependency cycle.
function connectQwen() { return require("../main/engine").providerStatus("qwen"); }
function connectAntigravity() { return require("../main/engine").providerStatus("antigravity"); }

function listProviderModels(provider) {
  return require("../main/engine").providerCatalog(provider);
}

function withGrokContextWindows(models, cachePath) {
  return require("../main/engine-service").call("providers.grokWindows", {models, cachePath});
}

function claudeUsage() {
  return readClaudeUsage({
    resolveBinary,
    capture: captureCli,
    env: cliEnv(),
    cwd: os.homedir(),
  });
}

async function openaiUsage() {
  const bin = await resolveBinary("codex", { executableOnly: true });
  if (!bin) throw new Error("codex not found");
  return readCodexUsage(bin, { env: cliEnv(), cwd: os.homedir() });
}

// Every report comes from the provider's own CLI. The order is the page's order.
const USAGE_LOADERS = {
  openai: openaiUsage,
  claude: claudeUsage,
  // The session token needs the CLI's renewal protocol: Python owns it (engine/grok_auth.py).
  grok: () => require("../main/engine").providerUsage("grok"),
  antigravity: () => require("../main/engine").providerUsage("antigravity"),
  qwen: () => require("../main/engine").providerUsage("qwen"),
};
const usageCache = createUsageCache({ load: id => USAGE_LOADERS[id]() });

/**
 * Usage for the connected providers.
 * - no options: a fresh report from every connected CLI (joining queries already running);
 * - { snapshot: true }: what is known now, without starting any CLI;
 * - { provider, force }: one provider, reusing a report younger than a minute unless forced.
 */
async function listProviderUsage(connectors = {}, options) {
  const connected = Object.keys(USAGE_LOADERS).filter(id => connectors[id] === "connected");
  if (options?.snapshot === true) {
    return {
      ok: true, snapshot: true, maxAgeMs: usageCache.maxAgeMs,
      providers: connected.map(id => ({
        ...(usageCache.peek(id) || { id, pending: true }),
        ...(usageCache.loading(id) ? { loading: true } : {}),
      })),
    };
  }
  if (typeof options?.provider === "string") {
    if (!connected.includes(options.provider)) return { ok: true, providers: [] };
    return { ok: true, providers: [await usageCache.get(options.provider, { force: options.force === true })] };
  }
  return { ok: true, providers: await Promise.all(connected.map(id => usageCache.get(id, { force: true }))) };
}

// A reconnected or disconnected account must never show the previous account's report.
function clearProviderUsage(provider) {
  usageCache.clear(provider);
}

function connectionFailureText(result, translate) {
  const reason = result?.errorKey
    ? translate(result.errorKey, result.vars || {})
    : (typeof result?.error === "string" ? result.error : "");
  const detail = typeof result?.detail === "string" ? result.detail.trim() : "";
  return [reason, detail].filter(Boolean).join("\n\n");
}

// A provider stays connected only when this launch still proves both the CLI
// and the login. Providers absent from the results are left untouched.
function recheckConnectedProviders(connectors, results) {
  const next = { ...(connectors || {}) };
  const failures = [];
  for (const result of Array.isArray(results) ? results : []) {
    const provider = result?.provider;
    if (typeof provider !== "string" || next[provider] !== "connected" || result.ok === true) continue;
    next[provider] = "not connected";
    failures.push({
      provider,
      errorKey: typeof result.errorKey === "string" ? result.errorKey : "",
      vars: result?.vars && typeof result.vars === "object" && !Array.isArray(result.vars) ? result.vars : {},
      error: typeof result.error === "string" ? result.error : "",
      detail: typeof result.detail === "string" ? result.detail : "",
    });
  }
  return { connectors: next, failures, changed: failures.length > 0 };
}

function connectorFailureNotice(failures, titleFor, translate) {
  if (failures.length === 1) {
    return {
      messageKey: "{name} is no longer connected.",
      vars: { name: titleFor(failures[0].provider) },
      detail: connectionFailureText(failures[0], translate),
    };
  }
  const detail = failures.map((failure) => {
    const reason = connectionFailureText(failure, translate);
    const name = titleFor(failure.provider);
    return reason ? `${name}\n${reason}` : name;
  }).join("\n\n");
  return {
    messageKey: "Some providers are no longer connected.",
    vars: {},
    detail,
  };
}

module.exports = {
  bundledPythonEnv,
  checkCliInstallation,
  cliEnv,
  clearProviderUsage,
  connectClaude,
  connectGrok,
  connectOpenAI,
  connectQwen,
  connectAntigravity,
  connectionFailureText,
  connectorFailureNotice,
  listProviderModels,
  listProviderUsage,
  parseClaudeAuthOutput,
  parseCodexAuthOutput,
  parseGrokAuthOutput,
  recheckConnectedProviders,
  resolveBinary,
  withGrokContextWindows,
};
