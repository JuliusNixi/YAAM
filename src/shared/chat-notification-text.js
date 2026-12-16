(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.YAAMChatNotificationText = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  // The texts of a chat's system notification. The renderer chooses what to
  // say (the last message of the answer, or a summary of a request waiting
  // for the person); the main process turns it into one line of plain text.

  // Markdown to readable plain text: code keeps its content without fences
  // or backticks, links keep their label, and emphasis, headings, quotes,
  // list markers, table rules and HTML tags disappear. Line breaks are kept.
  function markdownToPlain(source) {
    const lines = String(source ?? "").replace(/\r\n?/g, "\n").split("\n");
    const out = [];
    let fence = "";
    for (const line of lines) {
      const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (marker && (!fence || (line.trim().startsWith(fence) && !line.trim().slice(fence.length).trim()))) {
        fence = fence ? "" : marker[1];
        continue;
      }
      if (fence) {
        out.push(line);
        continue;
      }
      out.push(inline(block(line)));
    }
    return out.join("\n");
  }

  function block(line) {
    if (/^ {0,3}([-*_])( *\1){2,} *$/.test(line)) return "";
    if (/^ *\|?( *:?-+:? *\|)+ *(:?-+:? *)?\|? *$/.test(line)) return "";
    let text = line.replace(/^ {0,3}#{1,6}(?:\s+|$)/, "").replace(/\s+#+\s*$/, "");
    text = text.replace(/^ {0,3}(?:> ?)+/, "");
    text = text.replace(/^\s*(?:[-*+]|\d{1,9}[.)])\s+(?:\[[ xX]\]\s+)?/, "");
    if (/^\s*\|.*\|\s*$/.test(text)) text = text.trim().slice(1, -1).split("|").map(cell => cell.trim()).filter(Boolean).join(" · ");
    return text;
  }

  // Escaped characters, code spans and addresses are set aside first, so
  // that the emphasis rules never touch them.
  function inline(text) {
    const kept = [];
    const keep = value => `${kept.push(value) - 1}`;
    return text
      .replace(/\\([\\`*_{}[\]()#+\-.!|>~<])/g, (_match, character) => keep(character))
      .replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (_match, _ticks, code) => keep(code.trim()))
      .replace(/!\[([^\]]*)\]\((?:[^()]|\([^)]*\))*\)/g, "$1")
      .replace(/\[([^\]]+)\]\((?:[^()]|\([^)]*\))*\)/g, "$1")
      .replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1")
      .replace(/\[\^[^\]]+\]/g, "")
      .replace(/<((?:https?|mailto):[^>\s]+)>/g, (_match, address) => keep(address))
      .replace(/\b(?:https?:\/\/|www\.)[^\s<>]+/g, address => keep(address))
      .replace(/<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>/g, "")
      .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "$1")
      .replace(/(^|[^\w])__(?=\S)([\s\S]*?\S)__(?!\w)/g, "$1$2")
      .replace(/(^|[^*\w])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![*\w])/g, "$1$2")
      .replace(/(^|[^_\w])_(?=[^\s_])([^_\n]*?[^\s_])_(?![_\w])/g, "$1$2")
      .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "$1")
      .replace(/(\d+)/g, (_match, index) => kept[Number(index)]);
  }

  // The last message of an answer: the text after the last reasoning or tool
  // block of the transcript. An answer that ended with a tool keeps the text
  // written before it. `chunks` are the transcript chunks (md, thinking, tool).
  function lastAnswerMessage(chunks) {
    const list = Array.isArray(chunks) ? chunks : [];
    const isText = chunk => chunk && chunk.type === "md";
    let end = list.length;
    while (end > 0) {
      let start = end;
      while (start > 0 && isText(list[start - 1])) start -= 1;
      const text = list.slice(start, end).map(chunk => String(chunk.text ?? "")).join("").trim();
      if (text) return text;
      end = start;
      while (end > 0 && !isText(list[end - 1])) end -= 1;
    }
    return "";
  }

  // Requests are shown as plain text in the chat too: never read as Markdown.
  const oneLine = value => String(value ?? "").replace(/\s+/g, " ").trim();
  const SALIENT = ["command", "cmd", "script", "file_path", "filePath", "notebook_path", "path", "paths", "url", "query", "pattern", "prompt", "description", "reason"];

  // The operation of a permission request, from its detail text: each line
  // stays (through `translate`, which knows the fixed texts of YAAM's own
  // requests), a JSON dump of the tool input gives its telling fields (the
  // command, the file, the address…), repeated fragments appear once.
  function detailSummary(detail, translate) {
    const t = typeof translate === "function" ? translate : key => key;
    const parts = [];
    const add = text => { if (text && !parts.includes(text)) parts.push(text); };
    const addValue = value => {
      if (Array.isArray(value)) add(value.filter(item => typeof item !== "object" || item === null).map(oneLine).filter(Boolean).join(", "));
      else if (typeof value !== "object" || value === null) add(oneLine(value));
    };
    for (const paragraph of String(detail ?? "").split(/\n\s*\n/)) {
      const trimmed = paragraph.trim();
      if (!trimmed) continue;
      let data;
      if (/^[[{]/.test(trimmed)) {
        try { data = JSON.parse(trimmed); } catch { data = undefined; }
      }
      if (data && typeof data === "object" && !Array.isArray(data)) {
        const keys = SALIENT.filter(key => Object.hasOwn(data, key));
        for (const key of keys.length ? keys : Object.keys(data).slice(0, 3)) addValue(data[key]);
      } else if (Array.isArray(data)) {
        addValue(data.slice(0, 3));
      } else {
        for (const line of trimmed.split("\n")) {
          const key = line.trim().replace(/\.$/, "");
          const translated = key ? t(key) : "";
          add(translated && translated !== key ? translated : oneLine(line));
        }
      }
    }
    return parts.join(" · ");
  }

  // One line that says what a pending request asks: an approval (with the
  // tool and its operation), a file access (with the paths) or questions.
  // `translate` is the UI's t(key, vars).
  function interactionSummary(interaction, translate) {
    const t = typeof translate === "function" ? translate : key => key;
    if (!interaction || typeof interaction !== "object") return "";
    const labelled = (label, text) => (text ? `${label}: ${text}` : label);
    if (interaction.kind === "question") {
      const questions = Array.isArray(interaction.questions) ? interaction.questions.filter(item => item && (item.question || item.header)) : [];
      const first = questions[0];
      const text = first ? oneLine(first.question || first.header) : oneLine(interaction.detail) || (interaction.title ? oneLine(t(interaction.title)) : "");
      const more = questions.length > 1 ? ` (+${questions.length - 1})` : "";
      return labelled(t("Your input is needed"), text ? text + more : "");
    }
    if (interaction.kind !== "permission") return "";
    if (interaction.tool === "request_file_access") {
      const access = interaction.access;
      if (!Array.isArray(access?.paths)) return labelled(t("File access request"), detailSummary(interaction.detail, t));
      const levels = { read: "Read", create: "Read and create files", write: "Read, create and change in place",
        delete: "Read, create, change in place, rename, move and delete" };
      const subject = [...access.paths.map(oneLine), t(levels[access.access] || access.access || ""), oneLine(access.reason)];
      return labelled(t("File access request"), subject.filter(Boolean).join(" · "));
    }
    const title = interaction.title ? oneLine(t(interaction.title)) : "";
    const tool = interaction.tool && interaction.tool !== interaction.title ? oneLine(["Shell", "Files", "Permissions"].includes(interaction.tool) ? t(interaction.tool) : interaction.tool) : "";
    const subject = [...new Set([title, tool].filter(Boolean))].join(" · ");
    return labelled(t("Approval required"), [subject, detailSummary(interaction.detail, t)].filter(Boolean).join(" — "));
  }

  // The generic heading is useful in a bubble, but a notification must start
  // with the provider's actual diagnostic. Keep paths and error syntax intact.
  function errorSummary(error, translate) {
    const t = typeof translate === "function" ? translate : key => key;
    const generic = new Set(["Execution failed.", t("Execution failed.")].map(text => String(text).trim().replace(/[.!:]$/, "")));
    const detail = typeof error?.detail === "string" ? error.detail.trim() : "";
    const lines = detail.split(/\r?\n/);
    while (lines.length && (!lines[0].trim() || generic.has(lines[0].trim().replace(/[.!:]$/, "")))) lines.shift();
    return lines.map(line => t(line)).join("\n").trim() || t(error?.key || "Execution failed.", error?.vars || {});
  }

  return { markdownToPlain, lastAnswerMessage, interactionSummary, detailSummary, errorSummary };
});
