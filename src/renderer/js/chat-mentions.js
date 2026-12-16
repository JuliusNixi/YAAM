(function () {
  const matching = window.YAAMChatMentionMatching;
  let editorSequence = 0;

  function quoteRanges(text) {
    const ranges = [];
    let quote = null;
    let fence = null;
    let start = 0;
    while (start < text.length) {
      const newline = text.indexOf("\n", start);
      const end = newline < 0 ? text.length : newline;
      const line = text.slice(start, end);
      const marker = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(line);
      const quoted = !fence && /^ {0,3}>/.test(line);
      if (quoted) {
        if (!quote) ranges.push(quote = { start, end });
        else quote.end = end;
      } else {
        quote = null;
      }
      // Leave literal examples in unquoted fenced code untouched. A quoted
      // fence ("> ```") is still part of its surrounding quotation.
      if (fence) {
        if (marker && marker[1][0] === fence.char && marker[1].length >= fence.length && /^[\t \r]*$/.test(marker[2])) fence = null;
      } else if (marker && (marker[1][0] !== "`" || !marker[2].includes("`"))) {
        fence = { char: marker[1][0], length: marker[1].length };
      }
      start = end + 1;
    }
    return ranges;
  }

  function chatColor(node, item) {
    if (item.kind === "chat" && /^#[0-9a-f]{6}$/i.test(item.color || "")) {
      node.style.setProperty("--chat-mention-color", item.color);
    }
  }

  function mentionMark(text, item, start = 0, end, sourceToken = text) {
    const tag = document.createElement("mark");
    tag.className = "chat-mention";
    tag.textContent = text;
    if (item.kind === "chat") {
      tag.classList.add("chat-mention--chat");
      tag.dataset.chatId = item.chatId;
      tag.dataset.chatMentionSource = text;
      if (start) tag.dataset.chatMentionStart = String(start);
      if (end !== undefined) tag.dataset.chatMentionEnd = String(end);
      if (start || end !== undefined) tag.dataset.chatMentionToken = sourceToken;
      tag.title = `${item.title || item.name} (${item.token})`;
      chatColor(tag, item);
    } else tag.title = item.path;
    return tag;
  }

  function refreshMark(mark, item) {
    chatColor(mark, item);
    mark.title = `${item.title || item.name} (${item.token})`;
    const deleted = item.deleted === true || mark.dataset.chatMentionDeleted === "true";
    if (deleted) mark.dataset.chatMentionDeleted = "true";
    mark.classList.toggle("chat-mention--deleted", deleted);
    const navigable = !deleted && item.available === true && !mark.closest("a, button, code, pre, [data-output-link]");
    mark.style.cursor = navigable ? "pointer" : "";
    if (navigable) {
      mark.setAttribute("role", "link"); mark.tabIndex = 0;
      const hint = typeof t === "function" ? t("Cmd/Ctrl + click to open") : "Cmd/Ctrl + click to open";
      mark.title += ` — ${hint}`;
    } else {
      mark.removeAttribute("role"); mark.removeAttribute("tabindex");
    }
    // Code stays literal for copying/execution. Textarea mirrors are rendered
    // separately, so localization cannot change caret offsets or undo history.
    if (mark.closest("pre, code")) return;
    const label = item.token.slice(Number(mark.dataset.chatMentionStart || 0),
      mark.dataset.chatMentionEnd === undefined ? undefined : Number(mark.dataset.chatMentionEnd));
    const source = mark.dataset.chatMentionToken;
    if (source) {
      // A shorter translation can empty a formatting fragment. Assign its
      // source to the visible fragments, so selecting the whole visible tag
      // still quotes the whole original identifier.
      const offset = value => {
        const position = Math.min(Number(value), item.token.length);
        return position <= 1 ? position : 1 + Math.round((position - 1) * (source.length - 1) / (item.token.length - 1));
      };
      mark.dataset.chatMentionSource = source.slice(offset(mark.dataset.chatMentionStart || 0),
        offset(mark.dataset.chatMentionEnd ?? item.token.length));
    }
    if (mark.textContent !== label) mark.textContent = label;
  }

  // Quote descriptors address the original message, even when a selected tag
  // is displayed in another language. Restore only a detached range copy.
  function sourceRange(range) {
    const ancestor = range.commonAncestorContainer;
    const root = ancestor.nodeType === Node.ELEMENT_NODE ? ancestor : ancestor.parentElement;
    const selector = ".chat-mention--chat[data-chat-mention-source]";
    const marks = [...(root.matches(selector) ? [root] : []), ...root.querySelectorAll(selector)];
    if (!marks.some(mark => mark.textContent !== mark.dataset.chatMentionSource && range.intersectsNode(mark))) return null;
    const clone = root.cloneNode(true);
    function point(node, offset) {
      const path = [];
      while (node !== root) { path.push([...node.parentNode.childNodes].indexOf(node)); node = node.parentNode; }
      let copy = clone;
      for (const index of path.reverse()) copy = copy.childNodes[index];
      return { node: copy, offset };
    }
    const start = point(range.startContainer, range.startOffset), end = point(range.endContainer, range.endOffset);
    for (const mark of [...(clone.matches(selector) ? [clone] : []), ...clone.querySelectorAll(selector)]) {
      const source = mark.dataset.chatMentionSource, visible = mark.textContent;
      if (source === visible) continue;
      for (const boundary of [start, end]) {
        if (boundary.node !== mark.firstChild) continue;
        const prefix = source.startsWith("@") && visible.startsWith("@") ? 1 : 0;
        boundary.offset = boundary.offset <= prefix ? boundary.offset
          : prefix + Math.round((boundary.offset - prefix) * (source.length - prefix) / (visible.length - prefix));
      }
      // Keep the text node so the cloned range boundaries remain valid.
      if (mark.firstChild) mark.firstChild.textContent = source;
      else mark.textContent = source;
    }
    const restored = document.createRange();
    restored.setStart(start.node, start.offset); restored.setEnd(end.node, end.offset);
    return restored;
  }

  // Keep the textarea as the editor (selection, paste, IME, undo and plain-text
  // prompts). Inert spans paint known tags; the mirror can also paint text when
  // chat tags need their history color, without creating a rich-text editor.
  function render(container, text, items, { quoteBlocks = false } = {}) {
    const ranges = matching.matches(text, matching.targets(items));
    const parts = [];
    let mentionIndex = 0;
    function appendText(target, start, end) {
      let cursor = start;
      // Attachment tags cannot contain newlines, so they never cross a quote's
      // line boundaries and can keep their original ranges and metadata.
      while (mentionIndex < ranges.length && ranges[mentionIndex].start < end) {
        const range = ranges[mentionIndex++];
        target.push(document.createTextNode(text.slice(cursor, range.start)));
        target.push(mentionMark(text.slice(range.start, range.end), range.item));
        cursor = range.end;
      }
      target.push(document.createTextNode(text.slice(cursor, end)));
    }
    let end = 0;
    for (const range of quoteRanges(text)) {
      appendText(parts, end, range.start);
      const quote = document.createElement(quoteBlocks ? "blockquote" : "span");
      quote.className = quoteBlocks ? "chat-message-quote" : "chat-quote";
      const content = [];
      if (quoteBlocks) {
        const body = document.createElement("span");
        body.className = "chat-message-quote-text";
        content.push(document.createTextNode('"'));
        let start = range.start;
        for (const line of text.slice(range.start, range.end).split("\n")) {
          if (start > range.start) content.push(document.createTextNode("\n"));
          const marker = /^ {0,3}> ?/.exec(line);
          appendText(content, start + (marker?.[0].length || 0), start + line.length);
          start += line.length + 1;
        }
        content.push(document.createTextNode('"'));
        body.append(...content);
        quote.append(body);
      } else {
        appendText(content, range.start, range.end);
        quote.append(...content);
      }
      parts.push(quote);
      end = range.end;
    }
    appendText(parts, end, text.length);
    container.replaceChildren(...parts);
    return ranges;
  }

  // Decorate message text, including quoted/code/link labels, without changing
  // source text, links, copy actions, math, controls or embedded previews.
  function highlight(container, items) {
    const targets = matching.targets(items);
    if (!targets.length) return [];
    const used = new Map();
    const byId = new Map(targets.filter(item => item.kind === "chat").map(item => [item.chatId, item]));
    for (const mark of container.querySelectorAll(".chat-mention--chat")) {
      const item = byId.get(mark.dataset.chatId);
      if (!item) continue;
      refreshMark(mark, item);
      used.set(item.chatId, item);
    }
    // Match continuous visible text across inline formatting (@**name**, code
    // syntax spans), retaining boundaries so emails/paths cannot become tags
    // just because Markdown split them into separate DOM text nodes.
    const excluded = "mark.chat-mention, button, textarea, script, style, svg, math, .katex, .markdown-artifact, .markdown-artifact-stage, .chat-attachment-preview, .document-preview";
    const blocks = /^(ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|BR|DD|DETAILS|DIV|DL|DT|FIGCAPTION|FIGURE|H[1-6]|HR|LI|OL|P|PRE|SECTION|SUMMARY|TABLE|TD|TH|TR|UL)$/;
    const runs = []; let nodes = [];
    const flush = () => { if (nodes.length) runs.push(nodes); nodes = []; };
    function visit(node) {
      if (node.nodeType === Node.TEXT_NODE) { nodes.push(node); return; }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      if (node.matches(excluded)) { flush(); return; }
      const block = blocks.test(node.tagName);
      if (block) flush();
      for (const child of node.childNodes) visit(child);
      if (block) flush();
    }
    visit(container); flush();
    for (const run of runs) {
      const text = run.map(node => node.textContent).join("");
      if (!text.includes("@")) continue;
      const ranges = matching.matches(text, targets);
      if (!ranges.length) continue;
      let offset = 0, index = 0;
      for (const node of run) {
        const end = offset + node.textContent.length, parts = [];
        let cursor = offset;
        while (index < ranges.length && ranges[index].start < end) {
          const range = ranges[index], start = Math.max(offset, range.start), stop = Math.min(end, range.end);
          if (range.item.kind === "chat") used.set(range.item.chatId, range.item);
          const mark = mentionMark(text.slice(start, stop), range.item, start - range.start,
            stop < range.end ? stop - range.start : undefined, range.token);
          parts.push(document.createTextNode(text.slice(cursor, start)), mark);
          cursor = stop;
          if (range.end > end) break;
          index++;
        }
        if (parts.length) {
          parts.push(document.createTextNode(text.slice(cursor, end)));
          node.replaceWith(...parts);
          for (const part of parts) if (part.nodeType === Node.ELEMENT_NODE && part.dataset.chatId) refreshMark(part, byId.get(part.dataset.chatId));
        }
        offset = end;
      }
    }
    return [...used.values()];
  }

  function create({ input, highlights, menu, getItems, translate }) {
    const mirror = highlights.querySelector(".chat-input-mirror");
    const list = menu.querySelector("[role=listbox]");
    const heading = menu.querySelector(".chat-mention-heading");
    // This menu changes between attachments and mixed chat/file suggestions.
    // Static localization attributes must not overwrite the live heading.
    heading.removeAttribute("data-i18n");
    list.removeAttribute("data-i18n-aria");
    const optionPrefix = `${input.id || "chat-input"}-mention-${++editorSequence}`;
    const lifetime = new AbortController();
    const listen = (target, type, listener, capture = false) => target.addEventListener(type, listener, { capture, signal: lifetime.signal });
    let destroyed = false;
    let query = null;
    let selected = 0;
    let composing = false;
    let paintFrame = 0;
    // The textarea's client width (without its scrollbar), kept by the
    // ResizeObserver below. Reading it while painting, right after changing
    // the mirror, forced a layout of the whole chat pane on every key.
    let inputWidth = 0;
    let dismissed = "";
    // A viewport popup stays clear of the scrollable knowledge-base chips.
    document.body.append(menu);

    function close() {
      menu.classList.add("hidden");
      input.removeAttribute("aria-activedescendant");
      query = null;
    }

    function position() {
      if (destroyed || menu.classList.contains("hidden")) return;
      const rect = input.getBoundingClientRect();
      const width = Math.min(420, rect.width, innerWidth - 16);
      menu.style.width = `${width}px`;
      menu.style.left = `${Math.max(8, Math.min(rect.left, innerWidth - width - 8))}px`;
      menu.style.maxHeight = `${Math.max(48, Math.min(260, rect.top - 16))}px`;
      menu.style.top = `${Math.max(8, rect.top - menu.offsetHeight - 8)}px`;
    }

    let scrollSynced = false;
    function scroll() {
      const transform = `translate(${-input.scrollLeft}px, ${-input.scrollTop}px)`;
      if (mirror.style.transform !== transform) mirror.style.transform = transform;
      scrollSynced = true;
    }

    function paint(items) {
      if (destroyed) return;
      // Ordinary typing needs no history/attachment scan. Keep the exact
      // native text mirror, including quotes, and resolve targets only for @.
      const ranges = render(mirror, input.value, items || (input.value.includes("@") ? getItems() : []));
      const colored = !composing && ranges.some(range => range.item.kind === "chat");
      input.classList.toggle("has-colored-mentions", colored);
      highlights.classList.toggle("has-colored-mentions", colored);
      // A final empty line must occupy the same height as the native textarea.
      mirror.append(document.createTextNode("\n"));
      const width = inputWidth || input.clientWidth;
      if (mirror.style.width !== `${width}px`) mirror.style.width = `${width}px`;
      // The mirror's offset follows the textarea's own scroll events (and the
      // resize observer): reading scrollTop here, after changing the mirror,
      // forced a layout of the pane on every paint.
      if (!scrollSynced) scroll();
    }

    function insertTokens(tokens, start, end, completingQuery = false) {
      const prefix = start && !/\s/.test(input.value[start - 1]) && !completingQuery ? " " : "";
      const suffix = /^[\s,.;:!?)}\]>]/.test(input.value.slice(end)) ? "" : " ";
      const replacement = prefix + tokens + suffix;
      // Use the native undo stack when editing the focused textarea. A paste
      // can also finish in a parked or read-only composer during a state flush.
      if (document.activeElement === input && !input.readOnly && !input.disabled) {
        input.setSelectionRange(start, end);
        if (document.execCommand("insertText", false, replacement)) return input.selectionEnd;
      }
      input.setRangeText(replacement, start, end, "end");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return start + replacement.length;
    }

    function choose(item, grantRead = false) {
      if (destroyed) return;
      const targets = matching.targets(getItems());
      const target = targets.find(candidate => candidate.path === item.path);
      if (!target) return close();
      const candidate = query || matching.activeQuery(input.value, input.selectionStart, targets);
      const active = candidate?.items.length ? candidate : null;
      const start = active?.start ?? input.selectionStart;
      const end = active?.end ?? input.selectionEnd;
      input.focus();
      insertTokens(matching.completionToken(target, active?.query) + (grantRead && target.kind === "chat" ? ":read" : ""), start, end, Boolean(active));
      close();
    }

    let insertingPaste = false;
    function capturePaste() {
      let start = input.selectionStart;
      let previous = input.value;
      let selection = previous.slice(start, input.selectionEnd);
      // Track edits only while a paste is pending. Typed text at the anchor
      // follows the image, while two pastes at the same caret keep their order.
      function trackEdit() {
        const next = input.value;
        if (next === previous) return;
        let oldEnd = previous.length, newEnd = next.length;
        const caret = input.selectionEnd;
        while (newEnd > caret && oldEnd && previous[oldEnd - 1] === next[newEnd - 1]) { oldEnd--; newEnd--; }
        let from = 0;
        while (from < oldEnd && from < newEnd && previous[from] === next[from]) from++;
        if (oldEnd <= start && (from < start || insertingPaste)) start += newEnd - oldEnd;
        else if (from < start || (insertingPaste && from === start)) start = insertingPaste ? newEnd : from;
        if (!next.startsWith(selection, start)) selection = "";
        previous = next;
      }
      input.addEventListener("input", trackEdit);
      return files => {
        input.removeEventListener("input", trackEdit);
        if (destroyed || !files.length) return;
        trackEdit();
        const targets = new Map(matching.targets(getItems()).map(item => [item.path, item.token]));
        const tokens = files.map(file => targets.get(file.path)).filter(Boolean);
        if (!tokens.length) return;
        const end = start + selection.length;
        const left = input.selectionStart, right = input.selectionEnd, direction = input.selectionDirection;
        insertingPaste = true;
        try {
          const after = insertTokens(tokens.join(" "), start, end);
          if (left !== start || right !== end) {
            const shift = offset => offset < start ? offset : offset <= end ? after : offset + after - end;
            input.setSelectionRange(shift(left), shift(right), direction);
          }
        } finally { insertingPaste = false; }
        close();
      };
    }

    function select(index) {
      selected = index;
      [...list.querySelectorAll("[role=option]")].forEach((option, i) => {
        option.setAttribute("aria-selected", String(i === selected));
        if (i === selected) {
          input.setAttribute("aria-activedescendant", option.id);
          option.scrollIntoView({ block: "nearest" });
        }
      });
    }

    function update({ deferPaint = false } = {}) {
      if (destroyed) return;
      const items = input.value.includes("@") ? getItems() : [];
      if (deferPaint) {
        if (!paintFrame) paintFrame = requestAnimationFrame(() => { paintFrame = 0; paint(); });
      } else paint(items);
      const stamp = `${input.selectionStart}:${input.value}`;
      if (document.activeElement !== input || composing || dismissed === stamp || input.selectionStart !== input.selectionEnd) return close();
      if (!input.value.includes("@")) return close();
      const targets = matching.targets(items);
      const next = matching.activeQuery(input.value, input.selectionStart, targets);
      if (!next || !targets.length) return close();
      const same = query?.start === next.start && query?.query === next.query;
      query = next;
      const hasChats = targets.some(item => item.kind === "chat");
      const caption = translate(hasChats ? "Chats and attachments" : "Attachments");
      heading.textContent = caption;
      list.setAttribute("aria-label", caption);
      list.replaceChildren();
      query.items.forEach((item, index) => {
        const option = document.createElement("button");
        option.type = "button";
        option.className = "chat-mention-option";
        option.id = `${optionPrefix}-option-${index}`;
        option.setAttribute("role", "option");
        option.tabIndex = -1;
        const isChat = item.kind === "chat";
        const token = matching.completionToken(item, query.query);
        option.title = isChat ? `${item.title || item.name}\n${token}` : item.path;
        if (isChat) { option.classList.add("chat-mention-option--chat"); option.dataset.chatId = item.chatId; chatColor(option, item); }
        const icon = document.createElement("span");
        icon.className = "chat-mention-at";
        icon.setAttribute("aria-hidden", "true");
        if (isChat) {
          icon.classList.add("chat-mention-at--chat");
          const symbol = document.createElement("span");
          symbol.className = "chat-mention-chat-icon";
          icon.append(symbol);
        } else icon.textContent = "@";
        const text = document.createElement("span");
        text.className = "chat-mention-option-text";
        const name = document.createElement("span");
        name.className = "chat-mention-name";
        name.textContent = isChat ? item.title || item.name : item.name;
        const path = document.createElement("span");
        path.className = "chat-mention-path";
        path.textContent = isChat ? `${token} · ${translate("Shift+Enter to grant transcript access")}` : item.path;
        text.append(name, path);
        option.append(icon, text);
        option.addEventListener("pointerdown", event => event.preventDefault());
        option.addEventListener("click", event => choose(item, event.shiftKey));
        option.addEventListener("pointermove", () => select(index));
        list.append(option);
      });
      if (!query.items.length) {
        const empty = document.createElement("div");
        empty.className = "chat-mention-empty";
        empty.textContent = translate(hasChats ? "No matching chats or attachments" : "No matching attachments");
        list.append(empty);
        input.removeAttribute("aria-activedescendant");
      }
      menu.classList.remove("hidden");
      position();
      if (query.items.length) select(same ? Math.min(selected, query.items.length - 1) : 0);
    }

    listen(input, "keydown", event => {
      if (event.isComposing || composing || !query || menu.classList.contains("hidden")) return;
      if (event.key === "Escape") {
        event.preventDefault();
        dismissed = `${input.selectionStart}:${input.value}`;
        close();
      } else if (["ArrowDown", "ArrowUp"].includes(event.key) && query.items.length) {
        event.preventDefault();
        select((selected + (event.key === "ArrowDown" ? 1 : -1) + query.items.length) % query.items.length);
      } else if ((event.key === "Enter" || event.key === "Tab") && (!event.shiftKey || (event.key === "Enter" && query.items[selected]?.kind === "chat")) && !event.ctrlKey && !event.metaKey && !event.altKey && query.items.length) {
        event.preventDefault();
        choose(query.items[selected], event.shiftKey);
      }
    }, true);
    listen(input, "input", () => { dismissed = ""; update({ deferPaint: true }); });
    listen(input, "click", update);
    listen(input, "keyup", event => {
      if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) update();
    });
    listen(input, "focus", update);
    listen(input, "blur", close);
    listen(input, "scroll", scroll);
    listen(input, "compositionstart", () => { composing = true; paint(); close(); });
    listen(input, "compositionend", () => { composing = false; update(); });
    listen(document, "pointerdown", event => {
      if (event.target !== input && !menu.contains(event.target)) close();
    });
    listen(document, "scroll", event => { if (!menu.contains(event.target)) position(); }, true);
    listen(window, "resize", position);
    const observer = new ResizeObserver(() => {
      // Observer callbacks run right after layout: this read is free. A
      // hidden pane (width 0) keeps the last width for its return.
      const width = input.clientWidth;
      if (width) inputWidth = width;
      // Read (offsets) before writing (the mirror): no forced layout.
      scroll(); paint(); position();
    });
    observer.observe(input);
    function destroy() {
      if (destroyed) return;
      destroyed = true;
      if (paintFrame) cancelAnimationFrame(paintFrame);
      paintFrame = 0;
      close();
      lifetime.abort();
      observer.disconnect();
      input.classList.remove("has-colored-mentions");
      highlights.classList.remove("has-colored-mentions");
      menu.replaceChildren();
      menu.remove();
    }
    return { update, close, choose, capturePaste, paint, destroy };
  }

  window.YAAMChatMentions = { create, render, highlight, sourceRange };
})();
