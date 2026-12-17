const test = require("node:test");
const assert = require("node:assert/strict");
const folding = require("../src/renderer/js/code-folding");

// A text model reduced to what the provider reads, with optional bracket pairs
// in the shape of Monaco's bracketPairs.getBracketPairsInRange.
function model(text, { language = "javascript", tabSize = 4, pairs = null } = {}) {
  const lines = text.split("\n");
  return {
    getLineCount: () => lines.length,
    getLineContent: line => lines[line - 1],
    getOptions: () => ({ tabSize }),
    getLanguageId: () => language,
    getValueLength: () => text.length,
    getFullModelRange: () => ({ startLineNumber: 1, endLineNumber: lines.length }),
    ...(pairs ? { bracketPairs: { getBracketPairsInRange: () => pairs } } : {}),
  };
}
const pair = (open, close) => ({ openingBracketRange: { startLineNumber: open }, closingBracketRange: close ? { startLineNumber: close } : undefined });

test("a bracket block folds even when its body is not indented, and the closing bracket stays visible", () => {
  const text = ["", "", "function ciao() {", "", "}", "", "if (x) {", "y();", "}", ""].join("\n");
  assert.deepEqual(folding.computeFoldingRanges(model(text)), [], "indentation alone finds nothing here");
  const ranges = folding.computeFoldingRanges(model(text, { pairs: [pair(3, 5), pair(7, 9)] }));
  assert.deepEqual(ranges, [{ start: 3, end: 4 }, { start: 7, end: 8 }]);
});

test("one-line pairs, unclosed brackets and brackets the tokenizer left out produce no region", () => {
  const text = ["if (ready) { run(); }", "const text = `{", "not a block", "}`;", "while (busy) {", "wait();", "}"].join("\n");
  // Monaco's bracket matching skips brackets inside strings: only the loop is reported.
  const ranges = folding.computeFoldingRanges(model(text, { pairs: [pair(1, 1), pair(5, 7), pair(8)] }));
  assert.deepEqual(ranges, [{ start: 5, end: 6 }]);
});

test("indentation regions match Monaco's provider, including the offside rule for Python", () => {
  const python = ["import os", "", "", "class Greeter:", "    def __init__(self, name):", "        self.name = name", "", "    def greet(self):",
    "        if self.name:", "            return 'x'", "        return 'y'", "", "", "def main():", "    main()", ""].join("\n");
  assert.deepEqual(folding.computeFoldingRanges(model(python, { language: "python" })),
    [{ start: 4, end: 11 }, { start: 5, end: 6 }, { start: 8, end: 11 }, { start: 9, end: 10 }, { start: 14, end: 15 }]);
  // Without the offside rule the blank lines after a block are folded into it.
  assert.deepEqual(folding.computeFoldingRanges(model(python, { language: "plaintext" })).slice(0, 2),
    [{ start: 4, end: 13 }, { start: 5, end: 7 }]);
  const c = ["int main(void) {", "\tif (x) {", "\t\treturn 1;", "\t}", "\treturn 0;", "}"].join("\n");
  assert.deepEqual(folding.computeFoldingRanges(model(c, { language: "c", tabSize: 8 })), [{ start: 1, end: 5 }, { start: 2, end: 3 }]);
});

test("bracket and indentation regions merge into one properly nested set", () => {
  const text = ["function f() {", "  const x = {", "    a: 1,", "  };", "  return x;", "}"].join("\n");
  const ranges = folding.computeFoldingRanges(model(text, { pairs: [pair(1, 6), pair(2, 4)] }));
  assert.deepEqual(ranges, [{ start: 1, end: 5 }, { start: 2, end: 3 }], "duplicates by start line collapse to one region");
  assert.deepEqual(folding.merge([{ start: 1, end: 10, rank: 2 }, { start: 5, end: 12, rank: 0 }, { start: 6, end: 8, rank: 2 }, { start: 11, end: 11, rank: 0 }]),
    [{ start: 1, end: 10 }, { start: 6, end: 8 }], "crossing and empty regions are dropped");
});

test("region markers follow Monaco's language configurations", () => {
  const js = ["// #region helpers", "const a = 1;", "const b = 2;", "// #endregion", "const c = 3;"].join("\n");
  assert.deepEqual(folding.computeFoldingRanges(model(js)), [{ start: 1, end: 4, kind: "region" }]);
  const python = ["#region setup", "x = 1", "#endregion", "region = 2", "value = 3"].join("\n");
  assert.deepEqual(folding.computeFoldingRanges(model(python, { language: "python" })), [{ start: 1, end: 3, kind: "region" }]);
  const cpp = ["#pragma region io", "int x;", "#pragma endregion"].join("\n");
  assert.deepEqual(folding.computeFoldingRanges(model(cpp, { language: "cpp" })), [{ start: 1, end: 3, kind: "region" }]);
  assert.equal(folding.markersFor("plaintext"), null);
  assert.ok(folding.markersFor("csharp").start.test("#region Fields") && !folding.markersFor("csharp").start.test("#endregion"));
});

test("bracket pairs are read from every shape Monaco has used for them", () => {
  const pairs = [pair(1, 3), pair(5, 9)];
  const expected = [{ start: 1, end: 2 }, { start: 5, end: 8 }];
  const text = Array.from({ length: 9 }, () => "x").join("\n");
  const iterate = callback => { for (const item of pairs) if (callback(item) === false) break; };
  for (const shape of [pairs, { toArray: () => pairs }, { forEach: handler => pairs.forEach(handler) }, { iterate }, { [Symbol.iterator]: () => pairs[Symbol.iterator]() }]) {
    assert.deepEqual(folding.computeFoldingRanges({ ...model(text), bracketPairs: { getBracketPairsInRange: () => shape } }), expected);
  }
  assert.deepEqual(folding.items(null), []);
  assert.deepEqual(folding.items({}), []);
});

test("very large files keep indentation folding and skip the bracket pass", () => {
  const lines = [];
  for (let i = 0; i < folding.BRACKET_LIMITS.lines + 1; i++) lines.push(i % 2 ? "  body();" : "block {");
  let asked = 0;
  const big = { ...model(lines.join("\n")), bracketPairs: { getBracketPairsInRange: () => { asked++; return []; } } };
  const ranges = folding.computeFoldingRanges(big);
  assert.equal(asked, 0, "bracket matching is not requested beyond the limit");
  assert.equal(ranges.length, Math.floor((lines.length) / 2), "every indented body still folds");
  const cancelled = folding.computeFoldingRanges(model(lines.join("\n")), { isCancellationRequested: true });
  assert.equal(cancelled, null, "a cancelled computation returns nothing instead of stale regions");
});
