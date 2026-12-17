const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { JSDOM } = (() => { try { return require("jsdom"); } catch { return {}; } })();
const tasks = require("../src/renderer/js/chat-tasks");
const { createChatStorage: createStorage } = require("../src/main/chat-storage");

const createChatStorage = (options = {}) => createStorage({ getIdentifierWords: () => ["pineapple", "dolphin", "turtle"],
  getIdentifierLists: () => ({ en: ["pineapple", "dolphin", "turtle"], it: ["ananas", "delfino", "tartaruga"] }), randomInt: () => 0, ...options });

test("clearing a child's completed tasks commits both its sidecar and transcript", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-child-task-clear-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = path.join(root, "YAAM-data", "chats");
  const id = "subchat-" + require("node:crypto").createHash("sha256").update(JSON.stringify(["parent", "child"])).digest("hex").slice(0, 40);
  const child = path.join(folder, id);
  await fs.mkdir(child, { recursive: true });
  const file = path.join(child, id + ".json");
  const open = { id: "open", text: "Keep", done: false };
  await fs.writeFile(file, JSON.stringify({ id, title: "Child", messages: [], subagentOrigin: { chatId: "parent", id: "child" },
    tasks: [open, { id: "done", text: "Clear", done: true }] }));
  const result = await createChatStorage().clearChildTasks(folder, id, ["open", "done"]);
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.cleared, ["done"]);
  for (const name of [file, path.join(child, "native-tasks.json")]) {
    assert.deepEqual(JSON.parse(await fs.readFile(name, "utf8")).tasks, [open]);
  }
  assert.equal(JSON.parse(await fs.readFile(file, "utf8")).title, "Child");
});

test("task records are validated, deduplicated and capped exactly like the engine", () => {
  const raw = [
    { id: "task-1", text: "  A   B ", done: 1, createdAt: "2026-09-22T10:00:00+00:00", updatedAt: String.fromCharCode(0) },
    { id: "bad id", text: "x" }, { id: "task-1", text: "duplicate" }, { id: "task-2", text: "", done: true },
    "text", null, { id: "task-3", text: "C", done: true, completedAt: "2026-09-22T11:00:00+00:00" },
  ];
  assert.deepEqual(tasks.normalize(raw), [
    { id: "task-1", text: "A B", done: false, createdAt: "2026-09-22T10:00:00+00:00" },
    { id: "task-3", text: "C", done: true, completedAt: "2026-09-22T11:00:00+00:00" },
  ]);
  assert.equal(tasks.normalize([{ id: "task-1", text: "x".repeat(600) }])[0].text.length, tasks.MAX_TEXT);
  assert.equal(tasks.normalize(Array.from({ length: tasks.MAX_TASKS + 5 }, (_, i) => ({ id: `task-${i}`, text: String(i) }))).length, tasks.MAX_TASKS);
  assert.deepEqual(tasks.normalize("nope"), []);
  assert.equal(tasks.same([{ id: "task-1", text: "A", done: false, createdAt: "x" }], [{ id: "task-1", text: "A", done: false }]), true);
  assert.equal(tasks.same([{ id: "task-1", text: "A", done: false }], [{ id: "task-1", text: "A", done: true }]), false);
});

test("groups: parent links are validated like the engine, ordered as an outline and compared", () => {
  const raw = [{ id: "b", text: "B", parentId: "a" }, { id: "a", text: "A" }, { id: "c", text: "C", parentId: "zz" }, { id: "d", text: "D", parentId: "d" },
    { id: "e", text: "E", parentId: "f" }, { id: "f", text: "F", parentId: "e" }, { id: "g", text: "G", parentId: "b" }, { id: "h", text: "H", parentId: "g" }, { id: "i", text: "I", parentId: 7 }];
  assert.deepEqual(tasks.normalize(raw).map(task => [task.id, task.parentId || null]),
    [["a", null], ["b", "a"], ["g", "b"], ["c", null], ["d", null], ["e", null], ["f", "e"], ["h", null], ["i", null]]);
  assert.equal(tasks.MAX_NESTING, 3);
  assert.equal(tasks.same([{ id: "a", text: "A" }, { id: "b", text: "B", parentId: "a" }], [{ id: "b", text: "B", parentId: "a" }, { id: "a", text: "A" }]), true, "outline order is canonical");
  assert.equal(tasks.same([{ id: "a", text: "A" }, { id: "b", text: "B", parentId: "a" }], [{ id: "a", text: "A" }, { id: "b", text: "B" }]), false, "a moved task is a change");
  const { depths, children } = tasks.outline(tasks.normalize(raw));
  assert.deepEqual([...depths.entries()].filter(([id]) => ["a", "b", "g", "h"].includes(id)), [["a", 0], ["b", 1], ["g", 2], ["h", 0]]);
  assert.deepEqual(children.get("a").map(task => task.id), ["b"]);
});

test("the task list is saved with the chat, survives reopening and disappears when emptied", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-chat-tasks-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = path.join(root, "chats");
  await fs.mkdir(folder);
  const storage = createChatStorage();
  const id = "chat-tasks-1";
  const base = { id, provider: "openai", model: "gpt", effort: "high", permissionMode: "ask", kb: [],
    messages: [{ role: "user", content: "Plan" }, { role: "assistant", content: "Ok", status: "complete" }] };
  const list = [{ id: "task-a", text: "Scrivere i test", done: false, createdAt: "2026-09-22T10:00:00+00:00" },
    { id: "task-b", text: "Documentare", done: true, completedAt: "2026-09-22T11:00:00+00:00" }, { id: "broken" },
    { id: "task-c", text: "Un passo", done: false, parentId: "task-a" }, { id: "task-d", text: "Orfano", done: false, parentId: "missing" }];
  assert.equal((await storage.save(folder, { ...base, tasks: list })).ok, true);
  const saved = JSON.parse(await fs.readFile(path.join(folder, id, `${id}.json`), "utf8"));
  assert.deepEqual(saved.tasks, tasks.normalize(list));
  assert.deepEqual(saved.tasks.map(item => [item.id, item.parentId || null]), [["task-a", null], ["task-c", "task-a"], ["task-b", null], ["task-d", null]]);
  const reopened = createChatStorage();
  assert.equal((await reopened.save(folder, { ...base, tasks: saved.tasks })).ok, true);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(folder, id, `${id}.json`), "utf8")).tasks, saved.tasks);
  assert.equal((await reopened.save(folder, { ...base, tasks: [] })).ok, true);
  assert.equal("tasks" in JSON.parse(await fs.readFile(path.join(folder, id, `${id}.json`), "utf8")), false);
  assert.equal((await reopened.save(folder, { ...base, tasks: "garbage" })).ok, true);
  assert.equal("tasks" in JSON.parse(await fs.readFile(path.join(folder, id, `${id}.json`), "utf8")), false);
});

test("rows show an empty circle or a check, keep their order and reuse elements across updates", { skip: !JSDOM && "jsdom not installed" }, () => {
  const dom = new JSDOM("<div id='list'></div>");
  const container = dom.window.document.getElementById("list");
  const t = key => ({ "Task completed": "Completato", "Task not completed": "Da fare", Tasks: "Attività" })[key] || key;
  tasks.render(container, [{ id: "task-1", text: "Uno", done: false }, { id: "task-2", text: "Due", done: true }], { t });
  assert.equal(container.classList.contains("hidden"), false);
  assert.equal(container.getAttribute("aria-label"), "Attività");
  const rows = [...container.children];
  assert.deepEqual(rows.map(row => row.dataset.taskId), ["task-1", "task-2"]);
  assert.deepEqual(rows.map(row => row.classList.contains("is-done")), [false, true]);
  assert.deepEqual(rows.map(row => row.getAttribute("aria-label")), ["Da fare: Uno", "Completato: Due"]);
  assert.ok(rows.every(row => row.querySelector(".chat-task-state svg .chat-task-check")));
  tasks.render(container, [{ id: "task-2", text: "Due", done: false }, { id: "task-3", text: "Tre", done: false }], { t });
  const next = [...container.children];
  assert.deepEqual(next.map(row => row.dataset.taskId), ["task-2", "task-3"]);
  assert.equal(next[0], rows[1], "an unchanged task keeps its element");
  assert.equal(next[0].classList.contains("is-done"), false);
  tasks.render(container, [{ id: "g", text: "Gruppo", done: false }, { id: "s1", text: "Primo", done: true, parentId: "g" }, { id: "s2", text: "Secondo", done: false, parentId: "g" }], { t });
  const grouped = [...container.children];
  assert.deepEqual(grouped.map(row => [row.dataset.taskId, row.dataset.depth, row.classList.contains("is-group"), row.querySelector(".chat-task-count").textContent]),
    [["g", "0", true, "1/2"], ["s1", "1", false, ""], ["s2", "1", false, ""]]);
  assert.equal(grouped[0].getAttribute("aria-label"), "Da fare: Gruppo · {done} of {total} subtasks completed");
  tasks.render(container, [], { t });
  assert.equal(container.classList.contains("hidden"), true);
  assert.equal(container.children.length, 0);
});

// The same saved records the engine test normalizes (tests/test_chat_task_mcp.py).
const PROTOCOL_RECORDS = [
  { id: "g", text: "Gruppo", done: true, completedAt: "2026-09-29T10:00:00+00:00" },
  { id: "s", text: "Passo", done: false, parentId: "g", suspended: true, suspendedAt: "2026-09-29T10:01:00+00:00",
    agentId: "agent-1", agentTitle: "  Verificare   i test ", assignedAt: "2026-09-29T10:02:00+00:00" },
  { id: "d", text: "Fatto", done: true, suspended: true, suspendedAt: "x", agentId: " spaced ", assignedAt: "y" },
  { id: "e", text: "Senza titolo", agentId: "agent-2", agentTitle: 5, suspended: "yes" },
];

test("suspensions and subagent assignments are normalized exactly like the engine, and a done group with open steps reopens", () => {
  const expected = [
    { id: "g", text: "Gruppo", done: false },
    { id: "s", text: "Passo", done: false, parentId: "g", suspended: true, suspendedAt: "2026-09-29T10:01:00+00:00",
      agentId: "agent-1", agentTitle: "Verificare i test", assignedAt: "2026-09-29T10:02:00+00:00" },
    { id: "d", text: "Fatto", done: true },
    { id: "e", text: "Senza titolo", done: false, agentId: "agent-2" },
  ];
  assert.deepEqual(tasks.normalize(PROTOCOL_RECORDS), expected);
  const { resolvePython } = require("../src/main/engine");
  const python = resolvePython();
  if (!python) return;
  const script = "import json,sys; from engine.chat_task_mcp import normalize_tasks, removable_completed, actionable_tasks, suspended_ids;"
    + "raw=json.load(sys.stdin); tasks=normalize_tasks(raw['tasks']);"
    + "print(json.dumps({'tasks': tasks, 'removable': sorted(removable_completed(tasks)), 'suspended': sorted(suspended_ids(tasks))}))";
  const sample = [...PROTOCOL_RECORDS, { id: "c", text: "Chiuso", done: true }, { id: "c1", text: "Dentro", done: true, parentId: "c" },
    { id: "o", text: "Aperto", done: false }, { id: "o1", text: "Fatto dentro aperto", done: true, parentId: "o" }];
  const engine = require("node:child_process").spawnSync(python, ["-c", script], { cwd: path.join(__dirname, ".."),
    input: JSON.stringify({ tasks: sample }), encoding: "utf8" });
  assert.equal(engine.status, 0, engine.stderr);
  const parity = JSON.parse(engine.stdout);
  assert.deepEqual(tasks.normalize(sample), parity.tasks, "renderer and engine keep identical records");
  assert.deepEqual([...tasks.removableCompleted(sample)].sort(), parity.removable);
  assert.deepEqual([...tasks.suspendedIds(tasks.normalize(sample))].sort(), parity.suspended);
});

test("a suspension or an assignment is a change that the renderer saves", () => {
  const base = [{ id: "a", text: "A", done: false }];
  assert.equal(tasks.same(base, [{ ...base[0], suspended: true }]), false);
  assert.equal(tasks.same(base, [{ ...base[0], agentId: "agent-1" }]), false);
  assert.equal(tasks.same([{ ...base[0], agentId: "agent-1", agentTitle: "X" }], [{ ...base[0], agentId: "agent-1", agentTitle: "Y" }]), false);
  assert.equal(tasks.same([{ ...base[0], agentId: "agent-1", assignedAt: "t1" }], [{ ...base[0], agentId: "agent-1", assignedAt: "t2" }]), true);
});

test("emptying completed tasks keeps open ones and removes a group only with its whole completed subtree", () => {
  const list = [{ id: "done", text: "Fatto", done: true }, { id: "g", text: "Gruppo aperto", done: false },
    { id: "g1", text: "Passo fatto", done: true, parentId: "g" }, { id: "g2", text: "Passo aperto", done: false, parentId: "g" },
    { id: "c", text: "Gruppo chiuso", done: true }, { id: "c1", text: "Interno", done: true, parentId: "c" }];
  assert.deepEqual([...tasks.removableCompleted(list)].sort(), ["c", "c1", "done", "g1"]);
  assert.deepEqual([...tasks.removableCompleted(list, new Set(["c"]))], [], "a group goes only with its subtasks");
  const { tasks: remaining, cleared } = tasks.clearCompleted(list);
  assert.deepEqual(remaining.map(task => task.id), ["g", "g2"]);
  assert.deepEqual(cleared.sort(), ["c", "c1", "done", "g1"]);
  assert.deepEqual(tasks.clearCompleted([{ id: "a", text: "A" }]), { tasks: [{ id: "a", text: "A", done: false }], cleared: [] });
});

test("the panel shows a robot naming the subagent, suspended rows and a trash button enabled only by completed tasks",
  { skip: !JSDOM && "jsdom not installed" }, () => {
    const dom = new JSDOM("<body><div id='panel' class='chat-tasks'><div class='chat-tasks-list'></div><button class='chat-tasks-clear' disabled></button></div></body>");
    const document = dom.window.document;
    const panel = document.getElementById("panel");
    const list = panel.querySelector(".chat-tasks-list");
    const clear = panel.querySelector(".chat-tasks-clear");
    const t = (key, vars = {}) => ({ "Assigned to subagent: {title}": "Assegnato al subagente: {title}", "Task suspended": "Sospeso",
      "Task not completed": "Da fare", "Task completed": "Completato", "Clear completed tasks": "Svuota i task completati" })[key]?.replace("{title}", vars.title) || key;
    const titles = new Map([["agent-1", "Verificare i test (titolo attuale)"]]);
    const host = { t, agentTitle: id => titles.get(id) };
    tasks.render(panel, [{ id: "a", text: "Delegato", done: false, agentId: "agent-1", agentTitle: "Titolo salvato" },
      { id: "b", text: "Sospeso", done: false, suspended: true }, { id: "c", text: "Libero", done: false }], host);
    assert.equal(list.getAttribute("role"), "list");
    assert.equal(panel.classList.contains("hidden"), false);
    const rows = [...list.children];
    assert.deepEqual(rows.map(row => row.dataset.taskId), ["a", "b", "c"]);
    const robot = rows[0].querySelector(".chat-task-agent");
    assert.equal(robot.hidden, false);
    assert.equal(robot.dataset.agentTitle, "Verificare i test (titolo attuale)", "the subagent's current title wins");
    assert.equal(robot.getAttribute("aria-label"), "Assegnato al subagente: Verificare i test (titolo attuale)");
    assert.equal(robot.getAttribute("title"), "", "the row's own tooltip stays off the robot");
    assert.ok(robot.querySelector(".chat-task-agent-icon"));
    assert.equal(rows[2].querySelector(".chat-task-agent").hidden, true);
    assert.equal(rows[1].classList.contains("is-suspended"), true);
    assert.match(rows[1].getAttribute("aria-label"), /^Sospeso: Sospeso/);
    assert.ok(rows[1].querySelector(".chat-task-pause"));
    robot.dispatchEvent(new dom.window.Event("mouseenter"));
    const tip = document.getElementById("chat-task-agent-tip");
    assert.equal(tip.hidden, false);
    assert.equal(tip.getAttribute("role"), "tooltip");
    assert.equal(tip.textContent, "Verificare i test (titolo attuale)");
    assert.equal(robot.getAttribute("aria-describedby"), "chat-task-agent-tip");
    robot.dispatchEvent(new dom.window.Event("mouseleave"));
    assert.equal(tip.hidden, true);
    assert.equal(clear.disabled, true, "nothing completed yet");
    assert.equal(clear.getAttribute("aria-label"), "Svuota i task completati");
    robot.dispatchEvent(new dom.window.Event("focus"));
    assert.equal(tip.hidden, false);
    titles.clear();
    tasks.render(panel, [{ id: "a", text: "Delegato", done: true, agentId: "agent-1", agentTitle: "Titolo salvato" },
      { id: "b", text: "Sospeso", done: false, suspended: true }], host);
    assert.equal(robot.hidden, true, "a saved assignment alone has no visible robot");
    assert.equal(rows[0].classList.contains("is-assigned"), false);
    assert.doesNotMatch(rows[0].getAttribute("aria-label"), /Assegnato/);
    assert.equal(tip.hidden, true, "a removed child takes its tooltip with it");
    assert.equal(clear.disabled, false);
    assert.equal(clear.dataset.count, "1");
    robot.dispatchEvent(new dom.window.Event("focus"));
    assert.equal(tip.hidden, true);
    tasks.render(panel, [{ id: "b", text: "Sospeso", done: false, suspended: true }], host);
    assert.equal(tip.hidden, true, "a removed row takes its tooltip with it");
    assert.equal(clear.disabled, true);
    tasks.render(panel, [{ id: "b", text: "Sospeso", done: true }], { ...host, canClear: false });
    assert.equal(clear.hidden, true, "an archived conversation offers no trash");
    tasks.render(panel, [], host);
    assert.equal(panel.classList.contains("hidden"), true);
    assert.equal(list.children.length, 0);
  });

test("suspensions and assignments are saved with the chat and emptied tasks leave the file", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-chat-tasks-protocol-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = path.join(root, "chats");
  await fs.mkdir(folder);
  const storage = createChatStorage();
  const id = "chat-tasks-2";
  const base = { id, provider: "claude", model: "opus", effort: "high", permissionMode: "ask", kb: [],
    messages: [{ role: "user", content: "Plan" }, { role: "assistant", content: "Ok", status: "complete" }] };
  const list = [{ id: "a", text: "Delegato", done: true, agentId: "agent-1", agentTitle: "Verificare", assignedAt: "2026-09-29T10:00:00+00:00" },
    { id: "b", text: "Sospeso", done: false, suspended: true, suspendedAt: "2026-09-29T10:01:00+00:00" }];
  assert.equal((await storage.save(folder, { ...base, tasks: list })).ok, true);
  const file = path.join(folder, id, `${id}.json`);
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")).tasks, tasks.normalize(list));
  const { tasks: remaining } = tasks.clearCompleted(list);
  assert.equal((await storage.save(folder, { ...base, tasks: remaining })).ok, true);
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")).tasks.map(task => task.id), ["b"]);
});
