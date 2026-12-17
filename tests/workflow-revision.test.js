const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createInterface } = require("node:readline");
const vm = require("node:vm");
const { JSDOM } = require("jsdom");
const { resolvePythonAsync } = require("../src/main/engine");
const { connect } = require("../src/main/engine-http");
const { ENGINE_CWD, PRELOAD, rendererFile } = require("../src/main/paths");
const { registerWorkflowProjectIpc } = require("../src/main/workflow-project-ipc");
const it = require("./flat-translations.cjs").it;

async function openEditor(t, root, engineService) {
  const dom = new JSDOM(await fs.readFile(rendererFile("project.html"), "utf8"), {
    runScripts: "outside-only", pretendToBeVisual: true, url: "https://fixture.invalid/project.html",
  });
  t.after(() => dom.window.close());
  const handlers = new Map();
  const loaded = Promise.withResolvers();
  const state = { dirty: false, dialogs: [], copied: [], response: 0 };
  registerWorkflowProjectIpc({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    BrowserWindow: { fromWebContents: () => dom.window },
    dialog: { showMessageBox: async (_win, options) => {
      state.dialogs.push(options);
      return { response: state.response };
    } },
    clipboard: { writeText: (text) => state.copied.push(text) },
    t: (key) => it[key] ?? key, engineService, getProjectRoot: () => root,
  });
  const ipcRenderer = {
    on() {},
    async invoke(channel, ...args) {
      const reply = await handlers.get(channel)({ sender: {} }, ...structuredClone(args));
      if (channel === "project:save" && state.onReceipt) await state.onReceipt();
      return structuredClone(reply);
    },
    send(channel, value) {
      assert.equal(channel, "project:dirty");
      state.dirty = value;
      loaded.resolve();
    },
  };
  const contextBridge = { exposeInMainWorld(_name, { getProject, saveProject, setProjectDirty }) {
    dom.window.YAAM = { getProject, saveProject, setProjectDirty };
  } };
  vm.runInNewContext(await fs.readFile(PRELOAD, "utf8"), {
    process: { platform: process.platform }, require: () => ({ contextBridge, ipcRenderer }),
  });
  dom.window.t = key => it[key] ?? key;
  // JSDOM omits these browser layout and DOM movement APIs.
  const element = dom.window.HTMLElement.prototype;
  element.scrollIntoView ??= () => {};
  element.moveBefore ??= element.insertBefore;
  for (const script of ["markdown", "kb-explorer", "pane-layout", "project-sections", "workflow"]) {
    dom.window.eval(await fs.readFile(rendererFile("js/" + script + ".js"), "utf8"));
  }
  await loaded.promise;
  return Object.assign(state, {
    add: kind => dom.window.document.getElementById("add-" + kind + "-point").click(),
    has: kind => Boolean(dom.window.document.querySelector(".workflow-" + kind)),
    save: () => dom.window.saveWorkflowProject(),
    legacySave: workflow => ipcRenderer.invoke("project:save", workflow),
  });
}

test("two workflow editors preserve both graphs and use each successful receipt for the next save", { timeout: 15000 }, async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "yaam-workflow-revision-"));
  const root = path.join(folder, "project");
  const profile = path.join(folder, "profile");
  await fs.mkdir(profile);
  const token = randomBytes(32).toString("hex");
  const daemon = spawn(await resolvePythonAsync(), ["-u", "-m", "engine.service_http", "--port", "0"], {
    cwd: ENGINE_CWD, env: { ...process.env, HOME: profile, USERPROFILE: profile, TMPDIR: folder,
      PYTHONDONTWRITEBYTECODE: "1", YAAM_ENGINE_TOKEN: token }, stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(daemon, "close");
  const lines = createInterface({ input: daemon.stdout });
  const clients = [];
  t.after(async () => {
    for (const client of clients) client.close();
    lines.close();
    daemon.kill();
    const [code] = await exited;
    await fs.rm(folder, { recursive: true, force: true });
    assert.equal(code, 0);
  });
  const [line] = await Promise.race([once(lines, "line"), exited.then(() => { throw Error("Daemon exited before binding"); })]);
  const { url } = JSON.parse(line);
  function newClient() {
    const transport = connect(url, token);
    clients.push(transport);
    let id = 0;
    return { call(method, params) {
      ++id;
      return transport.send(id, JSON.stringify({ id, method, params }) + "\n");
    } };
  }
  process.env.YAAM_ENGINE_URL = url;
  process.env.YAAM_ENGINE_TOKEN = token;
  const api = require("../src/main/engine-service");
  clients.push(api);
  await api.call("project.create", { root });
  const editors = await Promise.all([openEditor(t, root, api), openEditor(t, root, newClient())]);
  const kinds = ["start", "stop"];
  editors.forEach((editor, i) => editor.add(kinds[i]));
  const saved = await Promise.all(editors.map(editor => editor.save()));
  assert.equal(saved.filter(Boolean).length, 1);
  const won = saved.indexOf(true), lost = 1 - won;
  const winner = editors[won], loser = editors[lost];
  assert.equal(winner.dirty, false);
  assert.equal(loser.dirty, true);
  assert.ok(loser.has(kinds[lost]));
  assert.equal(loser.has(kinds[won]), false);
  assert.match(loser.dialogs[0].message, /workflow su disco è cambiato/);
  assert.deepEqual(loser.dialogs[0].buttons, ["Continua a modificare", "Copia la bozza in formato JSON"]);
  assert.deepEqual(loser.copied, []);
  const file = path.join(root, "YAAM-data", "workflow", "workflow.json");
  const bytes = await fs.readFile(file);
  const disk = JSON.parse(bytes).workflow;
  assert.ok(disk[kinds[won] + "Point"]);
  assert.equal(disk[kinds[lost] + "Point"], null);
  loser.response = 1;
  assert.equal(await loser.save(), false);
  assert.ok(JSON.parse(loser.copied[0]).workflow[kinds[lost] + "Point"]);
  assert.deepEqual(await fs.readFile(file), bytes);

  // A new edit arrives while a successful receipt is still crossing IPC.
  const inFlight = Promise.withResolvers(), release = Promise.withResolvers();
  winner.onReceipt = () => { inFlight.resolve(); return release.promise; };
  const pending = winner.save();
  await inFlight.promise;
  winner.add(kinds[lost]);
  const next = winner.save();
  release.resolve();
  assert.equal(await pending, false);
  assert.equal(await next, true);
  assert.equal(winner.dirty, false);
  const latest = (await api.call("project.load", { root })).data.workflow;
  assert.ok(latest.startPoint && latest.stopPoint);

  assert.equal((await winner.legacySave([])).ok, true);
  const legacyBytes = await fs.readFile(file);
  const unversioned = await openEditor(t, root, { async call(method, params) {
    assert.equal(method, "project.load");
    const loaded = await api.call(method, params);
    delete loaded.revision;
    return loaded;
  } });
  unversioned.add("start");
  assert.equal(await unversioned.save(), false);
  assert.equal(unversioned.dirty, true);
  assert.match(unversioned.dialogs[0].message, /motore aggiornato/);
  assert.deepEqual(await fs.readFile(file), legacyBytes);
  const settings = require("../src/shared/project");
  const base = await settings.loadProjectSettings(root);
  const raw = await settings.saveProjectSettings(root, base.data.workflow);
  assert.deepEqual(raw, base.data);
  assert.deepEqual(await settings.saveProjectSettings(root, base.data.workflow, base.revision),
                   { ok: false, conflict: true });
});
