const test = require("node:test");
const assert = require("node:assert/strict");
const stamps = require("../src/renderer/js/chat-timestamps");

test("generation attribution uses only the assistant's recorded selection", () => {
  const document = { createElement: tag => ({ tag }) };
  assert.equal(stamps.generationElement(document, { role: 'user', model: 'ignored', effort: 'high' }), null);
  assert.equal(stamps.generationElement(document, { role: 'assistant' }), null);
  assert.equal(stamps.generationElement(document, { role: 'assistant', model: 'original', effort: 'ultra', context: { model: 'other' } }).textContent,
    'Model: original · Effort: ultra');
  assert.equal(stamps.generationElement(document, { role: 'assistant', context: { model: 'recorded' } }).textContent,
    'Model: recorded · Effort: Not recorded');
  assert.equal(stamps.generationElement(document, { role: 'assistant', model: '<img src=x>', effort: '' }).textContent, 'Model: <img src=x> · Effort: Not applicable');
});

test("legacy answers distinguish unrecorded effort from an explicitly empty selection", () => {
  const document = { createElement: tag => ({ tag }) };
  const legacy = { role: 'assistant', context: { model: 'gpt-6-astra' } };
  const before = JSON.stringify(legacy);
  assert.equal(stamps.generationElement(document, legacy, { modelLabel: 'Modello', effortLabel: 'Sforzo', unknownEffortLabel: 'Non registrato' }).textContent,
    'Modello: gpt-6-astra · Sforzo: Non registrato');
  assert.equal(JSON.stringify(legacy), before, 'rendering cannot invent historical metadata');
  assert.equal(stamps.generationElement(document, { ...legacy, model: 'gpt-6-astra', effort: 'ultra' }).textContent,
    'Model: gpt-6-astra · Effort: ultra');
  assert.equal(stamps.generationElement(document, { role: 'assistant', model: 'no-effort-model', effort: '' }).textContent,
    'Model: no-effort-model · Effort: Not applicable');
});

test("the scanner marks reasoning and tool blocks as the transcript streams, even when a marker is split across chunks", () => {
  const state = stamps.createScan();
  let text = "";
  const feed = (chunk, at) => { text += chunk; return stamps.scanBlocks(state, text, at); };
  assert.deepEqual(feed("<<<YAAM_THINK>>>\nPenso a lungo...\n<<<END_YAAM_THINK>>>\n\n<<<YAAM_T", "T1"), [{ kind: "thinking", index: 0, at: "T1" }]);
  assert.deepEqual(feed("OOL:Read>>>\n`file.txt`\n<<<END_YAAM_TOOL>>>\n\nRisposta completa.", "T2"), [{ kind: "tool", index: 0, at: "T2" }]);
  assert.deepEqual(feed("\n\n<<<YAAM_TOOL:Write>>>\n", "T3"), [], "the tail may still be a marker head: it is not consumed yet");
  assert.deepEqual(stamps.scanBlocks(state, text, "T4", true), [{ kind: "tool", index: 1, at: "T4" }], "the final pass consumes everything");
  assert.deepEqual(state.blocks.map(block => `${block.kind}:${block.index}@${block.at}`), ["thinking:0@T1", "tool:0@T2", "tool:1@T4"]);
  assert.deepEqual(stamps.scanBlocks(state, text, "T5", true), [], "a repeated final pass adds nothing");
});

test("markers inside fenced code or escaped with a backslash are text, exactly as the transcript parser reads them", () => {
  const state = stamps.createScan();
  const text = "```\n<<<YAAM_TOOL:quoted>>>\n<<<YAAM_THINK>>>\n```\ntesto \\<<<YAAM_THINK>>> escaped\n<<<YAAM_TOOL:Real>>>\n<<<END_YAAM_TOOL>>>\n";
  assert.deepEqual(stamps.scanBlocks(state, text, "T1", true), [{ kind: "tool", index: 0, at: "T1" }]);
  const resumed = stamps.createScan([{ kind: "tool", index: 0, at: "T0" }, { kind: "thinking", index: 2, at: "T0" }]);
  assert.deepEqual(resumed.counts, { thinking: 3, tool: 1 }, "a scan resumed from saved blocks continues the numbering");
});

test("times are formatted to the minute in the interface language and invalid values are dropped", () => {
  assert.equal(stamps.formatSentAt("2026-09-23T12:05:00Z", "it"), new Date("2026-09-23T12:05:00Z").toLocaleString("it", { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }));
  assert.match(stamps.formatSentAt("2026-09-23T12:05:00Z", "en"), /2026/);
  assert.equal(stamps.formatSentAt("nope", "it"), "");
  assert.equal(stamps.formatSentAt("", "it"), "");
  assert.equal(stamps.formatSentAt(12345, "it"), "");
  assert.deepEqual(stamps.normalizeBlocks([{ kind: "thinking", index: 0, at: "2026-09-23T12:05:00Z" }, { kind: "tool", index: 0, at: "bad" }, { kind: "other", index: 1, at: "2026-09-23T12:05:00Z" },
    { kind: "thinking", index: 0, at: "2026-09-23T12:06:00Z" }, { kind: "tool", index: -1, at: "2026-09-23T12:05:00Z" }]), [{ kind: "thinking", index: 0, at: "2026-09-23T12:05:00Z" }]);
});
