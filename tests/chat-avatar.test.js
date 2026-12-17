const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createChatStorage } = require("../src/main/chat-storage");
const { chatFile } = require("../src/shared/project-layout");
const { normalizeAvatarEmoji } = require("../src/shared/chat-avatar");
const context = require("../src/renderer/js/chat-context");

test("one emoji includes Unicode families, flags, skin tones and keycaps", () => {
  for (const value of ["", "🧠", "👨‍👩‍👧‍👦", "👩🏽‍💻", "🇮🇹", "1️⃣", "🏴\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}"]) {
    assert.equal(normalizeAvatarEmoji(value), value);
  }
  for (const value of [null, {}, "avatar", "🧠🧠", "text🧠", "🧠\ntext", "x".repeat(65)]) assert.equal(normalizeAvatarEmoji(value), null);
});

test("avatars persist independently through restart, duplicate choices and stale saves", async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-avatar-"));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const old = { id: "old", title: "Old chat", provider: "openai", model: "test", permissionMode: "ask",
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z", messages: [] };
  const load = id => fs.readFile(chatFile(folder, id), "utf8").then(JSON.parse);
  for (const chat of [old, { ...old, id: "other" }]) {
    await fs.mkdir(path.dirname(chatFile(folder, chat.id)));
    await fs.writeFile(chatFile(folder, chat.id), JSON.stringify(chat));
  }
  let storage = createChatStorage();
  for (const id of ["old", "other"]) assert.deepEqual(await storage.setAvatar(folder, id, "🧠"), { ok: true, id, avatarEmoji: "🧠" });
  assert.deepEqual(await load("old"), { ...old, avatarEmoji: "🧠" }, "metadata edit changes no dates or transcript");
  storage = createChatStorage();
  assert.equal((await storage.save(folder, old)).ok, true);
  assert.equal((await load("old")).avatarEmoji, "🧠", "snapshot created before avatar edit cannot erase it");
  assert.equal((await storage.setAvatar(folder, "old", "")).ok, true);
  await storage.save(folder, { ...old, avatarEmoji: "🧠" });
  assert.equal((await load("old")).avatarEmoji, "", "stale snapshot cannot resurrect removed avatar");
  assert.equal((await load("other")).avatarEmoji, "🧠");
  const before = await load("old");
  assert.equal((await storage.setAvatar(folder, "old", "not emoji")).ok, false);
  assert.deepEqual(await load("old"), before);
  await storage.remove(folder, "old");
  assert.equal((await storage.setAvatar(folder, "old", "🧠")).ok, false);
  await assert.rejects(load("old"), { code: "ENOENT" });
});

test("ordinary and compaction prompts omit cosmetic avatar metadata", () => {
  const messages = [{ role: "user", content: "Question", avatarEmoji: "🦄" }, { role: "assistant", content: "Answer", status: "complete", avatarEmoji: "🦄" }];
  const prompt = context.buildPrompt(messages, { text: "Continue", avatarEmoji: "🦄" });
  assert.equal(prompt.includes("avatarEmoji"), false);
  assert.equal(prompt.includes("🦄"), false);
  const plan = JSON.stringify(context.buildCompactionPlan(messages));
  assert.equal(plan.includes("avatarEmoji"), false);
  assert.equal(plan.includes("🦄"), false);
});
