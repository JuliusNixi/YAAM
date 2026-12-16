(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.YAAMChatQuotes = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const FIELDS = ["content", "answerText", "contextAnswer", "promptText"];
  const MAX_SOURCE = 16 * 1024 * 1024, MAX_TEXT = 1024 * 1024;
  const MAX_PARTS = 1024, MAX_DESCRIPTOR = 16384;
  const ID = /^[A-Za-z0-9_.:-]{1,200}$/, CHAT_ID = /^[A-Za-z0-9_-]{1,80}$/;
  const record = value => value && typeof value === "object" && !Array.isArray(value);

  // Synchronous SHA-256 of UTF-16LE code units. Identical in a browser, Node
  // and Python, including astral characters and unpaired surrogates.
  const K = [0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
  const rotate = (x, n) => (x >>> n) | (x << (32 - n));
  const nativeHash = typeof module === "object" && module.exports && typeof require === "function"
    ? require("node:crypto").createHash : null;
  function digest(text) {
    if (nativeHash) return "sha256:" + nativeHash("sha256").update(text, "utf16le").digest("hex");
    const size = text.length * 2, bytes = new Uint8Array(Math.ceil((size + 9) / 64) * 64);
    for (let i = 0; i < text.length; i++) { const c = text.charCodeAt(i); bytes[i*2] = c & 255; bytes[i*2+1] = c >>> 8; }
    bytes[size] = 128;
    const view = new DataView(bytes.buffer);
    view.setUint32(bytes.length - 8, Math.floor(size * 8 / 0x100000000));
    view.setUint32(bytes.length - 4, size * 8 >>> 0);
    const h = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19], w = new Int32Array(64);
    for (let offset = 0; offset < bytes.length; offset += 64) {
      for (let i = 0; i < 16; i++) w[i] = view.getInt32(offset + i * 4);
      for (let i = 16; i < 64; i++) {
        const a = w[i-15], b = w[i-2];
        w[i] = w[i-16] + (rotate(a,7)^rotate(a,18)^(a>>>3)) + w[i-7] + (rotate(b,17)^rotate(b,19)^(b>>>10)) | 0;
      }
      let [a,b,c,d,e,f,g,j] = h;
      for (let i = 0; i < 64; i++) {
        const t = j + (rotate(e,6)^rotate(e,11)^rotate(e,25)) + ((e&f)^(~e&g)) + K[i] + w[i] | 0;
        const u = (rotate(a,2)^rotate(a,13)^rotate(a,22)) + ((a&b)^(a&c)^(b&c)) | 0;
        j=g; g=f; f=e; e=d+t|0; d=c; c=b; b=a; a=t+u|0;
      }
      [a,b,c,d,e,f,g,j].forEach((v,i) => { h[i] = h[i] + v | 0; });
    }
    return "sha256:" + h.map(v => (v >>> 0).toString(16).padStart(8,"0")).join("");
  }

  function normalize(value) {
    if (!record(value) || value.version !== 1 || typeof value.chatId !== "string" || !CHAT_ID.test(value.chatId) || value.chatId !== value.chatId.trim()
        || typeof value.messageId !== "string" || !ID.test(value.messageId) || value.messageId !== value.messageId.trim() || !FIELDS.includes(value.field)
        || typeof value.digest !== "string" || value.digest.length !== 71 || !/^sha256:[0-9a-f]{64}$/.test(value.digest)
        || !Array.isArray(value.parts) || !value.parts.length || value.parts.length > MAX_PARTS) return null;
    const parts = []; let end = -1, length = 0, separators = 0;
    for (const part of value.parts) {
      if (!record(part)) return null;
      if (Object.hasOwn(part, "separator")) {
        if (Object.hasOwn(part,"start") || Object.hasOwn(part,"end") || typeof part.separator !== "string"
            || !/^\s+$/.test(part.separator) || part.separator.length > 256 || parts.at(-1)?.separator !== undefined) return null;
        separators += part.separator.length; length += part.separator.length;
        parts.push({ separator: part.separator });
      } else {
        if (!Number.isSafeInteger(part.start) || !Number.isSafeInteger(part.end) || part.start < 0
            || part.end <= part.start || part.start < end || part.end > MAX_SOURCE) return null;
        length += part.end - part.start;
        const previous = parts.at(-1);
        if (previous && previous.end === part.start) previous.end = part.end;
        else parts.push({ start: part.start, end: part.end });
        end = part.end;
      }
      if (length > MAX_TEXT || separators > 4096) return null;
    }
    if (end < 0) return null;
    const ref = { version: 1, chatId: value.chatId, messageId: value.messageId, field: value.field, parts, digest: value.digest };
    return JSON.stringify(ref).length <= MAX_DESCRIPTOR ? ref : null;
  }

  function extract(ref, source) {
    if (typeof source !== "string" || source.length > MAX_SOURCE) return null;
    let text = "";
    for (const part of ref.parts) {
      if (part.separator !== undefined) text += part.separator;
      else { if (part.end > source.length) return null; text += source.slice(part.start, part.end); }
    }
    return digest(text) === ref.digest ? text : null;
  }

  function resolve(value, messagesOrChat) {
    const ref = normalize(value);
    if (!ref || (!Array.isArray(messagesOrChat) && messagesOrChat?.id !== ref.chatId)) return null;
    const messages = Array.isArray(messagesOrChat) ? messagesOrChat : messagesOrChat?.messages;
    if (!Array.isArray(messages)) return null;
    const found = messages.filter(message => message?.id === ref.messageId);
    if (!Array.isArray(messagesOrChat) && messagesOrChat.deletedMessageIds?.includes(ref.messageId)) return null;
    if (found.length !== 1 || !["user","assistant"].includes(found[0].role) || found[0].deleted === true) return null;
    return extract(ref, found[0][ref.field]);
  }

  // Use native search for the first match. Only build a KMP prefix table if
  // the caller needs later, possibly overlapping matches in the same string.
  function* occurrenceOffsets(source, needle) {
    const first = source.indexOf(needle);
    if (!needle || first < 0) return;
    yield first;
    const next = first + needle.length;
    if (next === source.length) return;
    const borders = new Uint32Array(needle.length);
    for (let i = 1, matched = 0; i < needle.length; i++) {
      while (matched && needle[i] !== needle[matched]) matched = borders[matched - 1];
      if (needle[i] === needle[matched]) matched++;
      borders[i] = matched;
    }
    let matched = borders[needle.length - 1];
    for (let i = next; i < source.length; i++) {
      while (matched && source[i] !== needle[matched]) matched = borders[matched - 1];
      if (source[i] === needle[matched]) matched++;
      if (matched === needle.length) {
        yield i + 1 - matched;
        matched = borders[matched - 1];
      }
    }
  }

  function occurrenceStart(source, needle, occurrence) {
    for (const index of occurrenceOffsets(source, needle)) {
      if (occurrence-- === 0) return index;
    }
    return -1;
  }

  function precedingOccurrences(prefix, selected) {
    let count = 0;
    for (const index of occurrenceOffsets(prefix + selected, selected)) {
      if (index === prefix.length) break;
      count++;
    }
    return count;
  }

  // The first position >= from accepted by search(from). A left-to-right scan
  // asks with non-decreasing positions: the cached answer stays valid until the
  // scan passes it, so every part of the text is searched only once.
  function forward(search) {
    let low = Infinity, found = -1;
    return from => {
      if (from < low || (found >= 0 && found < from)) { low = from; found = search(from); }
      return found;
    };
  }

  // A conservative visible-text projection. Every non-whitespace character
  // retains its source index; unsupported transformations simply fail to match.
  function projection(source) {
    const skip = new Uint8Array(source.length), literal = new Uint8Array(source.length), insert = new Map();
    const omit = (start,end) => { skip.fill(1,start,end); };
    let fence = null, offset = 0;
    for (const line of source.split(/(?<=\n)/)) {
      const marker = /^ {0,3}(`{3,}|~{3,})([^\n]*)/.exec(line);
      if (marker && (!fence || (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()))) {
        omit(offset, offset + line.trimEnd().length); fence = fence ? null : marker[1];
      } else if (fence) literal.fill(1,offset,offset+line.length);
      else {
        const prefix = /^ {0,3}(?:(?:> ?)+|#{1,6}\s+|(?:[-+*]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)/.exec(line);
        if (prefix) omit(offset,offset+prefix[0].length);
        if (/^\s*(?:[-*_]\s*){3,}\s*$/.test(line) || /^\s*\|?\s*:?-{3,}/.test(line)) omit(offset,offset+line.trimEnd().length);
      }
      offset += line.length;
    }
    for (const match of source.matchAll(/(`+)([^`]*?)\1/g)) {
      if (literal[match.index] || skip[match.index]) continue;
      omit(match.index, match.index+match[1].length); omit(match.index+match[0].length-match[1].length,match.index+match[0].length);
      literal.fill(1,match.index+match[1].length,match.index+match[0].length-match[1].length);
    }
    // Links, tags and emphasis are found exactly as by the regular expressions
    // in the comments, but in linear time: as regexes they rescanned to the end
    // of the line, or of the text, from every unclosed "[", "<" or "*".
    // Links: /!?\[([^\]\n]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g
    const labelStop = /[\]\n]/g, parens = /[()\n]/g;
    const labelEnd = forward(from => { labelStop.lastIndex = from; return labelStop.exec(source)?.index ?? -1; });
    const findLinkEnd = from => {
      for (let at = from; ;) {
        parens.lastIndex = at;
        const stop = parens.exec(source);
        if (!stop || stop[0] === "\n") return -1;
        if (stop[0] === ")") return stop.index + 1;
        // A nested "(" must close before any other parenthesis or line end.
        const close = parens.exec(source);
        if (!close || close[0] !== ")") return -1;
        at = close.index + 1;
      }
    };
    // Many opening brackets can share one closing label. Remember even a
    // failed destination search, so an unclosed URL is scanned just once.
    let destinationStart = -1, destinationEnd = -1;
    const linkEnd = from => {
      if (from !== destinationStart) {
        destinationStart = from;
        destinationEnd = findLinkEnd(from);
      }
      return destinationEnd;
    };
    for (let at = 0, bracket; (bracket = source.indexOf("[", at)) >= 0;) {
      const start = bracket > at && source[bracket-1] === "!" ? bracket - 1 : bracket;
      const close = labelEnd(bracket + 1);
      const end = source[close] === "]" && source[close+1] === "(" ? linkEnd(close + 2) : -1;
      if (end < 0) { at = bracket + 1; continue; }
      at = end;
      if (literal[start]) continue;
      if (start < bracket) { omit(start,end); continue; }
      omit(start,start+1); omit(close,end);
    }
    // Tags: /<!--[^]*?-->|<\/?[A-Za-z][^>]*>/g
    const commentEnd = forward(from => source.indexOf("-->", from)), tagEnd = forward(from => source.indexOf(">", from));
    for (let at = 0, start; (start = source.indexOf("<", at)) >= 0;) {
      let end = -1;
      if (source.startsWith("<!--", start)) {
        const close = commentEnd(start + 4);
        if (close >= 0) end = close + 3;
      }
      const letter = source[start+1] === "/" ? start + 2 : start + 1;
      if (end < 0 && /[A-Za-z]/.test(source[letter] || "")) {
        const close = tagEnd(letter + 1);
        if (close >= 0) end = close + 1;
      }
      if (end < 0) { at = start + 1; continue; }
      at = end;
      if (literal[start]) continue;
      omit(start,end);
      if (/^<br\b/i.test(source.slice(start, Math.min(end, start + 4)))) insert.set(start,"\n");
    }
    // Emphasis: /(\*\*|__|~~|\*|_)(?=\S)([^\n]*?\S)\1/g
    // A closing mark follows a non-space character on the same line.
    const lineEnd = forward(from => source.indexOf("\n", from));
    const closers = ["**","__","~~","*","_"].map(mark => [mark, forward(from => {
      for (let at = source.indexOf(mark, from); at >= 0; at = source.indexOf(mark, at + 1)) if (/\S/.test(source[at-1])) return at;
      return -1;
    })]);
    const marks = /[*_~]/g;
    for (let at = 0, found; (marks.lastIndex = at, found = marks.exec(source));) {
      const start = found.index, stop = lineEnd(start);
      let mark = "", end = -1;
      for (const [candidate, closer] of closers) {
        const first = start + candidate.length;
        if (!source.startsWith(candidate, start) || first >= source.length || /\s/.test(source[first])) continue;
        const close = closer(first + 1);
        if (close >= 0 && (stop < 0 || close < stop)) { mark = candidate; end = close + candidate.length; break; }
      }
      if (!mark) { at = start + 1; continue; }
      at = end;
      if (literal[start] || skip[start]) continue;
      if (mark.includes("_") && /\w/.test(source[start-1] || "")) continue;
      omit(start,start+mark.length); omit(end-mark.length,end);
    }
    // One linear pass that also collapses whitespace. Reading back a string
    // while appending to it (endsWith) copies it every time: that was
    // quadratic and froze YAAM for minutes on multi-megabyte transcripts.
    const chars = [], map = [];
    let space = false;
    const emit = (char, index) => {
      const blank = /\s/.test(char);
      if (blank && space) return;
      space = blank;
      chars.push(blank ? " " : char); map.push(index);
    };
    for (let i = 0; i < source.length; i++) {
      if (insert.has(i)) emit(insert.get(i), null);
      if (skip[i]) continue;
      if (!literal[i] && source[i] === "\\" && /[\\`*_{}[\]()#+.!>~|]/.test(source[i+1] || "")) continue;
      // A table pipe reads as a cell gap (its own line always contains it).
      if (!literal[i] && source[i] === "|") { emit(" ", null); continue; }
      emit(source[i], i);
    }
    return { text: chars.join(""), map };
  }

  function matchedParts(source, selected, occurrence, project = projection) {
    // Every visible non-space character comes from an increasing source index.
    // Most quotes in imported chats occur in one short answer alongside very large tool logs.
    // Disprove impossible matches using native string scans before projecting Markdown.
    if (source.length > 8192 && selected.length <= 128 && occurrence <= 1) {
      let at = 0;
      const letters = selected.replace(/\s/g, "");
      for (let i = 0; i < letters.length; i++) {
        const found = source.indexOf(letters[i], at);
        if (found < 0) return null;
        at = found + 1;
      }
    }
    const exact = occurrenceStart(source, selected, occurrence);
    // Most quotes require no parsing, even very large selections. For repeated
    // rendered text use the projection so markup and plain occurrences share
    // the same DOM order (e.g. **hello** world followed by hello world).
    // A quote/heading marker may follow blanks at a line start; excluding line
    // breaks from those blanks finds the same lines without rescanning every
    // following blank line from each line start (quadratic on long blank runs).
    if (exact >= 0 && !/[`*_~[<>|\\]|^[^\S\n\r\u2028\u2029]*[>#]/m.test(source)) return [{start:exact,end:exact+selected.length}];
    const visible = project(source), needle = selected.replace(/\s+/g," ");
    const start = occurrenceStart(visible.text, needle, occurrence);
    if (start < 0) {
      return exact >= 0 ? [{start:exact,end:exact+selected.length}] : null;
    }
    const sourceStart = visible.map[start];
    // Check before tokenizing: exact Markdown-bearing selections can contain
    // tens of thousands of words without producing thousands of parts.
    if (sourceStart != null && source.slice(sourceStart,sourceStart+selected.length) === selected) {
      return [{start:sourceStart,end:sourceStart+selected.length}];
    }
    const parts = []; let cursor = start;
    const addRange = (start,end) => {
      const last = parts.at(-1);
      if (last?.end === start) last.end = end;
      else parts.push({start,end});
    };
    for (const token of selected.match(/\s+|\S+/g)) {
      if (/^\s+$/.test(token)) {
        const index = visible.map[cursor];
        if (index != null && source.slice(index,index+token.length) === token) addRange(index,index+token.length);
        else parts.push({separator:token});
        cursor++;
        if (parts.length > MAX_PARTS) return null;
        continue;
      }
      for (let i = 0; i < token.length; i++,cursor++) {
        const index = visible.map[cursor]; if (index == null) return null;
        addRange(index,index+1);
        if (parts.length > MAX_PARTS) return null;
      }
    }
    // Prefer a single exact slice when it represents the selected occurrence.
    if (parts.length && parts[0].start !== undefined) {
      const index = parts[0].start;
      if (source.slice(index,index+selected.length) === selected) return [{start:index,end:index+selected.length}];
    }
    return parts;
  }

  // project: a projector() shared by many create() calls on the same texts.
  function create(message, chatId, selectedText, { occurrence = 0, project = projection } = {}) {
    if (!record(message) || !["user","assistant"].includes(message.role) || typeof chatId !== "string" || !CHAT_ID.test(chatId)
        || typeof selectedText !== "string" || !selectedText.trim() || selectedText.length > MAX_TEXT
        || !Number.isSafeInteger(occurrence) || occurrence < 0) return null;
    const selected = selectedText;
    // Explicit visible answers take precedence over raw activity transcripts.
    const fields = message.role === "assistant" ? ["contextAnswer","answerText","content","promptText"] : ["promptText","content","answerText","contextAnswer"];
    // Search literal occurrences in every eligible field before considering
    // a Markdown-only match. Within a field, occurrence still follows the
    // visible order, including mixed literal and formatted repetitions.
    const ordered = [...fields.filter(field => typeof message[field] === "string" && message[field].includes(selected)),
      ...fields.filter(field => typeof message[field] === "string" && !message[field].includes(selected))];
    for (const field of ordered) {
      const source = message[field];
      if (typeof source !== "string" || !source.length || source.length > MAX_SOURCE) continue;
      const parts = matchedParts(source,selected,occurrence,project);
      if (!parts) continue;
      const messageId = typeof message.id === "string" && ID.test(message.id) ? message.id :
        "message-" + digest(JSON.stringify([chatId,message.role,...FIELDS.map(key=>message[key] || ""),message.sentAt || ""])).slice(7,47);
      const ref = normalize({version:1,chatId,messageId,field,parts,digest:digest(selected)});
      if (ref && extract(ref,source) === selected) { message.id = messageId; return ref; }
    }
    return null;
  }

  function select(value, resolvedText, selectedText, { occurrence = 0 } = {}) {
    const ref = normalize(value);
    if (!ref || typeof resolvedText !== "string" || resolvedText.length > MAX_TEXT || digest(resolvedText) !== ref.digest
        || typeof selectedText !== "string" || !selectedText.trim() || selectedText.length > MAX_TEXT
        || !Number.isSafeInteger(occurrence) || occurrence < 0) return null;
    const size = ref.parts.reduce((sum,part) => sum + (part.separator !== undefined ? part.separator.length : part.end-part.start),0);
    if (resolvedText.length !== size) return null;
    const start = occurrenceStart(resolvedText, selectedText, occurrence);
    if (start < 0) return null;
    const end = start + selectedText.length, parts = []; let cursor = 0;
    for (const part of ref.parts) {
      const length = part.separator !== undefined ? part.separator.length : part.end-part.start;
      const left = Math.max(start,cursor), right = Math.min(end,cursor+length);
      if (right > left) parts.push(part.separator !== undefined
        ? {separator:part.separator.slice(left-cursor,right-cursor)}
        : {start:part.start+left-cursor,end:part.start+right-cursor});
      cursor += length;
      if (cursor >= end) break;
    }
    return normalize({...ref,parts,digest:digest(selectedText)});
  }

  // Match only the selected rendered sections, then translate their offsets
  // back into the original transcript. Hidden tools are never searched, and
  // Markdown in an unfinished tool cannot change parsing of an answer block.
  function createInRanges(message, chatId, selectedText, ranges, options = {}) {
    const source = message?.content;
    if (typeof source !== "string" || source.length > MAX_SOURCE || !Array.isArray(ranges)
        || !ranges.length || ranges.length > MAX_PARTS) return null;
    let text = "", end = 0;
    const segments = [];
    for (const range of ranges) {
      if (!record(range) || !Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end)
          || range.start < end || range.end <= range.start || range.end > source.length) return null;
      if (segments.length) {
        segments.push({ start: text.length, end: text.length + 2, separator: "\n\n" });
        text += "\n\n";
      }
      segments.push({ start: text.length, end: text.length + range.end - range.start, sourceStart: range.start });
      text += source.slice(range.start, range.end);
      end = range.end;
    }
    const local = { role: message.role, id: message.id, content: text };
    const selected = create(local, chatId, selectedText, { occurrence: options.occurrence ?? 0 });
    if (!selected) return null;
    const parts = [];
    const add = part => {
      const previous = parts.at(-1);
      if (previous?.separator !== undefined && part.separator !== undefined) previous.separator += part.separator;
      else parts.push(part);
    };
    let cursor = 0;
    for (const part of selected.parts) {
      if (part.separator !== undefined) { add(part); continue; }
      while (cursor < segments.length && segments[cursor].end <= part.start) cursor++;
      for (let i = cursor; i < segments.length && segments[i].start < part.end; i++) {
        const segment = segments[i], left = Math.max(part.start, segment.start), right = Math.min(part.end, segment.end);
        if (right <= left) continue;
        add(segment.separator !== undefined ? { separator: segment.separator.slice(left-segment.start, right-segment.start) }
          : { start: segment.sourceStart+left-segment.start, end: segment.sourceStart+right-segment.start });
      }
    }
    const ref = normalize({ ...selected, parts });
    if (!ref || extract(ref, source) !== selectedText) return null;
    message.id = ref.messageId;
    return ref;
  }

  // Projections memoized until clear(), for searching one quote in many texts
  // or many quotes in one text; chars counts the text actually projected.
  function projector() {
    const cache = new Map();
    const project = source => {
      let value = cache.get(source);
      if (!value) { value = projection(source); cache.set(source, value); project.chars += source.length; }
      return value;
    };
    project.chars = 0;
    project.clear = () => cache.clear();
    return project;
  }

  return { normalize, create, createInRanges, select, resolve, projector, precedingOccurrences, isReference: value => normalize(value) !== null };
});
