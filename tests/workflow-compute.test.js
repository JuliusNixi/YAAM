const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { parseProjectSettings, saveProjectSettings, loadProjectSettings } = require("../src/shared/project");

const compute = (extra = {}) => ({
  type: "compute", name: "Compute", x: 200, y: 300,
  left: "{{number_1_out}}", operator: "+", right: "{{number_2_out}}", computeIndex: 1,
  ...extra,
});
const number = (index, value) => ({
  type: "number", name: `Number${index}`, x: 200, y: 100 * index, value, numberIndex: index,
});
const edge = (from, to) => ({ from: { name: from, pin: "bottom" }, to: { name: to, pin: "top" } });
const settings = agents => ({ workflow: { agents, edges: [], startPoint: null, stopPoint: null } });

async function project(t) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-compute-project-"));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  await fs.mkdir(path.join(folder, "YAAM-data", "workflow"), { recursive: true });
  return folder;
}

test("raw project loading preserves Number and Compute fields for every arithmetic operator", () => {
  for (const operator of ["+", "-", "*", "/", "^", "%"]) {
    const input = settings([number(1, "2"), number(2, "3"), compute({ operator })]);
    const parsed = parseProjectSettings(JSON.stringify(input));
    assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
    assert.deepEqual(parsed.data, input);
  }
});

test("save and reopen preserve chained Compute references, edges, indices and project metadata", async t => {
  const folder = await project(t);
  const filename = path.join(folder, "YAAM-data", "workflow", "workflow.json");
  const metadata = { preserved: true };
  await fs.writeFile(filename, JSON.stringify({ metadata, workflow: { agents: [], edges: [] } }));
  const first = compute();
  const second = compute({ name: "Compute2", y: 400, computeIndex: 2, left: "{{compute_1_out}}", operator: "%" });
  const print = { type: "print", name: "Print", x: 200, y: 500, source: "{{compute_2_out}}", asyncPrint: "false" };
  const workflow = {
    agents: [number(1, "2"), number(2, "3"), first, second, print],
    edges: [edge("__start__", "Number1"), edge("Number1", "Number2"), edge("Number2", "Compute"),
      edge("Compute", "Compute2"), edge("Compute2", "Print"), edge("Print", "__stop__")],
    startPoint: { x: 200, y: 0 }, stopPoint: { x: 200, y: 600 },
  };
  const before = structuredClone(workflow);
  const saved = await saveProjectSettings(folder, workflow);
  assert.deepEqual(saved, { metadata, workflow });
  const reopened = await loadProjectSettings(folder);
  assert.equal(reopened.ok, true);
  assert.deepEqual(reopened.data, saved);
  assert.deepEqual(JSON.parse(await fs.readFile(filename, "utf8")), saved);
  assert.deepEqual(workflow, before, "serialization does not mutate the live workflow");
});

test("Compute serialization keeps only its own typed fields and preserves expression strings verbatim", async t => {
  const folder = await project(t);
  const expression = compute({ left: "  {{number_1_out}}  ", operator: " % ", right: "{{compute_7_out}}" });
  const contaminated = {
    ...expression, provider: "openai", role: "Deploy", model: "model", preamble: "unused", kb: [],
    numberIndex: 8, evaluateIndex: 9, value: "unused", source: "{{Text_out}}", timeout: 90,
  };
  const saved = await saveProjectSettings(folder, settings([contaminated]).workflow);
  assert.deepEqual(saved.workflow.agents, [expression]);
});

test("Compute defaults and numeric index sanitization match the existing typed node serialization", async t => {
  const folder = await project(t);
  const invalid = [undefined, null, "2", "", true, false, 0, -1, 1.5, NaN, Infinity, {}, []];
  for (const index of invalid) {
    const source = compute({ left: 12, operator: null, right: false, computeIndex: index });
    const sourceNumber = number(2, "12");
    sourceNumber.numberIndex = index;
    const saved = await saveProjectSettings(folder, settings([source, sourceNumber]).workflow);
    const normalized = compute({ left: "", operator: "+", right: "" });
    delete normalized.computeIndex;
    const normalizedNumber = { ...sourceNumber };
    delete normalizedNumber.numberIndex;
    assert.deepEqual(saved.workflow.agents, [normalized, normalizedNumber]);
  }
  for (const computeIndex of [1, 2, 123]) {
    const source = compute({ computeIndex });
    assert.deepEqual((await saveProjectSettings(folder, settings([source]).workflow)).workflow.agents, [source]);
  }
});

test("raw parsing leaves Compute validation to Python and rejects malformed project containers", () => {
  const invalidBusinessInputs = [
    compute({ left: "literal text", operator: "//", right: "{{Missing_out}}" }),
    compute({ left: null, operator: 1, right: [], computeIndex: "1" }),
    compute({ name: "Not a valid node name" }),
  ];
  const parsed = parseProjectSettings(JSON.stringify(settings(invalidBusinessInputs)));
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.data.workflow.agents, invalidBusinessInputs);
  for (const input of [null, [], {}, { workflow: null }, { workflow: [] },
    { workflow: { agents: {} } }, { workflow: { agents: [], edges: {} } }]) {
    assert.equal(parseProjectSettings(JSON.stringify(input)).ok, false);
  }
});

test("existing Evaluate, Number and Print serialization remains compatible beside Compute", async t => {
  const folder = await project(t);
  const agents = [
    number(1, "-12.50"),
    { type: "evaluate", name: "Evaluate", x: 200, y: 200, left: "{{number_1_out}}", operator: ">", right: "0", valueType: "number", evaluateIndex: 1 },
    compute(),
    { type: "print", name: "Print", x: 200, y: 400, source: "{{compute_1_out}}", asyncPrint: "false" },
  ];
  const saved = await saveProjectSettings(folder, settings(agents).workflow);
  assert.deepEqual(saved.workflow.agents, agents);
  const missingOperators = [
    { type: "evaluate", name: "Evaluate", x: 0, y: 0 },
    { type: "compute", name: "Compute", x: 0, y: 100 },
  ];
  const defaults = await saveProjectSettings(folder, settings(missingOperators).workflow);
  assert.deepEqual(defaults.workflow.agents, [
    { ...missingOperators[0], left: "", operator: "==", right: "", valueType: "number" },
    { ...missingOperators[1], left: "", operator: "+", right: "" },
  ]);
});
