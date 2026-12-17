// Offline tests for the scorer used by the opt-in native CLI probe.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { suites, score, summarize } = require("../scripts/typing-hints-fixtures.cjs");

test("the prediction probe distinguishes abstention, overshoot, partial help and a successful sequence", () => {
  const evaluate = (draft, expected, ...values) => {
    const steps = values.map(value => ({ value }));
    return { steps, ...score(draft, expected, steps) };
  };
  const partial = evaluate("Ci ved", "Ci vediamo", "Ci vedi");
  assert.equal(partial.closer, true);
  assert.equal(partial.exact, false);
  assert.equal(partial.after, 3);
  const overshoot = evaluate("Ci ved", "Ci vediamo", "Ci vediamo domani pomeriggio");
  assert.equal(overshoot.worse, true);
  const sequence = evaluate("🌱 L'alberro cres", "🌱 L'albero cresce", "🌱 L'albero cres", "🌱 L'albero cresce");
  assert.equal(sequence.before, 3);
  assert.equal(sequence.everyTabHelps, true);
  assert.equal(evaluate("🌱", "🌱🌱").before, 1, "an emoji counts as one character");
  assert.equal(evaluate("Va", "Vado", "Vanno tutti", "Vado").everyTabHelps, false);
  const rows = [partial, overshoot, sequence, evaluate("Va", "Vado"), evaluate("Fine.", "Fine.")];
  const result = summarize(rows);
  assert.equal(result.intendedChanges, 4);
  assert.equal(result.closer, 2);
  assert.equal(result.exactChanges, 1);
  assert.equal(result.worse, 1);
  assert.equal(result.unchangedControls, 1);
  assert.equal(result.medianVisibleMs, null);
  assert.equal(summarize([{...partial,visibleMs:8},{...sequence,visibleMs:2}]).medianVisibleMs,5);
});

test("each synthetic chat has distinct drafts, an unchanged control and explicitly identified recall cases", () => {
  for (const suite of Object.values(suites)) {
    const names = new Set(), drafts = new Set(), recall = [];
    let changes = 0;
    for (const [name, left, expected, right = ""] of suite.cases) {
      assert.ok(left.length && expected.length);
      assert.equal(names.has(name), false);
      names.add(name);
      const draft = left + right;
      assert.equal(drafts.has(draft), false);
      drafts.add(draft);
      if (draft !== expected) {
        ++changes;
        if (JSON.stringify(suite.messages).includes(expected)) recall.push(name);
      }
    }
    assert.deepEqual(recall, suite.historyRecall || []);
    assert.ok(changes > recall.length && changes < drafts.size);
  }
});
