const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { fileURLToPath } = require("node:url");
const { findRelease, releaseFiles, downloadRelease, UpdateError } = require("./app-releases");
const { rendererFile, BUNDLED_PYTHON } = require("./paths");
const { applicationVersion, versionLabel } = require("../shared/app-version");

function isSettingsPage(event, win) {
  try {
    return !!win && event.sender === win.webContents && !event.sender.isDestroyed() &&
      event.senderFrame === event.sender.mainFrame &&
      path.resolve(fileURLToPath(event.senderFrame.url)) === rendererFile("settings.html");
  } catch { return false; }
}

async function runUpdate({ current, installed, fetch, signal, progress, preflight, prepare, quit, temp = os.tmpdir(),
  platform = process.platform, arch = process.arch }) {
  let folder, plan, handedOff = false, reason = "network";
  try {
    const release = await findRelease(current, { signal, fetch });
    signal.throwIfAborted();
    if (!release) return { phase: "current" };
    const { version } = release;
    // Never install over a developer's checkout, electron(1) or its dependencies.
    if (!installed) return { phase: "source", version };
    const files = releaseFiles(release, platform, arch);
    reason = "install";
    await preflight?.({ temp, size: files.installer.size });
    signal.throwIfAborted();
    reason = "download";
    folder = await fs.mkdtemp(path.join(temp, "yaam-update-"));
    const downloading = percent => progress({ phase: "downloading", version, percent });
    downloading(0);
    const file = await downloadRelease(files, folder, { fetch, signal, progress: downloading });
    signal.throwIfAborted();
    reason = "install";
    progress({ phase: "preparing", version });
    plan = await prepare({ file, version, hash: files.installer.hash });
    signal.throwIfAborted();
    progress({ phase: "installing", version });
    // The regular quit path flushes pending state and reaps owned processes.
    // Only then may a detached installer outlive YAAM and restart it.
    const exited = await quit({ beforeExit: async () => {
      await plan.launch();
      handedOff = true;
    } });
    if (exited === false) throw new UpdateError("install");
    return handedOff ? { phase: "installing", version } : { phase: "cancelled" };
  } catch (error) {
    if (signal.aborted) return { phase: "cancelled" };
    if (error instanceof UpdateError) reason = error.message;
    if (error.code === "ENOSPC") reason = "space";
    return { phase: "error", reason };
  } finally {
    if (!handedOff) {
      await plan?.discard().catch(() => {});
      if (folder) await fs.rm(folder, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    }
  }
}

function registerAppUpdates({ app, ipcMain, mainWindow, canUpdate, requestQuit }) {
  let active;
  const version = applicationVersion();
  const installed = app.isPackaged && !!BUNDLED_PYTHON;
  const trusted = event => isSettingsPage(event, mainWindow());
  ipcMain.handle("settings:update-info", event => trusted(event) ? { version, label: versionLabel(), installed } : null);
  ipcMain.handle("settings:check-updates", async event => {
    if (!trusted(event) || !canUpdate() || active) return { phase: "error", reason: "busy" };
    const owner = event.sender;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const navigating = ({ isMainFrame, isSameDocument }) => { if (isMainFrame && !isSameDocument) cancel(); };
    owner.on("did-start-navigation", navigating);
    owner.once("render-process-gone", cancel);
    owner.once("destroyed", cancel);
    const promise = runUpdate({
      current: version, installed,
      signal: controller.signal,
      progress: state => {
        if (!controller.signal.aborted && trusted(event)) owner.send("settings:update-progress", state);
      },
      preflight: options => require("./update-installer").checkInstallation(options),
      prepare: options => require("./update-installer").prepareInstaller({ ...options, profile: app.getPath("userData") }),
      quit: options => {
        if (trusted(event) && canUpdate() && !controller.signal.aborted) return requestQuit(options);
      },
    });
    active = { cancel, promise };
    try { return await promise; }
    finally {
      active = null;
      owner.removeListener("did-start-navigation", navigating);
      owner.removeListener("render-process-gone", cancel);
      owner.removeListener("destroyed", cancel);
    }
  });
  ipcMain.on("settings:cancel-update", event => { if (trusted(event)) active?.cancel(); });
  return {
    get busy() { return !!active; },
    async stop() { active?.cancel(); await active?.promise; },
  };
}

module.exports = { registerAppUpdates, runUpdate, isSettingsPage };
