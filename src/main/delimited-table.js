const LIMITS = Object.freeze({ rows: 5000, columns: 100, cellChars: 10000 });

function parseDelimitedTable(text, extension) {
  const delimiter = extension === "tsv" ? "\t" : ",";
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  let truncated = false;
  const source = String(text || "").replace(/^\uFEFF/, "");
  function pushCell() {
    const limited = cell.length > LIMITS.cellChars ? cell.slice(0, LIMITS.cellChars) : cell;
    truncated ||= limited.length !== cell.length;
    if (row.length < LIMITS.columns) row.push(limited);
    else truncated = true;
    cell = "";
  }
  function pushRow() {
    if (!row.length) row.push("");
    if (rows.length < LIMITS.rows) rows.push(row);
    else truncated = true;
    row = [];
  }
  for (let index = 0; index < source.length; index += 1) {
    const ch = source[index];
    if (quoted) {
      if (ch === "\"") {
        if (source[index + 1] === "\"") { cell += "\""; index += 1; }
        else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === "\"") { quoted = true; continue; }
    if (ch === delimiter) { pushCell(); continue; }
    if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && source[index + 1] === "\n") index += 1;
      pushCell();
      pushRow();
      if (rows.length >= LIMITS.rows) { truncated = true; break; }
      continue;
    }
    cell += ch;
  }
  if (cell.length || row.length) { pushCell(); pushRow(); }
  if (!rows.length) rows.push([""]);
  return {
    kind: "spreadsheet",
    sheets: [{ name: extension === "tsv" ? "TSV" : "CSV", rows }],
    truncated,
    noticeKey: "This table preview does not include charts or document layout.",
  };
}

module.exports = { parseDelimitedTable };
