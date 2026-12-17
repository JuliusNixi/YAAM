const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { validateProjectFolder } = require("../src/shared/project");

const required = ["kb", "codebase", "YAAM-data"];
const optional = ["chats", "output", "outputs", "tmp"];

async function project(t, directories = required) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-folder-test-"));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  await Promise.all(directories.map((name) => fs.mkdir(path.join(folder, name))));
  return folder;
}

test("the three project directories are required", async (t) => {
  assert.deepEqual(await validateProjectFolder(await project(t)), []);
  for (const missing of required) {
    const folder = await project(t, required.filter(name => name !== missing));
    assert.deepEqual(await validateProjectFolder(folder), [{ key: 'Missing folder "{name}".', vars: { name: missing } }]);
  }
});

test("Finder metadata is ignored while other hidden files and former project directories are rejected", async (t) => {
  const folder = await project(t, [...required, ...optional, "YAAM-settings"]);
  await fs.writeFile(path.join(folder, ".DS_Store"), "");
  await fs.writeFile(path.join(folder, ".DS_Store.bak"), "");
  const names = [".DS_Store.bak", "YAAM-settings", ...optional].sort();
  assert.deepEqual(await validateProjectFolder(folder), names.map(name => ({key: 'Unexpected item "{name}".', vars: {name}})));
});
