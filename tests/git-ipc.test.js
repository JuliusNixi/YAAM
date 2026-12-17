const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { pathToFileURL } = require("node:url");
const { execFileSync } = require("node:child_process");
const paths = require("../src/main/paths");
const { registerGitIpc, QUERIES, ACTIONS } = require("../src/main/git-ipc");
const { createGit, ERRORS } = require("../src/main/git");
const preloadSource = fs.readFileSync(paths.PRELOAD, "utf8");

let hasGit = true;
try { execFileSync("git", ["--version"]); } catch { hasGit = false; }
const withGit = { skip: hasGit ? false : "git is not installed" };

// The real preload talks to the real handlers through an in-memory IPC pair.
async function bridge(t, { open = true } = {}) {
  const project = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "YAAM-git-ipc-")));
  t.after(() => fsp.rm(project, { recursive: true, force: true }));
  await fsp.mkdir(path.join(project, "codebase"));
  const home = path.join(project, "home");
  await fsp.mkdir(home);
  const env = { ...process.env, HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Tester", GIT_AUTHOR_EMAIL: "tester@example.com",
    GIT_COMMITTER_NAME: "Tester", GIT_COMMITTER_EMAIL: "tester@example.com" };
  const handlers = new Map(), watchers = [];
  const ipcMain = Object.assign(new EventEmitter(), { handle: (name, handler) => handlers.set(name, handler) });
  let projectRoot = open ? project : null;
  const git = createGit({ getProjectRoot: () => projectRoot, env });
  const fileSystem = { watch(dir, options, listener) {
    if (!fs.existsSync(dir)) throw new Error("ENOENT");
    const watcher = Object.assign(new EventEmitter(), { dir, options, listener, closed: false, close() { this.closed = true; } });
    watchers.push(watcher);
    return watcher;
  } };
  registerGitIpc({ ipcMain, git, getProjectRoot: () => projectRoot, projectPage: paths.rendererFile("project.html"), fileSystem, debounceMs: 5 });
  function makeSender(id, url) {
    const sender = Object.assign(new EventEmitter(), { id, sent: [], isDestroyed: () => false, send(channel, payload) { this.sent.push([channel, payload]); } });
    sender.mainFrame = { url };
    return sender;
  }
  const sender = makeSender(7, pathToFileURL(paths.rendererFile("project.html")).href);
  const event = { sender, senderFrame: sender.mainFrame };
  function expose(from) {
    let api;
    const ipcRenderer = new EventEmitter();
    ipcRenderer.invoke = (channel, ...args) => Promise.resolve(handlers.get(channel)(from, ...structuredClone(args))).then((value) => structuredClone(value));
    ipcRenderer.send = (channel, ...args) => ipcMain.emit(channel, from, ...structuredClone(args));
    vm.runInNewContext(preloadSource, { process: { platform: process.platform }, require: () => ({ ipcRenderer, webUtils: {}, contextBridge: { exposeInMainWorld(_name, exposed) { api = exposed; } } }) });
    return { api, ipcRenderer };
  }
  const write = (rel, content) => fs.writeFileSync(path.join(project, "codebase", rel), content);
  return { project, git, watchers, sender, event, makeSender, expose, write, ...expose(event), setProject: (value) => { projectRoot = value; } };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("the preload API reads and changes the repository of the codebase through the two channels", withGit, async (t) => {
  const f = await bridge(t);
  const { api } = f;
  assert.deepEqual(await api.gitQuery("repository"), { ok: true, git: true, repository: false });
  assert.deepEqual(await api.gitAction("init"), { ok: true });
  f.write("a.txt", "a\n");
  assert.deepEqual((await api.gitQuery("status")).unstaged, [{ path: "a.txt", status: "U", untracked: true }]);
  assert.deepEqual(await api.gitAction("stage", { paths: ["a.txt"] }), { ok: true, output: "" });
  const commit = await api.gitAction("commit", { message: "first" });
  assert.equal(commit.ok, true);
  const log = await api.gitQuery("log", { limit: 10 });
  assert.deepEqual(log.commits.map((item) => item.subject), ["first"]);
  assert.deepEqual(await api.gitQuery("showFile", { rev: "HEAD", path: "a.txt" }), { ok: true, missing: false, content: "a\n" });
  assert.deepEqual((await api.gitQuery("branches")).local.map((branch) => branch.name), ["main"]);
  assert.deepEqual(await api.gitQuery("commit"), { ok: false, errorKey: ERRORS.failed }, "actions are not queries");
  assert.deepEqual(await api.gitAction("status"), { ok: false, errorKey: ERRORS.failed }, "queries are not actions");
  assert.deepEqual(await api.gitAction("run", { args: ["rm", "-rf", "/"] }), { ok: false, errorKey: ERRORS.failed }, "unknown operations never reach git");
  assert.ok(QUERIES.includes("status") && ACTIONS.includes("push"));
});

test("only the project page may use the channels, and the .git watcher follows the page", withGit, async (t) => {
  const f = await bridge(t);
  const { api, sender, watchers } = f;
  const preview = f.makeSender(8, pathToFileURL(paths.rendererFile("preview.html")).href);
  const other = f.expose({ sender: preview, senderFrame: preview.mainFrame }).api;
  assert.deepEqual(await other.gitQuery("repository"), { ok: false, errorKey: ERRORS.repository });
  assert.deepEqual(await other.gitAction("init"), { ok: false, errorKey: ERRORS.repository });
  const subframe = f.expose({ sender, senderFrame: { url: sender.mainFrame.url } }).api;
  assert.deepEqual(await subframe.gitQuery("status"), { ok: false, errorKey: ERRORS.repository }, "frames of the page are not the page");
  // No repository yet: watching is harmless and starts nothing.
  const changes = [];
  const stop = api.onGitChanged(() => changes.push(Date.now()));
  assert.equal(watchers.length, 0);
  await api.gitAction("init");
  stop();
  const stopAgain = api.onGitChanged(() => changes.push(Date.now()));
  assert.equal(watchers.length, 1);
  assert.equal(watchers[0].dir, path.join(f.project, "codebase", ".git"));
  watchers[0].listener("change", "index.lock");
  await wait(20);
  assert.equal(sender.sent.length, 0, "lock files are ignored");
  watchers[0].listener("change", "HEAD");
  watchers[0].listener("change", "refs/heads/main");
  await wait(20);
  assert.deepEqual(sender.sent, [["git:changed", undefined]], "changes are delivered once per burst");
  f.ipcRenderer.emit("git:changed", {});
  assert.equal(changes.length, 1);
  sender.emit("did-start-navigation", {}, "file:///index.html", false, true);
  assert.equal(watchers[0].closed, true, "leaving the page closes the watcher");
  stopAgain();
  f.setProject(null);
  assert.deepEqual(await api.gitQuery("status"), { ok: false, errorKey: ERRORS.repository });
});
