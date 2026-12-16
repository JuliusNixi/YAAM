const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs/promises");
const {DATA_DIR_NAME} = require("./project-layout");
const {applicationVersion} = require("./app-version");
const PROVIDERS = require("./provider-catalog").ids;
const engine = () => require("../main/engine-service");

const MIN_UI_SCALE = 0.75, MAX_UI_SCALE = 1.5;
const NOTIFICATION_MODES = new Set(["always", "background", "never"]);
const snapshots = new Map(), pending = new Map();
const languageList = ids => ids == null ? undefined : [...ids];

function settingsPaths(home = os.homedir()) {
  const dir = path.join(home, ".YAAM");
  return {dir, file: path.join(dir, "YAAM-general-settings.json")};
}

async function statEntry(file) {
  return fs.lstat(file).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
}

// Projects may be created in a user-chosen directory, including inside .YAAM.
// Inspect real directories only. Removing a symlink must never visit its target.
async function findProjectInSettings(home = os.homedir()) {
  const {dir} = settingsPaths(home);
  const root = await statEntry(dir);
  if (!root?.isDirectory()) return null;
  const folders = [dir];
  while (folders.length) {
    const folder = folders.pop();
    const entries = await fs.readdir(folder, {withFileTypes: true});
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.toLowerCase() === DATA_DIR_NAME.toLowerCase()) return folder;
      folders.push(path.join(folder, entry.name));
    }
  }
  return null;
}

async function loadGeneralSettings(home = os.homedir(), languageIds, version = applicationVersion(), t = key => key) {
  const result = await engine().call("preferences.load", {home, languages: languageList(languageIds), version});
  if (result.ok) snapshots.set(path.resolve(home), structuredClone(result.data));
  else result.reason = t(result.reason);
  return result;
}

function saveGeneralSettings(data, home = os.homedir()) {
  const key = path.resolve(home);
  const snapshot = structuredClone(data);
  const saved = (pending.get(key) || Promise.resolve()).catch(() => {}).then(async () => {
    await engine().call("preferences.save", {home, data: snapshot, previous: snapshots.get(key)});
    snapshots.set(key, snapshot);
  });
  pending.set(key, saved);
  return saved.finally(() => { if (pending.get(key) === saved) pending.delete(key); });
}

module.exports = {
  PROVIDERS, MIN_UI_SCALE, MAX_UI_SCALE, NOTIFICATION_MODES, settingsPaths, findProjectInSettings, loadGeneralSettings, saveGeneralSettings,
  defaultSettings: (language, version) => engine().callSync("preferences.defaults", {language, version}),
  validateGeneralSettings: (data, languageIds) => engine().callSync("preferences.valid", {data, languages: languageList(languageIds)}),
  isValidNotificationMode: value => NOTIFICATION_MODES.has(value),
  isValidUiScale: value => Number.isFinite(value) && value >= MIN_UI_SCALE && value <= MAX_UI_SCALE,
};
