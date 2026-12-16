const {execFile, spawn} = require("node:child_process");
const {once} = require("node:events");
const path = require("node:path");
const {pathToFileURL} = require("node:url");
const {promisify} = require("node:util");
const executeFile = promisify(execFile);

async function launchBrowser(executable, url) {
  const child = spawn(executable, [url], {detached:true, stdio:"ignore"});
  await once(child, "spawn");
  child.unref();
}

function defaultBrowser() {
  return require("electron").app.getApplicationInfoForProtocol("https://example.invalid/");
}

// The caller supplies the authorized canonical file. Resolve the HTTPS handler
// so an editor associated with .html does not intercept the browser action.
async function openHtmlInBrowser(filename, {
  platform = process.platform, run = executeFile, lookup = defaultBrowser, launch = launchBrowser,
} = {}) {
  const url = pathToFileURL(filename, {windows:platform === "win32"}).href;
  if (platform === "linux") {
    try {
      // Desktop entries retain launch arguments for packaged browsers.
      const {stdout} = await run("xdg-settings", ["get", "default-web-browser"]);
      const desktop = stdout.trim();
      if (desktop && desktop.endsWith(".desktop") && !desktop.includes("/")) {
        await run("gtk-launch", ["--", desktop, url]);
        return;
      }
    } catch (error) {
      if (error.code !== "ENOENT" && typeof error.code !== "number") throw error;
      // Minimal desktops can lack xdg-settings or gtk-launch.
    }
  }
  const browser = await lookup();
  const paths = platform === "win32" ? path.win32 : path.posix;
  if (!paths.isAbsolute(browser.path)) throw new Error("No default browser");
  if (platform === "darwin") {
    await run("/usr/bin/open", ["-a", browser.path, url]);
    return;
  }
  await launch(browser.path, url);
}

module.exports = {openHtmlInBrowser};
