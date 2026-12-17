const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { AGENT_ROLES, parseProjectSettings, saveProjectSettings, loadProjectSettings } = require("../src/shared/project");

const presets = ["Unassigned", "Elucidate", "Document", "Implement or fix", "Review", "Deploy", "Test"];
const llm = (extra = {}) => ({
  type: "llm", name: "Agent", x: 240, y: 300, role: "Unassigned", provider: "openai",
  model: "test-model", effort: "medium", preamble: "{{text_1_out}}", includeName: "true",
  includeRole: "true", timeout: 0, kb: [], ...extra,
});
const text = (extra = {}) => ({ type: "text", name: "Text", x: 240, y: 100, text: "Researcher", textIndex: 1, ...extra });
const color = (extra = {}) => ({ type: "color", name: "Color", x: 240, y: 200, value: "#12AbCd", colorIndex: 1, ...extra });
const dynamic = (extra = {}) => llm({ role: "Dynamic", roleValue: "{{text_1_out}}", roleColor: "{{color_1_out}}", ...extra });
const custom = (extra = {}) => llm({ role: "Custom", roleValue: "Ricercatore creativo", roleColor: "#12AbCd", ...extra });
const edge = (from, to) => ({ from: { name: from, pin: "bottom" }, to: { name: to, pin: "top" } });
const settings = agents => ({ workflow: { agents, edges: [], startPoint: null, stopPoint: null } });

async function project(t) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-role-project-"));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  await fs.mkdir(path.join(folder, "YAAM-data", "workflow"), { recursive: true });
  return folder;
}

test("the existing role choices retain their order with Custom and Dynamic appended", () => {
  assert.deepEqual([...AGENT_ROLES], [...presets, "Custom", "Dynamic"]);
});

test("preset roles save exactly as before and discard custom or resolved appearance fields", async t => {
  const folder = await project(t);
  const expected = presets.map((role, index) => llm({ name: `Agent${index}`, role }));
  const agents = expected.map(agent => ({
    ...agent, roleValue: "Stale custom value", roleColor: "#123456", roleResolvedAt: Date.now(),
    roleConfig: { role: "Dynamic", roleValue: "{{text_1_out}}", roleColor: "{{color_1_out}}" },
    used: 123, total: 456,
  }));
  const saved = await saveProjectSettings(folder, settings(agents).workflow);
  assert.deepEqual(saved.workflow.agents, expected);
  assert.deepEqual((await loadProjectSettings(folder)).data.workflow.agents, expected);
});

test("Custom and Dynamic roles survive save and reopen without mutating labels, colors or project metadata", async t => {
  const folder = await project(t);
  const filename = path.join(folder, "YAAM-data", "workflow", "workflow.json");
  const metadata = { existing: true };
  await fs.writeFile(filename, JSON.stringify({ metadata, workflow: { agents: [], edges: [] } }));
  const workflow = {
    agents: [text(), color(), custom({ name: "Custom", roleValue: "  Étude / 分析 🐬  " }), dynamic()],
    edges: [edge("__start__", "Text"), edge("Text", "Color"), edge("Color", "Custom"), edge("Custom", "Agent"), edge("Agent", "__stop__")],
    startPoint: { x: 240, y: 0 }, stopPoint: { x: 240, y: 400 },
  };
  const before = structuredClone(workflow);
  const saved = await saveProjectSettings(folder, workflow);
  assert.deepEqual(saved, { metadata, workflow });
  assert.deepEqual((await loadProjectSettings(folder)).data, saved);
  assert.deepEqual(JSON.parse(await fs.readFile(filename, "utf8")), saved);
  assert.deepEqual(workflow, before, "serialization must not mutate the live canvas");
});

test("role strings retain Unicode code points, literal characters and selector notation verbatim", async t => {
  const folder = await project(t);
  const agents = [
    custom({ name: "Ascii", roleValue: "A".repeat(50) }),
    custom({ name: "Unicode", roleValue: "🐬".repeat(50), roleColor: "#ABCDEF" }),
    custom({ name: "Literal", roleValue: "& <ricerca> '日本語' \"α\"", roleColor: "#aBc123" }),
    dynamic({ name: "Dynamic", roleValue: "{{TEXT_999999999_OUT}}", roleColor: "{{COLOR_123_OUT}}" }),
    dynamic({ name: "Unnormalized", roleValue: " {{text_1_out}} ", roleColor: "\t{{color_1_out}}\n" }),
  ];
  const parsed = parseProjectSettings(JSON.stringify(settings(agents)));
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.data.workflow.agents, agents);
  assert.deepEqual((await saveProjectSettings(folder, parsed.data.workflow)).workflow.agents, agents);
});

test("missing role settings remain empty while malformed values remain raw for engine validation", async t => {
  const folder = await project(t);
  for (const role of ["Custom", "Dynamic"]) {
    const omitted = llm({ role });
    assert.deepEqual((await saveProjectSettings(folder, settings([omitted]).workflow)).workflow.agents,
      [{ ...omitted, roleValue: "", roleColor: "" }]);
    for (const value of [null, true, false, 1, 0, {}, [], "", "{{number_1_out}}", "invalid value"]) {
      const agent = llm({ role, roleValue: value, roleColor: value });
      const parsed = parseProjectSettings(JSON.stringify(settings([agent])));
      assert.equal(parsed.ok, true);
      assert.deepEqual(parsed.data.workflow.agents, [agent]);
      assert.deepEqual((await saveProjectSettings(folder, parsed.data.workflow)).workflow.agents, [agent]);
    }
  }
});

test("resolved runtime appearance never leaks into serialized Dynamic configuration", async t => {
  const folder = await project(t);
  const expected = dynamic();
  const dirty = {
    ...expected, roleResolvedAt: 1770000000.123,
    roleConfig: { role: "Dynamic", roleValue: "{{text_1_out}}", roleColor: "{{color_1_out}}" },
    resolvedRoleValue: "Resolved researcher", resolvedRoleColor: "rgb(1, 2, 3)",
    _bound_role_value: "Resolved researcher", _bound_role_color: "rgb(1, 2, 3)", used: 42, total: 100,
  };
  assert.deepEqual((await saveProjectSettings(folder, settings([dirty]).workflow)).workflow.agents, [expected]);
});

test("role fields remain exclusive to agent modules", async t => {
  const folder = await project(t);
  const expected = [text(), color(),
    { type: "number", name: "Number", x: 0, y: 0, value: "1", numberIndex: 1 },
    { type: "boolean", name: "Boolean", x: 0, y: 100, value: "true", booleanIndex: 1 },
    { type: "print", name: "Print", x: 0, y: 200, source: "{{text_1_out}}", asyncPrint: "false" },
  ];
  const agents = expected.map(agent => ({ ...agent, role: "Custom", roleValue: "Ignored", roleColor: "#123456" }));
  assert.deepEqual((await saveProjectSettings(folder, settings(agents).workflow)).workflow.agents, expected);
});

test("agent include flags persist true, false and Boolean output references like Print async", async t => {
  const folder = await project(t);
  const boolean = { type: "boolean", name: "Flag", x: 0, y: 0, value: "true", booleanIndex: 1 };
  const omitted = llm();
  delete omitted.includeName;
  delete omitted.includeRole;
  assert.deepEqual((await saveProjectSettings(folder, settings([omitted]).workflow)).workflow.agents[0].includeName, "false");
  assert.deepEqual((await saveProjectSettings(folder, settings([omitted]).workflow)).workflow.agents[0].includeRole, "false");
  for (const includeName of [false, true, "false", "true", "{{boolean_1_out}}", "  {{boolean_1_out}}  "]) {
    const agent = llm({ includeName, includeRole: includeName });
    const graph = { agents: [boolean, agent], edges: [], startPoint: null, stopPoint: null };
    const saved = await saveProjectSettings(folder, graph);
    const expected = typeof includeName === "string" ? includeName.trim() : includeName === true ? "true" : "false";
    assert.deepEqual(saved.workflow.agents[1].includeName, expected);
    assert.deepEqual(saved.workflow.agents[1].includeRole, expected);
    assert.deepEqual((await loadProjectSettings(folder)).data.workflow.agents[1].includeName, expected);
  }
  for (const includeName of ["", "TRUE", "unknown", null, 1, [], {}]) {
    const agent = llm({ includeName, includeRole: includeName });
    const parsed = parseProjectSettings(JSON.stringify(settings([agent])));
    assert.equal(parsed.ok, true, JSON.stringify(includeName));
    assert.deepEqual((await saveProjectSettings(folder, parsed.data.workflow)).workflow.agents[0].includeName, includeName);
  }
});

test("agent timeout persists 0 and Number output references", async t => {
  const folder = await project(t);
  const number = { type: "number", name: "Wait", x: 0, y: 0, value: "1500", numberIndex: 1 };
  for (const timeout of [0, "0", "{{number_1_out}}", "  {{NUMBER_1_OUT}}  "]) {
    const agent = llm({ timeout });
    const saved = await saveProjectSettings(folder, settings([number, agent]).workflow);
    const expected = typeof timeout === "string" ? timeout.trim() : timeout;
    assert.deepEqual(saved.workflow.agents[1].timeout, expected);
    assert.deepEqual((await loadProjectSettings(folder)).data.workflow.agents[1].timeout, expected);
  }
});

test("Dynamic provider persists Text output references for provider, model and effort", async t => {
  const folder = await project(t);
  const texts = [
    text({ name: "ProviderText", text: "openai" }),
    text({ name: "ModelText", textIndex: 2, text: "gpt-4", y: 200 }),
    text({ name: "EffortText", textIndex: 3, text: "high", y: 300 }),
  ];
  const agent = llm({
    provider: "Dynamic",
    providerValue: "{{text_1_out}}",
    model: "{{text_2_out}}",
    effort: "{{text_3_out}}",
  });
  const saved = await saveProjectSettings(folder, settings([...texts, agent]).workflow);
  assert.equal(saved.workflow.agents.at(-1).provider, "Dynamic");
  assert.equal(saved.workflow.agents.at(-1).providerValue, "{{text_1_out}}");
  assert.equal(saved.workflow.agents.at(-1).model, "{{text_2_out}}");
  assert.equal(saved.workflow.agents.at(-1).effort, "{{text_3_out}}");
  assert.equal(Object.hasOwn(saved.workflow.agents[0], "providerValue"), false);
  const reopened = await loadProjectSettings(folder);
  assert.deepEqual(reopened.data.workflow.agents.at(-1).providerValue, "{{text_1_out}}");
});

test("Python preflight validates raw Custom and Dynamic settings and their typed producer requirements", () => {
  const valid = [
    ...presets.map(role => settings([llm({ role })])),
    settings([custom()]), settings([custom({ roleValue: "A".repeat(50) })]),
    settings([custom({ roleValue: "🐬".repeat(50) })]),
    settings([text(), color(), dynamic()]),
    settings([
      text({ name: "ProviderText", text: "openai" }),
      text({ name: "ModelText", textIndex: 2, y: 200 }),
      text({ name: "EffortText", textIndex: 3, y: 300 }),
      llm({ provider: "Dynamic", providerValue: "{{text_1_out}}", model: "{{text_2_out}}", effort: "{{text_3_out}}" }),
    ]),
    settings([
      { type: "number", name: "Wait", x: 0, y: 0, value: "1500", numberIndex: 1 },
      llm({ timeout: "{{number_1_out}}" }),
    ]),
    settings([
      { type: "boolean", name: "Flag", x: 0, y: 0, value: "true", booleanIndex: 1 },
      llm({ includeName: "{{boolean_1_out}}", includeRole: "false" }),
    ]),
  ];
  const invalid = [
    ...["", " ", "A".repeat(51), "🐬".repeat(51), "{{text_1_out}}", "prefix {{Agent_out}}"].map(roleValue => settings([custom({ roleValue })])),
    ...[null, false, 1, {}, []].map(roleValue => settings([custom({ roleValue })])),
    ...[null, false, 1, {}, [], "", "red", "#12345g", "{{color_1_out}}"].map(roleColor => settings([custom({ roleColor })])),
    settings([dynamic()]), settings([text(), dynamic()]), settings([color(), dynamic()]),
    ...["", "Researcher", "{{color_1_out}}", "{{number_1_out}}", "{{text_2_out}}", "{{text_1_out}} suffix", null, false, 1, {}, []]
      .map(roleValue => settings([text(), color(), dynamic({ roleValue })])),
    ...["", "#123456", "{{text_1_out}}", "{{number_1_out}}", "{{color_2_out}}", "prefix {{color_1_out}}", null, false, 1, {}, []]
      .map(roleColor => settings([text(), color(), dynamic({ roleColor })])),
    settings([llm({ provider: "Dynamic", providerValue: "{{text_1_out}}", model: "{{text_2_out}}", effort: "{{text_3_out}}" })]),
    settings([llm({ timeout: "{{text_1_out}}" })]),
    settings([llm({ timeout: "{{number_2_out}}" })]),
    settings([llm({ includeName: "{{boolean_1_out}}" })]),
    settings([llm({ includeRole: "TRUE" })]),
    settings([llm({ includeName: "{{text_1_out}}" })]),
  ];
  const workflows = [...valid, ...invalid].map(item => parseProjectSettings(JSON.stringify(item)).data.workflow);
  const source = "import json,sys\nfrom engine.schema import validate_workflow\nprint(json.dumps([not bool(validate_workflow(workflow,refs=False)) for workflow in json.load(sys.stdin)]))\n";
  const child = spawnSync("python3", ["-c", source], {
    cwd: path.resolve(__dirname, ".."), input: JSON.stringify(workflows), encoding: "utf8", timeout: 15000,
  });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), [...valid.map(() => true), ...invalid.map(() => false)]);
});
