/*
 * One transcript renderer for Chat, workflow runs and workflow test dialogs.
 * Load after markdown.js and before workflow.js / chat.js.
 *
 * YAAMLlmOutput.parseTranscript(source) -> [{ type: "md" | "thinking" | "tool",
 *   text, title? (tool only), complete (false while a fold is streaming) }].
 * YAAMLlmOutput.answerText(source) -> Markdown answer only, excluding tool logs
 *   and reasoning. Prefer the backend's original answerText when available;
 *   this API also supports saved legacy transcripts.
 * YAAMLlmOutput.formatHtml(source, { groupActivity? }), also window.formatExecutionHtml(source).
 * Protocol markers inside code, math, links or escaped with a backslash are literal.
 */
(() => {
  function parseTranscript(source, options = {}) { return JSON.parse(YAAMParseTranscript(String(source ?? ""), options.sourceRanges === true, options.timeline === true)); }
  function answerText(source) {
    return parseTranscript(source).filter(chunk => chunk.type === "md").map(chunk => chunk.text.trim()).filter(Boolean).join("\n\n");
  }

  function markdownBodyInner(html) {
    const match = /^<div class="markdown-body"[^>]*>([\s\S]*)<\/div>$/.exec(html);
    return match ? match[1] : "";
  }

  function startsWithMarkdownImage(html) {
    return /^<p>(?:<span class="markdown-image-preview">)?<img\b[^>]*\bclass="[^"]*\bmarkdown-image\b/.test(html);
  }

  function collapseWhiteboardSnapshots(output, activity) {
    if (!activity.some((item) => item.includes("YAAM_whiteboard"))) return output;
    const collapsed = [];
    let run = [];
    const flush = () => {
      if (run.length) collapsed.push(run[run.length - 1]);
      run = [];
    };
    for (const item of output) {
      const inner = markdownBodyInner(item);
      if (inner && startsWithMarkdownImage(inner)) {
        run.push(item);
        continue;
      }
      flush();
      collapsed.push(item);
    }
    flush();
    return collapsed;
  }

  const toolLabels = new Set(["Tool", "Activity", "Web search", "View image", "File", "Files", "Plan", "Shell"]);
  function toolHeading(title) {
    if (typeof t !== "function" || !title) return title;
    const match = /^(Result|Error) · (.*)$/.exec(title);
    const name = match ? match[2] : title;
    const label = toolLabels.has(name) ? t(name) : name;
    if (!match) return label;
    return t(match[1] === "Result" ? "Result · {tool}" : "Error · {tool}").replace("{tool}", () => label);
  }

  function formatChunks(chunks, options = {}) {
    const markdown = (text, previews) => typeof renderMarkdown === "function" ? renderMarkdown(text, { previews }) : `<pre>${escapeHtml(text)}</pre>`;
    const groupActivity = options.groupActivity === true;
    const output = [];
    const activity = [];
    const occurrences = { md: 0, thinking: 0, tool: 0 };
    for (const kind of Object.keys(occurrences)) {
      const offset = options.indexOffsets?.[kind];
      if (Number.isSafeInteger(offset) && offset >= 0) occurrences[kind] = offset;
    }
    let activityIndex = -1;
    for (const chunk of Array.isArray(chunks) ? chunks : []) {
      // Virtual rows only need the activity boundary and whiteboard grouping.
      if (options.publicOnly && chunk.type !== "md") {
        if (activityIndex < 0) activityIndex = output.length;
        activity.push(chunk.title?.includes("YAAM_whiteboard") || chunk.text?.includes("YAAM_whiteboard") ? "YAAM_whiteboard" : "");
        continue;
      }
      // Reasoning can contain abandoned or invalid drafts. Keep their source
      // readable/copyable; visual previews belong to the delivered answer.
      const diagnostic = chunk.type === "tool" && typeof YAAMI18nMessage !== "undefined" && typeof labels !== "undefined"
        ? YAAMI18nMessage.toolDiagnostic(chunk, key => YAAMI18nMessage.translateMessage(key, labels)) : null;
      const inner = diagnostic === null ? markdown(chunk.text, chunk.type === "md")
        : `<pre><code>${escapeHtml(diagnostic)}</code></pre>`;
      if (chunk.type === "md") {
        const key = groupActivity ? ` data-chat-output-key="md:${occurrences.md++}"` : "";
        if (inner) output.push(`<div class="markdown-body"${key}>${inner}</div>`);
        continue;
      }
      // Independent occurrence counts keep disclosure identities stable as
      // Markdown answer chunks arrive between reasoning/tool sections.
      const key = groupActivity ? ` data-chat-disclosure-key="${chunk.type}:${occurrences[chunk.type]++}"` : "";
      let fold;
      if (chunk.type === "thinking") {
        const label = escapeHtml(typeof t === "function" ? t("Thinking") : "Thinking");
        fold = `<details class="execution-fold execution-thinking"${key}${groupActivity ? "" : " open"}><summary data-i18n="Thinking">${label}</summary><div class="execution-fold-body markdown-body">${inner}</div></details>`;
      } else {
        let body = inner;
        let title = toolHeading(chunk.title);
        if (chunk.note === "yaam-auth-retry") {
          // A YAAM authentication challenge is a protocol step, not a failure.
          // Its text is an English instruction for the model; describe it.
          const message = "YAAM asked the model to repeat this call with a one-time authentication code. This first attempt was not executed.";
          const label = escapeHtml(typeof t === "function" ? t(message) : message);
          body = `<p class="execution-tool-note" data-i18n="${message}">${label}</p>`;
          title = `${typeof t === "function" ? t("YAAM authentication") : "YAAM authentication"} · ${chunk.title.replace(/^Error · /, "")}`;
        } else if (!chunk.text.trim()) {
          const message = chunk.complete
            ? "The transcript contains no details for this tool call."
            : "Waiting for tool details…";
          const label = escapeHtml(typeof t === "function" ? t(message) : message);
          body = `<p class="execution-tool-empty" data-i18n="${message}">${label}</p>`;
        }
        fold = `<details class="execution-fold execution-tool"${key}><summary>${escapeHtml(title)}</summary><div class="execution-fold-body markdown-body">${body}</div></details>`;
      }
      if (groupActivity) {
        if (activityIndex < 0) activityIndex = output.length;
        activity.push(fold);
      } else {
        output.push(fold);
      }
    }
    if (activity.length) {
      const label = escapeHtml(typeof t === "function" ? t("Reasoning and tools") : "Reasoning and tools");
      output.splice(activityIndex, 0, `<details class="execution-fold chat-activity" data-chat-disclosure-key="activity"><summary data-i18n="Reasoning and tools">${label}</summary><div class="execution-fold-body chat-activity-body">${activity.join("")}</div></details>`);
    }
    const visible = groupActivity ? collapseWhiteboardSnapshots(output, activity) : output;
    return visible.join("");
  }

  function formatHtml(source, options = {}) {
    const chunks = Array.isArray(options.chunks) ? options.chunks : parseTranscript(source);
    return formatChunks(chunks, options);
  }

  window.YAAMLlmOutput = Object.freeze({ parseTranscript, answerText, formatHtml, formatChunks });
  window.formatExecutionHtml = formatHtml;
})();
