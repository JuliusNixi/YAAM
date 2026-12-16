// Only inspect the start of the displayed message. In particular, a long tool
// transcript inside a closed activity disclosure does not make an answer long.
(function () {
  const LIMIT = 1200;
  const EXCERPT = 600;
  const skip = "details, button, script, style, svg, math, [hidden], [aria-hidden=true], .sr-only, .markdown-code-toolbar, .markdown-artifact-preview";
  const block = /^(DIV|P|H[1-6]|LI|BLOCKQUOTE|PRE|TR|TD|TH)$/;

  function excerpt(nodes) {
    // Two UTF-16 units per code point suffice even for all-emoji messages.
    const budget = 2 * (LIMIT + 1);
    let prefix = "";
    let separator = "";
    function visit(node) {
      if (node.nodeType === Node.TEXT_NODE) {
        if (node.length) {
          prefix += separator + node.data.slice(0, budget - prefix.length);
          separator = "";
        }
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE || node.matches(skip)) return;
      if (node.tagName === "BR") { prefix += "\n"; return; }
      const separate = block.test(node.tagName);
      if (separate && prefix) separator = "\n";
      for (let child = node.firstChild; child && prefix.length < budget; child = child.nextSibling) visit(child);
      if (separate && prefix) separator = "\n";
    }
    for (const node of nodes) {
      visit(node);
      if (prefix.length >= budget) break;
    }
    if (prefix.length <= LIMIT) return "";
    const characters = Array.from(prefix);
    return characters.length > LIMIT ? characters.slice(0, EXCERPT).join("").trimEnd() + "…" : "";
  }

  function create(translate, onToggle) {
    const expanded = new Set();
    function wrap(nodes, key, source) {
      if (typeof source === "string" && source.length <= LIMIT) return;
      const preview = excerpt(nodes);
      if (!preview) return;
      const content = Array.from(nodes);
      const details = document.createElement("details");
      details.className = "chat-message-fold";
      details.open = expanded.has(key);
      const summary = document.createElement("summary");
      const snippet = document.createElement("div");
      snippet.className = "chat-message-excerpt";
      snippet.textContent = preview;
      const more = document.createElement("span");
      more.className = "chat-message-more";
      more.dataset.i18n = "Show more";
      more.textContent = translate("Show more");
      const less = document.createElement("span");
      less.className = "chat-message-less";
      less.dataset.i18n = "Show less";
      less.textContent = translate("Show less");
      summary.append(more, less);
      // Only a deliberate toggle is remembered. Search may temporarily open
      // this same disclosure to reveal a match in the full formatted content.
      summary.addEventListener("click", event => {
        event.preventDefault();
        details.open = !details.open;
        if (details.open) expanded.add(key);
        else expanded.delete(key);
        onToggle();
      });
      content[0].before(snippet, details);
      details.append(summary);
      for (const node of content) details.append(node);
    }
    return { wrap, reset: () => expanded.clear(), isExpanded: key => expanded.has(key) };
  }
  window.YAAMChatMessageFold = { create };
})();
