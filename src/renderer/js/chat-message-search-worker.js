// Each posting describes consecutive occurrences with equal length and stride.
// A one-character query in a repeated megabyte still needs only one posting.
function hits(text, expression) {
  const values = [];
  let count = 0, last = 0;
  expression.lastIndex = 0;
  for (let match; (match = expression.exec(text)); count++) {
    const start = match.index, length = match[0].length;
    const i = values.length - 4;
    if (i >= 0 && length === values[i + 2] &&
        (count === values[i] + 1 || start - last === values[i + 3])) {
      values[i + 3] = start - last;
    } else values.push(count, start, length, 0);
    last = start;
  }
  return { count, postings: Uint32Array.from(values) };
}

self.onmessage = ({ data: { documents, query, ignoreCase } }) => {
  const source = query.trim().split(/\s+/u).map(word => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
  const expression = new RegExp(source, ignoreCase ? "giu" : "gu");
  const results = documents.map(runs => runs.map(text => hits(text, expression)));
  self.postMessage(results, results.flatMap(runs => runs.map(run => run.postings.buffer)));
};
