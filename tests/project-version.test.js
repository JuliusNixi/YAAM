const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { applicationVersion } = require("../src/shared/app-version");
const { loadGeneralSettings, settingsPaths } = require("../src/shared/general-settings");
const service = require("../src/main/engine-service");

async function rootOf(t, version) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-version-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await service.call("project.create", {root, version});
  return root;
}

test("creation records the release, older versions reopen, and newer versions fail before repairs", async t => {
  const root = await rootOf(t, "1.10.0");
  const file = path.join(root, "YAAM-data", "version.json");
  const editor = path.join(root, "YAAM-data", "editor");
  assert.deepEqual(JSON.parse(await fs.readFile(file)), {version: "1.10.0"});
  await fs.rm(editor, {recursive: true});
  assert.equal((await service.call("project.open", {root, version: "1.9.12"})).ok, false);
  await assert.rejects(fs.stat(editor), {code: "ENOENT"});
  assert.equal((await service.call("project.open", {root, version: "2.0.0"})).ok, true);
  assert.deepEqual(JSON.parse(await fs.readFile(file)), {version: "1.10.0"});
});

test("opening preserves a missing, malformed or linked version file", async t => {
  const root = await rootOf(t, applicationVersion());
  const file = path.join(root, "YAAM-data", "version.json");
  await fs.unlink(file);
  const open = () => service.call("project.open", {root, version: applicationVersion()});
  assert.equal((await open()).ok, false);
  await assert.rejects(fs.stat(file), {code: "ENOENT"});
  await fs.writeFile(file, "{");
  assert.equal((await open()).ok, false);
  assert.equal(await fs.readFile(file, "utf8"), "{");
  await fs.unlink(file);
  await fs.symlink(path.join(root, "YAAM-data", "workflow", "workflow.json"), file);
  assert.equal((await open()).ok, false);
  assert.equal((await fs.lstat(file)).isSymbolicLink(), true);
});

test("general settings store the running version and follow an upgrade", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-version-settings-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const { file } = settingsPaths(home);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const legacy = {
    theme: "dark", uiScale: 1.25, language: "it",
    connectors: { openai: "connected", claude: "connected", grok: "connected", antigravity: "connected", qwen: "connected" },
    recentProjects: [{ name: "testdev", path: "/Users/example/Desktop/testdev" }],
    typingHints: { enabled: true, provider: "qwen", model: "deepseek-v4-pro", effort: "default" },
    notifications: "always",
  };
  await fs.writeFile(file, `${JSON.stringify(legacy, null, 2)}\n`);
  const created = await loadGeneralSettings(home, new Set(["it"]), "0.0.1");
  assert.equal(created.ok, true);
  assert.equal(created.data.version, "0.0.1");
  assert.equal(created.data.uiScale, 1.25);
  assert.equal(JSON.parse(await fs.readFile(file, "utf8")).version, "0.0.1");
  await fs.writeFile(file, `${JSON.stringify({ ...legacy, version: "0.0.1" }, null, 2)}\n`);
  const same = await loadGeneralSettings(home, new Set(["it"]), "0.0.1");
  assert.equal(same.data.version, "0.0.1");
  const upgraded = await loadGeneralSettings(home, new Set(["it"]), "0.0.2");
  assert.equal(upgraded.data.version, "0.0.2");
  assert.equal(upgraded.data.language, "it");
  assert.equal(JSON.parse(await fs.readFile(file, "utf8")).version, "0.0.2");
});
