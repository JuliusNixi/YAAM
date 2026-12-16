(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.YAAMChatMentionMatching = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  // Keep names literal. In particular, a filename is never a regular expression
  // or HTML, and offsets use the same UTF-16 units as textarea selections.
  const controls = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
  const wordOrPath = /[\p{L}\p{N}\p{M}_.\/\\@%+~=-]/u;
  const wordOrSuffix = /[\p{L}\p{N}\p{M}_\/\\@%+~=-]/u;
  const chatNameKey = value => value.normalize("NFKD").replace(/\p{M}/gu, "").toUpperCase().toLowerCase();
  const literalPattern = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  function targets(items) {
    const seen = new Set();
    const prepared = [];
    for (const item of Array.isArray(items) ? items : []) {
      if (!item || typeof item.path !== "string" || !item.path.trim() || controls.test(item.path)) continue;
      const path = item.path;
      const name = typeof item.name === "string" && item.name.trim()
        ? item.name : path.replace(/[\/\\]+$/u, "").split(/[\/\\]/u).pop();
      if (!name || controls.test(name) || seen.has(path)) continue;
      if (item.kind === "chat" && (typeof item.chatId !== "string" || !item.chatId.trim()
          || path !== `chat:${item.chatId}` || typeof item.name !== "string" || !item.name.trim())) continue;
      seen.add(path);
      const target = { ...item, name, path };
      if (item.kind === "chat" && typeof item.color === "string") {
        if (/^#[0-9a-f]{6}$/i.test(item.color)) target.color = item.color.toLowerCase();
        else delete target.color;
      }
      prepared.push(target);
    }
    const names = new Map();
    const chats = prepared.filter(item => item.kind === "chat");
    const chatNames = new Map(chats.map(item => [chatNameKey(item.name), item.path]));
    const chatIds = new Set(chats.map(item => item.chatId));
    for (const item of prepared) names.set(item.name, (names.get(item.name) || 0) + 1);
    // Chat identifiers have their own namespace and stay readable even when a
    // file shares the same name. Such attachments use their unambiguous path.
    return prepared.map(item => {
      if (item.kind === "chat") {
        const owner = chatNames.get(chatNameKey(item.chatId));
        return { ...item, token: `@${item.name}`, ...(owner && owner !== item.path ? { idShadowed: true } : {}) };
      }
      const ambiguous = names.get(item.name) > 1 || chatNames.has(chatNameKey(item.name)) || chatIds.has(item.name);
      return { ...item, token: `@${ambiguous ? item.path : item.name}` };
    });
  }

  function startBoundary(text, start) {
    if (start === 0) return true;
    // Read the whole preceding code point, including supplementary alphabets.
    const before = Array.from(text.slice(Math.max(0, start - 2), start)).pop();
    return !wordOrPath.test(before);
  }

  function endBoundary(text, end) {
    if (end === text.length) return true;
    const after = String.fromCodePoint(text.codePointAt(end));
    if (wordOrSuffix.test(after)) return false;
    if (after !== ".") return true;
    // A sentence-ending period/ellipsis is punctuation; .bak is a suffix.
    const followingDots = text.slice(end).match(/^\.+/u)[0].length;
    const suffix = text.codePointAt(end + followingDots);
    return suffix === undefined || !wordOrSuffix.test(String.fromCodePoint(suffix));
  }

  function candidates(items) {
    const result = [];
    const seen = new Set();
    const ordered = (Array.isArray(items) ? items : []).slice().sort((a, b) => Number(b?.kind === "chat") - Number(a?.kind === "chat"));
    const owners = new Map();
    for (const item of ordered.filter(item => item?.kind === "chat")) {
      for (const name of [item.name, item.chatId, ...(Array.isArray(item.aliases) ? item.aliases : [])]) {
        if (typeof name !== "string" || !name || controls.test(name)) continue;
        const key = chatNameKey(name);
        if (!owners.has(key)) owners.set(key, item.path);
        else if (owners.get(key) !== item.path) owners.set(key, null);
      }
    }
    for (const item of ordered) {
      if (!item || typeof item.token !== "string" || typeof item.path !== "string") continue;
      const aliases = item.kind === "chat" && Array.isArray(item.aliases)
        ? item.aliases.filter(name => typeof name === "string" && owners.get(chatNameKey(name)) === item.path).map(name => `@${name}`) : [];
      // A legacy ID can also be another chat's display name. Its qualified
      // @chat:id spelling stays available while the display name keeps its owner.
      const ids = item.kind === "chat" && !item.idShadowed ? [`@${item.chatId}`] : [];
      for (const token of [item.token, `@${item.path}`, ...ids, ...aliases]) {
        if (token.length < 2 || token[0] !== "@" || controls.test(token) || seen.has(token)) continue;
        seen.add(token);
        const isLabel = item.kind === "chat" && token !== `@${item.chatId}` && token !== `@${item.path}`;
        result.push({ token, item, pattern: isLabel ? new RegExp(`^${literalPattern(token)}$`, "iu") : null });
      }
    }
    return result.sort((a, b) => b.token.length - a.token.length);
  }

  function matches(value, items) {
    const text = typeof value === "string" ? value : "";
    const options = candidates(items);
    const result = [];
    let from = 0;
    while (from < text.length) {
      const start = text.indexOf("@", from);
      if (start < 0) break;
      from = start + 1;
      if (!startBoundary(text, start)) continue;
      const candidate = options.find(({ token, pattern }) => (pattern ? pattern.test(text.slice(start, start + token.length))
        : text.startsWith(token, start)) && endBoundary(text, start + token.length));
      if (!candidate) continue;
      const end = start + candidate.token.length;
      result.push({ start, end, item: candidate.item, token: text.slice(start, end) });
      from = end;
    }
    return result;
  }

  function queryItems(query, items) {
    const lower = query.toLocaleLowerCase();
    const ranked = [];
    for (const [index, item] of (Array.isArray(items) ? items : []).entries()) {
      if (!item || typeof item.name !== "string" || typeof item.path !== "string" || typeof item.token !== "string") continue;
      const name = item.name.toLocaleLowerCase();
      const path = item.path.toLocaleLowerCase();
      const title = item.kind === "chat" && typeof item.title === "string" ? item.title.toLocaleLowerCase() : "";
      const id = item.kind === "chat" ? item.chatId.toLocaleLowerCase() : "";
      const exact = (id && id === lower && !item.idShadowed) || path === lower
        || (name === lower && item.token === `@${item.name}`);
      const rank = exact ? 0 : name.startsWith(lower) || (id && id.startsWith(lower)) ? 1
        : title && title.startsWith(lower) ? 2 : path.startsWith(lower) ? 3
        : name.includes(lower) ? 4 : title && title.includes(lower) ? 5 : path.includes(lower) ? 6 : -1;
      if (rank >= 0) ranked.push({ item, rank, index });
    }
    return ranked.sort((a, b) => a.rank - b.rank || a.index - b.index).map(({ item }) => item);
  }

  function completionToken(item, query) {
    if (item.kind !== "chat" || !query) return item.token;
    const prefix = query.toLocaleLowerCase();
    if (prefix.startsWith("chat:") && item.path.toLocaleLowerCase().startsWith(prefix)) return `@${item.path}`;
    if (item.chatId.toLocaleLowerCase().startsWith(prefix) && !item.name.toLocaleLowerCase().startsWith(prefix)) {
      return `@${item.idShadowed ? item.path : item.chatId}`;
    }
    return item.token;
  }

  function activeQuery(value, position, items) {
    const text = typeof value === "string" ? value : "";
    const caret = Number.isFinite(position) ? Math.max(0, Math.min(text.length, Math.trunc(position))) : text.length;
    const found = matches(text, items);
    // Selecting an existing mention replaces the entire token, including the
    // portion after the caret. Never leave half of a filename behind.
    const containing = found.find(({ start, end }) => start < caret && caret <= end);
    if (containing) {
      const query = text.slice(containing.start + 1, caret);
      return { start: containing.start, end: containing.end, query, items: queryItems(query, items) };
    }
    const lineStart = Math.max(text.lastIndexOf("\n", caret - 1), text.lastIndexOf("\r", caret - 1)) + 1;
    for (let start = text.lastIndexOf("@", caret - 1); start >= lineStart; start = text.lastIndexOf("@", start - 1)) {
      if (start >= caret || !startBoundary(text, start)) {
        if (start === 0) break;
        continue;
      }
      const query = text.slice(start + 1, caret);
      if (controls.test(query)) return null;
      // Text after a complete tag is prose unless it continues a longer filename.
      if (found.some(match => match.start === start && match.end < caret)) {
        const lower = query.toLocaleLowerCase();
        if (!items.some(item => item.name.toLocaleLowerCase().startsWith(lower)
            || item.path.toLocaleLowerCase().startsWith(lower))) return null;
      }
      return { start, end: caret, query, items: queryItems(query, items) };
    }
    return null;
  }

  return { targets, matches, activeQuery, completionToken };
});
