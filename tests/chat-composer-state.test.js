const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeComposerState, hasComposerContent, composerTitleSource, composerAttachments,
  MAX_TEXT_BYTES, MAX_STATE_BYTES, MAX_ITEMS } = require("../src/main/chat-composer-state");
const selection = { provider: "grok", model: "grok-test", effort: "high", permissionMode: "ask" };
const draft = (text = "") => ({ text, quotes: [], attachments: [], kb: [], ...selection });
const entry = (id = "queued-1") => ({ id, text: "Queued prompt", attachments: [], kb: [], ...selection });
const state = () => ({ version: 1, draft: draft("Unsent text\n🙂"), queue: { paused: true, pending: [entry()] } });

test('editor collapse is optional view state, persisted without changing unsent content', () => {
  for (const collapsed of [true, false]) {
    const value = { ...state(), collapsed };
    assert.deepEqual(normalizeComposerState(JSON.parse(JSON.stringify(value))), value);
  }
  const value = state();
  value.collapsed = 'invalid';
  assert.equal(Object.hasOwn(normalizeComposerState(value), 'collapsed'), false);
  assert.equal(hasComposerContent({ ...state(), collapsed: true, draft: draft(), queue: { paused: false, pending: [] } }), false);
});

test('alias snapshots survive draft, queue, scheduled and editing state normalization', () => {
  const value = state();
  const aliases = [{name:'alias.txt', path:'/alias.txt', realPath:'/original.txt'},
    {name:'folder', path:'/alias-folder', realPath:'/original-folder', kind:'folder'}];
  value.draft.attachments = aliases;
  value.queue.pending[0].attachments = aliases;
  value.edit = {entry:{...entry('editing'), attachments:aliases}, index:0, draft:{...draft(), attachments:aliases}};
  value.scheduled = [{...entry('scheduled'), attachments:aliases, sendAt:'2030-01-01T00:00:00.000Z'}];
  const result = normalizeComposerState(JSON.parse(JSON.stringify(value)));
  for (const item of [result.draft, result.queue.pending[0], result.edit.entry, result.edit.draft, result.scheduled[0]]) {
    assert.deepEqual(item.attachments, aliases);
  }
});

test("composer schema snapshots drafts, queued edits and selected metadata without retaining runtime or binary fields", () => {
  const value = state();
  value.draft.quotes = ["Exact quote\nsecond line"];
  value.draft.attachments = [{ path: "/outside/preview.png", name: "preview.png", bytes: Buffer.from("private bytes"), preview: "data:image/png;base64,ignored" }];
  value.draft.kb = [
    { kind: "file", name: "notes.md", path: "notes.md", docType: "Knowledge", body: "excluded" },
    { kind: "folder", name: "Folder", path: "Folder", children: [{ name: "excluded" }] },
    { kind: "mcp", name: "show_file", server: "YAAM", description: "excluded" },
  ];
  value.edit = { entry: { ...entry("editing"), promptText: "Raw prompt", quotes: ["Quote"], conversation: value }, index: 1, draft: draft("Draft before edit") };
  value.queue.active = { process: "excluded", conversation: value };
  value.queue.pending[0].conversation = value;
  value.requests = [{ permission: "excluded" }];
  const normalized = normalizeComposerState(value);
  assert.ok(normalized);
  assert.deepEqual(normalized.draft.attachments, [{ path: "/outside/preview.png", name: "preview.png" }]);
  assert.deepEqual(normalized.draft.kb, [
    { kind: "file", name: "notes.md", path: "notes.md", docType: "Knowledge" },
    { kind: "folder", name: "Folder", path: "Folder" }, { kind: "mcp", name: "show_file", server: "YAAM" },
  ]);
  assert.equal(normalized.draft.text, value.draft.text);
  assert.deepEqual(normalized.draft.quotes, value.draft.quotes);
  assert.equal(normalized.edit.draft.text, "Draft before edit");
  assert.equal(normalized.edit.entry.promptText, "Raw prompt");
  assert.deepEqual(normalized.edit.entry.quotes, ["Quote"]);
  const serialized = JSON.stringify(normalized);
  for (const omitted of ["conversation", "bytes", "base64", "children", "process", "permission\"", "requests", "description"]) assert.equal(serialized.includes(omitted), false, omitted);
  value.edit.entry.text = "Changed later";
  value.draft.attachments[0].name = "Changed later";
  assert.equal(normalized.edit.entry.text, "Queued prompt");
  assert.equal(normalized.draft.attachments[0].name, "preview.png");
});

test("composer validation rejects malformed arrays, selections, paths, duplicate queue IDs and transient operations", () => {
  const mutations = [
    v => { v.version = 2; }, v => { v.draft = []; }, v => { v.draft.text = 1; },
    v => { v.draft.permissionMode = "unknown"; }, v => { v.draft.quotes = [4]; }, v => { v.draft.attachments = {}; },
    v => { v.draft.attachments = [{ path: "/tmp/a\0.png", name: "bad.png" }]; },
    v => { v.draft.attachments = [{ name: "missing-path.png" }]; },
    v => { v.draft.kb = [{ kind: "mcp", name: "tool" }]; }, v => { v.draft.kb = [{ kind: "unknown", name: "bad" }]; },
    v => { v.queue.paused = "true"; }, v => { v.queue.pending = [null]; }, v => { v.queue.pending = [entry(), entry()]; },
    v => { v.queue.pending[0].id = "../invalid"; }, v => { v.queue.pending[0].text = "  "; },
    v => { v.queue.pending[0].kind = "compact"; }, v => { v.queue.pending[0].promptText = {}; },
    v => { v.edit = { entry: entry(), index: 0, draft: draft() }; },
    v => { v.edit = { entry: entry("edit"), index: -1, draft: draft() }; },
    v => { v.edit = { entry: entry("edit"), index: 0.5, draft: draft() }; },
    v => { v.edit = { entry: entry("edit"), index: MAX_ITEMS + 1, draft: draft() }; },
  ];
  for (const invalid of [null, [], {}, "state"]) assert.equal(normalizeComposerState(invalid), null);
  for (const mutate of mutations) { const value = state(); mutate(value); assert.equal(normalizeComposerState(value), null, mutate.toString()); }
});

test("native permissions survive JSON round-trips in the draft, queue, edited prompt and restored draft", () => {
  const choices = [
    ["openai", "openai:on-request:read-only:user"],
    ["openai", "openai:on-request:workspace-write:auto_review"],
    ["openai", "openai:never:danger-full-access:user"],
    ["claude", "claude:manual"], ["claude", "claude:acceptEdits"], ["claude", "claude:plan"],
    ["claude", "claude:auto"], ["claude", "claude:dontAsk"], ["claude", "claude:bypassPermissions"],
    ["grok", "grok:default:configured"], ["grok", "grok:acceptEdits:workspace"], ["grok", "grok:plan:read-only"],
    ["grok", "grok:auto:strict"], ["grok", "grok:dontAsk:devbox"], ["grok", "grok:bypassPermissions:off"],
    ...["openai", "claude", "grok"].flatMap(provider => [[provider, "ask"], [provider, "auto"]]),
  ].map(([provider, permissionMode]) => ({ provider, permissionMode, model: `${provider}-selected`, effort: "high" }));
  for (const [index, selected] of choices.entries()) {
    const other = choices[(index + 1) % choices.length];
    const value = { version: 1, draft: { ...draft("Draft to keep"), ...selected },
      queue: { paused: true, pending: [{ ...entry(), ...other }, { ...entry("second"), ...selected }] },
      edit: { entry: { ...entry("editing"), ...selected }, index: 1, draft: { ...draft("Before editing"), ...other } } };
    const before = JSON.stringify(value);
    const normalized = normalizeComposerState(JSON.parse(before));
    assert.deepEqual(normalized, value, `${selected.provider} ${selected.permissionMode}`);
    assert.deepEqual(normalizeComposerState(JSON.parse(JSON.stringify(normalized))), value);
    assert.equal(JSON.stringify(value), before, "normalization must not rewrite selections in the input");
  }
});

test("foreign or invalid native permissions reject the whole composer in every editor state", () => {
  const invalid = [
    ["grok", "claude:auto"], ["claude", "grok:auto:configured"], ["openai", "claude:bypassPermissions"],
    ["claude", "claude:default"], ["claude", "claude:auto:off"],
    ["grok", "grok:auto"], ["grok", "grok:auto:unknown"], ["grok", "grok:auto:strict:extra"],
    ["openai", "openai:untrusted:read-only:user"], ["openai", "openai:on-request:off:user"],
    ["openai", "openai:on-request:read-only:guardian_subagent"], ["openai", "openai:never:workspace-write:unknown"],
    ["grok", "grok:auto:strict\n"], ["claude", { mode: "bypassPermissions" }],
  ];
  const slots = [value => value.draft, value => value.queue.pending[0], value => value.edit.entry, value => value.edit.draft];
  for (const [provider, permissionMode] of invalid) for (const slot of slots) {
    const value = state();
    value.edit = { entry: entry("editing"), index: 1, draft: draft("Original draft") };
    Object.assign(slot(value), { provider, permissionMode });
    const before = JSON.stringify(value);
    assert.equal(normalizeComposerState(value), null, `${provider} ${JSON.stringify(permissionMode)}`);
    assert.equal(JSON.stringify(value), before);
  }
});

test("composer size limits reject excess data instead of truncating pending prompts", () => {
  const value = state();
  value.draft.text = "a".repeat(MAX_TEXT_BYTES);
  assert.equal(normalizeComposerState(value).draft.text.length, MAX_TEXT_BYTES);
  value.draft.text += "a";
  assert.equal(normalizeComposerState(value), null);
  value.draft.text = "🙂".repeat(MAX_TEXT_BYTES / 4 + 1);
  assert.equal(normalizeComposerState(value), null, "the text limit counts UTF-8 bytes");
  value.draft = draft();
  value.queue.pending = Array.from({ length: MAX_ITEMS }, (_, index) => entry(`queued-${index}`));
  assert.equal(normalizeComposerState(value).queue.pending.length, MAX_ITEMS);
  value.queue.pending.push(entry("one-too-many"));
  assert.equal(normalizeComposerState(value), null);
  value.queue.pending = Array.from({ length: 4 }, (_, index) => ({ ...entry(`big-${index}`), text: "x".repeat(MAX_TEXT_BYTES) }));
  assert.ok(Buffer.byteLength(JSON.stringify(value)) > MAX_STATE_BYTES);
  assert.equal(normalizeComposerState(value), null, "aggregate state is also bounded");
});

test("only useful unsent content counts as composer content and preview attachments include every editor state", () => {
  const value = { version: 1, draft: draft("  "), queue: { paused: true, pending: [] } };
  assert.equal(hasComposerContent(value), false, "provider/effort/permission selection alone is not a draft");
  value.draft.quotes = [" quote "];
  assert.equal(hasComposerContent(value), true);
  assert.equal(composerTitleSource(value), " quote ");
  value.draft.quotes = [];
  value.queue.pending.push({ ...entry(), attachments: [{ path: "/tmp/queued.png", name: "queued.png" }] });
  value.draft.attachments = [{ path: "/tmp/draft.png", name: "draft.png" }];
  value.edit = { entry: { ...entry("editing"), attachments: [{ path: "/tmp/edit.png", name: "edit.png" }] }, index: 0,
    draft: { ...draft(), attachments: [{ path: "/tmp/previous.png", name: "previous.png" }] } };
  assert.equal(composerTitleSource(value), "Queued prompt");
  assert.deepEqual(composerAttachments(value).map(item => item.name), ["draft.png", "queued.png", "edit.png", "previous.png"]);
});

test("attachment-only queued prompts and edits round-trip without inserting text or losing the draft", () => {
  const file = { path: "/project/YAAM-data/.attachments/fixture.png", name: "Screenshot.png" };
  for (const content of ["", " \n "]) {
    const value = { version: 1, draft: draft(""), queue: { paused: true,
      pending: [{ ...entry(), text: content, attachments: [file] }] } };
    const normalized = normalizeComposerState(value);
    assert.deepEqual(normalized, value);
    assert.deepEqual(normalizeComposerState(JSON.parse(JSON.stringify(normalized))), value);
    assert.equal(composerTitleSource(normalized), "");
    assert.equal(hasComposerContent(normalized), true);
    value.edit = { entry: { ...entry("image-edit"), text: content, attachments: [file] }, index: 0, draft: draft("Original draft") };
    value.queue.pending = [];
    const editing = normalizeComposerState(value);
    assert.deepEqual(editing.edit, value.edit);
    assert.equal(composerTitleSource(editing), "");
    assert.equal(editing.edit.draft.text, "Original draft");
    file.name = "Mutated after normalization";
    assert.equal(editing.edit.entry.attachments[0].name, "Screenshot.png");
    file.name = "Screenshot.png";
  }
});

test("scheduled messages persist local send times, attachments and remain composer content", () => {
  const value = state();
  value.queue.pending = [];
  value.draft.text = "";
  const sendAt = "2026-09-18T17:30:00.000Z";
  value.scheduled = [{ ...entry("sched-1"), text: "Later prompt", sendAt,
    attachments: [{ path: "/tmp/later.png", name: "later.png" }] }];
  const normalized = normalizeComposerState(value);
  assert.equal(normalized.scheduled[0].sendAt, sendAt);
  assert.equal(normalized.scheduled[0].text, "Later prompt");
  assert.deepEqual(normalized.scheduled[0].attachments, [{ path: "/tmp/later.png", name: "later.png" }]);
  assert.deepEqual(normalizeComposerState(JSON.parse(JSON.stringify(normalized))), normalized);
  assert.equal(hasComposerContent(normalized), true);
  assert.equal(composerTitleSource(normalized), "Later prompt");
  assert.deepEqual(composerAttachments(normalized).map(item => item.name), ["later.png"]);
  value.scheduled[0].sendAt = "2026-09-18T19:30:00+02:00";
  assert.equal(normalizeComposerState(value).scheduled[0].sendAt, "2026-09-18T17:30:00.000Z");
});

test("scheduled messages reject missing times, duplicate IDs and collisions with the queue", () => {
  const sendAt = "2026-09-18T17:30:00.000Z";
  const mutations = [
    v => { v.scheduled = [{ ...entry("sched-1") }]; },
    v => { v.scheduled = [{ ...entry("sched-1"), sendAt: "not-a-date" }]; },
    v => { v.scheduled = [{ ...entry("sched-1"), sendAt: "" }]; },
    v => { v.scheduled = [{ ...entry("queued-1"), sendAt }]; },
    v => { v.scheduled = [{ ...entry("sched-1"), sendAt }, { ...entry("sched-1"), sendAt, text: "Other" }]; },
    v => { v.edit = { entry: entry("sched-1"), index: 0, draft: draft() }; v.scheduled = [{ ...entry("sched-1"), sendAt }]; },
  ];
  for (const mutate of mutations) {
    const value = state();
    mutate(value);
    assert.equal(normalizeComposerState(value), null, mutate.toString());
  }
  const omitted = state();
  assert.equal(normalizeComposerState(omitted).scheduled, undefined);
});

test("empty queued prompts still reject missing or invalid attachments and knowledge-base-only state", () => {
  for (const attachments of [[], null, {}, [{ path: "", name: "Screenshot.png" }],
    [{ path: "/project/image\0.png", name: "Screenshot.png" }], [{ path: "/project/image.png" }]]) {
    const value = state();
    value.queue.pending[0] = { ...entry(), text: " ", attachments, kb: [{ kind: "file", path: "notes.md", name: "notes.md" }] };
    assert.equal(normalizeComposerState(value), null);
  }
});

test("queued chat targets survive a JSON restore with stable UUIDs and bounded display metadata", () => {
  const value = state();
  const target = { id: "9838d459-645d-49a2-b3ec-949dc9ab7f1e", identifierLabel: "caffè2", title: "Chat da consultare", color: "#2F81BC", kind: "chat", path: "chat:ignored", messages: [{ content: "not saved" }] };
  value.queue.pending[0].chatTargets = [target];
  value.edit = { entry: { ...entry("editing"), chatTargets: [{ id: "target-2", identifierLabel: "青い鯨3", title: "", color: "" }] }, index: 1, draft: draft() };
  const normalized = normalizeComposerState(value);
  assert.deepEqual(normalized.queue.pending[0].chatTargets, [{ id: target.id, identifierLabel: "caffè2", title: "Chat da consultare", color: "#2f81bc" }]);
  assert.deepEqual(normalized.edit.entry.chatTargets, [{ id: "target-2", identifierLabel: "青い鯨3", title: "", color: "" }]);
  assert.deepEqual(normalizeComposerState(JSON.parse(JSON.stringify(normalized))), normalized);
  target.identifierLabel = "RenamedAfterQueue";
  target.title = "A different title";
  assert.equal(normalized.queue.pending[0].chatTargets[0].id, target.id);
  assert.equal(normalized.queue.pending[0].chatTargets[0].identifierLabel, "caffè2");
  assert.equal(normalized.queue.pending[0].chatTargets[0].title, "Chat da consultare");
  assert.equal(normalizeComposerState(state()).queue.pending[0].chatTargets, undefined);
  value.queue.pending[0].chatTargets = [{ id: "legacy", identifierLabel: "delfino", title: "Legacy color" }];
  assert.equal(normalizeComposerState(value).queue.pending[0].chatTargets[0].color, "");
  value.queue.pending[0].chatTargets = [];
  assert.deepEqual(normalizeComposerState(value).queue.pending[0].chatTargets, []);
});

test("queued chat targets reject malformed identities, duplicate IDs and unsafe metadata", () => {
  const valid = { id: "target-1", identifierLabel: "delfino", title: "Delfini", color: "#d34f4f" };
  const invalidLists = [
    null, {}, [null], [valid, valid], [{ ...valid, id: "../outside" }], [{ ...valid, id: "" }],
    [{ ...valid, id: "a".repeat(81) }], [{ ...valid, identifierLabel: "" }],
    [{ ...valid, identifierLabel: "x".repeat(257) }], [{ ...valid, identifierLabel: "delfino\n" }],
    [{ ...valid, identifierLabel: "bad\u202evalue" }], [{ ...valid, identifierLabel: "bad\u2066value" }],
    [{ ...valid, identifierLabel: "bad\u0085value" }], [{ ...valid, title: "x".repeat(121) }],
    [{ ...valid, title: 5 }], [{ ...valid, color: "red" }], [{ ...valid, color: "#fff" }],
    [{ ...valid, color: "#d34f4f;" }], [{ ...valid, color: null }],
    Array.from({ length: MAX_ITEMS + 1 }, (_, index) => ({ ...valid, id: `target-${index}` })),
  ];
  for (const list of invalidLists) {
    const value = state(); value.queue.pending[0].chatTargets = list;
    assert.equal(normalizeComposerState(value), null, JSON.stringify(list).slice(0, 180));
  }
  const value = state();
  value.queue.pending[0].chatTargets = Array.from({ length: MAX_ITEMS }, (_, index) => ({ ...valid, id: `target-${index}` }));
  assert.equal(normalizeComposerState(value).queue.pending[0].chatTargets.length, MAX_ITEMS);
});

test("folder paths and kind survive drafts, queues, edits and schedules without preview payloads", () => {
  const folder = { name: "Research.pdf", path: "/outside/Research.pdf", kind: "folder" };
  const value = state();
  value.draft.attachments = [{ ...folder, children: ["must not be saved"], preview: "excluded" }];
  value.queue.pending[0].attachments = [folder];
  value.edit = { entry: { ...entry("edit-folder"), attachments: [folder] }, index: 1, draft: value.draft };
  value.scheduled = [{ ...entry("later-folder"), attachments: [folder], sendAt: "2026-09-21T12:00:00.000Z" }];
  const normalized = normalizeComposerState(value);
  assert.deepEqual(composerAttachments(normalized), Array(5).fill(folder));
  assert.deepEqual(normalizeComposerState(JSON.parse(JSON.stringify(normalized))), normalized);
});

test("the explicit pause of the queue is kept only as a real true", () => {
  const { normalizeComposerState } = require("../src/main/chat-composer-state");
  const held = normalizeComposerState({ ...state(), queue: { paused: true, held: true, pending: [entry()] } });
  assert.equal(held.queue.held, true);
  assert.equal(held.queue.paused, true);
  assert.equal("held" in normalizeComposerState({ ...state(), queue: { paused: true, held: "yes", pending: [] } }).queue, false);
  assert.equal("held" in normalizeComposerState(state()).queue, false);
});
