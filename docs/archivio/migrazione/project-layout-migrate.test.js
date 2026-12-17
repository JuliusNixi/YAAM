const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { migrateProjectLayout } = require("../src/main/project-layout-migrate");
const { validateProjectFolder } = require("../src/shared/project");

async function project(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-layout-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test("an existing project adopts YAAM-data and one directory per chat", async (t) => {
  const root = await project(t);
  const chat = "chat-83ca1a51-3e04-41e1-ae97-36a93ecc51f6";
  await fs.mkdir(path.join(root, "kb"), { recursive: true });
  await fs.mkdir(path.join(root, "codebase"), { recursive: true });
  await fs.mkdir(path.join(root, "YAAM-settings", "runs"), { recursive: true });
  await fs.writeFile(path.join(root, "YAAM-settings", "YAAM-settings.json"), "{\"workflow\":{}}\n");
  await fs.writeFile(path.join(root, "YAAM-settings", "code-editor.json"), "{}\n");
  await fs.writeFile(path.join(root, "YAAM-settings", "terminal-sessions.json"), "{}\n");
  await fs.mkdir(path.join(root, "chats"), { recursive: true });
  await fs.writeFile(path.join(root, "chats", `${chat}.json`), "{\"id\":\"chat\"}\n");
  await fs.writeFile(path.join(root, "chats", ".YAAM-chat-folders.json"), "{}\n");
  await fs.mkdir(path.join(root, "chats", ".attachments"), { recursive: true });
  await fs.writeFile(path.join(root, "chats", ".attachments", "pasted.png"), "png");
  await fs.mkdir(path.join(root, "outputs", "chats", chat), { recursive: true });
  await fs.writeFile(path.join(root, "outputs", "chats", chat, "notes.txt"), "kept");
  await fs.mkdir(path.join(root, "tmp", "chats", chat, "native-provider-old"), { recursive: true });
  await fs.writeFile(path.join(root, "tmp", "chats", chat, "native-provider-old", "session.txt"), "session");
  await fs.mkdir(path.join(root, ".YAAM", "media", "chats", chat), { recursive: true });
  await fs.writeFile(path.join(root, ".YAAM", "media", "chats", chat, "picture.png"), "png");
  await fs.writeFile(path.join(root, ".YAAM", "media", "loose.png"), "loose");
  await fs.writeFile(path.join(root, ".YAAM", ".DS_Store"), "ds");

  await migrateProjectLayout(root);
  await migrateProjectLayout(root);

  const home = path.join(root, "YAAM-data", "chats", chat);
  assert.equal(await fs.readFile(path.join(root, "YAAM-data", "workflow.json"), "utf8"), "{\"workflow\":{}}\n");
  assert.equal(await fs.readFile(path.join(root, "YAAM-data", "code-editor.json"), "utf8"), "{}\n");
  assert.equal(await fs.readFile(path.join(root, "YAAM-data", "terminal-sessions.json"), "utf8"), "{}\n");
  assert.equal(await fs.readFile(path.join(home, `${chat}.json`), "utf8"), "{\"id\":\"chat\"}\n");
  assert.equal(await fs.readFile(path.join(home, "output", "notes.txt"), "utf8"), "kept");
  assert.equal(await fs.readFile(path.join(home, "tmp", "native-provider-old", "session.txt"), "utf8"), "session");
  assert.equal(await fs.readFile(path.join(root, "YAAM-data", "chats", ".YAAM-chat-folders.json"), "utf8"), "{}\n");
  assert.equal(await fs.readFile(path.join(root, "YAAM-data", "chats", ".attachments", "pasted.png"), "utf8"), "png");
  await assert.rejects(fs.lstat(path.join(root, "YAAM-settings")), { code: "ENOENT" });
  await assert.rejects(fs.lstat(path.join(root, "chats")), { code: "ENOENT" });
  await assert.rejects(fs.lstat(path.join(root, "outputs")), { code: "ENOENT" });
  await assert.rejects(fs.lstat(path.join(root, "tmp")), { code: "ENOENT" });
  assert.equal(await fs.readFile(path.join(home, "media", "picture.png"), "utf8"), "png");
  assert.equal(await fs.readFile(path.join(root, "YAAM-data", "media", "loose.png"), "utf8"), "loose");
  await assert.rejects(fs.lstat(path.join(root, ".YAAM")), { code: "ENOENT" });
  assert.deepEqual(await validateProjectFolder(root), []);
});

test("store junk does not keep a legacy outputs folder", async (t) => {
  const root = await project(t);
  await fs.mkdir(path.join(root, "kb"), { recursive: true });
  await fs.mkdir(path.join(root, "codebase"), { recursive: true });
  await fs.mkdir(path.join(root, "YAAM-data"), { recursive: true });
  const leftover = path.join(root, "outputs");
  await fs.mkdir(path.join(leftover, "chats"), { recursive: true });
  await fs.writeFile(path.join(leftover, ".DS_Store"), "ds");
  await fs.writeFile(path.join(leftover, "chats", ".DS_Store"), "ds");
  await fs.mkdir(path.join(leftover, "YAAM-previews"), { recursive: true });
  await fs.writeFile(path.join(leftover, "YAAM-previews", "page.html"), "<p>Grafico</p>");
  await fs.writeFile(path.join(leftover, "kept.txt"), "mine");

  await migrateProjectLayout(root);

  assert.equal(await fs.readFile(path.join(root, "YAAM-data", "media", "YAAM-previews", "page.html"), "utf8"), "<p>Grafico</p>");
  assert.equal(await fs.readFile(path.join(leftover, "kept.txt"), "utf8"), "mine");
  await assert.rejects(fs.lstat(path.join(leftover, ".DS_Store")), { code: "ENOENT" });
  await assert.rejects(fs.lstat(path.join(leftover, "chats")), { code: "ENOENT" });
  await assert.rejects(fs.lstat(path.join(leftover, "YAAM-previews")), { code: "ENOENT" });
});

test("outputs with only store junk is removed", async (t) => {
  const root = await project(t);
  await fs.mkdir(path.join(root, "outputs"), { recursive: true });
  await fs.writeFile(path.join(root, "outputs", ".DS_Store"), "ds");

  await migrateProjectLayout(root);

  await assert.rejects(fs.lstat(path.join(root, "outputs")), { code: "ENOENT" });
});

test("a symlink is left in place instead of being followed", async (t) => {
  const root = await project(t);
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-layout-outside-"));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, "kb"), { recursive: true });
  await fs.mkdir(path.join(root, "codebase"), { recursive: true });
  await fs.mkdir(path.join(root, "YAAM-settings"), { recursive: true });
  await fs.writeFile(path.join(root, "YAAM-settings", "workflow.json"), "{\"workflow\":{}}\n");
  await fs.writeFile(path.join(outside, "secret.txt"), "secret");
  await fs.symlink(outside, path.join(root, "chats"));

  await migrateProjectLayout(root);

  assert.equal(await fs.readFile(path.join(outside, "secret.txt"), "utf8"), "secret");
  const link = await fs.lstat(path.join(root, "chats"));
  assert.equal(link.isSymbolicLink(), true);
});
