// Two real main processes, hidden windows and separate YAAM/Electron profiles.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { mock } = require("node:test");
const { launch } = require("./code-editor-app.cjs");

const app = launch({ language: "it" });
const conflict = "Questo progetto è già aperto in un’altra istanza di YAAM.";
const open = folder => app.page(`YAAM.openRecentProject(${JSON.stringify(folder)})`);
const current = () => app.page("YAAM.getProject().then(project => project?.root)");
async function closeProject() {
  await app.page("document.getElementById('nav-close-project').click(); 0");
  await app.until(() => !app.win.webContents.isLoading() && app.win.webContents.getURL().endsWith("index.html"), "home");
}

async function serve() {
  await app.start();
  process.on("message", async ({ action, folder }) => {
    try {
      let result;
      if (action === "open") result = await open(folder);
      else if (action === "cancel") {
        await app.page("YAAM.setCodeDirty(true); 0");
        app.native.dialogResponses.push(0);
        result = await app.page("YAAM.closeProject()");
        await app.page("YAAM.setCodeDirty(false); 0");
      } else if (action === "close") await closeProject();
      else throw new Error("Unknown peer action");
      process.send({ result, current: await current(), dialog: app.native.dialogs.at(-1) });
    } catch (error) { process.send({ error: error.stack }); }
  });
  process.send({ project: app.project });
}

async function verify() {
  await app.start();
  const peer = spawn(process.execPath, [__filename, "--project-lock-peer"], {
    stdio: ["ignore", "inherit", "inherit", "ipc"],
    env: { ...process.env, YAAM_CODE_TMPDIR: app.scratch },
  });
  const exited = once(peer, "exit");
  const receive = async () => {
    const [reply] = await once(peer, "message", { signal: AbortSignal.timeout(30000) });
    assert.ok(!reply.error, reply.error);
    return reply;
  };
  const ask = (action, folder) => {
    const reply = receive();
    peer.send({ action, folder });
    return reply;
  };
  try {
    const { project } = await receive();
    assert.equal(await current(), app.project);
    const alias = path.join(app.scratch, "alias");
    fs.symlinkSync(project, alias, "junction");

    // An opener normally repairs this entry. A rejected contender must never
    // enter the engine for this project, even through the creation dialog.
    const missing = path.join(project, "YAAM-data", "editor", "c-settings.json");
    fs.unlinkSync(missing);
    const canceled = await ask("cancel");
    assert.equal(canceled.result.closed, false);
    assert.equal(canceled.current, project);
    const picker = mock.method(require("electron").dialog, "showSaveDialog", async () => ({ filePath: project }));
    try {
      for (const action of ["recent", "picker", "create"]) {
        const before = app.native.dialogs.length;
        if (action === "recent") assert.deepEqual(await open(alias), { ok: false, removed: false });
        if (action === "picker") {
          app.native.openResponses.push([project]);
          assert.equal(await app.page("YAAM.openProject()"), null);
        }
        if (action === "create") assert.equal(await app.page("YAAM.createProject()"), null);
        assert.equal(app.native.dialogs.length, before + 1);
        assert.equal(app.native.dialogs.at(-1).message, conflict);
        assert.equal(app.native.dialogs.at(-1).type, "error");
        assert.equal(await current(), app.project);
        assert.equal(fs.existsSync(missing), false);
      }
    } finally { picker.mock.restore(); }
    console.log("PASS independent projects, three blocked entry points, directory alias and canceled close");

    await ask("close");
    assert.equal((await open(project)).ok, true);
    assert.ok(fs.existsSync(missing));
    assert.equal((await ask("open", app.project)).result.ok, true);
    console.log("PASS ownership transfers on close and on project switch");

    const race = path.join(app.scratch, "simultaneous");
    await require("../src/main/engine-service").call("project.create", { root: race });
    const [other, local] = await Promise.all([ask("open", race), open(race)]);
    assert.equal(Number(other.result.ok) + Number(local.ok), 1);
    assert.equal(other.current, other.result.ok ? race : app.project);
    assert.equal(await current(), local.ok ? race : project);
    assert.equal((other.result.ok ? app.native.dialogs.at(-1) : other.dialog).message, conflict);
    console.log("PASS exactly one simultaneous open succeeds");

    await closeProject();
    assert.equal((await ask("open", project)).result.ok, true);
    assert.equal((await open(project)).ok, false);
    peer.kill("SIGKILL");
    await exited;
    assert.equal((await open(project)).ok, true);
    console.log("PASS immediate reopen after the owner is killed");
  } finally {
    if (peer.exitCode === null && peer.signalCode === null) peer.kill("SIGKILL");
    await exited;
  }
}

if (process.argv.includes("--project-lock-peer")) {
  serve().catch(error => { console.error(error); app.app.exit(1); });
} else {
  verify().then(() => finish(0), error => { console.error(error); finish(1); });
}
function finish(code) {
  app.cleanup();
  app.app.exit(code);
}
