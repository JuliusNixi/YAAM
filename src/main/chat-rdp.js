const path = require("node:path");
const { fileURLToPath } = require("node:url");

const errors = require("../shared/rdp-errors");
const failed = code => typeof code === "string" && Object.hasOwn(errors, code)
  ? { ok: false, errorCode: code, error: errors[code] }
  : { ok: false, errorCode: "RDP_REQUEST", error: errors.RDP_REQUEST };
const disconnected = () => ({ ok: true, state: "disconnected" });
const states = ["disconnected", "connecting", "connected", "error"];
const integer = Number.isSafeInteger;
const actionFields = {
  move: ["x", "y", "button"], click: ["x", "y", "button"], keys: ["keys"], text: ["text"],
  button: ["x", "y", "button", "pressed"], key: ["code", "pressed"],
};

function allowedAction(action, manual) {
  if (!action || !Object.hasOwn(actionFields, action.type)) return false;
  if (!manual && (action.type === "key" || action.type === "button")) return false;
  const allowed = actionFields[action.type];
  if (!Object.keys(action).every(key => key === "type" || allowed.includes(key))) return false;
  // Validate the wire shape here. The engine checks bounds and RDP semantics.
  if (action.type === "keys") return Array.isArray(action.keys) && action.keys.every(key => typeof key === "string");
  if (action.type === "text") return typeof action.text === "string";
  if (action.type === "key") return typeof action.code === "string" && typeof action.pressed === "boolean";
  if (action.type === "button" && typeof action.pressed !== "boolean") return false;
  return integer(action.x) && integer(action.y) && (action.button === undefined || ["left", "right"].includes(action.button));
}

function publicReply(op, result, binaryScreen) {
  if (result?.ok !== true) return failed(result?.errorCode);
  if (op === "screen") {
    if (!integer(result.frame)) return failed();
    if (result.unchanged === true) return { ok: true, unchanged: true, frame: result.frame };
    const { frame, width, height, mimeType, data, bytes } = result;
    if (!integer(width) || width <= 0 || !integer(height) || height <= 0 ||
        mimeType !== "image/png") return failed();
    const header = { ok: true, frame, width, height, mimeType };
    const binary = bytes instanceof Uint8Array && bytes.byteLength > 0;
    if (!binary && (typeof data !== "string" || !data)) return failed();
    if (!binaryScreen) return { ...header, data: binary
      ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64") : data };
    const png = binary ? bytes : Buffer.from(data, "base64");
    if (!png.length) return failed();
    // An IPC typed array must not expose adjacent bytes from a Node buffer pool.
    return { ...header, bytes: png.byteLength === png.buffer.byteLength
      ? new Uint8Array(png.buffer) : Uint8Array.from(png) };
  }
  if (states.includes(result.state)) {
    const reply = { ok: true, state: result.state };
    if (integer(result.width) && integer(result.height)) Object.assign(reply, { width: result.width, height: result.height });
    // A transport exception might contain an endpoint or authentication data.
    if (result.state === "error") return { ...failed(result.errorCode), ...reply };
    return reply;
  }
  return op === "status" ? failed() : { ok: true };
}

function requestFields(fields, manual) {
  const { op } = fields;
  let keys = [];
  if (op === "input") {
    keys = ["actions"];
    if (!Array.isArray(fields.actions) || !fields.actions.length || !fields.actions.every(action => allowedAction(action, manual))) return null;
  } else if (op === "screen") {
    keys = ["afterFrame"];
    if (fields.afterFrame !== undefined && !integer(fields.afterFrame)) return null;
  } else if (manual && op === "connect") {
    keys = ["host", "port", "username", "password", "domain", "certificateSha256"];
    if (!fields.host || typeof fields.host !== "string" || !integer(fields.port) || fields.port < 1 || fields.port > 65535 ||
        typeof fields.username !== "string" || typeof fields.password !== "string" ||
        (fields.domain !== undefined && typeof fields.domain !== "string")) return null;
    if (fields.certificateSha256 !== undefined && (typeof fields.certificateSha256 !== "string" ||
        (fields.certificateSha256 && !/^(?:[a-f0-9]{64}|(?:[a-f0-9]{2}:){31}[a-f0-9]{2})$/i.test(fields.certificateSha256)))) return null;
  } else if (op !== "status" && op !== "disconnect" && (op !== "open" || manual)) return null;
  if (Object.keys(fields).some(key => key !== "op" && !keys.includes(key))) return null;
  const params = Object.fromEntries(["op", ...keys].filter(key => Object.hasOwn(fields, key)).map(key => [key, fields[key]]));
  if (op === "connect" && !params.certificateSha256) delete params.certificateSha256;
  return params;
}

function registerChatRdp({ ipcMain, engine, projectPage, getRoot, validChat, getProjectOwner, openPanel, profiles }) {
  // Only routing and ownership live here. The engine owns connection state,
  // decoding and input semantics. Keep only the display endpoint alongside ownership.
  const sessions = new Map();
  // A failed login can release its worker before the chat asks for status.
  const failedLogins = new Map();
  const keyboardFocus = new WeakMap();
  const sessionKey = (root, chatId) => JSON.stringify([root, chatId]);
  function trusted(event) {
    try {
      return !event.sender.isDestroyed() && event.senderFrame === event.sender.mainFrame &&
        path.resolve(fileURLToPath(event.senderFrame.url)) === path.resolve(projectPage);
    } catch { return false; }
  }
  function releaseFocus(session) {
    if (keyboardFocus.get(session.owner) !== session) return;
    keyboardFocus.delete(session.owner);
    if (!session.owner.isDestroyed()) session.owner.setIgnoreMenuShortcuts(false);
  }
  function enqueue(session, operation) {
    const job = session.pending.then(operation);
    session.pending = job.then(() => {}, () => {});
    return job;
  }
  async function rpc(session, params, binaryScreen = false) {
    try {
      return publicReply(params.op, await engine.call("rdp.request", { ...params, root: session.root, chatId: session.chatId }), binaryScreen);
    } catch { return failed("RDP_ENGINE"); }
  }
  function disconnect(session) {
    if (sessions.get(session.key) !== session) return Promise.resolve(disconnected());
    if (session.closing) return session.closing;
    session.revoked = true;
    releaseFocus(session);
    session.closing = enqueue(session, async () => {
      const result = await rpc(session, { op: "disconnect" });
      if (result.ok) {
        sessions.delete(session.key);
        session.owner.removeListener("destroyed", session.ownerGone);
        session.owner.removeListener("render-process-gone", session.ownerGone);
        session.owner.removeListener("did-navigate", session.ownerGone);
        session.release();
      } else {
        session.lastError = { operation: "disconnect", errorCode: result.errorCode, error: result.error };
      }
      session.closing = null;
      return result;
    });
    return session.closing;
  }
  async function close(root, chatId) {
    for (const [key, failure] of failedLogins) {
      if ((!root || failure.root === root) && (!chatId || failure.chatId === chatId)) failedLogins.delete(key);
    }
    const matching = [...sessions.values()].filter(session => (!root || session.root === root) && (!chatId || session.chatId === chatId));
    const results = await Promise.all(matching.map(disconnect));
    return results.every(result => result.ok);
  }
  function notify(session, op, active, state) {
    if (!session.owner.isDestroyed()) session.owner.send("chat:rdp-activity", { chatId: session.chatId, op, active, ...(state && { state }) });
  }
  async function request(root, chatId, fields, owner) {
    if (!root || typeof chatId !== "string" || !validChat(chatId) || !fields || typeof fields !== "object") return failed();
    const key = sessionKey(root, chatId);
    let session = sessions.get(key);
    if (owner && session && session.owner !== owner) return failed();
    const managedConnect = !owner && fields.op === "connect_desktop";
    if (managedConnect) fields = { ...fields, op: "connect" };
    const saved = owner && fields.op === "connectSaved";
    let remember = false;
    if (owner && fields.op === "connect" && Object.hasOwn(fields, "remember")) {
      if (typeof fields.remember !== "boolean") return failed();
      ({ remember, ...fields } = fields);
    }
    if (owner && (saved || fields.op === "forgetProfile")) {
      if (!profiles || Object.keys(fields).length !== 1 || session) return failed();
      try {
        if (!saved) {
          profiles.forget(root, chatId);
          return { ok: true };
        }
        fields = profiles.load(root, chatId);
        if (fields?.op !== "connect") return failed();
      } catch { return failed("RDP_PROFILE"); }
    }
    const params = requestFields(fields, Boolean(owner) || managedConnect);
    if (!params) return failed();
    const { op } = params;
    if (op === "disconnect" || op === "connect") failedLogins.delete(key);
    if (op === "open") {
      let result;
      try { result = await openPanel(chatId); }
      catch { return { ...failed("RDP_PANEL"), state: "page_unavailable" }; }
      if (getRoot() === root && result?.ok && result.state === "panel_open") return { ok: true, state: "panel_open" };
      if (getRoot() === root && result?.state === "chat_inactive") {
        return { ...failed("RDP_CHAT_INACTIVE"), state: "chat_inactive" };
      }
      return { ...failed("RDP_PANEL"), state: "page_unavailable" };
    }
    if (op === "connect") {
      if (session) return failed("RDP_BUSY");
      const windowOwner = owner || getProjectOwner();
      if (!windowOwner || windowOwner.isDestroyed()) {
        return { ...failed("RDP_PANEL"), state: "page_unavailable" };
      }
      let saveProfile;
      try {
        if (remember) saveProfile = profiles.prepare(root, chatId, params);
        if (!saved && !managedConnect && profiles?.has(root, chatId)) profiles.forget(root, chatId);
      } catch { return failed("RDP_PROFILE"); }
      session = { root, chatId, key, owner: windowOwner, host: params.host, port: params.port,
        saveProfile, pending: Promise.resolve(), release: engine.retain() };
      sessions.set(key, session);
      session.ownerGone = () => { void disconnect(session); };
      windowOwner.once("destroyed", session.ownerGone);
      windowOwner.once("render-process-gone", session.ownerGone);
      windowOwner.once("did-navigate", session.ownerGone);
    }
    if (!session && op === "status") {
      const status = disconnected();
      if (owner && profiles?.has(root, chatId)) status.saved = true;
      if (!owner && failedLogins.has(key)) status.lastError = failedLogins.get(key).lastError;
      return status;
    }
    if (!session) return op === "disconnect" ? disconnected() : failed("RDP_DISCONNECTED");
    if (op === "disconnect") {
      if (!owner) notify(session, op, true);
      const result = await disconnect(session);
      if (!owner && !session.owner.isDestroyed()) {
        session.owner.send("chat:rdp-activity", { chatId, op, active: false, ...(result.ok ? { state: "disconnected" } : {}) });
      }
      return result;
    }
    if (session.revoked) {
      if (op !== "status") return failed("RDP_CLOSED");
      const status = { ...failed(session.lastError?.errorCode || "RDP_CLOSED"), ok: true, state: "error" };
      if (!owner && session.lastError) status.lastError = session.lastError;
      return status;
    }

    const result = await enqueue(session, async () => {
      if (session.revoked || getRoot() !== root) return failed();
      if (!owner) notify(session, op, true);
      let connectedState;
      try {
        const reply = await rpc(session, params, Boolean(owner));
        if ((!reply.ok || reply.state === "error") && (op !== "status" || reply.errorCode !== session.lastError?.errorCode)) {
          session.lastError = { operation: op, errorCode: reply.errorCode, error: reply.error };
        }
        if (op === "status" && !owner && session.lastError) reply.lastError = session.lastError;
        if (managedConnect && !session.revoked && getRoot() === root) {
          if (!reply.ok || !["connecting", "connected"].includes(reply.state)) return failed(reply.errorCode);
          connectedState = reply.state;
        }
        if (session.saveProfile && !session.revoked && getRoot() === root && reply.state === "connected") {
          try { session.saveProfile(); }
          catch { return failed("RDP_PROFILE"); }
          finally { session.saveProfile = null; }
        }
        return reply;
      }
      finally { if (!owner) notify(session, op, false, connectedState); }
    });
    if ((op === "connect" && (!result.ok || result.state === "error")) ||
        (op === "status" && (result.state === "disconnected" || (!result.ok && result.errorCode === "RDP_PROFILE")))) {
      if (!session.revoked && getRoot() === root && result.errorCode) {
        failedLogins.set(key, { root, chatId, lastError: { operation: op, errorCode: result.errorCode, error: result.error } });
      }
      await disconnect(session);
      if (!result.ok) return result;
    }
    if (!owner && session.revoked && result.state !== "disconnected") return failed("RDP_CLOSED");
    return getRoot() === root ? result : failed();
  }
  ipcMain.handle("chat:rdp", (event, chatId, fields) => {
    return trusted(event) ? request(getRoot(), chatId, fields, event.sender) : failed();
  });
  ipcMain.handle("chat:rdp-list", async event => {
    const root = getRoot();
    if (!root || !trusted(event)) return failed();
    const owned = [...sessions.values()].filter(session =>
      session.root === root && session.owner === event.sender && !session.revoked);
    const results = await Promise.all(owned.map(session => request(root, session.chatId, { op: "status" }, event.sender)));
    if (getRoot() !== root || !trusted(event)) return failed();
    const connections = [];
    let partial = false;
    for (const [index, session] of owned.entries()) {
      if (sessions.get(session.key) !== session || session.revoked) continue;
      const { ok, state } = results[index];
      if (!ok) partial = true;
      if (ok && (state === "connected" || state === "connecting")) {
        connections.push({ chatId: session.chatId, host: session.host, port: session.port, state });
      }
    }
    return { ok: true, connections, partial };
  });
  ipcMain.on("chat:rdp-focus", (event, chatId, focused) => {
    if (!trusted(event)) return;
    const session = sessions.get(sessionKey(getRoot(), chatId));
    if (!session || session.owner !== event.sender) return;
    if (focused === true && !session.revoked) {
      keyboardFocus.set(event.sender, session);
      event.sender.setIgnoreMenuShortcuts(true);
    } else releaseFocus(session);
  });
  return {
    close,
    managed(fields, runnerRoot) {
      const root = getRoot();
      const { actor_chat_id: chatId, actor_project_root: actorRoot, ...params } = fields || {};
      // The authenticated Python bridge supplies the actual actor (including a
      // native child using its parent's runner). The host binds the runner root.
      if (typeof actorRoot !== "string" || typeof runnerRoot !== "string" ||
          !path.isAbsolute(actorRoot) || !path.isAbsolute(runnerRoot) ||
          path.resolve(actorRoot) !== path.resolve(runnerRoot)) return failed();
      if (!root && params.op === "open" && Object.keys(params).length === 1) {
        return { ...failed("RDP_PANEL"), state: "page_unavailable" };
      }
      if (!root || path.resolve(root) !== path.resolve(actorRoot)) return failed();
      return request(root, chatId, params, null);
    },
  };
}

module.exports = { registerChatRdp };
