/* Search stored content, never JSON property names or file payloads. Shared by
 * the worker and the small metadata preview in the history renderer. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.YAAMHistorySearchText = factory();
})(typeof window === "object" ? window : globalThis, function () {
  const providers = typeof module === "object" && module.exports ? require("./provider-catalog") : window.YAAMProviders;
  function normalize(value, { ignoreCase = false } = {}) {
    const text = String(value || "").normalize("NFKD").replace(/\p{M}/gu, "").replace(/\s+/gu, " ").trim();
    return ignoreCase ? text.toLowerCase() : text;
  }
  // Map normalized matches back to original UTF-16 offsets for DOM ranges.
  // Expansions (ligatures), combining marks and collapsed spaces keep their
  // original spans, so accent-insensitive search highlights the whole glyph.
  function ranges(value, query, { ignoreCase = false, literal = false } = {}) {
    if (literal) return literalRanges(String(value || ""), query, ignoreCase);
    const needle = normalize(query, { ignoreCase }), source = String(value || "");
    if (!needle || !normalize(source, { ignoreCase }).includes(needle)) return [];
    let text = "", offset = 0;
    const starts = [], ends = [];
    for (const char of source) {
      const start = offset; offset += char.length;
      const normalized = char.normalize("NFKD").replace(/\p{M}/gu, "");
      const folded = ignoreCase ? normalized.toLowerCase() : normalized;
      if (!folded && ends.length) ends[ends.length - 1] = offset;
      for (const unit of folded) {
        if (/\s/u.test(unit) && text.endsWith(" ")) { ends[ends.length - 1] = offset; continue; }
        const part = /\s/u.test(unit) ? " " : unit;
        text += part;
        for (let i = 0; i < part.length; i++) { starts.push(start); ends.push(offset); }
      }
    }
    const found = [];
    for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) {
      const span = { start: starts[at], end: ends[at + needle.length - 1] };
      if (!found.length || found.at(-1).start !== span.start || found.at(-1).end !== span.end) found.push(span);
    }
    return found;
  }
  const fields = ["id", "title", "provider", "model", "effort", "identifier", "identifierLabel", "messages",
    "attachments", "chatReferences", "tasks", "composerState", "subagents", "dismissedSubagents",
    "correspondence", "input", "output", "answerText", "text", "content", "name", "taskSummary", "resultSummary",
    "originalAssignment", "inputCapture", "context", "compaction"];
  const reasoning = /^(?:analysis|thinking|thoughts?|redactedthinking|reasoning|chainofthought)(?:content|text|summary|details|blocks|signature|delta)*$/i;
  const keyOf = value => String(value || "").replace(/[_\s-]/g, "").toLowerCase();
  const activity = new Set(`tool tools tool_name tool_use tool_use_id tool_call tool_calls tool_call_id tool_call_update
tool_result tool_results tool_response tool_output server_tool_use web_search_tool_result web_fetch_tool_result
skill skill_call skill_use skill_result function_call function_call_output function_response custom_tool_call custom_tool_call_output dynamic_tool_call
mcp mcp_call mcp_tool_call mcp_tool_use mcp_tool_result mcp_list_tools mcp_approval_request mcp_approval_response collab_agent_tool_call command_execution file_change
web_search web_search_call input_json_delta executable_code code_execution_result agent_thought_chunk`.split(/\s+/).map(keyOf));
  const isReasoning = item => item?.thought === true || [item?.type, item?.kind, item?.channel, item?.role].some(value => reasoning.test(keyOf(value)));
  const activityKey = value => {
    if (typeof value !== "string") return false;
    const key = keyOf(value);
    return activity.has(key) || reasoning.test(key);
  };
  const isActivity = item => item?.thought === true || item?.role === "function" ||
    (item?.role === "assistant" && typeof item.recipient === "string" && !["", "all", "user", "assistant"].includes(item.recipient)) ||
    [item?.type, item?.kind, item?.channel, item?.role, item?.sessionUpdate].some(activityKey);
  const hasProtocol = text => /(?:YAAM|BDNF)[_:](?:\/?THINK|TOOL)|END_(?:YAAM|BDNF)_/.test(text);
  function texts(value, { transcriptText = () => "", skipSubagents = false } = {}) {
    if (isActivity(value)) return [];
    const result = [], stack = [{ item: value, root: true, user: value?.role === "user" }];
    const provider = providers?.labels?.[value?.provider];
    if (provider) result.push(normalize(provider));
    while (stack.length) {
      const { item, root, user, literal } = stack.pop();
      if (typeof item === "string") {
        if (!/^data:[^,]*;base64,/i.test(item)) {
          // User prose and metadata can quote protocol examples literally.
          // Marked LLM transcripts must pass through the canonical parser.
          const text = normalize(!literal && hasProtocol(item) ? transcriptText(item) : item);
          if (text) result.push(text);
        }
      } else if (Array.isArray(item)) {
        for (const entry of item) stack.push({ item: entry, user, literal });
      } else if (item && typeof item === "object" && !isActivity(item)) {
        const userText = item.role ? item.role === "user" : user;
        for (const [key, entry] of Object.entries(item)) {
          if (root && !fields.includes(key)) continue;
          if (activityKey(key) || ["base64", "imageData", "data", "permissionGrants", "permissionRequests", "messageVersions", "messageVersionTimes"].includes(key)) continue;
          if (skipSubagents && ["subagents", "dismissedSubagents"].includes(key)) continue;
          const content = key === "answerText" && item.subagentSeed === "result" && typeof entry === "string"
            ? entry.split("[YAAM subagent context]\n", 1)[0] : entry;
          stack.push({ item: content, user: userText,
            literal: ["title", "name", "id", "provider", "model", "effort", "identifierLabel", "input", "originalAssignment"].includes(key)
              || (userText && ["content", "text"].includes(key)) });
        }
      }
    }
    return result;
  }
  // Cached projections retain case so either mode can reuse the same text.
  function matches(value, query, options = {}) {
    const needle = normalize(query, options);
    return texts(value, options).some(text => (options.ignoreCase ? text.toLowerCase() : text).includes(needle));
  }
  function contains(text, query, ignoreCase = false) {
    if (typeof text !== "string") return false;
    return ignoreCase ? text.toLowerCase().includes(query.toLowerCase()) : text.includes(query);
  }

  function literalRanges(source, query, ignoreCase) {
    const text = ignoreCase ? source.toLowerCase() : source;
    const needle = ignoreCase ? query.toLowerCase() : query;
    if (!needle || !text.includes(needle)) return [];
    let starts, ends;
    if (source.length !== text.length) {
      starts = []; ends = [];
      let at = 0;
      for (const char of source) {
        for (let i = 0; i < char.toLowerCase().length; i++) {
          starts.push(at); ends.push(at + char.length);
        }
        at += char.length;
      }
    }
    const result = [];
    for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) {
      result.push({start: starts ? starts[at] : at, end: ends ? ends[at + needle.length - 1] : at + needle.length});
    }
    return result;
  }

  function matchesIdentifier(label, query, ignoreCase = false) {
    return Boolean(label) && contains("@" + label, query, ignoreCase);
  }

  return { normalize, ranges, texts, matches, contains, matchesIdentifier, isReasoning, isActivity, hasProtocol };
});
