const path = require("node:path");
const { fileURLToPath } = require("node:url");

function registerChatRunIpc({ ipcMain, runner, getProjectRoot, projectPage, canStart = () => true,
  sendError = () => "", onProviderFailure, sendMessage, onOwnerStopped, studyDocsEnv, commitRecoveredCheckpoint,
  clearChildTasks, checkpointFollowup, cancelFollowupCheckpoint }) {
  const owners = new Map();
  const trusted = (event) => {
    try {
      return event.senderFrame === event.sender.mainFrame &&
        path.resolve(fileURLToPath(event.senderFrame.url)) === path.resolve(projectPage);
    } catch { return false; }
  };
  function watch(sender) {
    let owner = owners.get(sender.id);
    if (owner) return owner;
    owner = { generation: 0, projects: new Set(), previewScopes: new Set() };
    const stop = () => {
      owner.generation += 1;
      owner.previewScopes.clear();
      const stopped = Promise.resolve(runner.stopChat(undefined, { senderId: sender.id }));
      // Install recovery barriers synchronously, before a replacement page can
      // load the same inbox. Claims may reset only after native processes stop.
      onOwnerStopped?.({ senderId: sender.id, projects: [...owner.projects], stopped });
      void stopped.catch(() => {});
    };
    const navigation = (_event, _url, inPlace, isMainFrame) => {
      if (isMainFrame && !inPlace) stop();
    };
    sender.on("did-start-navigation", navigation);
    sender.on("render-process-gone", stop);
    sender.once("destroyed", () => {
      stop();
      sender.removeListener("did-start-navigation", navigation);
      sender.removeListener("render-process-gone", stop);
      owners.delete(sender.id);
    });
    owners.set(sender.id, owner);
    return owner;
  }

  async function deliverAtBoundary(root, id, payload, deliver) {
    if (!checkpointFollowup || !payload.sourceQueueEntryId) return deliver();
    const boundary = await checkpointFollowup(root, id, payload);
    if (!boundary?.ok) return { ok: false, followupRejected: true, detail: boundary?.detail };
    const result = await deliver();
    if (boundary.checkpoint && result?.ok === false && !result.deliveryUncertain) {
      await cancelFollowupCheckpoint?.(root, id, payload.sourceQueueEntryId, boundary.checkpoint);
    }
    return result;
  }

  async function runOrFollowup(event, payload, immediate = false) {
    const projectRoot = getProjectRoot();
    if (!trusted(event) || !projectRoot) {
      return { ok: false, requestId: payload?.requestId, errorKey: "Could not start the execution engine." };
    }
    if (!canStart()) return { ok: false, cancelled: true, requestId: payload?.requestId, stdout: "", stderr: "" };
    const errorKey = sendError(payload?.provider);
    if (errorKey) return { ok: false, requestId: payload?.requestId, errorKey, followupRejected: immediate };
    const sender = event.sender;
    const owner = watch(sender);
    owner.projects.add(projectRoot);
    const generation = owner.generation;
    const scope = { senderId: sender.id, projectRoot };
    if (commitRecoveredCheckpoint) scope.commitRecoveredCheckpoint = async proposal => {
      if (sender.isDestroyed() || owner.generation !== generation || getProjectRoot() !== projectRoot || !canStart())
        return { ok: false, detail: "The recovery owner is no longer active." };
      return commitRecoveredCheckpoint(projectRoot, payload.conversationId, proposal);
    };
    if (typeof studyDocsEnv === "function") scope.studyDocsEnv = studyDocsEnv;
    // Only a trusted chat:run selection can supply grants for an unsaved turn.
    // Preview IPC options carry an ID, never attachment paths or a model prompt.
    const previewScope = { projectRoot, conversationId: payload?.conversationId, request: {} };
    if (!payload?.mode && typeof payload?.sourceText === 'string') {
      for (const key of ['input', 'sourceText', 'attachments', 'kb', 'chatTargets', 'chatMentionTargets']) {
        if (payload[key] !== undefined) previewScope.request[key] = structuredClone(payload[key]);
      }
      owner.previewScopes.add(previewScope);
    }
    if (sendMessage) scope.sendMessage = async ({ targetId, content, nativeSource, hostAuthorized, attachments, chatPermissions, replyTo }) => {
      const validOwner = () => !sender.isDestroyed() && owner.generation === generation && getProjectRoot() === projectRoot && canStart();
      if (!validOwner()) {
        return { ok: false, errorKey: "Could not send the chat message." };
      }
      if (nativeSource) {
        if (!await require('./native-child-message').validateNativeSource(projectRoot, payload.conversationId, nativeSource, targetId)
            || !validOwner()) return { ok: false, errorKey: "Could not send the chat message." };
        return sendMessage({ projectRoot, sourceId: nativeSource.chatId, sourceRequestId: payload.requestId,
          targetId, content, attachments, chatPermissions, replyTo });
      }
      if (!hostAuthorized && !payload?.chatTargets?.some(item => item.id === targetId)) {
        return { ok: false, errorKey: "Could not send the chat message." };
      }
      return sendMessage({ projectRoot, sourceId: payload.conversationId, sourceRequestId: payload.requestId,
        sourceQueueEntryId: payload.sourceQueueEntryId, targetId, content, attachments, chatPermissions, replyTo });
    };
    try {
      const observed = async result => {
        if (result?.ok === false && !result.cancelled && !result.stopError && !result.spawnError &&
            !result.followupRejected && !result.deliveryUncertain &&
            owner.generation === generation && getProjectRoot() === projectRoot && canStart()) {
          const failure = await onProviderFailure?.(payload?.provider);
          if (failure?.offline) return { ...result, ...failure, vars: {}, detail: "", stderr: "" };
        }
        return result;
      };
      if (immediate) {
        const deliver = () => {
          if (owner.generation !== generation || getProjectRoot() !== projectRoot || !canStart()) return { ok: false, cancelled: true };
          const errorKey = sendError(payload?.provider);
          if (errorKey) return { ok: false, followupRejected: true, errorKey };
          return runner.followupChat({ ...payload, cwd: projectRoot, liveSession: true }, scope);
        };
        const result = typeof payload?.sourceText === "string"
          ? await deliverAtBoundary(projectRoot, payload.conversationId, payload, deliver) : await deliver();
        // Keep unsaved attachments authorized while the active response is
        // running; the following completed run removes these transient grants.
        if (result?.ok && result.accepted) previewScope.acceptedFollowup = true;
        return observed(result);
      }
      const result = await runner.runChat({ ...payload, cwd: projectRoot, ...(!payload?.mode ? { liveSession: true } : {}) }, (chunk) => {
        if (!sender.isDestroyed() && owner.generation === generation && getProjectRoot() === projectRoot) {
          sender.send("chat:chunk", chunk);
        }
      }, scope);
      return observed(result);
    } finally {
      if (!previewScope.acceptedFollowup) owner.previewScopes.delete(previewScope);
      if (!immediate) {
        for (const item of owner.previewScopes) if (item.acceptedFollowup && item.conversationId === payload?.conversationId) owner.previewScopes.delete(item);
      }
    }
  }
  ipcMain.handle("chat:run", (event, payload) => runOrFollowup(event, payload));
  ipcMain.handle("chat:followup", (event, payload) => runOrFollowup(event, payload, true));
  ipcMain.handle("chat:subagent-control", async (event, payload) => {
    const projectRoot = getProjectRoot();
    if (!trusted(event) || !projectRoot || !payload || !["stop", "message"].includes(payload.action)
      || typeof payload.conversationId !== "string" || typeof payload.agentId !== "string"
      || (payload.action === "message" && (typeof payload.content !== "string" || !payload.content.trim()))) {
      return { ok: false, errorKey: "Could not control the subagent." };
    }
    const deliver = () => {
      const errorKey = payload.action === "message" && sendError();
      if (errorKey) return { ok: false, followupRejected: true, errorKey };
      return runner.controlSubagent(payload, { senderId: event.sender.id, projectRoot });
    };
    if (checkpointFollowup && payload.action === "message" && payload.immediate && payload.sender === "user" && payload.messageId) {
      const errorKey = sendError();
      if (errorKey) return { ok: false, followupRejected: true, errorKey };
      const digest = require("node:crypto").createHash("sha256").update(JSON.stringify([payload.conversationId, payload.agentId])).digest("hex");
      const childId = "subchat-" + digest.slice(0, 40);
      if (payload.childConversationId && payload.childConversationId !== childId) return {ok:false, detail:"The child conversation changed."};
      return deliverAtBoundary(projectRoot, childId, { ...payload, sourceQueueEntryId: payload.messageId }, deliver);
    }
    return deliver();
  });

  ipcMain.handle("chat:abort", (event, requestId) => {
    const projectRoot = getProjectRoot();
    if (!trusted(event) || !projectRoot) return { ok: false, requestId, stopped: false };
    return runner.stopChat(requestId, { senderId: event.sender.id, projectRoot });
  });

  ipcMain.handle("chat:close-session", (event, conversationId) => {
    const projectRoot = getProjectRoot();
    if (!trusted(event) || !projectRoot || typeof conversationId !== "string" || !conversationId) {
      return { ok: false, stopped: false };
    }
    return runner.stopChat(undefined, { senderId: event.sender.id, projectRoot, conversationId });
  });

  // The renderer paused or resumed a conversation's message queue: while
  // paused, the provider CLI of that conversation is held open.
  ipcMain.handle("chat:hold-session", (event, conversationId, held) => {
    const projectRoot = getProjectRoot();
    if (!trusted(event) || !projectRoot || typeof conversationId !== "string" || !conversationId ||
        typeof runner.holdChatSession !== "function") {
      return { ok: false, held: false };
    }
    return runner.holdChatSession(conversationId, held === true, { senderId: event.sender.id, projectRoot });
  });

  // The user emptied the completed tasks of a chat with the task list's trash
  // button. The renderer saves the chat file itself; a running engine drops
  // them from its own copy. For a child, storage commits the engine's
  // authoritative task state and synchronizes the transcript in its save queue.
  ipcMain.handle("chat:clear-completed-tasks", async (event, conversationId, taskIds) => {
    const projectRoot = getProjectRoot();
    if (!trusted(event) || !projectRoot || typeof conversationId !== "string" || !conversationId ||
        !Array.isArray(taskIds) || taskIds.length > 200 || !taskIds.every(id => typeof id === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(id))) {
      return { ok: false, applied: false };
    }
    if (/^subchat-[a-f0-9]{40}$/.test(conversationId)) {
      return clearChildTasks(projectRoot, conversationId, taskIds);
    }
    if (typeof runner.clearChatTasks !== "function") return { ok: true, applied: false };
    return runner.clearChatTasks(conversationId, taskIds, { senderId: event.sender.id, projectRoot });
  });

  ipcMain.handle("chat:interaction-response", (event, payload) => {
    const projectRoot = getProjectRoot();
    if (!trusted(event) || !projectRoot || !canStart()) {
      return { ok: false, errorKey: "This request is no longer pending." };
    }
    return runner.respondChatInteraction(payload, { senderId: event.sender.id, projectRoot });
  });
  return { getPreviewScope({project, conversationId, ownerId}) {
    const owner = owners.get(ownerId);
    if (!owner) return null;
    for (const item of owner.previewScopes) {
      if (item.projectRoot !== getProjectRoot()) owner.previewScopes.delete(item);
    }
    if (project !== getProjectRoot() || !canStart()) return null;
    const candidates = [...owner.previewScopes].filter(item => item.projectRoot === project && item.conversationId === conversationId);
    if (!candidates.length) return null;
    const request = structuredClone(candidates.at(-1).request);
    if (candidates.length > 1) {
      // A live follow-up may arrive before either user message has reached the
      // chat JSON. Their explicit grants remain cumulative within this chat.
      for (const key of ['attachments', 'kb', 'chatTargets', 'chatMentionTargets']) {
        const values = candidates.flatMap(item => Array.isArray(item.request[key]) ? item.request[key] : []);
        if (values.length) request[key] = structuredClone([...new Map(values.map(value => [JSON.stringify(value), value])).values()]);
      }
      request.sourceText = candidates.map(item => item.request.sourceText).filter(value => typeof value === 'string').join('\n\n');
    }
    return request;
  }, clearPreviewScopes(project, ids) {
    for (const owner of owners.values()) {
      if (!ids) owner.previewScopes.clear();
      else for (const item of owner.previewScopes) {
        if (item.projectRoot === project && ids.has(item.conversationId)) owner.previewScopes.delete(item);
      }
    }
  }, watchOwner(sender) {
    const owner = watch(sender);
    const root = getProjectRoot();
    if (root) owner.projects.add(root);
    const generation = owner.generation;
    return () => !sender.isDestroyed() && owner.generation === generation && getProjectRoot() === root;
  } };
}

module.exports = { registerChatRunIpc };
