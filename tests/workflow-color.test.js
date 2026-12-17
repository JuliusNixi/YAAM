const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { parseProjectSettings, saveProjectSettings, loadProjectSettings } = require("../src/shared/project");

const color = (extra = {}) => ({
  type: "color", name: "Color1", x: 240, y: 120, value: "rgb(10, 20, 30)", colorIndex: 1,
  ...extra,
});
const edge = (from, to) => ({ from: { name: from, pin: "bottom" }, to: { name: to, pin: "top" } });
const settings = agents => ({ workflow: { agents, edges: [], startPoint: null, stopPoint: null } });

async function project(t) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-color-project-"));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  await fs.mkdir(path.join(folder, "YAAM-data", "workflow"), { recursive: true });
  return folder;
}

test("Color save and reopen preserve chained references, original notation and project metadata", async t => {
  const folder = await project(t);
  const filename = path.join(folder, "YAAM-data", "workflow", "workflow.json");
  const metadata = { preserved: true };
  await fs.writeFile(filename, JSON.stringify({ metadata, workflow: { agents: [], edges: [] } }));
  const workflow = {
    agents: [
      color({ value: "rgb(10,  20,30)", x: -12.5, y: 150.75 }),
      color({ name: "Color2", value: "{{color_1_out}}", colorIndex: 2, y: 250 }),
      { type: "text", name: "Text", x: 240, y: 350, text: "Colore: {{color_2_out}}\n🌈", textIndex: 1 },
      { type: "print", name: "Print", x: 240, y: 450, source: "{{color_2_out}}", asyncPrint: "false" },
    ],
    edges: [edge("__start__", "Color1"), edge("Color1", "Color2"),
      edge("Color2", "Text"), edge("Text", "Print"), edge("Print", "__stop__")],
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

test("Color drafts save and reopen with blank or omitted values", async t => {
  const folder = await project(t);
  const blank = color({ value: "" });
  const omitted = color({ name: "Color2", colorIndex: 2, y: 240 });
  delete omitted.value;
  const saved = await saveProjectSettings(folder, settings([blank, omitted]).workflow);
  const expected = [blank, { ...omitted, value: "" }];
  assert.deepEqual(saved.workflow.agents, expected);
  assert.deepEqual((await loadProjectSettings(folder)).data.workflow.agents, expected);
  assert.equal(Object.hasOwn(omitted, "value"), false);
});

test("Color serialization preserves RGB spacing, letter case, hex and every output reference family verbatim", async t => {
  const folder = await project(t);
  const values = ["rgb(10,20,30)", "rgb( 10 , 20 , 30 )", "RGB(10,20,30)", "#aBc", "#12aBcF",
    "#1234", "#12aBcF80", "  #AbCdEf\n", "rgb(256,0,0)", "not a color", "  ", "\t\n",
    "{{Writer_out}}", "{{shell_1_stdout}}", "{{shell_1_stderr}}", "{{shell_1_exitcode}}",
    "{{text_1_out}}", "{{number_1_out}}", "{{boolean_1_out}}", "{{color_1_out}}",
    "{{compute_1_out}}", "{{evaluate_1_out}}", "{{open_file_1_path}}", "{{open_file_1_stream}}",
    "rgb({{number_1_out}}, {{compute_1_out}}, {{number_2_out}})", "{{Missing_out}}"];
  const agents = values.map((value, i) => color({ name: `Color${i + 1}`, colorIndex: i + 1, value }));
  const input = settings(agents);
  const parsed = parseProjectSettings(JSON.stringify(input));
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.data, input);
  assert.deepEqual((await saveProjectSettings(folder, input.workflow)).workflow.agents, agents);
  assert.deepEqual((await loadProjectSettings(folder)).data.workflow.agents, agents);
});

test("Color save excludes fields belonging to other modules without coercing input to a string", async t => {
  const folder = await project(t);
  const clean = color({ value: "\n {{color_8_out}} \t" });
  const contaminated = {
    ...clean, provider: "unused", role: "Deploy", model: "unused", preamble: "unused", kb: [],
    includeName: true, includeRole: true, timeout: 60, effort: "unused", mcps: [],
    numberIndex: 2, booleanIndex: 3, computeIndex: 4, evaluateIndex: 5, source: "unused", text: "unused",
    left: "unused", operator: "==", right: "unused", command: "unused", ways: 2, asyncPrint: "true",
  };
  assert.deepEqual((await saveProjectSettings(folder, settings([contaminated]).workflow)).workflow.agents, [clean]);
  for (const value of [null, true, false, 1, 0, {}, []]) {
    const saved = await saveProjectSettings(folder, settings([color({ value })]).workflow);
    assert.deepEqual(saved.workflow.agents, [color({ value: "" })]);
  }
});

test("Color save retains only positive integer indices representable by its output reference", async t => {
  const folder = await project(t);
  const invalid = [undefined, null, "1", "", true, false, 0, -1, 1.5, NaN, Infinity,
    1000000000, Number.MAX_SAFE_INTEGER, {}, []];
  const expected = color();
  delete expected.colorIndex;
  for (const colorIndex of invalid) {
    const saved = await saveProjectSettings(folder, settings([color({ colorIndex })]).workflow);
    assert.deepEqual(saved.workflow.agents, [expected]);
  }
  for (const colorIndex of [1, 2, 123, 999999999]) {
    const source = color({ colorIndex });
    assert.deepEqual((await saveProjectSettings(folder, settings([source]).workflow)).workflow.agents, [source]);
  }
});

test("raw Color parsing leaves malformed values and duplicate index validation to the engine", () => {
  const agents = [
    color({ value: "invalid literal" }),
    color({ name: "Color2", value: "{{Missing_out}}" }),
    color({ name: "Invalid node name", value: null, colorIndex: "1" }),
    color({ name: "Color3", value: false, colorIndex: 1000000000 }),
  ];
  const input = settings(agents);
  const parsed = parseProjectSettings(JSON.stringify(input));
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.data, input);
});

test("Python preflight accepts parsed Color drafts and rejects malformed types and duplicate output identifiers", () => {
  const missingValue = color();
  delete missingValue.value;
  const drafts = [color(), color({ value: "" }), missingValue,
    color({ value: "rgb({{number_1_out}},0,0)" }), color({ value: "not a color yet" }), color({ colorIndex: 999999999 })];
  const malformed = [
    ...[null, true, false, 1, 0, {}, []].map(value => color({ value })),
    ...[undefined, null, "1", "", true, false, 0, -1, 1.5, 1000000000, {}, []].map(colorIndex => color({ colorIndex })),
  ];
  const all = [...drafts, ...malformed].map(item => settings([item]));
  all.push(settings([color(), color({ name: "Color2" })]));
  all.push(settings([color(), { type: "number", name: "Number", x: 0, y: 0, value: "123", numberIndex: 1 }]));
  const workflows = all.map(item => parseProjectSettings(JSON.stringify(item)).data.workflow);
  const source = "import json,sys\nfrom engine.schema import validate_workflow\nprint(json.dumps([not bool(validate_workflow(workflow,refs=False)) for workflow in json.load(sys.stdin)]))\n";
  const child = spawnSync("python3", ["-c", source], {
    cwd: path.resolve(__dirname, ".."), input: JSON.stringify(workflows), encoding: "utf8", timeout: 15000,
  });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), [
    ...drafts.map(() => true), ...malformed.map(() => false), false, true,
  ]);
});

test("other typed modules retain their serialization beside Color", async t => {
  const folder = await project(t);
  const agents = [
    { type: "number", name: "Number", x: 240, y: 0, value: "  -12,50  ", numberIndex: 1 },
    { type: "evaluate", name: "Evaluate", x: 240, y: 100, left: "{{number_1_out}}", operator: ">", right: "0", valueType: "number", evaluateIndex: 1 },
    { type: "compute", name: "Compute", x: 240, y: 200, left: "{{number_1_out}}", operator: "%", right: "{{number_1_out}}", computeIndex: 1 },
    { type: "boolean", name: "Boolean", x: 240, y: 300, value: "{{evaluate_1_out}}", booleanIndex: 1 },
    color({ value: "rgb({{number_1_out}},0,0)", y: 400 }),
    { type: "text", name: "Text", x: 240, y: 500, text: "  {{color_1_out}}  ", textIndex: 1 },
    { type: "print", name: "Print", x: 240, y: 600, source: "{{color_1_out}}", asyncPrint: "{{boolean_1_out}}" },
  ];
  assert.deepEqual((await saveProjectSettings(folder, settings(agents).workflow)).workflow.agents, agents);
  assert.deepEqual((await loadProjectSettings(folder)).data.workflow.agents, agents);
});
