const providerCatalog = require("../shared/provider-catalog");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const permissions = require("../shared/chat-permissions");
const { cliEnv } = require("../shared/connectors");
const { ENGINE_CWD } = require("./paths");
const { readInteraction, prepareInteractionResponse } = require("./chat-interactions");
const { createChatMessageBridge, authorizedTargets, ENV_URL, ENV_TOKEN, ENV_TARGETS_FILE, ENV_CHILD_TOKEN } = require("./chat-message-bridge");
const { ENV_URL: STUDY_URL, ENV_TOKEN: STUDY_TOKEN } = require("./study-docs-bridge");
const { replyManageChat } = require("./chat-manage-dispatch");
const { normalizeSubagentResolution } = require("../renderer/js/chat-context");

const failed = (requestId, detail, extra = {}) => ({ ok: false, requestId, stdout: "", stderr: "",
  errorKey: "Could not start the execution engine.", detail, ...extra });
const configKey = payload => JSON.stringify([payload.provider, payload.model || "", payload.effort || "",
  payload.typingHints === true,
  payload.permissionMode || "ask", path.resolve(payload.cwd || ENGINE_CWD), payload.conversationId || "",
  payload.historyVersion || 0, payload.messageDeletionVersion || "",
  // MCP selections cannot be replaced inside an already initialized CLI.
  (payload.typingHints ? [] : Array.isArray(payload.kb) ? payload.kb : []).filter(item => item?.kind === "mcp" ||
    (!item?.kind && item?.server) || (item?.kind === "folder" && (item.path || item.name) === "MCP"))]);
const normalizePayload = payload => ({ ...payload, provider: String(payload?.provider || "").trim(),
  permissionMode: payload?.permissionMode ?? "ask", cwd: payload?.cwd || ENGINE_CWD });
const selectionKey = payload => JSON.stringify([payload.provider, payload.model || "", payload.effort || "", payload.permissionMode || "ask"]);
const isSlashRequest = payload => !payload?.typingHints && !payload?.mode &&
  /^\/[A-Za-z][A-Za-z0-9_:-]*(?:\s|$)/.test(String(payload?.sourceText ?? (payload?.input?.trim?.() || payload?.prompt || "")).trim());

function createLiveChatRunner({ resolvePython, spawn, terminateTree, useShared = false, idleTimeoutMs = 300000,
  contextTimeoutMs = 180000, controlTimeoutMs = 30000, onInactive } = {}) {
  let session = null;
  let pendingFresh = null;
  // A queue hold can arrive before its conversation starts.
  const holds = new Set();
  const emit = (turn, event) => {
    try { turn?.onChunk?.({ requestId: turn.requestId, ...event }); } catch { /* closed renderer */ }
  };
  const makeTurn = (payload, onChunk, options = {}) => {
    const turn = { payload, requestId: String(payload.requestId || randomUUID()), onChunk, options,
      stdout: "", stderr: "", context: null, settled: false };
    turn.done = new Promise(resolve => { turn.resolve = resolve; });
    return turn;
  };
  const settle = (turn, result) => {
    if (!turn || turn.settled) return;
    turn.settled = true;
    turn.resolve({ stdout: turn.stdout, stderr: turn.stderr, ...(turn.context ? { context: turn.context } : {}),
      ...result, requestId: turn.requestId });
  };
  const bridgeTurn = (state, turn) => state.bridge?.updateTurn({ targets: turn.payload.chatTargets,
    sendMessage: turn.options.sendMessage,
    onMessage: transfer => emit(state.active || turn, { stream: "chat-message", transfer }),
  });

  function pruneRecentTurns(state) {
    // Delegated work may outlive several parent responses. Its original callback
    // must remain reachable until the native session has no background work.
    if (state.background || state.closing) return;
    while (state.recentTurns.size > 4) state.recentTurns.delete(state.recentTurns.keys().next().value);
  }
  function armIdleWatchdog(state) {
    clearTimeout(state.idleTimer);
    if (state.stopping) return;
    if (!state.nativeClosed && (state.contextMutation || state.pendingContextControls > 0)) return;
    if (state.closing) {
      // "closing" is an intention, not EOF. A still-running native child or
      // background reply must not be killed by the shutdown watchdog either.
      if (state.background || (!state.nativeClosed && hasRunningChildren(state))) return;
      state.idleTimer = setTimeout(async () => {
        if (session !== state) return;
        // The stop targets the expired process. Keep a successor waiting for cleanup.
        const stopped = await stopChat(undefined, pendingFresh);
        if (!stopped.ok) state.onExit?.();
      }, idleTimeoutMs + 2000);
      state.idleTimer.unref?.();
      return;
    }
    if (state.active || state.background || state.typingHints || state.held) return;
    state.idleTimer = setTimeout(() => {
      if (session === state && !state.active && !state.background) void stopChat();
    }, idleTimeoutMs + 2000);
    state.idleTimer.unref?.();
  }
  function emitSession(state, status) {
    const turns = new Map([...state.recentTurns, ...state.turns]);
    if (state.lastTurn) turns.set(state.lastTurn.requestId, state.lastTurn);
    for (const turn of turns.values()) emit(turn, { stream: "session", status });
  }
  function hasRunningChildren(state) {
    return [...new Set(state.childRoutes.values())].some(route => route.status !== "completed" || route.nativeStatus === "running");
  }
  function refreshChildBackground(state) {
    const background = !state.nativeClosed && Boolean(state.nativeBackground || hasRunningChildren(state));
    if (state.background === background) return;
    state.background = background;
    if (background) state.hadBackground = true;
    else state.backgroundDone?.();
    emitSession(state, background ? "background" : "idle");
    armIdleWatchdog(state);
    pruneRecentTurns(state);
  }
  function failUnfinishedChildren(state) {
    for (const route of new Set(state.childRoutes.values())) if (route.nativeStatus === "running" || route.status === "running") {
      const turn = state.turns.get(route.requestId) || state.recentTurns.get(route.requestId);
      const nativeStatus = state.stopping ? "waiting" : "failed";
      const status = route.resolved ? "completed" : nativeStatus;
      emit(turn, { stream: "subagent", subagent: { id: route.id, title: route.title,
        aliases: [...route.ids].filter(id => id !== route.id), status, nativeStatus,
        failureReason: state.stopping ? "Execution stopped before the subagent reported completion."
          : "The provider session exited before the subagent reported completion." } });
      if (status !== route.status) emit(turn, { stream: "subagent_notification",
        events: [{ id: route.id, title: route.title, status }] });
      route.status = status;
      route.nativeStatus = nativeStatus;
    }
  }
  function subagentRoute(state, record, requestId) {
    const ids = [record?.id, ...(Array.isArray(record?.aliases) ? record.aliases : [])]
      .filter(id => typeof id === "string" && id);
    if (!ids.length) return requestId;
    const stable = ids.filter(id => !id.startsWith("/"));
    let route = stable.map(id => state.childRoutes.get(id)).find(Boolean);
    if (!route) route = ids.map(id => state.childRoutes.get(id)).find(item => item &&
      (!stable.length || ![...item.ids].some(id => !id.startsWith("/"))));
    if (!route) route = { requestId, ids: new Set(), status: "running" };
    for (const id of ids) { route.ids.add(id); state.childRoutes.set(id, route); }
    // An administrative resolution may display "completed" before native
    // execution stops. Prefer the native status, retaining legacy evidence.
    const nativeStatus = record.nativeStatus || record.resolution?.previousStatus || record.status;
    if (nativeStatus) route.nativeStatus = nativeStatus;
    const resolution = normalizeSubagentResolution(record.resolution);
    if (resolution) route.resolved = true;
    else if (record.resolution === null || record.resolution || record.status === "running") route.resolved = false;
    const status = record.resolution && !resolution ? nativeStatus : record.status;
    route.status = route.resolved ? "completed"
      : ["completed", "complete", "cancelled", "interrupted", "closed"].includes(status) ? "waiting" : status || "running";
    route.id = record.id || route.id;
    route.title = record.title || route.title;
    return route.requestId;
  }

  async function cleanup(state) {
    if (state.cleaned) return;
    state.cleaned = true;
    clearTimeout(state.idleTimer);
    // A crashed/stopped process cannot later complete its children. Keep the
    // recorded partial output, but release renderer retention explicitly.
    failUnfinishedChildren(state);
    state.backgroundDone?.();
    await state.bridge?.close();
    if (state.tempDir) fs.rmSync(state.tempDir, { recursive: true, force: true });
    if (session === state) session = null;
    state.exited = true;
    state.onExit?.();
    emitSession(state, "closed");
    onInactive?.();
  }
  function settlePending(state, reason, extra = {}) {
    for (const pending of state.subagentControls?.values() || []) pending({ ok: false, detail: reason, ...extra });
    state.subagentControls?.clear();
    for (const turn of state.turns.values()) {
      const ack = state.acks.get(turn.requestId);
      settle(turn, failed(turn.requestId, reason, { ...extra,
        ...(ack?.attempted && !ack.retryFresh ? { deliveryUncertain: true } : {}) }));
    }
    state.turns.clear();
    for (const ack of state.acks.values()) ack.resolve(failed(ack.turn.requestId, reason, { followupRejected: true, ...extra,
      ...(ack.attempted && !ack.retryFresh ? { deliveryUncertain: true } : {}) }));
    state.acks.clear();
    state.interactions.clear();
  }
  async function stopChat(requestId, preservePending = null) {
    if (pendingFresh && pendingFresh !== preservePending && (requestId == null || requestId === pendingFresh.requestId)) {
      pendingFresh.cancelled = true;
      settle(pendingFresh, failed(pendingFresh.requestId, "Execution stopped.", { cancelled: true }));
      pendingFresh.wakeFresh?.();
      // Cancelling just the queued command must not stop delegated work owned
      // by the preceding request. Wake its wait even when that work is ongoing.
      if (requestId != null && session && requestId !== session.lastRequestId && !session.turns.has(requestId)) {
        return { ok: true, stopped: true, requestId };
      }
      if (!session) {
        const stoppedId = pendingFresh.requestId;
        pendingFresh = null;
        onInactive?.();
        return { ok: true, stopped: true, requestId: requestId ?? stoppedId };
      }
    }
    const state = session;
    if (!state || (requestId != null && requestId !== state.sessionControlRequestId && requestId !== state.lastRequestId && !state.turns.has(requestId))) {
      return { ok: true, stopped: false, requestId: requestId ?? null };
    }
    state.stopping = true;
    clearTimeout(state.idleTimer);
    state.cancelStart();
    const bridgeClosed = state.bridge?.close();
    if (!state.stoppingPromise) state.stoppingPromise = (async () => {
      try {
        await state.starting;
        if (state.child) await terminateTree(state.child);
        await bridgeClosed;
        settlePending(state, "Execution stopped.", { cancelled: true });
        await cleanup(state);
        return { ok: true, stopped: true, requestId: requestId ?? state.lastRequestId };
      } catch (error) {
        state.stopError = error.message;
        settlePending(state, error.message, { cancelled: true, stopError: error.message });
        state.stoppingPromise = null;
        return { ok: false, stopped: true, requestId: requestId ?? state.lastRequestId, detail: error.message };
      }
    })();
    return state.stoppingPromise;
  }

  function finishTurn(state, turn, result) {
    if (!turn) return;
    // Dispatcher commands finish their engine after this result. Mark that
    // before resolving it so an immediately queued normal message cannot be
    // written as a follow-up while the separate closed event is in transit.
    if (result.sessionClosed === true) state.closing = true;
    settle(turn, { ...result, ...(state.stopping ? { ok: false, cancelled: true } : {}) });
    state.turns.delete(turn.requestId);
    state.recentTurns.set(turn.requestId, { requestId: turn.requestId, onChunk: turn.onChunk });
    pruneRecentTurns(state);
    for (const [id, interaction] of state.interactions) if (interaction.requestId === turn.requestId) state.interactions.delete(id);
    if (state.active === turn) state.active = null;
    armIdleWatchdog(state);
  }
  function readEvent(state, event) {
    if (event.type === "context_recovery_prepared") {
      if (state.recoveryPending) return;
      state.recoveryPending = true;
      state.contextMutation = true;
      const turn = state.active;
      const proposal = event.result;
      void (async () => {
        try {
          if (!turn || typeof turn.options.commitRecoveredCheckpoint !== "function")
            throw new Error("The host cannot commit the interrupted parent checkpoint; recovery remains paused.");
          const committed = await turn.options.commitRecoveredCheckpoint(proposal);
          if (!committed?.ok) throw new Error(committed?.detail || "The recovered parent checkpoint could not be saved.");
          if (session !== state || state.stopping) return;
          emit(turn, { stream: "context-recovered", checkpoint: committed.checkpoint });
          const released = await controlSubagent({ operation: "release", contextToken: proposal.contextToken }, true);
          if (!released?.ok || !released.released) throw new Error(released?.detail || "The saved parent checkpoint remains paused.");
        } catch (error) {
          if (session === state && !state.stopping) {
            await controlSubagent({ operation: "abort", contextToken: proposal?.contextToken }, true);
            finishTurn(state, turn, failed(turn?.requestId, error.message, { recoveryRequired: true, contextChanged: true }));
          }
        }
      })();
      return;
    }
    if (event.type === "context_mutation") {
      state.contextMutation = event.active === true;
      armIdleWatchdog(state);
      return;
    }
    if (["subagent_message", "subagent_notification"].includes(event.type)) {
      const turn = state.turns.get(event.requestId) || state.recentTurns.get(event.requestId) || state.active;
      if (turn) emit(turn, event.type === "subagent_message" ? { stream: event.type, message: event }
        : { stream: event.type, events: event.events });
      if (event.type === "subagent_notification") state.hadBackground = true;
      return;
    }
    if (["subagent_control_result", "context_control_result"].includes(event.type)) {
      const pending = state.subagentControls?.get(event.controlId);
      if (pending) {
        state.subagentControls.delete(event.controlId);
        const result = event.result || { ok: false };
        pending(result.error && !result.detail ? { ...result, detail: result.error } : result);
      }
      return;
    }
    if (event.type === "session") {
      if (["closing", "closed"].includes(event.status)) state.closing = true;
      if (event.status === "closed") state.nativeClosed = true;
      if (event.status === "background") state.nativeBackground = true;
      else if (["idle", "closed"].includes(event.status)) state.nativeBackground = false;
      state.background = !state.nativeClosed && Boolean(state.nativeBackground || hasRunningChildren(state));
      if (state.background) state.hadBackground = true;
      if (!state.background) state.backgroundDone?.();
      if (!state.background && ["idle", "closing", "closed"].includes(event.status)) {
        for (const [id, interaction] of state.interactions) {
          if (!state.turns.has(interaction.requestId)) state.interactions.delete(id);
        }
      }
      // An active follow-up does not cancel work delegated by an earlier turn.
      if (event.status === "closed") failUnfinishedChildren(state);
      // Native EOF can precede engine exit. Only cleanup releases the settings.
      if (["background", "idle"].includes(event.status)) emitSession(state,
        event.status === "idle" && state.background ? "background" : event.status);
      armIdleWatchdog(state);
      pruneRecentTurns(state);
      const pending = state.active && state.acks.get(state.active.requestId);
      if (event.status === "closing" && event.requestId && pending && !pending.immediate &&
          event.requestId !== pending.turn.requestId && !state.stopping) {
        // The engine still owns the preceding turn when its idle deadline
        // expires. It did not activate/send this pending request to the CLI.
        pending.retryFresh = true;
        state.retryFresh = pending.turn;
      }
      return;
    }
    if (event.type === "followup_ack") {
      const ack = state.acks.get(event.requestId);
      if (!ack) return;
      state.acks.delete(event.requestId);
      if (event.ok && event.accepted !== false) {
        // A linked answer continues the existing sender's request and its
        // deduplication scope, including when that request was itself mail.
        try { if (!ack.turn.payload.linkedChatReply) bridgeTurn(state, ack.turn); } catch (error) {
          // The provider already accepted this input. Never turn a host bridge
          // failure into a rejected follow-up that the UI could submit twice.
          void state.bridge?.close();
          emit(state.active, { stream: "stderr", text: `Could not update chat-message contacts: ${error.message}\n` });
        }
        ack.resolve({ ...event, ok: true, accepted: true });
      } else {
        const result = failed(event.requestId, event.detail || event.error || event.errorKey || "The live session did not accept this follow-up.",
          { ...event, ok: false, followupRejected: true });
        ack.resolve(result);
        if (!ack.immediate) finishTurn(state, ack.turn, result);
      }
      return;
    }
    if (event.type === "subagent" && event.subagent) {
      event = { ...event, requestId: subagentRoute(state, event.subagent, event.requestId || state.active?.requestId) };
    } else if (event.type === "subagent_resolution" && event.resolution) {
      const resolution = normalizeSubagentResolution(event.resolution);
      if (!resolution) return;
      event = { ...event, resolution: { id: event.resolution.id, ...resolution } };
      const route = state.childRoutes.get(event.resolution.id);
      if (route) {
        if (event.resolution.source === "llm") { route.resolved = true; route.status = "completed"; }
        event = { ...event, requestId: route.requestId };
        refreshChildBackground(state);
      }
    }
    const turn = state.turns.get(event.requestId) || (!event.requestId ? state.active : null) ||
      (event.type === "interaction" && state.background ? state.recentTurns.get(event.requestId) : null);
    if (!turn && event.type === "subagent_resolution" && event.resolution && state.recentTurns.has(event.requestId)) {
      emit(state.recentTurns.get(event.requestId), { stream: "subagent_resolution", resolution: event.resolution });
      return;
    }
    if (!turn && event.type === "tasks" && Array.isArray(event.tasks) && state.recentTurns.has(event.requestId)) {
      emit(state.recentTurns.get(event.requestId), require('./subagent-task-state').taskEvent(event));
      return;
    }
    if (!turn && event.type === "subagent" && event.subagent && state.recentTurns.has(event.requestId)) {
      emit(state.recentTurns.get(event.requestId), { stream: "subagent", subagent: event.subagent });
      refreshChildBackground(state);
      return;
    }
    // An autonomous reply can still belong to the turn that launched a native
    // background command, even after the user has sent more messages. The
    // retained, explicit request ID is authoritative, just as for child output.
    if (!turn && event.type === "chunk" && typeof event.text === "string" && state.hadBackground && !state.nativeClosed && !state.stopping &&
        state.recentTurns.has(event.requestId)) {
      const recent = state.recentTurns.get(event.requestId);
      recent.lateOutput = true;
      emit(recent, { stream: "stdout", text: event.text, late: true, ...(event.answer === true ? { answer: true } : {}) });
      return;
    }
    if (!turn && event.type === "result" && state.recentTurns.get(event.requestId)?.lateOutput && event.result?.completedAt) {
      const recent = state.recentTurns.get(event.requestId);
      recent.lateOutput = false;
      emit(recent, { stream: "completion", completedAt: event.result.completedAt });
      return;
    }
    if (!turn && event.type === "context" && event.context && state.recentTurns.has(event.requestId) &&
        Number.isSafeInteger(event.context.used) && event.context.used >= 0 && Number.isSafeInteger(event.context.total) && event.context.total >= 0) {
      emit(state.recentTurns.get(event.requestId), { stream: "context", context: event.context });
      return;
    }
    if (!turn || (turn.settled && event.type !== "interaction")) return;
    if (event.type === "typing_hint" && turn.payload.typingHints && typeof event.text === "string") {
      emit(turn, { stream: "typing-hint", text: event.text });
    } else if (event.type === "message_edit" && !turn.settled && typeof event.content === "string"
        && Array.isArray(event.messageVersions)) {
      turn.stdout = event.content;
      state.messageEdited = true;
      emit(turn, { ...event, stream: "message_edit" });
    } else if (event.type === "chunk" && typeof event.text === "string") {
      turn.stdout += event.text;
      emit(turn, { stream: "stdout", text: event.text, ...(event.answer === true ? { answer: true } : {}) });
    } else if (event.type === "context" && event.context && Number.isSafeInteger(event.context.used) && event.context.used >= 0
        && Number.isSafeInteger(event.context.total) && event.context.total >= 0) {
      turn.context = event.context;
      emit(turn, { stream: "context", context: event.context });
    } else if (event.type === "interaction" && !state.stopping) {
      const interaction = event.interactionVersion === 1 ? event.interaction : readInteraction(event.interaction);
      if (!interaction) {
        if (typeof event.interaction?.id === "string") state.child.stdin.write(JSON.stringify({ type: "interaction_response",
          requestId: turn.requestId, interactionId: event.interaction.id, decision: "deny", answers: {} }) + "\n");
      } else {
        if (interaction.status === "resolved") state.interactions.delete(interaction.id);
        else state.interactions.set(interaction.id, { ...interaction, requestId: turn.requestId });
        emit(turn, { stream: "interaction", interaction });
      }
    } else if (event.type === "subagent" && event.subagent) {
      emit(turn, { stream: "subagent", subagent: event.subagent });
      refreshChildBackground(state);
    }
    else if (event.type === "subagent_resolution" && event.resolution) emit(turn, { stream: "subagent_resolution", resolution: event.resolution });
    else if (event.type === "tasks" && Array.isArray(event.tasks)) emit(turn, require('./subagent-task-state').taskEvent(event));
    else if (event.type === "result" && event.result && typeof event.result === "object") finishTurn(state, turn, event.result);
  }

  async function start(state, turn) {
    try {
      const start = await Promise.race([require("./engine-service").streamLauncher("chat", ["-m", "engine.chat"], resolvePython, spawn, useShared), state.cancelledStart]);
      if (state.stopping) return;
      if (!start) throw new Error("Python 3 was not found.");
      state.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "YAAM-chat-"));
      state.bridge = turn.payload.typingHints ? null : await createChatMessageBridge({ targets: turn.payload.chatTargets, sourceId: turn.payload.conversationId,
        requireHostAuthorization: true,
        requiresExplicitTag: target => require('./chat-management-access').messageRequiresCreatorTag(
          require('../shared/project-layout').chatsDir(turn.payload.cwd), turn.payload.conversationId, target),
        sendMessage: turn.options.sendMessage, directory: state.tempDir,
        onMessage: transfer => emit(state.active || turn, { stream: "chat-message", transfer }) });
      if (state.stopping) { await cleanup(state); return; }
      const child = start({ cwd: turn.payload.cwd || ENGINE_CWD,
        env: { ...cliEnv({ engineRoot: ENGINE_CWD, project: true }),
          PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8", YAAM_CHAT_TEMP_DIR: state.tempDir,
          [ENV_URL]: "", [ENV_TOKEN]: "", [ENV_TARGETS_FILE]: "", [ENV_CHILD_TOKEN]: "", YAAM_CHAT_MESSAGE_TARGETS: "",
          [STUDY_URL]: "", [STUDY_TOKEN]: "",
          ...(turn.options?.studyDocsEnv?.(String(turn.payload.conversationId || "")) || {}), ...state.bridge?.env },
        stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true });
      state.child = child;
      let buffer = "";
      const line = text => {
        if (!text.trim()) return;
        let event;
        try { event = JSON.parse(text); }
        catch (error) { state.protocolError = error.message; return; }
        if (replyManageChat(state.child, event, turn.payload.cwd)) return;
        try { readEvent(state, event); } catch (error) { state.protocolError = error.message; }
      };
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", chunk => {
        buffer += chunk;
        const lines = buffer.split("\n"); buffer = lines.pop() || "";
        for (const item of lines) line(item);
      });
      child.stderr.on("data", text => {
        if (!state.active) return;
        state.active.stderr += text;
        emit(state.active, { stream: "stderr", text });
      });
      child.on("error", error => {
        settlePending(state, error.message, { spawnError: true });
        void cleanup(state);
      });
      child.stdin.on("error", error => {
        settlePending(state, error.message, { followupRejected: true });
        void stopChat();
      });
      child.once("close", (code, signal) => {
        state.closing = true;
        state.nativeClosed = true;
        if (buffer.trim()) line(buffer);
        const retry = !state.stopping && !signal && code === 0 && state.retryFresh;
        if (retry) {
          pendingFresh = retry;
          state.turns.delete(retry.requestId);
          const ack = state.acks.get(retry.requestId);
          state.acks.delete(retry.requestId);
          ack?.resolve({ ok: false, requestId: retry.requestId, retryFresh: true });
        }
        settlePending(state, state.protocolError || "Execution engine exited before completing the request.",
          { code, signal, ...(state.stopping ? { cancelled: true } : {}) });
        void cleanup(state).then(async () => {
          if (!retry) return;
          if (pendingFresh === retry) pendingFresh = null;
          if (retry.cancelled || state.stopping) {
            settle(retry, failed(retry.requestId, "Execution stopped.", { cancelled: true }));
            onInactive?.();
          } else settle(retry, await runChat(retry.payload, retry.onChunk, retry.options));
        }).catch(error => {
          if (pendingFresh === retry) pendingFresh = null;
          if (retry) settle(retry, failed(retry.requestId, error.message));
        });
      });
      child.stdin.write(JSON.stringify({ ...turn.payload, requestId: turn.requestId, liveSession: true,
        idleTimeoutMs: turn.payload.typingHints ? 0 : idleTimeoutMs, ...(state.held ? { holdSession: true } : {}),
        permissionMode: turn.payload.permissionMode || "ask",
        chatTargets: turn.payload.typingHints ? authorizedTargets(turn.payload.chatTargets, turn.payload.conversationId)
          : state.bridge?.targets || [], cwd: turn.payload.cwd || ENGINE_CWD }) + "\n");
    } catch (error) {
      settlePending(state, error.message, { spawnError: !state.child });
      if (state.child) {
        try { await terminateTree(state.child); } catch (stopError) { state.stopError = stopError.message; return; }
        await cleanup(state);
      }
      else await cleanup(state);
    }
  }

  function sendFollowup(state, turn, immediate) {
    clearTimeout(state.idleTimer);
    return new Promise(resolve => {
      const ack = { turn, resolve, immediate, attempted: false };
      state.acks.set(turn.requestId, ack);
      const send = async () => {
        const items = turn.payload.chatTargets;
        const chatTargets = state.bridge ? await state.bridge.prepareTargets(items)
          : items?.length ? await require("./engine-service").call("messaging.targets", {items, sourceId: turn.payload.conversationId}) : [];
        if (state.stopping || state.acks.get(turn.requestId) !== ack) return;
        const message = JSON.stringify({ type: "followup", immediate, payload: { ...turn.payload,
          requestId: turn.requestId, chatTargets } }) + "\n";
        ack.attempted = true;
        state.child.stdin.write(message, "utf8", error => {
          if (!error) return;
          const ack = state.acks.get(turn.requestId);
          if (!ack) return;
          state.acks.delete(turn.requestId);
          const result = failed(turn.requestId, error.message, { followupRejected: true, deliveryUncertain: true });
          resolve(result);
          if (!immediate) finishTurn(state, turn, result);
        });
      };
      void send().catch(error => {
        state.acks.delete(turn.requestId);
        const result = failed(turn.requestId, error.message, { followupRejected: true,
          ...(ack.attempted ? { deliveryUncertain: true } : {}) });
        resolve(result);
        if (!immediate) finishTurn(state, turn, result);
      });
    });
  }
  function validate(payload) {
    if (!providerCatalog.has(payload.provider)) return "Unknown provider.";
    if (!permissions.isValid(payload.provider, payload.permissionMode || "ask")) return "Unknown permission mode.";
    if (!String(payload.prompt || "").trim()) return "No command configured.";
    return null;
  }
  async function runChat(payload, onChunk, options = {}) {
    payload = normalizePayload(payload);
    const turn = makeTurn(payload, onChunk, options);
    const invalid = validate(payload);
    if (invalid) return failed(turn.requestId, invalid, { errorKey: invalid });
    if (pendingFresh) return failed(turn.requestId, "The previous CLI session is still closing.");
    let state = session;
    if (payload.typingHints && payload.requireExistingSession && (!state || state.closing || state.key !== configKey(payload))) {
      return failed(turn.requestId, "The typing hints session has ended.", { sessionEnded: true });
    }
    if (state?.stopping || state?.stopError) return failed(turn.requestId, state.stopError || "The previous process is still stopping.");
    if (state?.sessionControlRequestId) return failed(turn.requestId, "Wait for the current provider command to finish.");
    if (state && !payload.typingHints && state.selection !== selectionKey(payload)) return failed(turn.requestId,
      "Wait for the CLI session to close before changing provider, model, effort or permissions.", { followupRejected: true });
    // Once the engine announces shutdown, let it remove the native profile before restarting.
    if (state?.closing && !state.active) {
      pendingFresh = turn;
      try {
        if (!state.exited) await new Promise(resolve => { state.onExit = turn.wakeFresh = resolve; });
        if (turn.cancelled) return failed(turn.requestId, "Execution stopped.", { cancelled: true });
        if (state.stopError) return failed(turn.requestId, state.stopError, { stopError: state.stopError });
        state = null;
      } finally {
        if (pendingFresh === turn) pendingFresh = null;
      }
    }
    const slash = state && isSlashRequest(payload);
    if (slash && !state.messageEdited && payload.provider === "claude" && !state.active && !state.background && state.key === configKey(payload)) {
      const source = String(payload.sourceText ?? payload.input ?? "").trim();
      if (/^\/(?:autocompact|color|goal|recap|usage|cost|stats|output-style)(?:[ \t]+[^\x00-\x1f]*)?$/i.test(source) &&
          !/(?:^|\s)(?:-h|--help)(?:\s|$)/.test(source)) {
        return runSessionControl(payload, { operation: "claude_slash", sourceText: source });
      }
    }
    if (state && (slash || state.closing || state.messageEdited || state.key !== configKey(payload))) {
      if (state.active || (state.background && !slash)) return failed(turn.requestId,
        slash ? "The command must wait for the current response." : "Finish the current turn before changing the provider configuration.",
        { followupRejected: true });
      // Keep the request cancellable while both delegated work and the old
      // process cleanup are pending. It has never been written to that CLI.
      pendingFresh = turn;
      try {
        if (state.background) {
          await new Promise(resolve => { state.backgroundDone = turn.wakeFresh = resolve; });
          delete state.backgroundDone;
          delete turn.wakeFresh;
        }
        if (turn.cancelled || state.stopping) return failed(turn.requestId, "Execution stopped.", { cancelled: true });
        const stopped = await stopChat(undefined, turn);
        if (turn.cancelled) return failed(turn.requestId, "Execution stopped.", { cancelled: true });
        if (!stopped.ok) return failed(turn.requestId, stopped.detail, { stopError: stopped.detail });
        state = null;
      } finally {
        if (pendingFresh === turn) pendingFresh = null;
      }
    }
    if (state) {
      if (state.active) return failed(turn.requestId, "The chat is already running; send an immediate follow-up instead.", { followupRejected: true });
      state.active = turn;
      state.lastRequestId = turn.requestId;
      state.lastTurn = turn;
      state.turns.set(turn.requestId, turn);
      emit(turn, { stream: "session", status: "open" });
      if (state.background) emit(turn, { stream: "session", status: "background" });
      turn.activation = sendFollowup(state, turn, false);
    } else {
      const conversationId = String(payload.conversationId || "");
      state = { key: configKey(payload), selection: selectionKey(payload), active: turn, lastTurn: turn,
        lastRequestId: turn.requestId, typingHints: payload.typingHints === true,
        conversationId, held: payload.typingHints !== true && holds.has(conversationId),
        background: false, nativeBackground: false, childRoutes: new Map(),
        turns: new Map([[turn.requestId, turn]]), recentTurns: new Map(), acks: new Map(), interactions: new Map() };
      state.cancelledStart = new Promise(resolve => { state.cancelStart = () => resolve(null); });
      session = state;
      emit(turn, { stream: "session", status: "open" });
      state.starting = start(state, turn);
    }
    return turn.done;
  }
  async function followupChat(payload, options = {}) {
    payload = normalizePayload(payload);
    const turn = makeTurn(payload, null, options);
    if (isSlashRequest(payload)) return failed(turn.requestId,
      "The command remains queued until the current response finishes.", { followupRejected: true });
    const state = session;
    const active = state?.active;
    // The UI already shows a running turn during Python discovery. Wait for
    // its initial stdin write before writing the follow-up to that same pipe.
    if (active && !state.child && !state.stopping) await state.starting;
    // A queued turn may still be waiting for the preceding native response.
    // Deliver its steer only after the engine has activated that request ID.
    if (active?.activation) await active.activation;
    if (!active || state !== session || !state.child || state.stopping || state.closing || state.child.stdin.destroyed) {
      return failed(turn.requestId, "There is no active CLI session for this follow-up.", { followupRejected: true, turnEnded: true });
    }
    if (state.active !== active || (payload.activeRequestId && payload.activeRequestId !== active.requestId)) return failed(turn.requestId,
      "The active chat turn has changed.", { followupRejected: true, turnEnded: true });
    if (state.key !== configKey(payload)) return failed(turn.requestId,
      "Finish the current turn before changing the provider configuration.", { followupRejected: true });
    if (state.acks.has(turn.requestId) || state.turns.has(turn.requestId)) return failed(turn.requestId,
      "This follow-up request has already been submitted.", { followupRejected: true });
    return sendFollowup(state, turn, true);
  }
  async function respondChatInteraction(payload) {
    const state = session;
    const interaction = state?.interactions.get(payload?.interactionId);
    if (!interaction || interaction.requestId !== payload?.requestId || interaction.responding || state.stopping) {
      return { ok: false, errorKey: "This request is no longer pending." };
    }
    interaction.responding = true;
    let response;
    try {
      response = await prepareInteractionResponse(payload, interaction);
    } catch (error) {
      interaction.responding = false;
      return { ok: false, errorKey: "Could not start the execution engine.", detail: error.message };
    }
    if (!(session === state && !state.stopping && state.interactions.get(interaction.id) === interaction)) {
      return { ok: false, errorKey: "This request is no longer pending." };
    }
    if (!response) {
      interaction.responding = false;
      return { ok: false, errorKey: "Enter an answer for each question." };
    }
    return new Promise(resolve => {
      state.child.stdin.write(JSON.stringify({ ...response, requestId: payload.requestId }) + "\n", "utf8", error => {
        if (error) interaction.responding = false;
        else state.interactions.delete(interaction.id);
        resolve({ ok: !error });
      });
    });
  }
  // Forward queue state to the current execution, including checkpoint maintenance.
  function holdChatSession(conversationId, held) {
    const id = String(conversationId || "");
    if (!id) return { ok: false, held: false };
    held = held === true;
    if (held) holds.add(id); else holds.delete(id);
    const state = session;
    if (!state || state.typingHints || state.conversationId !== id || state.stopping || state.closing) {
      return { ok: true, held, applied: false };
    }
    state.held = held;
    if (state.child && !state.child.stdin.destroyed) {
      // A failed write reaches the stdin error handler, which stops the session.
      state.child.stdin.write(JSON.stringify({ type: "hold_session", hold: held }) + "\n");
    }
    armIdleWatchdog(state);
    return { ok: true, held, applied: true };
  }
  // The user emptied the completed tasks of a conversation. Its live engine
  // keeps its own copy of the list for the next prompts and MCP changes, so it
  // drops them too; the pipe delivers this before any later follow-up.
  function clearChatTasks(conversationId, taskIds) {
    const id = String(conversationId || "");
    const state = session;
    if (!id || !Array.isArray(taskIds)) return { ok: false, applied: false };
    if (!state || state.typingHints || state.conversationId !== id || state.stopping || state.closing
        || state.child?.stdin.destroyed) return { ok: true, applied: false };
    if (!state.child) {
      const payload = state.active.payload;
      if (!Array.isArray(payload.tasks)) return { ok: true, applied: false };
      payload.tasks = require("../renderer/js/chat-tasks").clearCompleted(payload.tasks, new Set(taskIds)).tasks;
      return { ok: true, applied: true };
    }
    // A failed write reaches the stdin error handler, which stops the session.
    state.child.stdin.write(JSON.stringify({ type: "tasks_control", action: "clear_completed", taskIds }) + "\n");
    return { ok: true, applied: true };
  }
  function controlSubagent(payload, context = false) {
    const state = session;
    if (!state?.child || state.stopping || state.closing || state.child.stdin.destroyed) return Promise.resolve(context && !payload.agentId ? {
      ok: true, inactive: true } : { ok: false,
      errorKey: "The parent session is not active. Send a message to the parent to resume its subagents." });
    const controlId = require("node:crypto").randomUUID();
    state.subagentControls ||= new Map();
    if (context) state.pendingContextControls = (state.pendingContextControls || 0) + 1;
    armIdleWatchdog(state);
    return new Promise(resolve => {
      let settled = false;
      const finish = value => {
        if (settled) return;
        settled = true;
        clearTimeout(timer); state.subagentControls.delete(controlId);
        if (context) state.pendingContextControls--;
        armIdleWatchdog(state);
        resolve(value);
      };
      const timer = setTimeout(() => finish({ ok: false, deliveryUncertain: true,
        errorKey: "The provider did not confirm the subagent operation." }),
        context && !["release", "abort"].includes(payload.operation) ? contextTimeoutMs : controlTimeoutMs);
      state.subagentControls.set(controlId, finish);
      try { state.child.stdin.write(JSON.stringify({ ...payload, type: context ? "context_control" : "subagent_control", controlId }) + "\n", "utf8",
        error => { if (error) finish({ ok: false, detail: error.message }); }); }
      catch (error) { finish({ ok: false, detail: error.message }); }
    });
  }
  async function runSessionControl(payload, command) {
    const state = session;
    if (!state || state.closing || state.exited || state.messageEdited) return { inactive: true };
    if ((state.lastTurn.payload.historyVersion || 0) !== (payload.historyVersion || 0) ||
        (state.lastTurn.payload.messageDeletionVersion || "") !== (payload.messageDeletionVersion || "")) {
      return failed(payload.requestId, "Conversation history changed. A fresh native session is required.");
    }
    if (state.conversationId !== payload.conversationId || state.selection !== selectionKey(payload) ||
        state.active || state.background || state.pendingContextControls || state.contextMutation || state.stopping) {
      return failed(payload.requestId, "Wait for the current response and subagents before running this command.");
    }
    state.sessionControlRequestId = payload.requestId;
    try {
      return { requestId: payload.requestId, ...await controlSubagent(command, true) };
    } finally { delete state.sessionControlRequestId; }
  }
  return { runChat, followupChat, stopChat, respondChatInteraction, holdChatSession, clearChatTasks, controlSubagent,
    compactCurrent: payload => runSessionControl(payload, {operation:"native_compact", compactInstructions:payload.compactInstructions || ""}),
    replaceContext: payload => controlSubagent(payload, true),
    hasActiveRun: () => Boolean(session || pendingFresh),
    hasBackgroundWork: () => Boolean(session?.background),
    hasContextMutation: () => Boolean(session?.contextMutation || session?.pendingContextControls),
    hasInteraction: payload => session?.interactions.get(payload?.interactionId)?.requestId === payload?.requestId };
}

module.exports = { createLiveChatRunner, configKey, isSlashRequest };
