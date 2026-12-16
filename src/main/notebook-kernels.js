const path = require("node:path");
const fs = require("node:fs/promises");
const { randomUUID } = require("node:crypto");
const { fileURLToPath } = require("node:url");
const { resolvePythonAsync } = require("./engine");
const { cliEnv } = require("../shared/connectors");
const codebase = require("./codebase");
const settings = require("./notebook-settings");
const { readNotebookImage } = require("./notebook-images");
const { JupyterServer, JupyterKernel } = require("./notebook-jupyter");
const BRIDGE = path.resolve(__dirname, "../../engine/notebook_kernel.py");
const START_ERROR = "Could not start the notebook kernel.";
const fail = (errorKey = START_ERROR, detail) => ({ ok: false, errorKey, ...(detail ? { detail } : {}) });

function createNotebookKernels({ getProjectRoot, python = resolvePythonAsync, environment = cliEnv } = {}) {
  const sessions = new Map();
  const listing = new Set();
  let generation = 0;
  async function launch(args, cwd, receive, isCurrent = () => true) {
    const start = await require("./engine-service").streamLauncher("notebook", ["-u", BRIDGE], python, undefined, python === resolvePythonAsync && environment === cliEnv);
    if (!isCurrent()) throw new Error("Notebook session closed");
    if (!start) throw new Error("Python 3 is unavailable");
    const child = start({ cwd, env: environment(), windowsHide: true, stdio: ["pipe", "pipe", "pipe"] }, args);
    let buffer = "", detail = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdin.on("error", () => {});
    child.stderr.on("data", text => { detail = (detail + text).slice(-8192); });
    child.stdout.on("data", text => {
      buffer += text;
      if (buffer.length > 24 * 1024 * 1024) { child.kill(); return; }
      let end;
      while ((end = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        receive(message);
      }
    });
    child.detail = () => detail;
    return child;
  }
  async function kernels(relative, value) {
    if (relative !== undefined) {
      try {
        await settings.notebookPath(getProjectRoot(), relative);
        const config = value === undefined ? await settings.load(getProjectRoot(), relative) : await settings.validate(value);
        if (config.mode === "remote") return { ok: true, kernels: await new JupyterServer(config).kernels() };
        if (config.mode !== "jupyter") return { ok: true, kernels: [] };
      } catch (error) { return fail(error.message); }
    }
    return new Promise(resolve => {
      let child, timer, settled = false;
      const finish = result => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        if (child) { listing.delete(child); child.stdin.end(); }
        resolve(result);
      };
      launch(["--list"], undefined, message => {
        if (message.type === "kernels") finish({ ok: true, kernels: message.kernels });
        else if (message.type === "fatal") finish(fail(message.errorKey, message.detail));
      }).then(value => {
        child = value; listing.add(child);
        child.on("error", error => finish(fail(START_ERROR, error.message)));
        child.on("close", () => finish(fail(START_ERROR, child.detail())));
        timer = setTimeout(() => { child.kill(); finish(fail()); }, 15000);
      }, error => finish(fail(START_ERROR, error.message)));
    });
  }
  async function start(owner, options, sink, isCurrent = () => true) {
    const project = getProjectRoot();
    const epoch = generation;
    const root = project && path.join(project, codebase.CODEBASE_FOLDER);
    const file = root && typeof options?.path === "string" && /\.ipynb$/i.test(options.path) && await codebase.absolutePath(root, options.path);
    if (!file || !(await fs.stat(file)).isFile() || !isCurrent() || epoch !== generation || project !== getProjectRoot()) return fail();
    if (typeof options.kernel !== "string" || !/^[a-zA-Z0-9._-]{1,128}$/.test(options.kernel)) return fail();
    let config;
    try { config = await settings.validate(await settings.load(project, options.path)); }
    catch (error) { return fail(error.message); }
    if (!isCurrent() || epoch !== generation || project !== getProjectRoot()) return fail();
    if ([...sessions.values()].filter(session => session.owner === owner).length >= 16) return fail();
    const id = randomUUID();
    let spawned;
    const state = { id, owner, project, child: null, busy: null, input: null, closed: false, done: null,
      spawned: new Promise(resolve => { spawned = resolve; }) };
    sessions.set(id, state);
    return new Promise(resolve => {
      let settled = false, timer;
      const finish = result => { if (!settled) { settled = true; clearTimeout(timer); resolve(result); } };
      const emit = message => { if (!state.closed && isCurrent() && state.project === getProjectRoot()) sink({ id, ...message }); };
      const receive = message => {
        if (message.type === "ready") { finish({ ok: true, id, kernel: message.kernel }); return; }
        if (message.type === "message") {
          if (message.kind === "input_request") state.input = message.run;
          if (message.kind === "status" && message.content.execution_state === "idle" && state.busy === message.run) {
            state.busy = null; state.input = null;
          }
        }
        if (message.type === "fatal") { finish(fail(message.errorKey, message.detail)); state.busy = null; state.input = null; }
        emit(message);
      };
      const current = () => !state.closed && isCurrent() && epoch === generation && project === getProjectRoot();
      if (config.mode === "remote") {
        state.remote = new JupyterKernel(config, message => {
          receive(message);
          if (message.type === "fatal") void stop(owner, id);
        });
        state.done = state.remote.start(options.kernel, current).then(kernel => {
          if (current()) finish({ ok: true, id, kernel });
          else finish(fail());
        }, error => { sessions.delete(id); finish(fail(error.message)); }).finally(spawned);
        return;
      }
      launch([options.kernel, JSON.stringify(config)], path.dirname(file), receive, current).then(child => {
        state.child = child;
        state.done = new Promise(done => child.once("close", done));
        spawned();
        child.on("error", error => finish(fail(START_ERROR, error.message)));
        child.on("close", () => {
          finish(fail(START_ERROR, child.detail()));
          emit({ type: "closed" });
          sessions.delete(id);
        });
        if (state.closed || !isCurrent() || epoch !== generation || project !== getProjectRoot()) {
          child.stdin.end(`${JSON.stringify({ op: "shutdown" })}\n`); finish(fail()); return;
        }
        timer = setTimeout(() => { finish(fail()); void stop(owner, id); }, 40000);
      }, error => { spawned(); sessions.delete(id); finish(fail(START_ERROR, error.message)); });
    });
  }
  function owned(owner, id) {
    const state = sessions.get(id);
    return state && !state.closed && state.owner === owner && state.project === getProjectRoot() ? state : null;
  }
  function command(owner, payload) {
    const state = owned(owner, payload?.id);
    if (!state || (!state.remote && (!state.child || state.child.exitCode != null || state.child.stdin.destroyed))) return fail("The notebook kernel is not running.");
    const { op, run, code, value } = payload;
    if (op === "execute") {
      if (state.busy || typeof run !== "string" || !/^[\w-]{1,128}$/.test(run) || typeof code !== "string" || code.length > 2 * 1024 * 1024) return fail("The notebook kernel is busy.");
      state.busy = run; state.input = null;
    } else if (op === "input") {
      if (!state.input || run !== state.input || typeof value !== "string" || value.length > 65536) return fail();
      state.input = null;
    } else if (op !== "interrupt") return fail();
    if (op === "interrupt") state.input = null;
    if (state.remote) return state.remote.command(payload).then(() => ({ ok: true }), error => {
      if (op === "execute") state.busy = null;
      return fail(error.message);
    });
    state.child.stdin.write(`${JSON.stringify({ op, run, code, value })}\n`);
    return { ok: true };
  }
  async function stop(owner, id) {
    const state = sessions.get(id);
    if (!state || (owner != null && state.owner !== owner)) return { ok: false };
    if (state.stopping) return state.stopping;
    state.closed = true;
    if (state.remote) void state.remote.stop();
    state.stopping = (async () => {
      await state.spawned;
      if (state.remote) {
        await state.remote.stop(); sessions.delete(id);
        return state.remote.cleanupError ? fail("Could not shut down the Jupyter kernel. Check the server's running kernels.") : { ok: true };
      }
      if (!state.child) return { ok: true };
      if (!state.child.stdin.destroyed) state.child.stdin.end(`${JSON.stringify({ op: "shutdown" })}\n`);
      const timer = setTimeout(() => state.child.kill("SIGTERM"), 3000);
      const hard = setTimeout(() => state.child.kill("SIGKILL"), 6000);
      await state.done;
      clearTimeout(timer); clearTimeout(hard);
      return { ok: true };
    })();
    return state.stopping;
  }
  async function closeAll(owner) {
    generation += 1;
    for (const child of listing) child.kill();
    listing.clear();
    await Promise.all([...sessions.values()].filter(state => owner == null || state.owner === owner).map(state => stop(owner, state.id)));
  }
  return { kernels, start, command, stop, closeAll, get size() { return sessions.size; } };
}

function registerNotebookIpc({ ipcMain, notebooks, getProjectRoot, projectPage, dialog }) {
  const trusted = event => {
    try { return event.senderFrame === event.sender.mainFrame && path.resolve(fileURLToPath(event.senderFrame.url)) === path.resolve(projectPage); }
    catch { return false; }
  };
  const observed = new WeakSet();
  const epochs = new WeakMap();
  function observe(sender) {
    if (observed.has(sender)) return;
    observed.add(sender);
    const close = () => { epochs.set(sender, (epochs.get(sender) || 0) + 1); void notebooks.closeAll(sender.id); };
    sender.once("destroyed", close);
    sender.on("render-process-gone", close);
    sender.on("did-start-navigation", (_event, _url, inPlace, main) => { if (main && !inPlace) close(); });
  }
  ipcMain.handle("notebook:kernels", (event, relative, value) => trusted(event) && getProjectRoot() ? notebooks.kernels(relative, value) : fail());
  ipcMain.handle("notebook:start", (event, options) => {
    if (!trusted(event) || !getProjectRoot()) return fail();
    const sender = event.sender;
    observe(sender);
    const epoch = epochs.get(sender) || 0;
    const current = () => !sender.isDestroyed() && (epochs.get(sender) || 0) === epoch;
    return notebooks.start(sender.id, options, message => { try { if (current()) sender.send("notebook:event", message); } catch { /* page closed */ } }, current);
  });
  ipcMain.handle("notebook:command", (event, payload) => trusted(event) ? notebooks.command(event.sender.id, payload) : fail());
  ipcMain.handle("notebook:stop", (event, id) => trusted(event) ? notebooks.stop(event.sender.id, id) : fail());
  ipcMain.handle("notebook:settings", async (event, relative, value) => {
    if (!trusted(event) || !getProjectRoot()) return fail();
    try { return value === undefined ? { ok: true, config: await settings.load(getProjectRoot(), relative) } : await settings.save(getProjectRoot(), relative, value); }
    catch (error) { return fail(error.message); }
  });
  ipcMain.handle("notebook:image", async (event, relative, source) => {
    const project = getProjectRoot();
    if (!trusted(event) || !project) return fail();
    const result = await readNotebookImage(project, relative, source);
    return project === getProjectRoot() && !event.sender.isDestroyed() ? result : fail();
  });
  ipcMain.handle("notebook:pick", async (event, kind) => {
    if (!trusted(event) || !getProjectRoot() || !["executable", "image"].includes(kind) || !dialog) return fail();
    const project = getProjectRoot();
    try {
      const result = await dialog.showOpenDialog({ properties: ["openFile"], ...(kind === "image" ? { filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "gif", "webp", "svg"] }] } : {}) });
      if (result.canceled || !result.filePaths[0] || project !== getProjectRoot() || event.sender.isDestroyed()) return { ok: true, canceled: true };
      const file = result.filePaths[0];
      if (kind === "executable") return { ok: true, path: file };
      const mime = ({ ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml" })[path.extname(file).toLowerCase()];
      if (!mime || (await fs.stat(file)).size > 10 * 1024 * 1024) return fail("Choose an image smaller than 10 MB (PNG, JPEG, GIF, WebP or SVG).");
      const data = await fs.readFile(file);
      if (data.length > 10 * 1024 * 1024) return fail("Choose an image smaller than 10 MB (PNG, JPEG, GIF, WebP or SVG).");
      return { ok: true, image: { name: path.basename(file), mime, data: mime === "image/svg+xml" ? data.toString("utf8") : data.toString("base64") } };
    } catch (error) { return fail("Could not read the selected file.", error.message); }
  });
}
module.exports = { createNotebookKernels, registerNotebookIpc };
