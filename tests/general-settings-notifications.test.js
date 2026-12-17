const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { NOTIFICATION_MODES, defaultSettings, isValidNotificationMode, loadGeneralSettings, saveGeneralSettings, settingsPaths, validateGeneralSettings } = require("../src/shared/general-settings");

const languages = new Set(["en", "it"]);

async function home() {
  return fs.mkdtemp(path.join(os.tmpdir(), "YAAM-notify-settings-"));
}

test("responses notify by default and only the three modes are accepted", () => {
  assert.equal(defaultSettings("en").notifications, "always");
  assert.deepEqual([...NOTIFICATION_MODES], ["always", "background", "never"]);
  assert.deepEqual(["always", "background", "never", "", "sometimes", null, 1].map(isValidNotificationMode), [true, true, true, false, false, false, false]);
  const settings = defaultSettings("en");
  assert.equal(validateGeneralSettings({ ...settings, notifications: "never" }, languages), true);
  assert.equal(validateGeneralSettings({ ...settings, notifications: "sometimes" }, languages), false);
  assert.equal(validateGeneralSettings({ ...settings, notifications: undefined }, languages), true, "older files without the field stay valid");
});

test("an existing settings file gains the preference without losing anything else, and keeps a saved choice", async () => {
  const dir = await home();
  const { file } = settingsPaths(dir);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const legacy = { theme: "light", uiScale: 1.25, language: "it", connectors: { openai: "connected", claude: "unknown", grok: "not connected", antigravity: "unknown", qwen: "unknown" },
    recentProjects: [{ name: "Demo", path: "/tmp/demo" }], typingHints: { enabled: false, provider: "", model: "", effort: "" } };
  await fs.writeFile(file, JSON.stringify(legacy), "utf8");
  const loaded = await loadGeneralSettings(dir, languages);
  assert.equal(loaded.ok, true);
  const { notifications, version, startupStats, ...rest } = loaded.data;
  assert.equal(startupStats, true);
  assert.equal(notifications, "always");
  assert.equal(typeof version, "string");
  assert.ok(version);
  assert.deepEqual(rest, { ...legacy, typingHints: { ...legacy.typingHints, timeoutMinutes: 120 } });
  assert.equal(JSON.parse(await fs.readFile(file, "utf8")).notifications, undefined, "reading defaults preserves the saved preferences");
  await saveGeneralSettings({ ...loaded.data, notifications: "background" }, dir);
  assert.equal((await loadGeneralSettings(dir, languages)).data.notifications, "background");
  await fs.writeFile(file, JSON.stringify({ ...legacy, notifications: "loud" }), "utf8");
  assert.equal((await loadGeneralSettings(dir, languages)).data.notifications, "always", "an unknown value falls back to the default");
});
