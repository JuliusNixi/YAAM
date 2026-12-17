const test = require("node:test");
const assert = require("node:assert/strict");
const quotes = require("../src/renderer/js/chat-quotes");

// Opening a large chat with legacy quote strings once froze YAAM for tens of
// minutes: the visible-text projection was quadratic and the migration ran it
// for every earlier message once per quote, on Electron's main thread.
const elapsed = run => { const start = process.hrtime.bigint(); const value = run(); return { value, ms: Number(process.hrtime.bigint() - start) / 1e6 }; };
const MB = 1024 * 1024;

test("quote projection stays linear on long transcripts and unclosed Markdown or HTML", () => {
  const transcript = Array.from({ length: 12000 }, (_, i) =>
    `Line ${i} with **bold**, _em_, \`code\`, a [link](https://x.invalid/${i}) and | cells |\n\n`).join("");
  const cases = {
    transcript, blankLines: "\n".repeat(MB), unclosedTags: "<a ".repeat(MB / 3), unclosedComments: "<!--x".repeat(MB / 5),
    brackets: "[".repeat(MB), labels: "[a".repeat(MB / 2), emphasis: "*a ".repeat(MB / 3), strong: "**a ".repeat(MB / 4),
    pipes: "|a".repeat(MB / 2), escapes: "\\*".repeat(MB / 2),
    unclosedDestination: "[".repeat(MB / 2) + "](" + "x".repeat(MB / 2),
  };
  for (const [name, content] of Object.entries(cases)) {
    // Present only at the end: every field is projected and searched in full.
    const message = { role: "assistant", content: content + "\nthe selected words" };
    const { value: ref, ms } = elapsed(() => quotes.create(message, "chat-one", "the selected words"));
    assert.ok(ms < 5000, `${name}: ${Math.round(ms)} ms`);
    assert.equal(quotes.resolve(ref, [message]), "the selected words", name);
  }
  const formatted = { role: "assistant", content: transcript + "**the** _selected_ `words`" };
  const ref = quotes.create(formatted, "chat-one", "the selected words");
  assert.equal(quotes.resolve(ref, [formatted]), "the selected words");
});
