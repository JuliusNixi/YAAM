const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { parseProjectSettings, saveProjectSettings, loadProjectSettings } = require("../src/shared/project");

const boolean = (extra = {}) => ({
  type: "boolean", name: "Boolean1", x: 240, y: 120, value: "True", booleanIndex: 1,
  ...extra,
});
const edge = (from, to) => ({ from: { name: from, pin: "bottom" }, to: { name: to, pin: "top" } });
const settings = agents => ({ workflow: { agents, edges: [], startPoint: null, stopPoint: null } });

async function project(t) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-boolean-project-"));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  await fs.mkdir(path.join(folder, "YAAM-data", "workflow"), { recursive: true });
  return folder;
}

test("Boolean save and reopen preserve chained references, positions, edges and project metadata", async t => {
  const folder = await project(t);
  const filename = path.join(folder, "YAAM-data", "workflow", "workflow.json");
  const metadata = { preserved: true };
  await fs.writeFile(filename, JSON.stringify({ metadata, workflow: { agents: [], edges: [] } }));
  const workflow = {
    agents: [
      boolean({ value: "  tRuE\n", x: -12.5, y: 150.75 }),
      boolean({ name: "Boolean2", value: "  {{boolean_1_out}}  ", booleanIndex: 2, y: 250 }),
      { type: "text", name: "Text", x: 240, y: 350, text: "Risultato: {{boolean_2_out}}\n☑", textIndex: 1 },
      { type: "print", name: "Print", x: 240, y: 450, source: "{{boolean_2_out}}", asyncPrint: "false" },
    ],
    edges: [edge("__start__", "Boolean1"), edge("Boolean1", "Boolean2"),
      edge("Boolean2", "Text"), edge("Text", "Print"), edge("Print", "__stop__")],
    startPoint: { x: 240, y: 20 },
    stopPoint: { x: 240, y: 550 },
  };
  const before = structuredClone(workflow);
  const saved = await saveProjectSettings(folder, workflow);
  assert.deepEqual(saved, { metadata, workflow });
  const reopened = await loadProjectSettings(folder);
  assert.equal(reopened.ok, true);
  assert.deepEqual(reopened.data, saved);
  assert.deepEqual(JSON.parse(await fs.readFile(filename, "utf8")), saved);
  assert.deepEqual(workflow, before, "saving does not mutate the live workflow");
});

test("Boolean drafts save and reopen with blank or omitted values", async t => {
  const folder = await project(t);
  const blank = boolean({ value: "" });
  const omitted = boolean({ name: "Boolean2", booleanIndex: 2, y: 240 });
  delete omitted.value;
  const workflow = settings([blank, omitted]).workflow;
  const saved = await saveProjectSettings(folder, workflow);
  const expected = [blank, { ...omitted, value: "" }];
  assert.deepEqual(saved.workflow.agents, expected);
  assert.deepEqual((await loadProjectSettings(folder)).data.workflow.agents, expected);
  assert.equal(Object.hasOwn(omitted, "value"), false);
});

test("Boolean serialization retains free input verbatim without converting its meaning", async t => {
  const folder = await project(t);
  const values = ["False", "TRUE", "0", "1", "  ", "\t\n", "not a boolean", "{{Missing_out}}",
    "{{number_1_out}}", " {{compute_1_out}} ", "{{evaluate_1_out}}", "{{text_1_out}}", "{{boolean_7_out}}"];
  const agents = values.map((value, i) => boolean({ name: `Boolean${i + 1}`, booleanIndex: i + 1, value }));
  const input = settings(agents);
  const parsed = parseProjectSettings(JSON.stringify(input));
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.data, input);
  assert.deepEqual((await saveProjectSettings(folder, input.workflow)).workflow.agents, agents);
  assert.deepEqual((await loadProjectSettings(folder)).data.workflow.agents, agents);
});

test("Boolean save excludes LLM and other module fields without coercing input to a string", async t => {
  const folder = await project(t);
  const clean = boolean({ value: "\n {{boolean_8_out}} \t" });
  const contaminated = {
    ...clean, provider: "unused", role: "Deploy", model: "unused", preamble: "unused", kb: [],
    includeName: true, includeRole: true, timeout: 60, effort: "unused", mcps: [],
    numberIndex: 2, computeIndex: 3, evaluateIndex: 4, source: "unused", text: "unused",
    left: "unused", operator: "==", right: "unused", command: "unused", ways: 2,
  };
  assert.deepEqual((await saveProjectSettings(folder, settings([contaminated]).workflow)).workflow.agents, [clean]);
  for (const value of [null, true, false, 1, 0, {}, []]) {
    const saved = await saveProjectSettings(folder, settings([boolean({ value })]).workflow);
    assert.deepEqual(saved.workflow.agents, [boolean({ value: "" })]);
  }
});

test("Boolean save retains only positive integer indices representable by its output reference", async t => {
  const folder = await project(t);
  const invalid = [undefined, null, "1", "", true, false, 0, -1, 1.5, NaN, Infinity,
    1000000000, Number.MAX_SAFE_INTEGER, {}, []];
  const expected = boolean();
  delete expected.booleanIndex;
  for (const booleanIndex of invalid) {
    const saved = await saveProjectSettings(folder, settings([boolean({ booleanIndex })]).workflow);
    assert.deepEqual(saved.workflow.agents, [expected]);
  }
  for (const booleanIndex of [1, 2, 123, 999999999]) {
    const source = boolean({ booleanIndex });
    assert.deepEqual((await saveProjectSettings(folder, settings([source]).workflow)).workflow.agents, [source]);
  }
});

test("raw Boolean parsing leaves field and duplicate-index validation to the engine", () => {
  const agents = [
    boolean({ value: "invalid literal" }),
    boolean({ name: "Boolean2", value: "{{Missing_out}}" }),
    boolean({ name: "Invalid node name", value: null, booleanIndex: "1" }),
    boolean({ name: "Boolean3", value: false, booleanIndex: 1000000000 }),
  ];
  const input = settings(agents);
  const parsed = parseProjectSettings(JSON.stringify(input));
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.data, input);
  for (const malformed of [null, [], {}, { workflow: null }, { workflow: [] },
    { workflow: { agents: {} } }, { workflow: { agents: [], edges: {} } }]) {
    assert.equal(parseProjectSettings(JSON.stringify(malformed)).ok, false);
  }
});

test("Number, Evaluate, Compute, Text and Print retain their serialization beside Boolean", async t => {
  const folder = await project(t);
  const agents = [
    { type: "number", name: "Number", x: 240, y: 0, value: "  -12.50  ", numberIndex: 1 },
    { type: "evaluate", name: "Evaluate", x: 240, y: 100, left: "{{number_1_out}}", operator: ">", right: "0", valueType: "number", evaluateIndex: 1 },
    { type: "compute", name: "Compute", x: 240, y: 200, left: "{{number_1_out}}", operator: "+", right: "2", computeIndex: 1 },
    boolean({ value: "{{evaluate_1_out}}", y: 300 }),
    { type: "text", name: "Text", x: 240, y: 400, text: "  {{boolean_1_out}}  ", textIndex: 1 },
    { type: "print", name: "Print", x: 240, y: 500, source: "{{text_1_out}}", asyncPrint: "false" },
  ];
  assert.deepEqual((await saveProjectSettings(folder, settings(agents).workflow)).workflow.agents, agents);
  assert.deepEqual((await loadProjectSettings(folder)).data.workflow.agents, agents);
});
