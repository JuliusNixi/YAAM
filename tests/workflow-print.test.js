const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { parseProjectSettings, saveProjectSettings, loadProjectSettings, workflowSettingsPath } = require("../src/shared/project");
const { BUILTIN_MCPS, SYSTEM_MCPS } = require("../src/shared/kb");

const sourceTypes = ["{{Writer_out}}", "{{shell_1_stdout}}", "{{shell_1_stderr}}", "{{shell_1_exitcode}}",
  "{{text_1_out}}", "{{evaluate_1_out}}", "{{number_1_out}}", "{{open_file_1_path}}", "{{open_file_1_stream}}"];
const node = source => ({ name: "Print", type: "print", x: 240, y: 160, source });
const settings = print => ({ workflow: { agents: [print], edges: [], startPoint: null, stopPoint: null } });

test("Print source survives raw project parsing for every output reference family", () => {
  for (const source of sourceTypes) {
    const parsed = parseProjectSettings(JSON.stringify(settings(node(source))));
    assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
    assert.deepEqual(parsed.data.workflow.agents, [node(source)]);
  }
});

test("Print async selection remains raw on parse for Python preflight", () => {
  for (const asyncPrint of ["false", "true", "{{boolean_1_out}}", "  {{BOOLEAN_1_OUT}}  ", "", "unknown", null, true, 1, [], {}]) {
    const print = { ...node(sourceTypes[0]), asyncPrint };
    const parsed = parseProjectSettings(JSON.stringify(settings(print)));
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.data.workflow.agents, [print]);
  }
  const legacy = parseProjectSettings(JSON.stringify(settings(node(sourceTypes[0]))));
  assert.equal(Object.hasOwn(legacy.data.workflow.agents[0], "asyncPrint"), false);
});

test("the engine accepts parsed Print settings and rejects invalid fields before execution", () => {
  const cases = [node(sourceTypes[0]), ...[undefined, "", "  ", null, 1, false, [], {},
    "{{Missing_out}}", "{{Writer_out}} trailing text"].map(node),
    ...[{ name: "Print module" }, { name: "a".repeat(51) }].map(bad => ({ ...node(sourceTypes[0]), ...bad }))];
  const workflows = cases.map(item => {
    const parsed = parseProjectSettings(JSON.stringify(settings(item))).data.workflow;
    parsed.agents.unshift({ name: "Writer", type: "llm", provider: "openai", x: 0, y: 0 });
    return parsed;
  });
  workflows.push(parseProjectSettings(JSON.stringify(settings(node(sourceTypes[0])))).data.workflow);
  const source = "import json,sys\nfrom engine.schema import validate_workflow\nprint(json.dumps([not bool(validate_workflow(workflow,refs=False)) for workflow in json.load(sys.stdin)]))\n";
  const child = spawnSync("python3", ["-c", source], { cwd: path.resolve(__dirname, ".."), input: JSON.stringify(workflows), encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), [true, ...Array(cases.length).fill(false)]);
});

test("saving and reopening a workflow preserves Print, its edges and source without LLM fields", async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-print-project-"));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  await fs.mkdir(path.join(folder, "YAAM-data", "workflow"), { recursive: true });
  const filename = path.join(folder, "YAAM-data", "workflow", "workflow.json");
  await fs.writeFile(filename, JSON.stringify({ metadata: { preserved: true }, workflow: { agents: [], edges: [] } }));
  const text = { name: "Text", type: "text", x: 240, y: 40, text: "Caffè ☕\nSeconda riga", textIndex: 1 };
  const print = { ...node("  {{text_1_out}}  "), provider: "openai", preamble: "must not become an agent", path: "no-file.txt" };
  const edge = { from: { name: "Text", pin: "bottom" }, to: { name: "Print", pin: "top" } };
  await saveProjectSettings(folder, { agents: [text, print], edges: [edge], startPoint: null, stopPoint: null });
  const reopened = await loadProjectSettings(folder);
  assert.equal(reopened.ok, true);
  assert.deepEqual(reopened.data.workflow.agents, [text, { ...node("{{text_1_out}}"), asyncPrint: "false" }]);
  assert.deepEqual(reopened.data.workflow.edges, [edge]);
  assert.deepEqual(JSON.parse(await fs.readFile(filename, "utf8")).metadata, { preserved: true });
});

test("saving and reopening Print preserves literal and Boolean async selections", async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-print-async-project-"));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  await fs.mkdir(path.join(folder, "YAAM-data", "workflow"), { recursive: true });
  const boolean = { name: "Flag", type: "boolean", x: 0, y: 0, value: "true", booleanIndex: 1 };
  const text = { name: "Text", type: "text", x: 0, y: 100, text: "Caffè ☕", textIndex: 1 };
  for (const asyncPrint of [undefined, "false", "true", "{{boolean_1_out}}", "  {{boolean_1_out}}  "]) {
    const print = node("{{text_1_out}}");
    if (asyncPrint !== undefined) print.asyncPrint = asyncPrint;
    const graph = { ...settings(print).workflow, agents: [boolean, text, print] };
    const saved = await saveProjectSettings(folder, graph);
    const reopened = await loadProjectSettings(folder);
    assert.equal(reopened.ok, true);
    assert.deepEqual(reopened.data, saved);
    assert.deepEqual(reopened.data.workflow.agents, [boolean, text, {
      ...node("{{text_1_out}}"), asyncPrint: asyncPrint === undefined ? "false" : asyncPrint.trim(),
    }]);
  }
});

test("Print serialization never converts invalid async selections into valid literals", async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-print-raw-async-project-"));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  await fs.mkdir(path.join(folder, "YAAM-data", "workflow"), { recursive: true });
  for (const asyncPrint of ["", "TRUE", "unknown", null, true, false, 1, [], {}]) {
    const print = { ...node("{{text_1_out}}"), asyncPrint };
    const saved = await saveProjectSettings(folder, settings(print).workflow);
    assert.deepEqual(saved.workflow.agents[0].asyncPrint, asyncPrint);
    assert.deepEqual((await loadProjectSettings(folder)).data.workflow.agents[0].asyncPrint, asyncPrint);
  }
});

test("the frontend reads the nested workflow even when previous files are present", async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-workflow-path-"));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const data = path.join(folder, "YAAM-data");
  await fs.mkdir(path.join(data, "workflow"), { recursive: true });
  const current = path.join(data, "workflow", "workflow.json");
  assert.equal(workflowSettingsPath(folder), current);
  const body = { metadata: { preserved: true }, workflow: { agents: [], edges: [], startPoint: null, stopPoint: null } };
  await fs.writeFile(current, JSON.stringify(body));
  for (const name of ["workflow.json", "YAAM-settings.json"]) await fs.writeFile(path.join(data, name), "old");
  const loaded = await loadProjectSettings(folder);
  assert.equal(loaded.ok, true);
  assert.deepEqual(loaded.data, body);
  for (const name of ["workflow.json", "YAAM-settings.json"]) assert.equal(await fs.readFile(path.join(data, name), "utf8"), "old");
});

test("YAAM_print is a normal selectable builtin, outside the locked system MCP catalog", () => {
  assert.deepEqual(BUILTIN_MCPS.find(item => item.name === "YAAM_print"), { kind: "mcp", name: "YAAM_print", server: "YAAM" });
  assert.equal(SYSTEM_MCPS.some(item => item.name === "YAAM_print"), false);
  assert.equal(BUILTIN_MCPS.filter(item => item.name === "YAAM_print").length, 1);
});
