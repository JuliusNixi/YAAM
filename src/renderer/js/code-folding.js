/* Folding regions for the Code editor: syntax and indentation together.
 *
 * Monaco folds by indentation alone unless a language service provides the
 * regions, and the bundled services stay off (see code-editor.js). A block
 * whose body is not indented, such as a function with an empty body, then has
 * no region and no arrow. This provider adds every bracket pair that spans
 * lines, taken from Monaco's token-aware bracket matching (brackets inside
 * strings and comments do not count), keeps the indentation regions (a port
 * of Monaco's indentRangeProvider with the offside rule and the #region
 * markers of the bundled languages) and merges both. The pure functions are
 * shared with Node for the unit tests. */
(() => {
  "use strict";

  // Languages whose configuration sets folding.offSide in Monaco: indentation
  // is the syntax, and blank lines belong to the block above.
  const OFFSIDE = new Set(["python", "yaml", "pug", "graphql", "systemverilog"]);
  // Region markers, exactly Monaco's folding.markers for the bundled languages.
  const MARKERS = [
    [["javascript", "typescript"], /^\s*\/\/\s*#?region\b/, /^\s*\/\/\s*#?endregion\b/],
    [["java", "kotlin", "scala", "apex"], /^\s*\/\/\s*(?:(?:#?region\b)|(?:<editor-fold\b))/, /^\s*\/\/\s*(?:(?:#?endregion\b)|(?:<\/editor-fold>))/],
    [["c", "cpp", "rust", "st"], /^\s*#pragma\s+region\b/, /^\s*#pragma\s+endregion\b/],
    [["csharp", "powershell", "python", "coffeescript", "mips"], /^\s*#region\b/, /^\s*#endregion\b/],
    [["vb"], /^\s*#Region\b/, /^\s*#End Region\b/],
    [["php"], /^\s*(#|\/\/)region\b/, /^\s*(#|\/\/)endregion\b/],
    [["dart"], /^\s*\s*#?region/, /^\s*\s*#?endregion/],
    [["fsharp"], /^\s*\/\/\s*#region\b|^\s*\(\*\s*#region(.*)\*\)/, /^\s*\/\/\s*#endregion\b|^\s*\(\*\s*#endregion\s*\*\)/],
    [["html"], /^\s*<!--\s*#region\b.*-->/, /^\s*<!--\s*#endregion\b.*-->/],
    [["markdown", "restructuredtext"], /^\s*<!--\s*#?region\b.*-->/, /^\s*<!--\s*#?endregion\b.*-->/],
    [["css", "scss", "less"], /^\s*\/\*\s*#region\b\s*(.*?)\s*\*\//, /^\s*\/\*\s*#endregion\b.*\*\//],
    [["bat"], /^\s*(::\s*|REM\s+)#region/, /^\s*(::\s*|REM\s+)#endregion/],
  ];
  // Beyond this size only indentation is used: bracket matching over the whole file would cost too much on every edit.
  const BRACKET_LIMITS = { lines: 60000, length: 3 * 1024 * 1024 };
  const CANCEL_CHECK = 4096;

  function markersFor(languageId) {
    const found = MARKERS.find(([ids]) => ids.includes(languageId));
    return found ? { start: found[1], end: found[2] } : null;
  }

  // Monaco's computeIndentLevel: the visual indentation, or -1 for a blank line.
  function indentLevel(line, tabSize) {
    let indent = 0;
    let index = 0;
    const length = line.length;
    while (index < length) {
      const code = line.charCodeAt(index);
      if (code === 32) indent += 1;
      else if (code === 9) indent = indent - (indent % tabSize) + tabSize;
      else break;
      index += 1;
    }
    return index === length ? -1 : indent;
  }

  // Monaco's indentRangeProvider.computeRanges, kept line for line; returns
  // candidates (rank 1 for marker regions, 2 for indentation) or null when cancelled.
  function indentationRanges(model, { offSide = false, markers = null, tabSize = 4, token = null } = {}) {
    const ranges = [];
    const lineCount = model.getLineCount();
    const previousRegions = [{ indent: -1, endAbove: lineCount + 1, line: lineCount + 1 }];
    for (let line = lineCount; line > 0; line--) {
      if (line % CANCEL_CHECK === 0 && token?.isCancellationRequested) return null;
      const content = model.getLineContent(line);
      const indent = indentLevel(content, tabSize);
      let previous = previousRegions[previousRegions.length - 1];
      if (indent === -1) {
        if (offSide) previous.endAbove = line;
        continue;
      }
      if (markers) {
        if (markers.start.test(content)) {
          let index = previousRegions.length - 1;
          while (index > 0 && previousRegions[index].indent !== -2) index -= 1;
          if (index > 0) {
            previousRegions.length = index + 1;
            previous = previousRegions[index];
            ranges.push({ start: line, end: previous.line, rank: 1, kind: "region" });
            previous.line = line;
            previous.indent = indent;
            previous.endAbove = line;
            continue;
          }
        } else if (markers.end.test(content)) {
          previousRegions.push({ indent: -2, endAbove: line, line });
          continue;
        }
      }
      if (previous.indent > indent) {
        do {
          previousRegions.pop();
          previous = previousRegions[previousRegions.length - 1];
        } while (previous.indent > indent);
        const end = previous.endAbove - 1;
        if (end - line >= 1) ranges.push({ start: line, end, rank: 2 });
      }
      if (previous.indent === indent) previous.endAbove = line;
      else previousRegions.push({ indent, endAbove: line, line });
    }
    return ranges;
  }

  // Monaco returns its bracket pairs as a CallbackIterable (iterate/toArray,
  // no iterator and, in some builds, no forEach); older builds return an array.
  function items(list) {
    if (Array.isArray(list)) return list;
    if (typeof list?.toArray === "function") return list.toArray();
    const out = [];
    if (typeof list?.forEach === "function") list.forEach(item => out.push(item));
    else if (typeof list?.iterate === "function") list.iterate(item => { out.push(item); return true; });
    else if (list && typeof list[Symbol.iterator] === "function") out.push(...list);
    return out;
  }

  // One candidate per bracket pair that spans lines. The closing bracket stays
  // visible when folded, as in VS Code: the region ends on the line before it.
  function bracketRanges(model) {
    const pairs = model.bracketPairs;
    if (typeof pairs?.getBracketPairsInRange !== "function") return [];
    if (model.getLineCount() > BRACKET_LIMITS.lines || model.getValueLength() > BRACKET_LIMITS.length) return [];
    let list;
    try { list = items(pairs.getBracketPairsInRange(model.getFullModelRange())); } catch { return []; }
    const ranges = [];
    for (const pair of list) {
      const open = pair.openingBracketRange?.startLineNumber;
      const close = pair.closingBracketRange?.startLineNumber;
      if (open && close && close - 1 > open) ranges.push({ start: open, end: close - 1, rank: 0 });
    }
    return ranges;
  }

  // One region per start line (the lower rank wins) and proper nesting only.
  function merge(candidates) {
    candidates.sort((a, b) => a.start - b.start || a.rank - b.rank || b.end - a.end);
    const kept = [];
    const open = [];
    let lastStart = 0;
    for (const candidate of candidates) {
      if (candidate.end <= candidate.start || candidate.start === lastStart) continue;
      while (open.length && candidate.start > open[open.length - 1].end) open.pop();
      const parent = open[open.length - 1];
      if (parent && candidate.end > parent.end) continue; // crossing regions cannot nest
      kept.push(candidate);
      open.push(candidate);
      lastStart = candidate.start;
    }
    return kept.map(({ start, end, kind }) => (kind ? { start, end, kind } : { start, end }));
  }

  function computeFoldingRanges(model, token = null) {
    const languageId = typeof model.getLanguageId === "function" ? model.getLanguageId() : "";
    const tabSize = Number(model.getOptions?.()?.tabSize) || 4;
    const indentation = indentationRanges(model, { offSide: OFFSIDE.has(languageId), markers: markersFor(languageId), tabSize, token });
    if (!indentation) return null;
    return merge([...bracketRanges(model), ...indentation]);
  }

  function createProvider(monaco) {
    const emitter = new monaco.Emitter();
    const versions = new WeakMap();
    const watched = new WeakSet();
    const kinds = { region: monaco.languages.FoldingRangeKind.Region };
    const provider = {
      onDidChange: emitter.event,
      provideFoldingRanges(model, _context, token) {
        watch(model);
        versions.set(model, model.getVersionId());
        const ranges = computeFoldingRanges(model, token);
        return ranges ? ranges.map(range => (range.kind ? { start: range.start, end: range.end, kind: kinds[range.kind] } : range)) : null;
      },
    };
    // On a big file the tokens arrive after the first computation, and only
    // then are brackets inside strings and comments told apart: recompute.
    function watch(model) {
      if (watched.has(model) || typeof model.bracketPairs?.onDidChange !== "function") return;
      watched.add(model);
      let timer = 0;
      const listener = model.bracketPairs.onDidChange(() => {
        if (model.getVersionId() !== versions.get(model)) return; // an edit: Monaco recomputes by itself
        clearTimeout(timer);
        timer = setTimeout(() => { if (!model.isDisposed()) emitter.fire(provider); }, 200);
      });
      model.onWillDispose(() => { clearTimeout(timer); listener.dispose(); });
    }
    return provider;
  }

  const api = { computeFoldingRanges, indentationRanges, bracketRanges, merge, markersFor, indentLevel, items, createProvider, OFFSIDE, BRACKET_LIMITS };
  if (typeof module === "object" && module.exports) module.exports = api;
  if (typeof window !== "undefined") window.YAAMCodeFolding = api;
})();
