const path = require("path");

const MAIN_DIR = __dirname;
const SRC_DIR = path.join(MAIN_DIR, "..");
const ROOT = path.join(SRC_DIR, "..");
const RENDERER_DIR = path.join(SRC_DIR, "renderer");
const SHARED_DIR = path.join(SRC_DIR, "shared");
const ASSETS_DIR = path.join(SRC_DIR, "assets");
const I18N_SCHEME = path.join(SRC_DIR, "i18n", "scheme.json");
const PRELOAD = path.join(MAIN_DIR, "preload.js");
const ENGINE_CWD = ROOT;
// This marker is written only into the installed application's manifest.
// Resolving from the manifest also works in Electron's Node workers.
const BUNDLED_PYTHON = require("../../package.json").yaamBundledRuntime === true
  ? path.join(ROOT, "..", "python", process.platform === "win32" ? "python.exe" : "bin/python3")
  : null;

function rendererFile(name) {
  return path.join(RENDERER_DIR, name);
}

module.exports = {
  ROOT,
  SRC_DIR,
  MAIN_DIR,
  RENDERER_DIR,
  SHARED_DIR,
  ASSETS_DIR,
  I18N_SCHEME,
  PRELOAD,
  ENGINE_CWD,
  BUNDLED_PYTHON,
  rendererFile,
};
