const test = require("node:test");
const assert = require("node:assert/strict");
const { clonePrompt, entryForDestination } = require("../src/renderer/js/chat-broadcast");

const prompt = {
  text: "Hello **world**",
  promptText: "Hello **world**",
  quotes: ["earlier"],
  attachments: [{ path: "/tmp/a.png", name: "a.png" }],
  kb: [{ name: "Notes", path: "kb/Notes" }],
  chatTargets: [{ id: "chat-other", identifierLabel: "otter1", title: "Other", color: "#abc" }],
};

test("clonePrompt copies tags, attachments and knowledge-base refs without sharing arrays", () => {
  const cloned = clonePrompt(prompt);
  cloned.attachments[0].name = "changed";
  cloned.kb.push({ name: "Extra" });
  cloned.chatTargets[0].title = "Mutated";
  assert.equal(prompt.attachments[0].name, "a.png");
  assert.equal(prompt.kb.length, 1);
  assert.equal(prompt.chatTargets[0].title, "Other");
  assert.deepEqual(cloned.quotes, ["earlier"]);
});

test("entryForDestination uses the destination chat settings, not the source", () => {
  const source = { conversation: { id: "src" }, provider: "grok", model: "grok-4.6", effort: "high", permissionMode: "ask" };
  const destination = { conversation: { id: "dst" }, provider: "claude", model: "sonnet", effort: "low", permissionMode: "bypass" };
  const ignored = entryForDestination({ ...prompt, provider: source.provider, model: source.model }, source, "unused");
  const entry = entryForDestination({ ...prompt, sendAt: "2026-09-19T18:30:00.000Z" }, destination, "job-1");
  assert.equal(ignored.provider, "grok");
  assert.equal(entry.id, "job-1");
  assert.equal(entry.conversation.id, "dst");
  assert.equal(entry.provider, "claude");
  assert.equal(entry.model, "sonnet");
  assert.equal(entry.effort, "low");
  assert.equal(entry.permissionMode, "bypass");
  assert.equal(entry.text, prompt.text);
  assert.equal(entry.sendAt, "2026-09-19T18:30:00.000Z");
  assert.equal(entry.attachments[0].path, "/tmp/a.png");
  assert.equal(entry.kb[0].name, "Notes");
  assert.equal(entry.chatTargets[0].id, "chat-other");
});

test("empty prompts without attachments are not broadcast", () => {
  assert.equal(clonePrompt({ text: "  ", attachments: [] }), null);
  assert.equal(entryForDestination({ text: "" }, { conversation: {}, provider: "grok" }, "x"), null);
});

test("quote-only broadcasts retain independent linked descriptors without excerpt copies", () => {
  const quotes = require("../src/renderer/js/chat-quotes");
  const message = { id: "source", role: "assistant", content: "A long passage " + "content ".repeat(2000) };
  const ref = quotes.create(message, "origin", message.content);
  const entry = entryForDestination({ text: "", promptText: "", quotes: [ref] },
    { conversation: { id: "destination" }, provider: "claude" }, "linked-job");
  assert.equal(entry.text, "");
  assert.deepEqual(entry.quotes, [ref]);
  assert.ok(JSON.stringify(entry).length < 600);
  entry.quotes[0].parts[0].start = 1;
  assert.equal(ref.parts[0].start, 0, "destination cannot mutate the original reference");
});
