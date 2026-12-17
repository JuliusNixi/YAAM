const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { summarize, settled, sanitize, signature } = require("../src/shared/chat-state-summary");

const selection = { provider: "openai", model: "fixture", effort: "high", permissionMode: "ask" };
const draft = (text = "", extra = {}) => ({ text, quotes: [], attachments: [], kb: [], ...selection, ...extra });
const entry = (id, text) => ({ id, text, attachments: [], kb: [], ...selection });
const composer = (value = {}) => ({ version: 1, draft: draft(), queue: { paused: false, pending: [] }, ...value });

test("a chat with nothing waiting has an empty summary", () => {
  assert.deepEqual(summarize(), {});
  assert.deepEqual(summarize({ composerState: null, tasks: undefined, subagents: null }), {});
  assert.deepEqual(summarize({ composerState: composer({ draft: draft(" \n ", { quotes: ["  "] }) }), tasks: [], subagents: [] }), {});
  // Knowledge-base context has its own counter.
  const kb = [{ kind: "file", name: "Notes.md", path: "notes.md" }];
  assert.deepEqual(summarize({ composerState: composer({ draft: draft("", { kb }) }) }), { kb: 1 });
});

test("drafts, attachments, queue, schedule, tasks and subagents are counted without their text", () => {
  const composerState = composer({
    draft: draft("SECRET DRAFT", { quotes: ["SECRET QUOTE"],
      attachments: [{ name: "a.png", path: "/fixture/a.png" }, { name: "folder", path: "/fixture/folder", kind: "folder" }] }),
    queue: { paused: true, held: true, pending: [entry("q1", "SECRET QUEUED 1"), entry("q2", "SECRET QUEUED 2")] },
    // A queued message being edited returns to the queue when the edit ends.
    edit: { entry: entry("q3", "SECRET EDITED"), index: 1, draft: draft("SECRET EDIT DRAFT") },
    scheduled: [{ ...entry("s1", "SECRET SCHEDULED"), sendAt: "2030-01-01T10:00:00.000Z" }],
  });
  const tasks = [{ id: "t1", text: "SECRET TASK", done: true }, { id: "t2", text: "SECRET TASK 2", done: false },
    { id: "t3", text: "Third", done: false }, null];
  const subagents = [
    { id: "a", title: "SECRET AGENT", status: "running" },
    { id: "b", title: "Waiting", status: "waiting" },
    { id: "c", title: "Failed", status: "failed" },
    { id: "d", title: "Resolved", status: "completed" },
    { id: "e", title: "Dismissed", status: "running", hidden: true },
    { id: "f", title: "Archived", status: "failed", archived: true },
    { id: "g", title: "Archived success", status: "completed", hidden: true },
    { id: "h", title: "Legacy archived success", status: "waiting", nativeStatus: "completed", hidden: true },
    null,
  ];
  const summary = summarize({ composerState, tasks, subagents });
  assert.deepEqual(summary, { draft: true, attachments: 2, queued: 3, paused: true, scheduled: 1,
    tasks: { done: 1, total: 3 }, subagents: { completed: 3, running: 1, waiting: 1, failed: 1, total: 8 } });
  assert.doesNotMatch(JSON.stringify(summary), /SECRET|fixture|Waiting/);
});

test("a quote or an attachment alone is an unsent draft, and a held queue is paused", () => {
  assert.deepEqual(summarize({ composerState: composer({ draft: draft("", { quotes: ["Quoted line"] }) }) }), { draft: true });
  assert.deepEqual(summarize({ composerState: composer({ draft: draft("", { attachments: [{ name: "a", path: "/a" }] }) }) }),
    { attachments: 1 });
  assert.deepEqual(summarize({ composerState: composer({ queue: { paused: false, held: true, pending: [entry("q", "Next")] } }) }),
    { queued: 1, paused: true });
  assert.deepEqual(summarize({ composerState: composer({ queue: { paused: false, pending: [entry("q", "Next")] } }) }), { queued: 1 });
  assert.deepEqual(summarize({ tasks: [{ id: "t", text: "Done", done: true }] }), { tasks: { done: 1, total: 1 } });
});

test("a chat without a live pane is not running anything: its subagents were interrupted and its queue waits", () => {
  assert.deepEqual(settled({ queued: 2, tasks: { done: 1, total: 2 }, subagents: { completed: 1, running: 2, waiting: 1, failed: 1 } }),
    { queued: 2, paused: true, tasks: { done: 1, total: 2 }, subagents: { completed: 1, running: 0, waiting: 1, failed: 3, total: 5 } });
  assert.deepEqual(settled({ draft: true, attachments: 1, scheduled: 1 }), { draft: true, attachments: 1, scheduled: 1 });
  assert.deepEqual(settled(undefined), {});
});

test("summaries received over IPC keep only well-formed counts", () => {
  for (const value of [null, undefined, [], "draft", 3, { toString: "draft" }]) assert.deepEqual(sanitize(value), {});
  assert.deepEqual(sanitize({ draft: "yes", attachments: 3, queued: -1, paused: true, scheduled: 1.5, text: "leak",
    tasks: { done: 9, total: 4 }, subagents: { running: "1", waiting: 2, failed: Infinity } }),
  { attachments: 3, tasks: { done: 4, total: 4 }, subagents: { completed: 0, running: 0, waiting: 2, failed: 0, total: 2 } });
  // Attachments can appear independently of text.
  assert.deepEqual(sanitize({ attachments: 2, paused: true, tasks: { done: 1, total: 0 }, subagents: [] }), {attachments: 2});
  assert.deepEqual(sanitize({ draft: true, attachments: 0, queued: 2, paused: "yes" }), { draft: true, queued: 2 });
  assert.equal(signature({ queued: 1, draft: true }), signature({ draft: true, queued: 1 }));
  assert.notEqual(signature({ queued: 1 }), signature({ queued: 2 }));
  assert.equal(signature({ queued: 0, extra: "ignored" }), "{}");
});

test("the renderer loads the same module as a window global before the chat controller", () => {
  const source = path.join(__dirname, "../src/shared/chat-state-summary.js");
  const context = vm.createContext({ YAAMChatSubagents: require("../src/renderer/js/chat-subagents") });
  vm.runInContext(fs.readFileSync(source, "utf8"), context, { filename: source });
  assert.equal(typeof context.YAAMChatStateSummary.summarize, "function");
  assert.deepEqual(JSON.parse(JSON.stringify(context.YAAMChatStateSummary.settled({ subagents: { running: 1 } }))),
    { subagents: { completed: 0, running: 0, waiting: 0, failed: 1, total: 1 } });
  const html = fs.readFileSync(path.join(__dirname, "../src/renderer/project.html"), "utf8");
  const script = html.indexOf('<script src="../shared/chat-state-summary.js"></script>');
  assert.ok(script > 0);
  assert.ok(html.indexOf('<script src="js/chat-subagents.js"></script>') < script);
  assert.ok(script < html.indexOf('<script src="js/chat.js"></script>'));
  assert.ok(script < html.indexOf('<script src="js/chat-workspace.js"></script>'));
});
