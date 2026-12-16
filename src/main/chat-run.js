const providerCatalog = require("../shared/provider-catalog");
const { spawn } = require("child_process");
const { randomUUID } = require("crypto");
const permissions = require("../shared/chat-permissions");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { cliEnv, resolveBinary } = require("../shared/connectors");
const { ENGINE_CWD, BUNDLED_PYTHON } = require("./paths");
const { terminateTree } = require("./chat-process-tree");
const { readInteraction, prepareInteractionResponse } = require("./chat-interactions");
const { createChatMessageBridge, ENV_URL, ENV_TOKEN, ENV_TARGETS_FILE, ENV_CHILD_TOKEN } = require("./chat-message-bridge");
const { ENV_URL: STUDY_URL, ENV_TOKEN: STUDY_TOKEN } = require("./study-docs-bridge");
const { createLiveChatRunner } = require("./live-chat-runner");
const { replyManageChat } = require("./chat-manage-dispatch");
const { normalizeSubagentResolution } = require("../renderer/js/chat-context");

async function resolvePython() {
  if (BUNDLED_PYTHON) return require("./engine").resolvePythonAsync();
  const venv = path.join(ENGINE_CWD, "engine", ".venv", process.platform === "win32" ? "Scripts" : "bin", process.platform === "win32" ? "python.exe" : "python");
  if (fs.existsSync(venv)) return venv;
  return (await resolveBinary("python3")) || resolveBinary("python");
}

function createSingleChatRunner(deps = {}) {
  const findPython = deps.resolvePython || resolvePython;
  const launch = deps.spawn || spawn;
  const terminate = deps.terminateTree || terminateTree;
  let currentRun = null;
  let blockedRun = null;

  function cleanRunDirectory(run) {
    if (!run.tempDir) return;
    fs.rmSync(run.tempDir, { recursive: true, force: true });
    run.tempDir = null;
  }

  function beginTermination(run) {
    if (!run.child || run.termination) return;
    run.termination = Promise.resolve().then(() => terminate(run.child));
    // Observe failures immediately, even while the engine's pipes remain open.
    run.termination.catch((error) => { run.stopError = error.message; });
  }

  function cancel(run) {
    run.cancelled = true;
    void run.messageBridge?.close();
    run.notifyCancelled();
    if (run.finished && run.stopError) {
      if (!run.retrying) {
        run.termination = null;
        beginTermination(run);
        run.retrying = Promise.resolve(run.termination).then(() => {
          delete run.stopError;
          if (blockedRun === run) blockedRun = null;
          cleanRunDirectory(run);
          const { stopError: _previousError, ...result } = run.finalResult;
          return result;
        }, (error) => ({ ...run.finalResult, stopError: error.message }))
          .finally(() => { run.retrying = null; });
      }
      return run.retrying;
    }
    beginTermination(run);
    return run.done;
  }

  async function stopChat(requestId) {
    const run = currentRun || blockedRun;
    if (!run || (requestId != null && requestId !== run.requestId)) {
      return { ok: true, requestId: requestId ?? null, stopped: false };
    }
    const result = await cancel(run);
    return { ok: !result.stopError, requestId: run.requestId, stopped: true, ...(result.stopError ? { detail: result.stopError } : {}) };
  }

  async function respondChatInteraction(payload) {
    const run = currentRun;
    const interaction = run?.interactions.get(payload?.interactionId);
    const failed = { ok: false, errorKey: "This request is no longer pending." };
    if (!run || run.cancelled || run.finished || run.requestId !== payload?.requestId
        || !interaction || interaction.responding || !run.child || run.child.stdin.destroyed) return failed;
    interaction.responding = true;
    let response;
    try {
      response = await prepareInteractionResponse(payload, interaction);
    } catch (error) {
      interaction.responding = false;
      return { ok: false, errorKey: "Could not start the execution engine.", detail: error.message };
    }
    if (!(currentRun === run && !run.cancelled && !run.finished && run.interactions.get(interaction.id) === interaction)) {
      return { ok: false, errorKey: "This request is no longer pending." };
    }
    if (!response) {
      interaction.responding = false;
      return { ok: false, errorKey: "Enter an answer for each question." };
    }
    return new Promise((resolve) => {
      try {
        run.child.stdin.write(JSON.stringify(response) + "\n", "utf8", (error) => {
          if (error) {
            interaction.responding = false;
            resolve(failed);
          } else {
            run.interactions.delete(interaction.id);
            resolve({ ok: true });
          }
        });
      } catch {
        interaction.responding = false;
        resolve(failed);
      }
    });
  }

  function runChat(payload, onChunk, options = {}) {
    const requestId = String(payload?.requestId || randomUUID());
    const previous = currentRun || blockedRun;
    const nativeCompact = payload?.mode === "provider_compact";
    const compact = payload?.mode === "compact" || nativeCompact;
    const run = { requestId, cancelled: false, child: null, termination: null, interactions: new Map() };
    run.cancelSignal = new Promise((resolve) => { run.notifyCancelled = resolve; });
    let resolveDone;
    run.done = new Promise((resolve) => { resolveDone = resolve; });
    currentRun = run;
    const predecessor = previous ? cancel(previous) : Promise.resolve();
    if (compact) run.deadline = setTimeout(() => {
      run.timedOut = true;
      run.notifyCancelled();
      beginTermination(run);
    }, deps.compactionTimeoutMs ?? 190000);

    async function execute() {
      let tempDir;
      let stdout = "";
      let stderr = "";
      let context = null;
      let result = {};
      try {
        const previousResult = await predecessor;
        const stopError = previousResult?.stopError || blockedRun?.stopError;
        if (stopError) return { ok: false, errorKey: "Could not start the execution engine.", detail: stopError, stopError };
        if (run.cancelled || run.timedOut) return { ok: false, cancelled: run.cancelled };
        const provider = String(payload?.provider || "").trim();
        if (!providerCatalog.has(provider)) {
          return { ok: false, errorKey: "Unknown provider: {name}.", vars: { name: provider } };
        }
        if (!nativeCompact && !String(payload?.prompt || "").trim()) return { ok: false, errorKey: "No command configured." };
        const permissionMode = payload?.permissionMode ?? "ask";
        if (!permissions.isValid(provider, permissionMode)) return { ok: false, errorKey: "Unknown permission mode." };
        const start = await Promise.race([require("./engine-service").streamLauncher("chat", ["-m", "engine.chat"], findPython, launch, !deps.resolvePython && !deps.spawn), run.cancelSignal.then(() => null)]);
        if (run.cancelled || run.timedOut) return { ok: false, cancelled: run.cancelled };
        if (!start) return { ok: false, spawnError: true, errorKey: "Python 3 was not found." };
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "YAAM-chat-"));
        run.tempDir = tempDir;
        run.messageBridge = compact ? null : await createChatMessageBridge({ targets: payload?.chatTargets, sourceId: payload?.conversationId,
          requireHostAuthorization: true,
          requiresExplicitTag: target => require('./chat-management-access').messageRequiresCreatorTag(
            require('../shared/project-layout').chatsDir(payload?.cwd || ENGINE_CWD), payload?.conversationId, target),
          sendMessage: options.sendMessage, directory: tempDir,
          onMessage: transfer => {
            if (typeof onChunk === "function") onChunk({ requestId, stream: "chat-message", transfer });
          },
        });
        if (run.cancelled || run.timedOut) return { ok: false, cancelled: run.cancelled };
        const child = start({
          cwd: payload?.cwd || ENGINE_CWD,
          env: {
            ...cliEnv({ engineRoot: ENGINE_CWD, project: true }),
            PYTHONUNBUFFERED: "1",
            PYTHONIOENCODING: "utf-8",
            YAAM_CHAT_TEMP_DIR: tempDir,
            // Never inherit a capability from a parent app/engine process.
            [ENV_URL]: "", [ENV_TOKEN]: "", [ENV_TARGETS_FILE]: "", [ENV_CHILD_TOKEN]: "", YAAM_CHAT_MESSAGE_TARGETS: "",
            [STUDY_URL]: "", [STUDY_TOKEN]: "",
            ...(options.studyDocsEnv?.(String(payload?.conversationId || "")) || {}),
            ...run.messageBridge?.env,
          },
          stdio: ["pipe", "pipe", "pipe"],
          detached: process.platform !== "win32",
          windowsHide: true,
        });
        run.child = child;
        let buffer = "";
        let engineResult = null;
        let spawnError = null;
        let protocolError = null;
        const emit = (stream, text, answer = false) => {
          if (!text) return;
          if (stream === "stdout") stdout += text;
          else stderr += text;
          if (typeof onChunk === "function") {
            try { onChunk({ requestId, stream, text, ...(answer ? { answer: true } : {}) }); } catch { /* renderer may have been destroyed */ }
          }
        };
        const readContext = (value) => {
          if (!value || !Number.isSafeInteger(value.used) || value.used < 0
              || !Number.isSafeInteger(value.total) || value.total < 0) return null;
          return { used: value.used, total: value.total,
            ...(typeof value.usedKnown === "boolean" ? { usedKnown: value.usedKnown } : {}),
            ...(value.contextInvalidated === true ? { contextInvalidated: true } : {}),
            ...(typeof value.totalEstimated === "boolean" ? { totalEstimated: value.totalEstimated } : {}),
            ...(Array.isArray(value.compactions) ? { compactions: value.compactions.filter(item => item &&
              typeof item.id === "string" && ["started", "completed", "unchanged", "failed", "cancelled"].includes(item.status)).map(item => ({
                id: item.id.slice(0, 200), status: item.status,
                ...(["auto", "manual"].includes(item.trigger) ? { trigger: item.trigger } : {}),
                ...(providerCatalog.has(item.provider) ? { provider: item.provider } : {}),
                ...(Number.isSafeInteger(item.beforeTokens) && item.beforeTokens >= 0 ? { beforeTokens: item.beforeTokens } : {}),
                ...(Number.isSafeInteger(item.afterTokens) && item.afterTokens >= 0 ? { afterTokens: item.afterTokens } : {}),
              })) } : {}),
          };
        };
        const readLine = (line) => {
          if (!line.trim()) return;
          try {
            const event = JSON.parse(line);
            if (replyManageChat(child, event, payload?.cwd)) return;
            if (event.type === "chunk" && typeof event.text === "string") emit("stdout", event.text, event.answer === true);
            else if (event.type === "message_edit" && !run.cancelled && !compact && typeof event.content === "string"
                     && Array.isArray(event.messageVersions)) {
              stdout = event.content;
              onChunk?.({ ...event, requestId, stream: "message_edit" });
            }
            else if (event.type === "context") {
              const next = readContext(event.context);
              if (next) {
                context = next;
                if (typeof onChunk === "function") {
                  try { onChunk({ requestId, stream: "context", context: next }); } catch { /* renderer may have been destroyed */ }
                }
              }
            }
            else if (event.type === "interaction" && !run.cancelled) {
              if (compact) {
                run.compactionToolAttempt = true;
                run.notifyCancelled();
                beginTermination(run);
                return;
              }
              const interaction = event.interactionVersion === 1 ? event.interaction : readInteraction(event.interaction);
              if (!interaction) {
                // Fail closed for a provider request that cannot be displayed.
                if (typeof event.interaction?.id === "string") {
                  child.stdin.write(JSON.stringify({ type: "interaction_response", interactionId: event.interaction.id, decision: "deny", answers: {} }) + "\n");
                }
                emit("stderr", "Invalid permission request from the execution engine.\n");
              } else {
                if (interaction.status === "resolved") run.interactions.delete(interaction.id);
                else if (!run.interactions.has(interaction.id)) run.interactions.set(interaction.id, interaction);
                if (typeof onChunk === "function") {
                  try { onChunk({ requestId, stream: "interaction", interaction }); } catch { /* renderer may have been destroyed */ }
                }
              }
            }
            else if (event.type === "subagent" && event.subagent && typeof event.subagent === "object" && !compact) {
              if (typeof onChunk === "function") {
                try { onChunk({ requestId, stream: "subagent", subagent: event.subagent }); } catch { /* renderer may have been destroyed */ }
              }
            }
            else if (event.type === "subagent_resolution" && event.resolution && typeof event.resolution === "object" && !compact) {
              const resolution = normalizeSubagentResolution(event.resolution);
              if (resolution && typeof onChunk === "function") {
                try { onChunk({ requestId, stream: "subagent_resolution", resolution: { id: event.resolution.id, ...resolution } }); } catch { /* renderer may have been destroyed */ }
              }
            }
            else if (event.type === "tasks" && Array.isArray(event.tasks) && !compact) {
              if (typeof onChunk === "function") {
                try { onChunk({ requestId, ...require('./subagent-task-state').taskEvent(event) }); } catch { /* renderer may have been destroyed */ }
              }
            }
            else if (event.type === "result" && event.result && typeof event.result === "object") engineResult = event.result;
          } catch (error) {
            protocolError = error;
          }
        };
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        const onData = (chunk) => {
          buffer += chunk;
          const lines = buffer.split("\n");
          buffer = lines.pop() || "";
          for (const line of lines) readLine(line);
        };
        const onErrorData = (text) => emit("stderr", text);
        child.stdout.on("data", onData);
        child.stderr.on("data", onErrorData);
        run.disposeOutput = () => {
          child.stdout.off("data", onData);
          child.stderr.off("data", onErrorData);
          // If permission denial leaves a process alive, discard late output
          // instead of retaining it or sending it into a finished chat turn.
          child.stdout.resume();
          child.stderr.resume();
        };
        child.on("error", (error) => { spawnError = error; });
        // A CLI that fails before reading stdin can close the pipe early.
        child.stdin.on("error", (error) => { if (error.code !== "EPIPE") spawnError = error; });
        const closed = new Promise((resolve) => child.once("close", (code, signal) => resolve({ code, signal })));
        child.stdin.write(JSON.stringify({ ...payload,
          // Native compaction is a CLI operation on an existing session. Never
          // wrap a reconstructed conversation or arbitrary user prompt in it.
          ...(nativeCompact ? { prompt: "/compact", input: "/compact", sourceText: "/compact", kb: [], chatMentionTargets: [] } : {}),
          chatTargets: run.messageBridge?.targets || [], requestId, provider, permissionMode, cwd: payload?.cwd || ENGINE_CWD }) + "\n");
        const exit = await Promise.race([closed, run.cancelSignal.then(async () => {
          beginTermination(run);
          try { await run.termination; } catch { /* reported as stopError below */ }
          // A failed signal must not make Stop wait forever for a close event.
          return { code: child.exitCode, signal: child.signalCode };
        })]);
        if (buffer.trim()) readLine(buffer);
        result = { ...exit, ...(engineResult || {}), stdout: engineResult?.stdout ?? stdout, stderr: [stderr, engineResult?.stderr].filter(Boolean).join("") };
        context = readContext(engineResult?.context) || context;
        if (context) result.context = context;
        if (spawnError) Object.assign(result, { ok: false, spawnError: true, errorKey: "Could not start the execution engine.", detail: spawnError.message });
        else if (!engineResult && !run.cancelled) Object.assign(result, { ok: false, errorKey: "Could not start the execution engine.", detail: protocolError?.message || stderr || "Execution engine exited without a result." });
        return result;
      } catch (error) {
        beginTermination(run);
        return { ok: false, spawnError: !run.child, errorKey: "Could not start the execution engine.", detail: error.message, stdout, stderr, ...(context ? { context } : {}) };
      } finally {
        clearTimeout(run.deadline);
        await run.messageBridge?.close();
        run.interactions.clear();
        if (run.termination) {
          try { await run.termination; } catch (error) { run.stopError = error.message; }
        }
        run.disposeOutput?.();
        if (!run.stopError) cleanRunDirectory(run);
      }
    }

    execute().then((result) => {
      if (currentRun === run) currentRun = null;
      run.finished = true;
      if (run.stopError && run.child) blockedRun = run;
      run.finalResult = { stdout: "", stderr: "", ...result, requestId, ...(run.stopError ? { stopError: run.stopError } : {}), ...(run.cancelled ? { ok: false, cancelled: true } : {}),
        ...(run.timedOut ? { ok: false, cancelled: false, timedOut: true, errorKey: "Context compaction timed out." } : {}),
        ...(run.compactionToolAttempt ? { ok: false, cancelled: false, errorKey: "Context compaction cannot use tools." } : {}) };
      resolveDone(run.finalResult);
    }).catch((error) => {
      if (currentRun === run) currentRun = null;
      resolveDone({ requestId, ok: false, cancelled: run.cancelled, errorKey: "Could not start the execution engine.", detail: error.message });
    });
    return run.done;
  }

  return { runChat, stopChat, respondChatInteraction,
    hasInteraction: (payload) => currentRun?.requestId === payload?.requestId && currentRun.interactions.has(payload?.interactionId),
    hasActiveRun: () => Boolean(currentRun || blockedRun) };
}

function createChatRunner(deps = {}) {
  const single = createSingleChatRunner(deps);
  const live = createLiveChatRunner({ ...deps, useShared: !deps.resolvePython && !deps.spawn, resolvePython: deps.resolvePython || resolvePython,
    spawn: deps.spawn || spawn, terminateTree: deps.terminateTree || terminateTree });
  return {
    async runChat(payload, onChunk, options) {
      if (payload?.mode === "provider_compact" && ["claude", "openai", "antigravity"].includes(payload.provider)) {
        const result = await live.compactCurrent(payload);
        if (!result.inactive) return { requestId: payload.requestId, stdout: "", stderr: "", ...result };
        if (payload.provider === "antigravity") return { requestId: payload.requestId, ok: false,
          errorKey: "No native provider session is available for this chat." };
      }
      const target = payload?.liveSession && !payload.mode ? live : single;
      const other = target === live ? single : live;
      // A text-only YAAM summary uses an independent process. Its later host
      // checkpoint updates the target context without killing native children.
      if (payload?.mode === "compact") return single.runChat(payload, onChunk, options);
      // Switching to a one-shot compaction must not tear down delegated work
      // merely because its parent response has already been delivered.
      if (other.hasBackgroundWork?.()) return { ok: false, requestId: payload.requestId,
        stdout: "", stderr: "", followupRejected: true, errorKey: "Execution failed.",
        detail: "Wait for background subagents to finish before compacting this conversation." };
      if (other.hasActiveRun()) {
        const stopped = await other.stopChat();
        if (!stopped.ok) return { ok: false, requestId: payload.requestId, stdout: "", stderr: "",
          errorKey: "Could not start the execution engine.", detail: stopped.detail, stopError: stopped.detail };
      }
      return target.runChat(payload, onChunk, options);
    },
    followupChat: (payload, options) => live.followupChat(payload, options),
    controlSubagent: payload => live.controlSubagent(payload),
    replaceContext: payload => live.replaceContext(payload),
    holdChatSession: (conversationId, held) => live.holdChatSession(conversationId, held),
    clearChatTasks: (conversationId, taskIds) => live.clearChatTasks(conversationId, taskIds),
    async stopChat(requestId) {
      const results = await Promise.all([single.stopChat(requestId), live.stopChat(requestId)]);
      const failure = results.find(item => !item.ok);
      return failure || results.find(item => item.stopped) || results[0];
    },
    respondChatInteraction: payload => live.hasInteraction(payload)
      ? live.respondChatInteraction(payload) : single.respondChatInteraction(payload),
    hasInteraction: payload => live.hasInteraction(payload) || single.hasInteraction(payload),
    hasActiveRun: () => live.hasActiveRun() || single.hasActiveRun(),
    hasContextMutation: () => live.hasContextMutation(),
  };
}

// Each conversation owns its process and its replacement/cleanup barrier. A
// provider may be used by several chats at once; it is not an execution scope.
function createChatRunPool(deps = {}) {
  const createRunner = deps.createRunner || ((onInactive) => createChatRunner({ ...deps, onInactive }));
  const entries = new Map();
  const stopping = new Set();
  // Conversations whose message queue is paused, by owner key: a pause set
  // before the conversation has a runner reaches the runner created for it.
  const holds = new Set();
  const offline = deps.offlineCheckpoints || require("./native-child-offline").createOfflineCheckpoints();
  const contextBarriers = new Set();
  const cancelledContexts = new Set();
  const contextRuns = new Map();
  const offlineTransactions = new Map();
  const contextKey = (root, id) => JSON.stringify([path.resolve(root || ENGINE_CWD), String(id || "")]);
  const pendingContextError = (root, id) => {
    if (contextBarriers.has(contextKey(root, id))) return "A child context checkpoint must finish before further messages or controls.";
    try {
      if (offline.pending(root, id).length) return "Resume the parent to apply its saved child checkpoint before further messages or controls.";
    } catch (error) { return error.message || String(error); }
    return "";
  };
  const ownerOf = key => { const [senderId, projectRoot, conversationId] = JSON.parse(key); return { senderId, projectRoot, conversationId }; };
  const matches = (entry, scope) => !scope ||
    ((scope.senderId == null || entry.senderId === scope.senderId) &&
      (scope.projectRoot == null || entry.projectRoot === path.resolve(scope.projectRoot)) &&
      (scope.conversationId == null || entry.conversationId === String(scope.conversationId)));
  const release = (key, entry) => {
    if (!entry.pending && !entry.runner.hasActiveRun() && entries.get(key) === entry) entries.delete(key);
  };

  function runDirect(payload, onChunk, scope = {}) {
    const owner = { senderId: scope.senderId ?? null,
      projectRoot: path.resolve(scope.projectRoot || payload?.cwd || ENGINE_CWD),
      conversationId: String(payload?.conversationId || "") };
    const requestId = String(payload?.requestId || randomUUID());
    // Project/window cleanup also covers requests received while its processes
    // are still being stopped, so navigation or quit cannot leave a new orphan.
    if ([...stopping].some((item) => matches(owner, item.scope))) {
      return Promise.resolve({ ok: false, cancelled: true, requestId, stdout: "", stderr: "" });
    }
    const key = JSON.stringify([owner.senderId, owner.projectRoot, owner.conversationId]);
    let entry = entries.get(key);
    if (!entry) {
      entry = { ...owner, runner: createRunner(() => release(key, entry)), pending: 0, modes: new Map() };
      entries.set(key, entry);
      if (holds.has(key)) entry.runner.holdChatSession?.(owner.conversationId, true);
    }
    entry.pending += 1;
    entry.modes.set(requestId, payload?.mode || "chat");
    return entry.runner.runChat({ ...payload, requestId }, onChunk, { sendMessage: scope.sendMessage, studyDocsEnv: scope.studyDocsEnv,
      commitRecoveredCheckpoint: scope.commitRecoveredCheckpoint }).finally(() => {
      entry.pending -= 1;
      entry.modes.delete(requestId);
      release(key, entry);
    });
  }

  function runChat(payload, onChunk, scope = {}) {
    const root = path.resolve(scope.projectRoot || payload?.cwd || ENGINE_CWD);
    const key = contextKey(root, payload?.conversationId);
    const reject = error => ({ ok: false, requestId: payload?.requestId, followupRejected: true,
      errorKey: "Could not start the execution engine.", detail: error.message || String(error) });
    if (contextBarriers.has(key)) return Promise.resolve(reject("A child context checkpoint is still being committed."));
    if (payload?.mode === "compact") return runDirect(payload, onChunk, scope);
    let items;
    try { items = offline.pending(root, payload?.conversationId); } catch (error) { return Promise.resolve(reject(error)); }
    if (!items.length) return runDirect(payload, onChunk, scope);
    contextBarriers.add(key);
    cancelledContexts.delete(key);
    return (async () => {
      let maintenance;
      try {
        maintenance = offline.maintenancePayload(payload, root, items);
        contextRuns.set(key, { requestId: payload.requestId, senderId: scope.senderId ?? null });
        const started = await runDirect(maintenance, null, scope);
        if (!started.ok) return started;
        if (cancelledContexts.has(key)) return reject("Checkpoint maintenance was stopped.");
        for (const item of items) {
          const entry = [...entries.values()].find(value => matches(value, { ...scope,
            projectRoot: root, conversationId: payload.conversationId }));
          const prepared = await entry?.runner.replaceContext?.({ conversationId: payload.conversationId,
            agentId: item.agentId, reason: "compaction", context: item.context, offlineToken: item.token, holdUntilCommit: true });
          if (!prepared?.ok || !prepared.contextReplaced || !prepared.contextToken) {
            return reject(prepared?.detail || prepared?.errorKey || "The provider did not acknowledge the saved child checkpoint.");
          }
          if (cancelledContexts.has(key)) return reject("Checkpoint maintenance was stopped.");
          const released = await entry.runner.replaceContext({ conversationId: payload.conversationId,
            operation: "release", contextToken: prepared.contextToken });
          if (!released?.ok || !released.released) return reject(released?.detail || "The native checkpoint remains paused.");
        }
        if (offline.pending(root, payload.conversationId).length) return reject("The saved child checkpoint remains pending.");
        if (cancelledContexts.has(key)) return reject("Checkpoint maintenance was stopped.");
        return await runDirect({ ...payload, liveSession: true }, onChunk, scope);
      } catch (error) { return reject(error); }
      finally {
        contextBarriers.delete(key);
        cancelledContexts.delete(key);
        contextRuns.delete(key);
        // The maintenance hold is temporary; preserve a user pause if present.
        if (maintenance) {
          const ownerKey = JSON.stringify([scope.senderId ?? null, root, payload.conversationId]);
          const entry = entries.get(ownerKey);
          entry?.runner.holdChatSession?.(payload.conversationId, holds.has(ownerKey));
        }
      }
    })();
  }

  function followupChat(payload, scope = {}) {
    const owner = { senderId: scope.senderId ?? null, projectRoot: path.resolve(scope.projectRoot || payload?.cwd || ENGINE_CWD),
      conversationId: String(payload?.conversationId || "") };
    const key = JSON.stringify([owner.senderId, owner.projectRoot, owner.conversationId]);
    const blocked = pendingContextError(owner.projectRoot, owner.conversationId);
    if (blocked) return Promise.resolve({ ok: false, followupRejected: true, detail: blocked });
    const entry = entries.get(key);
    if (!entry || [...stopping].some(item => matches(owner, item.scope))) {
      return Promise.resolve({ ok: false, followupRejected: true, turnEnded: true, requestId: payload?.requestId,
        errorKey: "This request is no longer pending." });
    }
    return entry.runner.followupChat(payload, { sendMessage: scope.sendMessage });
  }

  async function stopChat(requestId, scope) {
    for (const key of contextBarriers) {
      const [root, id] = JSON.parse(key);
      const context = contextRuns.get(key);
      if (context && (!scope?.projectRoot || root === path.resolve(scope.projectRoot)) &&
          (!scope?.conversationId || id === scope.conversationId) &&
          (scope?.senderId == null || context.senderId === scope.senderId) &&
          (requestId == null || context?.requestId === requestId)) cancelledContexts.add(key);
    }
    const barrier = requestId == null ? { scope } : null;
    if (barrier) stopping.add(barrier);
    // A window that navigates away, or the whole application, loses its
    // pauses; stopping one conversation keeps the renderer's choice for the
    // session that replaces it.
    if (barrier && scope?.conversationId == null) {
      for (const key of holds) if (matches(ownerOf(key), scope)) holds.delete(key);
    }
    try {
      const results = await Promise.all([...entries].filter(([, entry]) => matches(entry, scope)).map(async ([key, entry]) => {
        const context = contextRuns.get(contextKey(entry.projectRoot, entry.conversationId));
        // The renderer still knows the deferred user request, while the live
        // runner currently owns a host maintenance request with another ID.
        const result = await entry.runner.stopChat(context &&
          (requestId == null || context.requestId === requestId) ? undefined : requestId);
        release(key, entry);
        return result;
      }));
      const failures = results.filter((result) => !result.ok);
      return { ok: failures.length === 0, requestId: requestId ?? null,
        stopped: results.some((result) => result.stopped),
        ...(failures.length ? { detail: [...new Set(failures.map((result) => result.detail).filter(Boolean))].join("\n") } : {}) };
    } finally {
      if (barrier) stopping.delete(barrier);
    }
  }

  function respondChatInteraction(payload, scope) {
    const entry = [...entries.values()].find((item) => matches(item, scope) && item.runner.hasInteraction?.(payload));
    return entry ? entry.runner.respondChatInteraction(payload)
      : Promise.resolve({ ok: false, errorKey: "This request is no longer pending." });
  }

  function holdChatSession(conversationId, held, scope = {}) {
    const owner = { senderId: scope.senderId ?? null, projectRoot: path.resolve(scope.projectRoot || ENGINE_CWD),
      conversationId: String(conversationId || "") };
    if (!owner.conversationId) return { ok: false, held: false };
    held = held === true;
    const key = JSON.stringify([owner.senderId, owner.projectRoot, owner.conversationId]);
    if (held) holds.add(key); else holds.delete(key);
    const result = entries.get(key)?.runner.holdChatSession?.(owner.conversationId, held);
    return { ok: true, held, applied: result?.applied === true };
  }

  function clearChatTasks(conversationId, taskIds, scope = {}) {
    const owner = { senderId: scope.senderId ?? null, projectRoot: path.resolve(scope.projectRoot || ENGINE_CWD),
      conversationId: String(conversationId || "") };
    if (!owner.conversationId) return { ok: false, applied: false };
    const key = JSON.stringify([owner.senderId, owner.projectRoot, owner.conversationId]);
    const result = entries.get(key)?.runner.clearChatTasks?.(owner.conversationId, taskIds);
    return { ok: true, applied: result?.applied === true };
  }

  function controlSubagent(payload, scope) {
    const root = path.resolve(scope?.projectRoot || payload?.cwd || ENGINE_CWD);
    const blocked = pendingContextError(root, payload.conversationId);
    if (blocked) return Promise.resolve({ ok: false, detail: blocked });
    const entry = [...entries.values()].find(item => matches(item, { ...scope, conversationId: payload.conversationId }));
    return entry?.runner.controlSubagent?.(payload) || Promise.resolve({ ok: false,
      errorKey: "The parent session is not active. Send a message to the parent to resume its subagents." });
  }
  async function replaceContext(payload, scope) {
    const root = path.resolve(scope?.projectRoot || ENGINE_CWD);
    const key = contextKey(root, payload.conversationId);
    const transaction = offlineTransactions.get(payload.contextToken);
    if (transaction) {
      if (transaction.key !== key || !["release", "abort"].includes(payload.operation)) return { ok: false, detail: "Unknown offline checkpoint transaction." };
      try { return await offline.finish(root, { ...transaction.payload, contextToken: payload.contextToken }, payload.operation === "release"); }
      finally { offlineTransactions.delete(payload.contextToken); contextBarriers.delete(key); }
    }
    if (contextBarriers.has(key)) return { ok: false, detail: "Another child context checkpoint is still pending." };
    const entry = [...entries.values()].find(item => matches(item, { ...scope, conversationId: payload.conversationId }));
    if (entry?.runner.hasActiveRun()) return entry.runner.replaceContext(payload);
    if (!payload.agentId) return { ok: true, inactive: true };
    if (payload.operation || !payload.checkpointChat) return { ok: false, detail: "The host checkpoint proposal is unavailable." };
    contextBarriers.add(key);
    try {
      const result = await offline.prepare(root, payload);
      if (result.ok && result.contextToken) offlineTransactions.set(result.contextToken, { key, payload });
      else contextBarriers.delete(key);
      return result;
    } catch (error) { contextBarriers.delete(key); return { ok: false, detail: error.message }; }
  }
  async function withArchiveDeletion(scope, operation, relatedIds = []) {
    const scopes = [scope, ...relatedIds.map(conversationId => ({...scope, conversationId}))];
    const keys = scopes.map(item => contextKey(item.projectRoot, item.conversationId));
    if (keys.some(key => contextBarriers.has(key)) ||
        [...entries.values()].some(entry => scopes.some(item => matches(entry, item)) && entry.runner.hasContextMutation?.())) {
      throw new Error("A native context transaction is pending; finish or recover it before deleting the archive.");
    }
    for (const key of keys) contextBarriers.add(key);
    try { return await operation(); }
    finally { for (const key of keys) contextBarriers.delete(key); }
  }
  return { runChat, followupChat, stopChat, respondChatInteraction, holdChatSession, clearChatTasks, controlSubagent,
    replaceContext, withArchiveDeletion,
    continuationSessions: projectRoot => [...entries.values()].filter(entry =>
      matches(entry, { projectRoot }) && entry.conversationId.startsWith("subchat-")).map(entry => entry.conversationId),
    hasConversationSession: scope => [...entries.values()].some(entry => matches(entry, scope) &&
      (entry.pending > 0 || entry.runner.hasActiveRun())),
    hasConversationRun: (scope, mode) => [...entries.values()].some(entry => matches(entry, scope) && entry.pending > 0 &&
      (!mode || [...entry.modes.values()].includes(mode))) };
}

const runner = createChatRunPool();
module.exports = { ...runner, createChatRunner, createChatRunPool, terminateTree };
