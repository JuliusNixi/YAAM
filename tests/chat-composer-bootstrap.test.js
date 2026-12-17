const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { pathToFileURL } = require("node:url");
const paths = require("../src/main/paths");
const storageModule = require("../src/main/chat-storage");
const { registerChatRunIpc } = require("../src/main/chat-run-ipc");
const mainSource = fs.readFileSync(path.join(paths.MAIN_DIR, "main.js"), "utf8");
const preloadSource = fs.readFileSync(paths.PRELOAD, "utf8");
const selection = { provider: "grok", model: "grok-test", effort: "high", permissionMode: "ask" };
const draft = text => ({ text, quotes: [], attachments: [], kb: [], ...selection });
const entry = (id = "queue-one") => ({ id, text: "Queued but not sent", attachments: [], kb: [], ...selection });
const composer = () => ({ version: 1, draft: draft("Unsent text"), queue: { paused: true, pending: [entry()] } });

function bootstrap(t, { failFlush = 0, failStop = false, failCodeStop = false, failForceStop = false, mainFileSystem = fsp,
  afterWorkerRead = async () => {}, identifierWords = ["pineapple", "dolphin", ...require("../src/shared/chat-wordlists").getBundledEnglishWords().filter(word => !["pineapple", "dolphin"].includes(word))] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "YAAM-composer-bootstrap-"));
  const project = path.join(root, "current"), nextProject = path.join(root, "next");
  fs.mkdirSync(path.join(project, "YAAM-data", "chats"), { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const steps = [], dialogs = [], handlers = new Map(), previews = [], runs = [];
  const acquireProjectLock = folder => ({ release: () => steps.push("unlock:" + folder) });
  const storage = storageModule.createChatStorage({ getIdentifierWords: () => identifierWords,
    getIdentifierLists: () => ({ en: ["pineapple", "dolphin"], it: ["ananas", "delfino"], fr: ["ananas", "dauphin"] }), randomInt: () => 0 });
  const drain = storage.drain;
  storage.drain = async () => { await drain(); steps.push("drain"); };
  let api, flushes = 0;
  const facade = {
    async flushPendingState({ closing }) {
      steps.push(closing ? "freeze" : "flush");
      if (++flushes === failFlush) throw Error("Composer disk write failed");
      const state = composer();
      state.draft.text = closing ? "Before stop" : "Final saved draft";
      let result = await api.saveChatComposerState("chat-saved", state, {});
      if (result.missing) {
        result = await api.saveChat({
          id: "chat-saved", ...selection, messages: [{ role: "user", content: "Saved chat" }], composerState: state,
        });
      }
      if (!result.ok) throw Error("Cannot save composer");
    },
    cancelPendingClose() { steps.push("cancel-close"); },
  };
  const sender = Object.assign(new EventEmitter(), { id: 1,
    mainFrame: { url: pathToFileURL(paths.rendererFile("project.html")).href },
    isDestroyed: () => false, isCrashed: () => false,
    executeJavaScript: script => Promise.resolve(vm.runInNewContext(script, { window: { YAAMChat: facade } })),
    paste: () => steps.push("native-paste"), send: () => {},
  });
  const event = { sender, senderFrame: sender.mainFrame };
  const win = { isDestroyed: () => false, webContents: sender, loadFile: async () => steps.push("load-index") };
  const app = Object.assign(new EventEmitter(), { setName() {}, whenReady: () => new Promise(() => {}),
    exit: code => steps.push(`exit:${code}`), getPath: () => root });
  const ipcMain = Object.assign(new EventEmitter(), { handle: (name, handler) => handlers.set(name, handler) });
  const dialog = { showMessageBox: async (...args) => { dialogs.push(args.at(-1)); steps.push("dialog"); return { response: 0 }; },
    showSaveDialog: async () => ({ canceled: false, filePath: nextProject }) };
  const unused = new Proxy({}, { get: () => () => ({}) });
  const context = vm.createContext({ process: { platform: process.platform, env: {} }, setTimeout, clearTimeout,
    require(name) {
      if (name === "electron") return { protocol: { registerSchemesAsPrivileged() {} }, app, ipcMain, dialog, BrowserWindow: { getAllWindows: () => [win], getFocusedWindow: () => win, fromWebContents: () => win } };
      if (name === "path") return path;
      if (name === "fs") return fs;
      if (name === "fs/promises") return mainFileSystem;
      if (name === "./paths") return paths;
      if (name === "./app-update") return { registerAppUpdates: () => ({ stop: async () => {} }) };
      if (name === "./startup-stats") return { createStartupStats: () => ({ cancel() {} }) };
      if (name === "./project-lock") return { acquireProjectLock };
      if (name === "./app-processes") return {
        settleCleanup: require('../src/main/app-processes').settleCleanup,
        createAppProcesses: () => ({ capture: async () => steps.push('capture-processes'), stop: async () => {
          steps.push('force-stop');
          if (failForceStop) throw new Error('PID 123: EPERM');
        } }),
      };
      if (name === "./chat-folders") return require("../src/main/chat-folders");
      if (name === "./chat-storage") return { ...storageModule, createChatStorage: () => storage };
      if (name === "./subagent-task-state") return require("../src/main/subagent-task-state");
      if (name === "./chat-storage-worker") return { request: async (operation, payload) => {
        const result = await require("../src/main/chat-storage-worker").request(operation, payload);
        if (["read", "window", "metadata"].includes(operation)) await afterWorkerRead(payload.filename, operation);
        return result;
      } };
      if (name === "./typing-hints") return { registerTypingHintsIpc: () => ({ continuationSessions: () => [], stopAll: async () => ({ ok: true }) }) };
      if (name === "./chat-run") return { continuationSessions: () => [], withArchiveDeletion: (_scope, remove) => remove(), runChat: async (payload, onChunk, scope) => { runs.push({ payload, onChunk, scope }); return { ok: true }; }, respondChatInteraction: async () => ({ ok: true }),
        stopChat: async () => { steps.push("stop"); return failStop ? { ok: false, detail: "Provider still running" } : { ok: true }; } };
      if (name === "./chat-mailbox") return require("../src/main/chat-mailbox");
      if (name === "./chat-mailbox-ipc") return require("../src/main/chat-mailbox-ipc");
      if (name === "./chat-run-ipc") return { registerChatRunIpc };
      if (name === "./chat-code-runner") return { createChatCodeRunner: () => ({ closeAll: async () => { steps.push("stop-code"); return { ok: !failCodeStop }; } }) };
      if (name === "./notebook-kernels") return { createNotebookKernels: () => ({ closeAll: async () => {} }), registerNotebookIpc() {} };
      if (name === "./terminals") return { createTerminals: () => ({ closeAll: () => { steps.push("close-terminals"); return 0; } }) };
      if (name === "./chat-terminals") return { registerChatTerminals: () => ({ conversations: () => [], close: async () => {} }) };
      if (name === "./chat-history-repair") return require("../src/main/chat-history-repair");
      if (name === "./chat-image-preview") return { createChatImagePreviews: () => ({ allowFiles: (_owner, files) => previews.push(...(files || [])) }) };
      if (name === "./chat-pasted-image") return require("../src/main/chat-pasted-image");
      if (name === "../shared/project-layout") return require("../src/shared/project-layout");
      if (name === "./engine-service") return {call: async () => ({ok: true}), close() {}};
      if (name === "./chat-rdp") return { registerChatRdp: () => ({ close: async () => true }) };
      if (name === "./engine") return { ...unused, validateProject: () => ({ ok: true }), stopTranscribeWorker() {} };
      if (name === "./output-files") return { createOutputFiles: () => ({ closePreviews: () => steps.push("close-previews") }) };
      if (name === "../shared/i18n") return { ...unused, translateMessage: text => text, interpolate: value => value };
      if (name === "../shared/chat-wordlists") return require("../src/shared/chat-wordlists");
      return unused;
    },
  });
  vm.runInContext(mainSource, context, { filename: "main.js" });
  context.fixtureProject = project;
  context.fixtureLock = acquireProjectLock(project);
  context.fixtureSteps = steps;
  vm.runInContext("projectRoot = fixtureProject; projectLock = fixtureLock; startKbWatch = () => fixtureSteps.push('watch'); stopKbWatch = () => fixtureSteps.push('unwatch'); refreshMenu = () => {};", context);
  const ipcRenderer = new EventEmitter();
  ipcRenderer.invoke = (channel, ...args) => Promise.resolve(handlers.get(channel)(event, ...structuredClone(args))).then(value => structuredClone(value));
  ipcRenderer.send = (channel, ...args) => ipcMain.emit(channel, event, ...structuredClone(args));
  vm.runInNewContext(preloadSource, { process: { platform: process.platform }, require: () => ({ ipcRenderer,
    contextBridge: { exposeInMainWorld(_name, exposed) { api = exposed; } } }) });
  return { context, project, nextProject, root, steps, dialogs, api, handlers, event, previews, facade, runs,
    read: async id => JSON.parse(await fsp.readFile(path.join(project, "YAAM-data", "chats", id, `${id}.json`), "utf8")),
    currentProject: () => vm.runInContext("projectRoot", context),
  };
}

test("project IPC rejects invalid archive IDs before saving snapshots or drafts", async t => {
  const { api, project } = bootstrap(t);
  for (const id of ["arbitrary", "chat-a_b", "chat-a--b", "chat-", "chat-" + "x".repeat(76)]) {
    assert.equal((await api.saveChat({ id, ...selection, messages: [] })).ok, false);
    assert.equal((await api.saveChatComposerState(id, composer())).ok, false);
  }
  assert.deepEqual(await fsp.readdir(path.join(project, "YAAM-data", "chats")), []);
  const generated = await api.saveChat({ ...selection, messages: [] });
  assert.equal(generated.ok, true);
  assert.match(generated.id, /^chat-[a-z0-9]+$/);
  assert.equal((await api.saveChat({ id: generated.id, ...selection, messages: [{ role: "user", content: "First turn" }] })).identifier.word, "pineapple");
});

test("pin IPC persists ordering by last sent or received message through cached history reloads", async t => {
  const fixture = bootstrap(t);
  for (const [id, lastMessageAt] of [["chat-old", "2026-09-01T10:00:00.000Z"], ["chat-middle", "2026-09-02T10:00:00.000Z"], ["chat-new", "2026-09-03T10:00:00.000Z"]]) {
    assert.equal((await fixture.api.saveChat({ id, ...selection, lastMessageAt, messages: [{ role: "user", content: `Synthetic ${id}` }] })).ok, true);
  }
  const listed = async () => (await fixture.api.listChats()).chats;
  assert.deepEqual((await listed()).map(chat => chat.id), ["chat-new", "chat-middle", "chat-old"]);
  assert.deepEqual(await fixture.api.setChatPinned("chat-old", true), { ok: true, id: "chat-old", pinned: true });
  assert.deepEqual((await listed()).map(chat => chat.id), ["chat-old", "chat-new", "chat-middle"]);
  assert.equal((await listed())[0].pinned, true, "cached metadata retains pin state");
  assert.equal((await fixture.api.loadChat("chat-old")).chat.pinned, true);
  assert.equal((await fixture.api.setChatPinned("chat-middle", true)).ok, true);
  assert.deepEqual((await listed()).map(chat => chat.id), ["chat-middle", "chat-old", "chat-new"]);
  assert.equal((await fixture.api.setChatPinned("chat-old", false)).ok, true);
  assert.deepEqual((await listed()).map(chat => chat.id), ["chat-middle", "chat-new", "chat-old"]);
  const timestamp = "2026-09-04T10:00:00.000Z";
  const old = await fixture.read("chat-old");
  assert.equal((await fixture.api.saveChat({ ...old, lastMessageAt: timestamp })).ok, true);
  assert.deepEqual((await listed()).map(chat => chat.id), ["chat-middle", "chat-old", "chat-new"]);
  assert.equal((await listed())[1].lastMessageAt, timestamp);
  const badFrame = { ...fixture.event, senderFrame: { url: "https://example.test" } };
  assert.equal((await fixture.handlers.get("chat:set-pinned")(badFrame, "chat-old", true)).ok, false);
  assert.equal((await fixture.read("chat-old")).pinned, false);
});

test("real preload/main composer IPC creates a draft-only chat and reloads previews from drafts, pending entries and edits", async t => {
  const fixture = bootstrap(t);
  const state = composer();
  state.draft.attachments = [{ path: path.join(fixture.root, "draft.png"), name: "draft.png" }];
  state.queue.pending[0].attachments = [{ path: path.join(fixture.root, "queued.png"), name: "queued.png" }];
  state.edit = { index: 0, entry: { ...entry("editing"), attachments: [{ path: path.join(fixture.root, "edit.png"), name: "edit.png" }] },
    draft: { ...draft("Before editing"), attachments: [{ path: path.join(fixture.root, "previous.png"), name: "previous.png" }] } };
  assert.deepEqual(await fixture.api.saveChatComposerState("chat-unsaved", state, {
    createdAt: "2026-09-16T10:00:00.000Z", title: "Untrusted title", messages: [{ role: "user", content: "Never imported" }],
  }), { ok: true, id: "chat-unsaved", created: true, title: "Unsent text" });
  const created = await fixture.read("chat-unsaved");
  assert.equal(created.draftOnly, true);
  assert.deepEqual(created.messages, []);
  assert.equal(created.title, "Unsent text");
  assert.equal(created.createdAt, "2026-09-16T10:00:00.000Z");
  assert.deepEqual(created.composerState, state);
  assert.equal((await fixture.api.saveChat({
    id: "chat-saved", createdAt: "2026-09-16T10:00:00.000Z", ...selection,
    messages: [{ role: "user", content: "Saved chat" }],
  })).ok, true);
  const saved = await fixture.api.saveChatComposerState("chat-saved", state);
  assert.equal(saved.ok, true);
  assert.equal(saved.created, undefined);
  assert.deepEqual((await fixture.read("chat-saved")).messages, [{ role: "user", content: "Saved chat" }]);
  const loaded = await fixture.api.loadChat("chat-saved");
  assert.equal(loaded.ok, true);
  assert.deepEqual(loaded.chat.composerState, state);
  assert.deepEqual(fixture.previews.map(item => item.name), ["draft.png", "queued.png", "edit.png", "previous.png"]);
  const guard = fixture.handlers.get("chat:save-composer-state");
  const subframe = { ...fixture.event, senderFrame: { ...fixture.event.senderFrame } };
  assert.equal((await guard(subframe, "forbidden", state, {})).ok, false);
  const remoteSender = { mainFrame: { url: "https://example.com/" } };
  assert.equal((await guard({ sender: remoteSender, senderFrame: remoteSender.mainFrame }, "forbidden", state, {})).ok, false);
  assert.equal(fs.existsSync(path.join(fixture.project, "YAAM-data", "chats", "forbidden", "forbidden.json")), false);
});

test("real main/preload saves pasted pixels inside the originating project and uses native Paste for the textarea menu", async t => {
  const fixture = bootstrap(t);
  const bytes = await require("sharp")({ create: { width: 3, height: 2, channels: 3, background: "green" } }).png().toBuffer();
  const result = await fixture.api.storeChatPastedImage({ bytes: new Uint8Array(bytes), name: "Screenshot.png" });
  assert.equal(result.ok, true);
  assert.equal(path.dirname(result.file.path), path.join(fixture.project, "YAAM-data", ".attachments"));
  assert.equal((await require("sharp")(result.file.path).metadata()).width, 3);
  assert.deepEqual(fixture.previews, [result.file], "the newly saved image is authorized for this renderer's preview");
  assert.deepEqual((await fixture.api.listChats()).chats, [], "attachment files never become chat-history entries");
  fixture.api.pasteChatText();
  assert.equal(fixture.steps.at(-1), "native-paste", "native Paste preserves image clipboard data in the DOM paste event");
  vm.runInContext("projectRoot = null", fixture.context);
  assert.equal((await fixture.api.storeChatPastedImage({ bytes })).ok, false);
  assert.equal((await fsp.readdir(path.dirname(result.file.path))).length, 1, "no project means no additional file writes");
});

test("history IPC uses the complete saved draft selection without inheriting old effort or queued provider, and retains legacy selections", async t => {
  const fixture = bootstrap(t);
  const previous = { provider: "openai", model: "previous-model", effort: "high", permissionMode: "ask" };
  for (const id of ["chat-configured", "chat-empty-selection", "chat-legacy"]) {
    assert.equal((await fixture.api.saveChat({ id, ...previous, messages: [{ role: "user", content: id }] })).ok, true);
  }
  const state = composer();
  state.draft = { ...draft("Current unsent prompt"), provider: "claude", model: "claude-selected", effort: "" };
  assert.equal(state.queue.pending[0].provider, "grok", "queued entries retain their independent selection");
  assert.equal((await fixture.api.saveChatComposerState("chat-configured", state)).ok, true);
  const empty = { ...state, draft: { ...state.draft, provider: "", model: "", effort: "" } };
  assert.equal((await fixture.api.saveChatComposerState("chat-empty-selection", empty)).ok, true);
  const stored = await fixture.read("chat-configured");
  assert.equal(stored.provider, "openai", "the previous run's top-level selection remains on disk");
  assert.equal(stored.effort, "high");
  const history = await fixture.api.listChats();
  assert.equal(history.ok, true);
  const selected = id => {
    const item = history.chats.find(chat => chat.id === id);
    assert.ok(item, id);
    assert.equal(item.composerState, undefined, "history metadata does not expose draft or queue contents");
    return { provider: item.provider, model: item.model, effort: item.effort };
  };
  assert.deepEqual(selected("chat-configured"), { provider: "claude", model: "claude-selected", effort: "" });
  assert.deepEqual(selected("chat-empty-selection"), { provider: "", model: "", effort: "" }, "a draft selection is selected atomically, even when empty");
  assert.deepEqual(selected("chat-legacy"), { provider: "openai", model: "previous-model", effort: "high" });
  assert.deepEqual(await fixture.read("chat-configured"), stored, "reading history does not alter the selection or pending queue");
  assert.equal(fixture.runs.length, 0, "listing closed chats never starts their provider");
});

test("history flags a failed last assistant turn without exposing messages", async t => {
  const fixture = bootstrap(t);
  const failed = "chat-failed";
  const ok = "chat-ok";
  assert.equal((await fixture.api.saveChat({
    id: failed, ...selection, messages: [
      { role: "user", content: "Hello" },
      { role: "assistant", content: "Failed to authenticate", status: "error",
        error: { key: "Execution failed.", detail: "Failed to authenticate" } },
    ],
  })).ok, true);
  assert.equal((await fixture.api.saveChat({
    id: ok, ...selection, messages: [
      { role: "user", content: "Hello" },
      { role: "assistant", content: "Hi", status: "complete" },
    ],
  })).ok, true);
  const listing = await fixture.api.listChats();
  const broken = listing.chats.find(chat => chat.id === failed);
  const ready = listing.chats.find(chat => chat.id === ok);
  assert.equal(broken.error, true);
  assert.equal(broken.messages, undefined, "history metadata does not expose transcript bodies");
  assert.equal(ready.error, undefined);
});

test("history IPC reads every chat in parallel and lists its saved work as counts, never its text", async t => {
  const fixture = bootstrap(t);
  const ids = Array.from({ length: 40 }, (_, index) => `chat-bulk-${String(index).padStart(2, "0")}`);
  for (const [index, id] of ids.entries()) {
    assert.equal((await fixture.api.saveChat({ id, ...selection, lastMessageAt: new Date(Date.UTC(2026, 8, 1, 10, index)).toISOString(),
      messages: [{ role: "user", content: `Title of ${id}` }, ...(index === 2 ? [{ role: "assistant", content: "Partial",
        status: "running", subagents: [{ id: "agent-crashed", title: "SECRET AGENT", status: "running" }] }] : [])],
      ...(index % 2 ? { tasks: [{ id: "task-a", text: "SECRET TASK", done: index % 4 === 1 }, { id: "task-b", text: "Other", done: false }] } : {}),
    })).ok, true);
  }
  const state = composer();
  state.draft.attachments = [{ name: "notes.txt", path: path.join(fixture.root, "notes.txt") }];
  assert.equal((await fixture.api.saveChatComposerState("chat-bulk-00", state)).ok, true);
  const broken = path.join(fixture.project, "YAAM-data", "chats", "chat-broken");
  fs.mkdirSync(broken, { recursive: true });
  fs.writeFileSync(path.join(broken, "chat-broken.json"), "{broken");

  const listing = await fixture.api.listChats();
  assert.equal(listing.ok, true);
  assert.deepEqual(listing.chats.map(chat => chat.id), [...ids].reverse(), "every valid chat, newest first");
  const summary = id => listing.chats.find(chat => chat.id === id).state;
  assert.deepEqual(summary("chat-bulk-00"), { draft: true, attachments: 1, queued: 1, paused: true });
  assert.deepEqual(summary("chat-bulk-01"), { tasks: { done: 1, total: 2 } });
  assert.deepEqual(summary("chat-bulk-03"), { tasks: { done: 0, total: 2 } });
  // The main process reports what the file says; a window without the chat's
  // live run shows that subagent as interrupted (chat-state-summary.js settled).
  assert.deepEqual(summary("chat-bulk-02"), { subagents: { completed: 0, running: 1, waiting: 0, failed: 0, total: 1 } });
  assert.deepEqual(summary("chat-bulk-04"), {});
  assert.doesNotMatch(JSON.stringify(listing), /SECRET|Unsent text|Queued but not sent|notes\.txt/);
  assert.equal(fs.readFileSync(path.join(broken, "chat-broken.json"), "utf8"), "{broken");

  // Cached rows follow later saves: the sent draft and its queue disappear.
  const empty = { ...state, draft: draft(""), queue: { paused: false, pending: [] } };
  assert.equal((await fixture.api.saveChatComposerState("chat-bulk-00", empty)).ok, true);
  const next = await fixture.api.listChats();
  assert.deepEqual(next.chats.find(chat => chat.id === "chat-bulk-00").state, {});
  assert.deepEqual(next.chats.find(chat => chat.id === "chat-bulk-01").state, { tasks: { done: 1, total: 2 } });
  assert.equal(fixture.runs.length, 0, "listing never starts a provider");
});

test("erasing a draft evicts its history and prefetch entries without retiring the pane or removing other files", async t => {
  const { api, project, dialogs } = bootstrap(t);
  const id = "chat-erasable";
  const state = { ...composer(), queue: { paused: false, pending: [] } };
  const clear = () => api.saveChatComposerState(id, { ...state, draft: draft("") }, { discardIfEmpty: true });
  assert.equal((await api.saveChatComposerState(id, state)).created, true);
  assert.equal((await api.listChats()).chats.length, 1);
  const cached = await api.loadChat(id, { prefetch: true });
  assert.ok(cached.cacheVersion);
  const home = path.join(project, "YAAM-data", "chats", id);
  const keep = path.join(home, "tmp", "keep.txt");
  await fsp.writeFile(keep, "other file");
  assert.deepEqual(await clear(), { ok: true, id, discarded: true });
  const history = await api.listChats();
  assert.deepEqual(history.chats, []);
  assert.deepEqual(history.existingIds, []);
  assert.equal((await api.loadChat(id, { ifVersion: cached.cacheVersion })).missing, true);
  assert.equal(await fsp.readFile(keep, "utf8"), "other file");
  assert.equal((await api.saveChatComposerState(id, { ...state, draft: draft("New draft") })).created, true);
  assert.equal((await api.loadChat(id)).chat.composerState.draft.text, "New draft");
  const { folder } = await api.createChatFolder("Kept");
  assert.equal((await api.moveChatFolderItem("chat", id, folder.id)).ok, true);
  assert.equal((await clear()).discarded, undefined, "placing a draft in a folder retains the chat");
  assert.equal((await api.loadChat(id)).chat.composerState.draft.text, "");
  assert.equal((await api.listChatFolders()).placements[id], folder.id);
  assert.deepEqual(dialogs, []);
});

test("history/load cache versions follow draft, scroll and rename commits even when updatedAt stays unchanged", async t => {
  const fixture = bootstrap(t);
  const id = "chat-versioned";
  assert.equal((await fixture.api.saveChat({ id, ...selection, messages: [{ role: "user", content: "First prompt" }] })).ok, true);
  const original = await fixture.read(id);
  const version = async () => {
    const listing = (await fixture.api.listChats()).chats.find(item => item.id === id);
    const loaded = await fixture.api.loadChat(id);
    assert.equal(typeof listing.cacheVersion, "string");
    assert.equal(listing.cacheBytes, (await fsp.stat(path.join(fixture.project, "YAAM-data", "chats", id, `${id}.json`))).size,
      "prefetch can reject oversized transcripts before sending them through IPC");
    assert.equal(loaded.cacheVersion, listing.cacheVersion, "list and load describe the same stored bytes");
    assert.equal(loaded.chat.cacheVersion, undefined, "cache metadata is not part of a chat snapshot");
    assert.equal((await fixture.read(id)).cacheVersion, undefined);
    assert.equal((await fixture.read(id)).cacheBytes, undefined);
    return listing.cacheVersion;
  };
  let previous = await version();
  const position = { version: 1, scrollTop: 120, atBottom: false };
  for (const change of [
    () => fixture.api.saveChatReadingPosition(id, position),
    () => fixture.api.saveChatComposerState(id, composer()),
    () => fixture.api.renameChat(id, "Renamed without a new prompt"),
  ]) {
    assert.equal((await change()).ok, true);
    assert.equal((await fixture.read(id)).updatedAt, original.updatedAt);
    const current = await version();
    assert.notEqual(current, previous, "metadata mutations must invalidate prefetched chat contents");
    previous = current;
  }
  assert.equal((await fixture.api.saveChatReadingPosition(id, position)).ok, true);
  assert.equal(await version(), previous, "a no-op view-state save keeps the stable version");
});

test("history/load omit cache versions when an atomic replacement races the transcript read", async t => {
  let replace = null;
  const fixture = bootstrap(t, { afterWorkerRead: async filename => {
    if (replace && filename === replace.filename) {
      const action = replace; replace = null;
      await fsp.writeFile(`${filename}.replacement`, JSON.stringify(action.data));
      await fsp.rename(`${filename}.replacement`, filename);
    }
  } });
  const id = "chat-replaced", filename = path.join(fixture.project, "YAAM-data", "chats", id, `${id}.json`);
  assert.equal((await fixture.api.saveChat({ id, ...selection, messages: [{ role: "user", content: "Initial prompt" }] })).ok, true);
  await fixture.api.listChats();
  const stored = await fixture.read(id);
  replace = { filename, data: { ...stored, title: "Replaced during load" } };
  const racedLoad = await fixture.handlers.get("chat:load")(fixture.event, id);
  assert.equal(racedLoad.ok, true);
  assert.equal(racedLoad.chat.title, stored.title);
  assert.equal(racedLoad.cacheVersion, undefined, "old bytes must not receive the replacement's version");
  replace = { filename, data: { ...stored, title: "Replaced during list" } };
  const racedList = (await fixture.api.listChats()).chats.find(item => item.id === id);
  assert.equal(racedList.title, "Replaced during load");
  assert.equal(racedList.cacheVersion, undefined);
  assert.equal(racedList.cacheBytes, undefined, "a stale snapshot cannot advertise the replacement's size");
  const stable = await fixture.api.loadChat(id);
  assert.equal(stable.chat.title, "Replaced during list");
  assert.equal(typeof stable.cacheVersion, "string");
});

test("conditional chat loads validate a preloaded snapshot without transporting it and detect edits or deletion", async t => {
  let reads = 0;
  const fixture = bootstrap(t, { afterWorkerRead: async () => { reads++; } });
  const id = "chat-preloaded";
  assert.equal((await fixture.api.saveChat({ id, ...selection, messages: [{ role: "user", content: "Initial prompt" }] })).ok, true);
  const initial = await fixture.api.loadChat(id);
  assert.equal(initial.ok, true); assert.equal(typeof initial.cacheVersion, "string");
  const before = reads;
  assert.deepEqual(await fixture.api.loadChat(id, { ifVersion: initial.cacheVersion }),
    { ok: true, unchanged: true, cacheVersion: initial.cacheVersion });
  assert.equal(reads, before, "unchanged snapshots need neither a worker read nor a cloned transcript");
  const filename = path.join(fixture.project, "YAAM-data", "chats", id, `${id}.json`);
  await fsp.writeFile(`${filename}.replacement`, JSON.stringify({ ...initial.chat, title: "Imported replacement" }));
  await fsp.rename(`${filename}.replacement`, filename);
  const changed = await fixture.api.loadChat(id, { ifVersion: initial.cacheVersion });
  assert.equal(changed.ok, true); assert.equal(changed.unchanged, undefined);
  assert.equal(changed.chat.title, "Imported replacement");
  assert.notEqual(changed.cacheVersion, initial.cacheVersion);
  await fsp.unlink(filename);
  assert.equal((await fixture.api.loadChat(id, { ifVersion: changed.cacheVersion })).missing, true);
});

test("an immediate reopen from the home screen waits for the previous project lock", async t => {
  const { context, project, currentProject } = bootstrap(t);
  const started = Promise.withResolvers();
  const released = Promise.withResolvers();
  let opens = 0;
  context.fixtureLock.release = async () => { started.resolve(); await released.promise; };
  context.prepareProject = async (_window, folder) => { opens++; return folder; };
  const closing = context.closeProject();
  await started.promise;
  assert.equal(currentProject(), null);
  const opening = context.openProjectAt(null, project);
  assert.equal(opens, 0);
  released.resolve();
  assert.equal(await closing, true);
  assert.equal(await opening, project);
  assert.equal(opens, 1);
});

test("quit and project transitions freeze queued prompts before Stop and finish persistence before exit or root replacement", async t => {
  for (const action of ["quit", "close", "open", "create"]) {
    const fixture = bootstrap(t);
    if (action === "quit") await fixture.context.requestQuit();
    if (action === "close") await fixture.context.closeProject();
    if (action === "open") await fixture.context.openProjectAt(null, fixture.nextProject);
    if (action === "create") await fixture.context.createProject(fixture.event);
    assert.deepEqual(fixture.dialogs, [], action);
    const { steps } = fixture;
    assert.ok(steps.indexOf("freeze") < steps.indexOf("stop"), `${action}: freeze precedes provider shutdown`);
    assert.ok(steps.indexOf("stop") < steps.indexOf("flush"), `${action}: final capture follows shutdown`);
    assert.ok(steps.indexOf("flush") < steps.lastIndexOf("drain"), `${action}: final state commits before leaving`);
    assert.equal((await fixture.read("chat-saved")).composerState.draft.text, "Final saved draft", action);
    assert.ok(steps.indexOf("flush") < steps.indexOf("close-terminals"), `${action}: terminal sessions end after the final capture`);
    if (action === "quit") assert.ok(steps.indexOf("close-terminals") < steps.indexOf("exit:0"));
    if (action === "close") { assert.ok(steps.lastIndexOf("drain") < steps.indexOf("load-index")); assert.ok(steps.indexOf("close-terminals") < steps.indexOf("load-index")); assert.equal(fixture.currentProject(), null); }
    if (action === "open" || action === "create") assert.equal(fixture.currentProject(), fixture.nextProject);
    if (action !== "quit") assert.ok(steps.indexOf("unlock:" + fixture.project) > steps.indexOf("flush"));
    assert.equal(steps.includes("cancel-close"), false, action);
  }
});

test("a live renderer save failure cancels quit and project changes, shows an error and unfreezes the composer", async t => {
  for (const action of ["quit", "close", "open", "create"]) for (const failFlush of [1, 2]) {
    const fixture = bootstrap(t, { failFlush });
    if (action === "quit") await fixture.context.requestQuit();
    if (action === "close") await fixture.context.closeProject();
    if (action === "open") await fixture.context.openProjectAt(null, fixture.nextProject);
    if (action === "create") await fixture.context.createProject(fixture.event);
    assert.equal(fixture.currentProject(), fixture.project, `${action}/${failFlush}: retain original project`);
    assert.equal(fixture.steps.some(step => step.startsWith("exit:")), false);
    assert.equal(fixture.steps.includes("load-index"), false);
    assert.equal(fixture.steps.includes("unlock:" + fixture.project), false);
    assert.equal(fixture.steps.includes("unlock:" + fixture.nextProject), action === "open" || action === "create");
    assert.equal(fixture.steps.includes("cancel-close"), true);
    assert.equal(fixture.steps.includes("stop"), failFlush === 2);
    assert.equal(fixture.dialogs.length, 1);
    assert.equal(fixture.dialogs[0].type, "error");
    assert.equal(fixture.dialogs[0].message, "Could not save the chat.");
    assert.equal(vm.runInContext("chatTransitions", fixture.context), 0);
  }
});

test("failed cooperative Stop falls back to verified force stop and preserves queued prompts", async t => {
  for (const options of [{ failStop: true }, { failCodeStop: true }]) {
    const fixture = bootstrap(t, options);
    await fixture.context.requestQuit();
    assert.equal(fixture.steps.includes('force-stop'), true);
    assert.equal(fixture.steps.includes('exit:0'), true);
    assert.equal(fixture.dialogs.length, 0);
    const state = (await fixture.read('chat-saved')).composerState;
    assert.equal(state.queue.paused, true);
    assert.equal(state.queue.pending.length, 1);
  }
});

test("unverifiable force stop cancels leaving and keeps queued prompts recoverable", async t => {
  for (const options of [{ failStop: true }, { failCodeStop: true }]) {
    const fixture = bootstrap(t, { ...options, failForceStop: true });
    await fixture.context.requestQuit();
    assert.equal(fixture.currentProject(), fixture.project);
    assert.equal(fixture.steps.some(step => step.startsWith("exit:")), false);
    assert.equal(fixture.steps.includes("cancel-close"), true);
    assert.equal(fixture.steps.includes("flush"), false);
    assert.equal(fixture.dialogs.length, 1);
    const state = (await fixture.read("chat-saved")).composerState;
    assert.equal(state.queue.paused, true);
    assert.equal(state.queue.pending.length, 1);
  }
});

test("real chat IPC assigns identifiers during composition and localizes history without mutating identity or dates", async t => {
  const fixture = bootstrap(t, {identifierWords: ["pineapple", "dolphin"]});
  vm.runInContext(`chatWordlists = {words:['pineapple','dolphin'],lists:{en:['pineapple','dolphin'],it:['ananas','delfino'],fr:['ananas','dauphin']}};
    generalSettings = {language:'it'}; languages = ['it','en','fr'].map(id => ({id,lang_name:id,translations:{}})); applyAboutPanel = () => {};`, fixture.context);
  const createdAt = "2026-09-01T10:00:00.000Z";
  assert.deepEqual(await fixture.api.saveChatComposerState("chat-first", composer(), { createdAt }),
    { ok: true, id: "chat-first", created: true, title: "Unsent text" });
  const draftHistory = await fixture.api.listChats();
  assert.equal(draftHistory.ok, true);
  assert.equal(draftHistory.chats.length, 1);
  assert.equal(draftHistory.chats[0].id, "chat-first");
  assert.deepEqual(draftHistory.chats[0].identifier, {word: "pineapple", suffix: "1"});
  assert.equal(draftHistory.chats[0].identifierLabel, "ananas");
  const first = await fixture.api.saveChat({ id: "chat-first", createdAt, messages: [{ role: "user", content: "Same title" }] });
  const second = await fixture.api.saveChat({ id: "chat-second", createdAt, messages: [{ role: "user", content: "Same title" }] });
  assert.deepEqual(first.identifier, { word: "pineapple", suffix: "1" });
  assert.deepEqual(second.identifier, { word: "dolphin", suffix: "1" });
  const snapshot = await fixture.read("chat-first");
  const italian = await fixture.api.listChats();
  assert.deepEqual(italian.chats.map(chat => chat.identifierLabel).sort(), ["ananas", "delfino"]);
  assert.equal((await fixture.api.setLanguage("en")).language, "en");
  const english = await fixture.api.listChats();
  assert.deepEqual(english.chats.map(chat => chat.identifierLabel).sort(), ["dolphin", "pineapple"]);
  assert.deepEqual(await fixture.read("chat-first"), snapshot, "language switches only change the display");
  await fixture.api.renameChat("chat-first", "Custom title");
  const renamed = await fixture.api.loadChat("chat-first");
  assert.deepEqual(renamed.chat.identifier, first.identifier);
  assert.equal(renamed.chat.createdAt, createdAt);
  assert.equal(renamed.chat.updatedAt, snapshot.updatedAt);
  assert.equal(renamed.chat.title, "Custom title");
  assert.equal((await fixture.api.deleteChat("chat-first")).ok, true);
  const reused = await fixture.api.saveChat({ id: "chat-third", messages: [{ role: "user", content: "New title" }] });
  assert.deepEqual(reused.identifier, first.identifier);
  const refused = await fixture.api.saveChat({ id: "chat-fourth", messages: [{ role: "user", content: "Another title" }] });
  assert.equal(refused.ok, false);
  assert.equal(refused.errorKey, "All chat identifiers are in use. Delete some chats before creating a new one.");
  assert.equal((await fixture.api.setLanguage("fr")).language, "fr");
  const french = await fixture.api.listChats();
  assert.deepEqual(french.chats.map(chat => chat.identifierLabel).sort(), ["ananas", "dauphin"]);
});

test("real rename IPC atomically edits identifiers and colors, validates aliases and preserves custom metadata through later saves", async t => {
  const fixture = bootstrap(t);
  vm.runInContext(`chatWordlists = {words:['pineapple','dolphin'],lists:{en:['pineapple','dolphin'],it:['ananas','delfino'],fr:['ananas','dauphin']}};
    generalSettings = {language:'it'}; languages = ['it','en','fr'].map(id => ({id,lang_name:id,translations:{}})); applyAboutPanel = () => {};`, fixture.context);
  const source = { id: "chat-editable", createdAt: "2026-09-01T10:00:00.000Z", messages: [{ role: "user", content: "Original title" }] };
  await fixture.api.saveChat(source);
  await fixture.api.saveChat({ ...source, id: "chat-other" });
  const before = await fixture.read(source.id);
  assert.match(before.identifierColor, /^#[0-9a-f]{6}$/);
  const duplicate = await fixture.api.renameChat(source.id, "Do not save this", { identifier: "DAUPHIN", identifierColor: "#123456" });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.errorField, "identifier");
  assert.deepEqual(await fixture.read(source.id), before);
  const invalid = await fixture.api.renameChat(source.id, "Do not save this", { identifier: "Has spaces" });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.errorField, "identifier");
  assert.deepEqual(await fixture.read(source.id), before);
  const changed = await fixture.api.renameChat(source.id, "Edited title", { identifier: "Project42", identifierColor: "#2F81BC" });
  assert.equal(changed.ok, true);
  assert.deepEqual(changed.identifier, { custom: "Project42" });
  assert.equal(changed.identifierColor, "#2f81bc");
  const edited = await fixture.read(source.id);
  assert.deepEqual(edited, { ...before, title: "Edited title", titleEdited: true, identifier: { custom: "Project42" }, identifierColor: "#2f81bc" });
  for (const language of ["it", "en", "fr"]) {
    await fixture.api.setLanguage(language);
    const item = (await fixture.api.listChats()).chats.find(chat => chat.id === source.id);
    assert.equal(item.identifierLabel, "Project42");
    assert.equal(item.identifierColor, "#2f81bc");
  }
  const stale = await fixture.api.saveChat({ ...before, messages: [...before.messages, { role: "assistant", content: "Later answer", status: "complete" }] });
  assert.deepEqual(stale.identifier, { custom: "Project42" });
  assert.equal(stale.identifierColor, "#2f81bc");
  const loaded = await fixture.api.loadChat(source.id);
  assert.deepEqual(loaded.chat.identifier, changed.identifier);
  assert.equal(loaded.chat.identifierColor, changed.identifierColor);
  assert.equal(loaded.chat.title, "Edited title");
  assert.equal(loaded.chat.messages.length, 2);
  const guard = fixture.handlers.get("chat:rename");
  const subframe = { ...fixture.event, senderFrame: { ...fixture.event.senderFrame } };
  assert.equal((await guard(subframe, source.id, "Not allowed", { identifier: "NewId42", identifierColor: "#123456" })).ok, false);
  assert.deepEqual((await fixture.read(source.id)).identifier, changed.identifier);
});

test("real main/preload delivers only scoped chat contacts, keeps both notices durable and claims the recipient once", async t => {
  const fixture = bootstrap(t);
  const { api } = fixture;
  for (const id of ["chat-source", "chat-target", "chat-unknown"]) {
    assert.equal((await api.saveChat({ id, ...selection, messages: [{ role: "user", content: id }] })).ok, true);
  }
  const chats = (await api.listChats()).chats;
  const target = chats.find(item => item.id === "chat-target");
  const payload = { conversationId: "chat-source", requestId: "run-source", sourceQueueEntryId: "turn-source",
    chatTargets: [{ id: target.id, identifierLabel: target.identifierLabel }], prompt: "Ask the other agent" };
  await api.runChat(payload);
  const scope = fixture.runs.at(-1).scope;
  assert.equal((await scope.sendMessage({ targetId: "chat-unknown", content: "Forbidden" })).ok, false);
  const sent = await scope.sendMessage({ targetId: "chat-target", content: "Agent-composed message" });
  assert.equal(sent.ok, true);
  assert.equal(sent.transfer.sourceId, "chat-source");
  assert.equal(sent.transfer.targetId, "chat-target");
  assert.equal(sent.transfer.sourceQueueEntryId, "turn-source");
  const repeat = await scope.sendMessage({ targetId: "chat-target", content: "Agent-composed message" });
  assert.equal(repeat.transfer.id, sent.transfer.id);
  assert.equal((await api.listChats()).chats.length, 3, "the private ledger is never a history chat");
  for (const id of ["chat-source", "chat-target"]) {
    assert.deepEqual((await api.loadChat(id)).chat.correspondence, [sent.transfer]);
  }
  assert.deepEqual((await api.loadChat("chat-unknown")).chat.correspondence, []);
  await api.saveChat({ id: "chat-source", ...selection, messages: [{ role: "user", content: "Later snapshot" }] });
  assert.equal((await api.listChatMessages("chat-source")).transfers.length, 1);
  assert.equal((await api.claimChatMessage(sent.transfer.id, "chat-unknown", "receiver-run")).ok, false);
  const claim = await api.claimChatMessage(sent.transfer.id, "chat-target", "receiver-run");
  assert.equal(claim.claimed, true);
  assert.equal(claim.transfer.ownerId, fixture.event.sender.id);
  assert.equal((await api.claimChatMessage(sent.transfer.id, "chat-target", "receiver-run-2")).claimed, false);
  const completed = await api.settleChatMessage(sent.transfer.id, "chat-target", "receiver-run", "complete");
  assert.equal(completed.transfer.status, "complete");
  const subframe = { ...fixture.event, senderFrame: { ...fixture.event.senderFrame } };
  assert.equal((await fixture.handlers.get("chat:messages")(subframe)).ok, false);
  assert.equal((await fixture.handlers.get("chat:claim-message")(subframe, sent.transfer.id, "chat-target", "forged")).ok, false);
  assert.equal((await fixture.handlers.get("chat:settle-message")(subframe, sent.transfer.id, "chat-target", "receiver-run", "complete")).ok, false);

  await api.runChat({ ...payload, requestId: "later-source" });
  const later = await fixture.runs.at(-1).scope.sendMessage({ targetId: "chat-target", content: "Another delivery" });
  assert.equal((await api.claimChatMessage(later.transfer.id, "chat-target", "interrupted-receiver")).claimed, true);
  fixture.event.sender.emit("render-process-gone", {}, { reason: "crashed" });
  const recovered = (await api.listChatMessages("chat-target")).transfers.find(item => item.id === later.transfer.id);
  assert.equal(recovered.status, "pending", "same-process renderer restart resets its abandoned claim after Stop");
  assert.equal(recovered.interrupted, true);
  assert.equal(recovered.ownerId, undefined);
});


test("folder pin crosses real preload and IPC with type and sender validation", async t => {
  const fixture = bootstrap(t);
  const created = await fixture.api.createChatFolder("Pinned folder", "");
  assert.equal(created.ok, true);
  const id = created.folder.id;
  assert.deepEqual(await fixture.api.setChatFolderPinned(id, true), { ok: true, pinned: true });
  assert.equal((await fixture.api.listChatFolders()).folders[0].pinned, true);
  assert.equal((await fixture.api.setChatFolderPinned(id, "false")).ok, false);
  assert.equal((await fixture.handlers.get("chat-folders:set-pinned")(
    { ...fixture.event, senderFrame: { ...fixture.event.senderFrame } }, id, false)).ok, false);
  const remote = { mainFrame: { url: "https://example.com/" } };
  assert.equal((await fixture.handlers.get("chat-folders:set-pinned")(
    { sender: remote, senderFrame: remote.mainFrame }, id, false)).ok, false);
  assert.equal((await fixture.api.listChatFolders()).folders[0].pinned, true);
  assert.deepEqual(await fixture.api.setChatFolderPinned(id, false), { ok: true, pinned: false });
});
