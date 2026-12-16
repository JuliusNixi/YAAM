/* System notifications of the chats: a finished response (title: the chat's
 * title, body: the beginning of the last message of the answer) and a request
 * that waits for the person, such as an approval, a file access or a question
 * (title: the chat's title, body: a summary of the request).
 *
 * Every system shows them through its own facility, with the same rules:
 * - Windows: toasts through WinRT, which stay in the Action Center.
 *   Electron registers the Start menu shortcut and the toast activator;
 *   every toast carries its chat in its launch arguments, so a toast clicked
 *   after YAAM restarted still opens the right chat.
 * - Linux: libnotify over D-Bus; the click brings the window back with the
 *   activation token of the notification server.
 * - macOS: the Notification Center. A signed build uses Electron's native
 *   notification. macOS refuses it to YAAM started from source (npm starts
 *   Electron directly, not through LaunchServices); the first refusal switches
 *   to YAAM's notification helper (macos-notifier.js), and only when that is
 *   missing to the scripting API ("display notification", without a click).
 *
 * The preference decides whether to notify: always, only while YAAM is in the
 * background (its window not focused, minimized, hidden or on another
 * virtual desktop: see isForeground in main.js), or never. Notifications
 * accumulate: each one has its own identifier and the object stays
 * referenced (the native one is withdrawn when garbage-collected on macOS
 * and loses its click everywhere). A click brings YAAM forward, restores a
 * minimized window, lets the system switch to its virtual desktop and opens
 * the chat of the notification. Everything native is injected so the logic
 * runs in plain Node. */

const { execFile } = require("child_process");
const { createHash, randomBytes } = require("node:crypto");
const { pathToFileURL } = require("node:url");
const { clearWindowsChatNotifications } = require("./windows-notification-history");
const { NOTIFICATION_MODES: MODES, isValidNotificationMode } = require("../shared/general-settings");
const { markdownToPlain } = require("../shared/chat-notification-text");

const TITLE_LIMIT = 80;
const BODY_LIMIT = 200;
const SHOW_TIMEOUT_MS = 1500;
const REPEATED_CLICK_MS = 5000;
const ID_PATTERN = /^[A-Za-z0-9._-]{1,200}$/;
const KINDS = new Set(["response", "interaction"]);
// Control characters and the Unicode line separators, written as escapes so
// that no editor turns them into real line breaks inside the source.
const CONTROL = new RegExp("[\\u0000-\\u001f\\u007f\\u2028\\u2029]+", "g");

// One line of plain text: control characters and runs of whitespace collapse,
// and a long text ends with an ellipsis inside the limit.
function plainLine(value, limit) {
  const text = String(value ?? "").replace(CONTROL, " ").replace(/\s+/g, " ").trim();
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
}

// A response is Markdown written by the model; a request is plain text.
function notificationBody(kind, value) {
  return plainLine(kind === "response" ? markdownToPlain(String(value ?? "").slice(0, 4000)) : value, BODY_LIMIT);
}

function appleScriptString(text) {
  return `"${String(text).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function runOsascript(title, body) {
  const script = `display notification ${appleScriptString(body)} with title ${appleScriptString(title)}`;
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/osascript", ["-e", script], { timeout: 5000, windowsHide: true }, (error, _stdout, stderr) => {
      if (error) reject(new Error(String(stderr || error.message).trim()));
      else resolve();
    });
  });
}

// Windows launch arguments: Electron reads type and tag (the notification's
// identifier); the chat, its project and the kind let a toast clicked after
// a restart open the right chat. Values never contain "&" or "=".
function launchArguments({ id, conversationId = "", project = "", kind = "response" }) {
  return [["type", "click"], ["tag", id], ["yaam", "1"], ["chat", conversationId], ["project", project], ["kind", kind]]
    .filter(([, value]) => value).map(([key, value]) => `${key}=${value}`).join("&");
}

function parseLaunchArguments(text) {
  const values = {};
  for (const pair of String(text || "").split("&")) {
    const index = pair.indexOf("=");
    if (index > 0) values[pair.slice(0, index)] = pair.slice(index + 1);
  }
  return values;
}

function xmlText(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

// The toast Electron would build, plus the launch arguments. `icon`, an
// image file, replaces the icon of the executable (Electron's when started
// from source) as the logo of the toast.
function toastXml({ title, body, launch, icon = "" }) {
  const logo = icon ? `<image placement="appLogoOverride" src="${xmlText(pathToFileURL(icon).href)}"/>` : "";
  return `<toast launch="${xmlText(launch)}" activationType="foreground"><visual><binding template="ToastGeneric">`
    + `<text>${xmlText(title)}</text><text>${xmlText(body)}</text>${logo}</binding></visual></toast>`;
}

function notificationGroup(project, conversationId) {
  return createHash("sha256").update(JSON.stringify([project, conversationId])).digest("hex").slice(0, 16);
}

function createChatNotifier({
  Notification,
  t = key => key,
  getMode,
  platform = process.platform,
  // The default window, for calls without a context and for clicks on
  // notifications of an earlier session.
  isForeground = async () => false,
  focusWindow = () => {},
  openChat = () => {},
  projectKey = () => "",
  macHelper = null,
  windowsAppId = "",
  // YAAM's icon for the notifications of Windows and Linux; macOS shows the
  // icon of the application (or of the helper) by itself.
  iconFile = () => "",
  clearWindows = clearWindowsChatNotifications,
  osascript = runOsascript,
  showTimeoutMs = SHOW_TIMEOUT_MS,
  now = Date.now,
}) {
  const supported = () => Boolean(Notification && (typeof Notification.isSupported !== "function" || Notification.isSupported()));
  const retained = new Map();
  const clicks = new Map();
  const operations = new Map();
  const sessionId = randomBytes(4).toString("hex");
  let counter = 0;
  // Set once macOS refused the native notification: the helper is used from then on.
  let macNativeRefused = false;

  function nextId() {
    counter += 1;
    return `yaam-${sessionId}-${now().toString(36)}-${counter.toString(36)}`;
  }

  function retain(entry) {
    retained.set(entry.id, entry);
    // Keep the native handles until dismissal: dropping old handles loses
    // Linux click/close support and can withdraw macOS notifications on GC.
  }

  function enqueue(group, operation) {
    const result = (operations.get(group) || Promise.resolve()).then(operation);
    const tail = result.catch(() => {}).finally(() => { if (operations.get(group) === tail) operations.delete(group); });
    operations.set(group, tail);
    return result;
  }

  function closeNative(entry) {
    try { entry.notification?.close(); } catch { /* already dismissed */ }
  }

  function clearChat(conversationId, project = projectKey() || "") {
    if (typeof conversationId !== "string" || !ID_PATTERN.test(conversationId)) return Promise.resolve({ ok: false, reason: "invalid-chat" });
    const group = notificationGroup(project, conversationId);
    const entries = [...retained.values()].filter(entry => entry.conversationId === conversationId && entry.project === project);
    for (const entry of entries) {
      entry.cleared = true;
      retained.delete(entry.id);
    }
    // Serialize with delivery. A notification requested after this opening
    // must survive; one already in flight must not reappear afterwards.
    return enqueue(group, async () => {
      for (const entry of entries) closeNative(entry);
      const removals = [];
      if (platform === "darwin") {
        if (Notification?.removeGroup) removals.push(Promise.resolve().then(() => Notification.removeGroup(group)));
        if (macHelper?.available?.() && macHelper.removeChat) removals.push(Promise.resolve().then(() => macHelper.removeChat(conversationId, project)));
      } else if (platform === "win32" && windowsAppId) {
        removals.push(Promise.resolve().then(() => clearWindows({ appId: windowsAppId, project, conversationId, groupId: group })));
      }
      const results = await Promise.allSettled(removals);
      return { ok: results.every(result => result.status === "fulfilled" && result.value?.ok !== false), removed: entries.length };
    });
  }

  function showNative(entry, options) {
    return new Promise(resolve => {
      let settled = false;
      let timer = 0;
      const shown = { shown: true, via: "native", title: options.title, body: options.body };
      const done = value => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); };
      try {
        const notification = new Notification(options);
        entry.notification = notification;
        notification.on("click", () => { click(entry.id); });
        // Windows keeps a toast that timed out in the Action Center, still clickable.
        notification.on("close", details => { if (details?.reason === "userCanceled") retained.delete(entry.id); });
        notification.on("show", () => done(shown));
        notification.on("failed", (_event, error) => done({ shown: false, reason: "failed", detail: String(error?.message || error || "") }));
        // Not every platform reports "show": a notification that did not fail counts as shown.
        timer = setTimeout(() => done(shown), showTimeoutMs);
        notification.show();
      } catch (error) {
        done({ shown: false, reason: "failed", detail: error?.message || String(error) });
      }
    });
  }

  async function showScripted(title, body) {
    try {
      await osascript(title, body);
      return { shown: true, via: "osascript", title, body };
    } catch (error) {
      return { shown: false, reason: "failed", detail: error?.message || String(error) };
    }
  }

  async function showMac(entry, title, body) {
    if (entry.cleared) return { shown: false, reason: "chat-opened" };
    if (macHelper?.available?.()) {
      let result;
      try {
        result = await macHelper.show({ id: entry.id, title, body, project: entry.project, conversationId: entry.conversationId, kind: entry.kind, thread: entry.group, sound: true });
      } catch (error) {
        result = { ok: false, reason: "failed", error: error?.message || String(error) };
      }
      if (result?.ok) return { shown: true, via: "helper", title, body, ...(result.pending ? { pending: true } : {}) };
      if (entry.cleared || result?.reason === "chat-opened") return { shown: false, reason: "chat-opened" };
      // The person turned YAAM's notifications off in System Settings.
      if (result?.reason === "denied") return { shown: false, reason: "denied", via: "helper" };
    }
    retained.delete(entry.id);
    return showScripted(title, body);
  }

  async function deliver(entry, title, body) {
    if (platform === "darwin" && (macNativeRefused || !supported())) return showMac(entry, title, body);
    if (!supported()) return { shown: false, reason: "unsupported" };
    const options = { id: entry.id, title, body, silent: false };
    const icon = platform === "darwin" ? "" : iconFile();
    if (icon) options.icon = icon;
    if (entry.conversationId && ["darwin", "win32"].includes(platform)) options.groupId = entry.group;
    if (platform === "win32") options.toastXml = toastXml({ title, body, launch: launchArguments(entry), icon });
    let result = await showNative(entry, options);
    if (!result.shown && entry.cleared) return { shown: false, reason: "chat-opened" };
    if (!result.shown && options.toastXml) {
      delete options.toastXml;
      result = await showNative(entry, options);
    }
    if (!result.shown && platform === "darwin") {
      macNativeRefused = true;
      return showMac(entry, title, body);
    }
    return result;
  }

  // `context` binds one call to the window that reported it.
  async function notify(payload = {}, context = {}) {
    const mode = getMode();
    if (!isValidNotificationMode(mode)) return { shown: false, reason: "invalid-mode" };
    if (mode === "never") return { shown: false, reason: "never" };
    if (mode === "background") {
      let front = false;
      try { front = await (context.isForeground || isForeground)(); } catch { front = false; }
      if (front) return { shown: false, reason: "focused" };
    }
    return send(payload, context);
  }

  async function send(payload, context) {
    const kind = KINDS.has(payload.kind) ? payload.kind : "response";
    const conversationId = typeof payload.conversationId === "string" && ID_PATTERN.test(payload.conversationId) ? payload.conversationId : "";
    const title = plainLine(payload.title, TITLE_LIMIT) || "YAAM";
    const body = notificationBody(payload.isError === true ? "error" : kind, payload.body) || t(kind === "interaction" ? "Your input is needed" : "Response ready");
    const entry = { id: nextId(), kind, conversationId, project: projectKey() || "", context, notification: null };
    entry.group = notificationGroup(entry.project, conversationId);
    retain(entry);
    return enqueue(entry.group, async () => {
      if (entry.cleared) return { shown: false, reason: "chat-opened" };
      const result = await deliver(entry, title, body);
      if (entry.cleared) closeNative(entry);
      if (!result.shown) retained.delete(entry.id);
      return result;
    });
  }

  // A click, from any source: brings YAAM back and opens the chat. A click
  // reported twice (Windows may report a toast both in the process and
  // through its activator) counts once.
  function click(id, info = {}) {
    const key = typeof id === "string" ? id : "";
    const time = now();
    if (key) {
      if (time - (clicks.get(key) || -Infinity) < REPEATED_CLICK_MS) return false;
      clicks.set(key, time);
      for (const [clicked, at] of clicks) if (time - at >= REPEATED_CLICK_MS) clicks.delete(clicked);
    }
    const entry = retained.get(key);
    const context = entry?.context || {};
    const conversationId = entry ? entry.conversationId : typeof info.conversationId === "string" && ID_PATTERN.test(info.conversationId) ? info.conversationId : "";
    const project = entry ? entry.project : typeof info.project === "string" ? info.project : "";
    const kind = entry ? entry.kind : KINDS.has(info.kind) ? info.kind : "response";
    if (conversationId) void clearChat(conversationId, project).catch(() => {});
    else retained.delete(key);
    try { (context.focusWindow || focusWindow)(); } catch { /* the window may be gone */ }
    // A notification of another project cannot open its chat here.
    if (conversationId && (!project || project === (projectKey() || ""))) {
      try { (context.openChat || openChat)(conversationId, { kind }); } catch { /* the window may be gone */ }
    }
    return true;
  }

  return {
    notify,
    clearChat,
    // An explicit test uses the same delivery/click path regardless of the
    // automatic chat preference, without changing the saved setting.
    notifyTest: (context = {}) => send({
      title: t("YAAM test notification"),
      body: t("This is a YAAM test notification."),
    }, context),
    // The macOS helper reports a click: { id, conversationId, project, kind }.
    helperClick: message => click(message?.id, message || {}),
    // Windows: Notification.handleActivation, also for toasts of an earlier session.
    handleActivation(details = {}) {
      const values = parseLaunchArguments(details?.arguments);
      if (values.yaam !== "1") {
        try { focusWindow(); } catch { /* no window */ }
        return false;
      }
      return click(values.tag, { conversationId: values.chat, project: values.project, kind: values.kind });
    },
    get retained() { return retained.size; },
    get macNativeRefused() { return macNativeRefused; },
  };
}

module.exports = { MODES, appleScriptString, createChatNotifier, isValidNotificationMode, launchArguments, notificationBody, notificationGroup, parseLaunchArguments, plainLine, runOsascript, toastXml };
