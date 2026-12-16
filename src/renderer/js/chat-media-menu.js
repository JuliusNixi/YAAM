(function () {
  const threadSelector = ".chat-thread, #chat-thread";
  const chatFor = (element) => typeof window.YAAMChat?.forElement === "function"
    ? window.YAAMChat.forElement(element) : window.YAAMChat;
  const menu = document.createElement("div");
  menu.id = "chat-media-menu";
  menu.className = "workflow-menu hidden";
  menu.setAttribute("role", "menu");
  const action = document.createElement("button");
  action.type = "button";
  action.setAttribute("role", "menuitem");
  const icon = document.createElement("span");
  icon.setAttribute("aria-hidden", "true");
  const label = document.createElement("span");
  action.append(icon, label);
  menu.append(action);
  const copyImageAction = document.createElement("button");
  copyImageAction.type = "button";
  copyImageAction.setAttribute("role", "menuitem");
  const copyImageIcon = document.createElement("span");
  copyImageIcon.className = "menu-icon-copy";
  copyImageIcon.setAttribute("aria-hidden", "true");
  const copyImageLabel = document.createElement("span");
  copyImageAction.append(copyImageIcon, copyImageLabel);
  menu.append(copyImageAction);
  const showImageAction = document.createElement("button");
  showImageAction.type = "button";
  showImageAction.dataset.chatMediaAction = "show";
  showImageAction.setAttribute("role", "menuitem");
  const showImageIcon = document.createElement("span");
  showImageIcon.className = "menu-icon-folder";
  showImageIcon.setAttribute("aria-hidden", "true");
  const showImageLabel = document.createElement("span");
  showImageAction.append(showImageIcon, showImageLabel);
  menu.append(showImageAction);
  const copyTextAction = document.createElement("button");
  copyTextAction.type = "button";
  copyTextAction.dataset.chatMediaAction = "copy";
  copyTextAction.setAttribute("role", "menuitem");
  const copyTextIcon = document.createElement("span");
  copyTextIcon.className = "menu-icon-copy";
  copyTextIcon.setAttribute("aria-hidden", "true");
  const copyTextLabel = document.createElement("span");
  copyTextAction.append(copyTextIcon, copyTextLabel);
  const quoteAction = document.createElement("button");
  quoteAction.type = "button";
  quoteAction.dataset.chatMediaAction = "quote";
  quoteAction.setAttribute("role", "menuitem");
  const quoteIcon = document.createElement("span");
  quoteIcon.textContent = "❝";
  quoteIcon.style.cssText = "width:1rem;flex-shrink:0;text-align:center;line-height:1";
  quoteIcon.setAttribute("aria-hidden", "true");
  const quoteLabel = document.createElement("span");
  quoteAction.append(quoteIcon, quoteLabel);
  const modifyAction = document.createElement("button");
  modifyAction.type = "button";
  modifyAction.dataset.chatMediaAction = "modify";
  modifyAction.setAttribute("role", "menuitem");
  const modifyIcon = document.createElement("span");
  modifyIcon.className = "menu-icon-edit";
  modifyIcon.setAttribute("aria-hidden", "true");
  const modifyLabel = document.createElement("span");
  modifyAction.append(modifyIcon, modifyLabel);
  const deleteAction = document.createElement("button");
  deleteAction.type = "button";
  deleteAction.dataset.chatMediaAction = "delete";
  deleteAction.setAttribute("role", "menuitem");
  const deleteIcon = document.createElement("span");
  deleteIcon.className = "menu-icon-trash";
  deleteIcon.setAttribute("aria-hidden", "true");
  const deleteLabel = document.createElement("span");
  deleteAction.append(deleteIcon, deleteLabel);
  document.body.append(menu);
  let selected = null;

  const excludedText = "button, input, textarea, select, [contenteditable], [role='button'], [role='status'], [hidden], [aria-hidden='true'], .sr-only, .markdown-code-toolbar, .markdown-output-file, .markdown-followup-wrap, .markdown-artifact-preview, .chat-attachments, .execution-fold > summary, .chat-message-fold > summary, .chat-message-excerpt:has(+ .chat-message-fold[open]), .katex-mathml";
  const elementOf = (node) => node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement;

  function readableSelection(range, selection) {
    const sourceRange = window.YAAMChatMentions?.sourceRange(range);
    if (sourceRange) range = sourceRange;
    const fragment = range.cloneContents();
    // Let the browser preserve normal line breaks and selection whitespace.
    // Only reconstruct text when controls embedded between the selected blocks
    // have to be omitted (for example the toolbar above a selected code block).
    if (!sourceRange && !fragment.querySelector(excludedText)) return selection.toString().replace(/\r\n?/g, "\n");
    const preserve = Boolean(elementOf(range.commonAncestorContainer)?.closest("pre, .chat-bubble-text"));
    let text = "";
    let separator = "";
    function separate(value) {
      if (value.includes("\n")) separator = "\n".repeat(Math.max(value.length, separator.includes("\n") ? separator.length : 0));
      else if (!separator) separator = value;
    }
    function append(value) {
      if (!value) return;
      if (text && separator) {
        if (separator.includes("\n")) {
          const existing = (text.match(/\n*$/)?.[0].length || 0) + (value.match(/^\n*/)?.[0].length || 0);
          text += "\n".repeat(Math.max(0, separator.length - existing));
        } else text += separator;
      }
      separator = "";
      text += value;
    }
    function visit(node, keepWhitespace) {
      if (node.nodeType === Node.TEXT_NODE) {
        append(keepWhitespace ? node.data : node.data.replace(/[\t\r\n\f ]+/g, " "));
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return;
      if (node.nodeType === Node.ELEMENT_NODE) {
        if (node.matches(excludedText)) return;
        if (node.matches(".markdown-math[data-latex]")) { append(node.dataset.latex || ""); return; }
        if (node.tagName === "BR") { append("\n"); return; }
      }
      const tag = node.tagName || "";
      // A selection spanning collapsed tool/details blocks must not pull their
      // hidden contents into the quote merely because cloneContents includes it.
      if (tag === "DETAILS" && !node.hasAttribute("open")) {
        const summary = [...node.children].find(child => child.tagName === "SUMMARY");
        if (summary) visit(summary, keepWhitespace);
        return;
      }
      const boundary = /^(P|H[1-6]|BLOCKQUOTE|PRE)$/.test(tag) ? "\n\n"
        : /^(DIV|SECTION|ARTICLE|UL|OL|LI|TR|TABLE)$/.test(tag) ? "\n" : "";
      if (boundary) separate(boundary);
      for (const child of node.childNodes) visit(child, keepWhitespace || tag === "PRE" || node.classList?.contains("chat-bubble-text"));
      if (boundary) separate(boundary);
      if (tag === "TD" || tag === "TH") separate("\t");
    }
    visit(fragment, preserve);
    return text.replace(/\r\n?/g, "\n");
  }

  function textSelection(event, target, thread) {
    const selection = window.getSelection();
    if (target.closest("button, input, textarea, select, [contenteditable], [role='button']") || !selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
    const range = selection.getRangeAt(0);
    if (!thread.contains(range.startContainer) || !thread.contains(range.endContainer)) return null;
    const rects = [...range.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0);
    const keyboard = event.clientX === 0 && event.clientY === 0 && event.button === 0;
    let anchor = null;
    // A right-click elsewhere must not reuse a selection left in this message.
    // Use both the painted selection and its DOM point, including partial text
    // nodes: a whole paragraph's element box alone is not sufficient.
    if (keyboard) {
      if (!rects.length || !range.intersectsNode(target)) return null;
      anchor = { x: rects[0].left, y: rects[0].bottom };
    } else {
      if (!rects.some(rect => event.clientX >= rect.left && event.clientX <= rect.right
        && event.clientY >= rect.top && event.clientY <= rect.bottom)) return null;
      const caret = document.caretPositionFromPoint?.(event.clientX, event.clientY);
      const fallback = !caret && document.caretRangeFromPoint?.(event.clientX, event.clientY);
      const pointNode = caret?.offsetNode || fallback?.startContainer;
      const pointOffset = caret?.offset ?? fallback?.startOffset;
      if (pointNode && (!thread.contains(pointNode) || !range.isPointInRange(pointNode, pointOffset))) return null;
    }
    const text = selection.toString();
    return text.length ? { text, range, selection, anchor } : null;
  }

  function quoteSelection(target, thread, passage) {
    const bubble = target?.closest(".chat-bubble");
    const message = bubble?.closest(".chat-msg");
    if (!passage || !message || !thread.contains(message) || target.closest(excludedText)) return null;
    const { range, selection, anchor } = passage;
    if (!bubble.contains(range.startContainer) || !bubble.contains(range.endContainer)) return null;
    const nodes = [];
    const walker = document.createTreeWalker(bubble, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (range.intersectsNode(node) && !node.parentElement?.closest(excludedText)
          && !node.parentElement?.closest("details:not([open])")) nodes.push(node);
    }
    if (!nodes.length) return null;
    const text = readableSelection(range, selection);
    const quotedBlock = elementOf(range.startContainer)?.closest(".chat-message-quote");
    const quoteIndex = quotedBlock && quotedBlock.contains(range.endContainer)
      ? [...bubble.querySelectorAll(".chat-message-quote")].indexOf(quotedBlock) : -1;
    const sectionSelector = "[data-chat-output-key], .execution-thinking[data-chat-disclosure-key], .execution-tool[data-chat-disclosure-key]";
    const sections = [...new Set(nodes.map(node => node.parentElement?.closest(sectionSelector)).filter(Boolean))];
    const sourceKeys = sections.map(node => node.dataset.chatOutputKey || node.dataset.chatDisclosureKey);
    const before = range.cloneRange();
    // Occurrences belong to the selected output section. A repeated phrase in
    // reasoning, another answer section or a quoted user block is unrelated.
    const prompt = elementOf(range.startContainer)?.closest(".chat-message-prompt, .chat-bubble-text");
    before.selectNodeContents(quotedBlock || sections[0] || prompt || bubble);
    before.setEnd(range.startContainer, range.startOffset);
    const prefix = readableSelection(before, { toString: () => before.toString() });
    const occurrence = window.YAAMChatQuotes.precedingOccurrences(prefix, text);
    return text.trim() ? { text, message, bubble, anchor, options: { occurrence, ...(quoteIndex >= 0 ? { quoteIndex } : {}),
      ...(sourceKeys.length ? { sourceKeys } : {}) } } : null;
  }

  async function reportError(key, controller, detail) {
    if (controller?.showError) controller.showError(key, detail);
    else await window.YAAM?.showError?.("Chat", key);
  }

  function hide() {
    menu.classList.add("hidden");
    selected = null;
  }

  document.addEventListener("contextmenu", (event) => {
    const target = elementOf(event.target);
    const thread = target?.closest(threadSelector);
    if (!thread) return;
    const controller = chatFor(target);
    const thumbnail = target.closest(".chat-file-preview-open")?.closest('[data-preview-thumbnail="image"]');
    const image = target.closest("img.markdown-image") || thumbnail?.querySelector(".markdown-artifact-stage img.markdown-image");
    const math = target?.closest(".markdown-math[data-latex]");
    const candidate = target?.closest(".chat-msg, .chat-error") || target;
    const message = controller?.canDeleteMessage?.(candidate) ? candidate : null;
    // Capture the text before moving focus into the menu clears its selection.
    const passage = textSelection(event, target, thread);
    const quote = quoteSelection(target, thread, passage);
    if (!message && !passage && ((!image && !math) || !thread.contains(image || math))) { hide(); return; }
    event.preventDefault();
    event.stopPropagation();
    document.querySelectorAll(".workflow-menu").forEach((item) => item.classList.add("hidden"));
    const filePath = thumbnail?.dataset.previewPath || image?.getAttribute("data-YAAM-file") || "";
    const attachmentOptions = thumbnail && window.YAAMOutputPreview.optionsFor(thumbnail);
    selected = { controller, thread, text: passage?.text, quote, message, media: image ? { kind: "image", src: image.currentSrc || image.src, name: image.alt || "image", path: filePath, attachmentOptions }
      : math ? { kind: "latex", source: math.dataset.latex } : null };
    label.textContent = t(image ? "Save" : "Copy LaTeX");
    icon.className = image ? "menu-icon-write" : "menu-icon-copy";
    action.setAttribute("aria-label", t(image ? "Save image" : "Copy LaTeX"));
    menu.replaceChildren(...(passage ? [copyTextAction] : []), ...(image || math ? [action] : []), ...(image ? [copyImageAction] : []), ...(image && filePath ? [showImageAction] : []), ...(quote ? [quoteAction] : []), ...(message && controller.canModifyMessage?.(message) ? [modifyAction] : []), ...(message ? [deleteAction] : []));
    modifyLabel.textContent = t("Modify");
    modifyAction.setAttribute("aria-label", modifyLabel.textContent);
    copyTextLabel.textContent = t("Copy");
    copyTextAction.setAttribute("aria-label", t("Copy"));
    copyImageLabel.textContent = t("Copy image");
    copyImageAction.setAttribute("aria-label", t("Copy image"));
    showImageLabel.textContent = t("Show in explorer");
    showImageAction.setAttribute("aria-label", t("Show in explorer"));
    quoteLabel.textContent = t("Quote");
    quoteAction.setAttribute("aria-label", t("Quote"));
    deleteLabel.textContent = t("Delete");
    deleteAction.setAttribute("aria-label", t("Delete"));
    menu.classList.remove("hidden");
    const rect = menu.getBoundingClientRect();
    let anchor = passage?.anchor;
    if (!anchor && message && event.clientX === 0 && event.clientY === 0 && event.button === 0) {
      const messageRect = message.getBoundingClientRect();
      anchor = { x: messageRect.left, y: messageRect.top + Math.min(24, messageRect.height) };
    }
    menu.style.left = `${Math.max(8, Math.min(anchor?.x ?? event.clientX, window.innerWidth - rect.width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(anchor?.y ?? event.clientY, window.innerHeight - rect.height - 8))}px`;
    menu.querySelector("button")?.focus({ preventScroll: true });
  });
  copyTextAction.addEventListener("click", async () => {
    const text = selected?.text;
    const controller = selected?.controller;
    hide();
    if (typeof text !== "string" || !text.length) return;
    try {
      const result = await window.YAAM?.copyOutputCode?.(text);
      if (!result?.ok) await reportError("Could not copy the text.", controller);
    } catch { await reportError("Could not copy the text.", controller); }
  });
  copyImageAction.addEventListener("click", async () => {
    const item = selected?.media;
    const controller = selected?.controller;
    hide();
    if (item?.kind !== "image") return;
    try {
      let src = item.src;
      if (item.attachmentOptions) {
        const full = await window.YAAM.previewChatImage(item.path, {...item.attachmentOptions, thumbnail: false});
        if (!full?.ok) return reportError(full?.errorKey || "Could not copy the image.", controller);
        src = full.src;
      }
      const result = await window.YAAM?.copyChatImage?.({ src, name: item.name });
      if (!result?.ok) await reportError(result?.errorKey || "Could not copy the image.", controller);
    } catch {
      await reportError("Could not copy the image.", controller);
    }
  });
  showImageAction.addEventListener("click", async () => {
    const item = selected?.media;
    const controller = selected?.controller;
    hide();
    if (item?.kind !== "image" || !item.path) return;
    try {
      const result = await window.YAAM?.showChatImage?.({ path: item.path });
      if (!result?.ok) await reportError(result?.errorKey || "Could not show the image.", controller);
    } catch {
      await reportError("Could not show the image.", controller);
    }
  });

  action.addEventListener("click", async () => {
    const item = selected?.media;
    const controller = selected?.controller;
    hide();
    if (!item) return;
    if (item.kind === "image") {
      try {
        const result = item.attachmentOptions
          ? await window.YAAM.saveOutputFile(item.path, item.attachmentOptions)
          : await window.YAAM?.saveChatImage?.({ src: item.src, name: item.name });
        if (!result?.ok && !result?.canceled) await reportError(result?.errorKey || "Could not save the image.", controller);
      } catch {
        await reportError("Could not save the image.", controller);
      }
    } else {
      try {
        const result = await window.YAAM?.copyChatLatex?.(item.source);
        if (!result?.ok) await reportError("Could not copy LaTeX.", controller);
      } catch { await reportError("Could not copy LaTeX.", controller); }
    }
  });
  quoteAction.addEventListener("click", async () => {
    const quote = selected?.quote;
    const controller = selected?.controller;
    const thread = selected?.thread;
    hide();
    if (!quote) return;
    const message = controller?.currentMessageElement?.(quote.message) || quote.message;
    if (!thread.contains(message) || !message.querySelector(".chat-bubble")) return;
    // Streaming may replace the selected text nodes while this menu is open.
    // Keep the captured passage as long as its message still belongs here.
    try {
      if (!controller?.composeQuote?.(quote.text, message, quote.options)) await reportError("Could not quote the text.", controller);
    } catch { await reportError("Could not quote the text.", controller); }
  });
  modifyAction.addEventListener("click", () => {
    const target = selected?.controller?.currentMessageElement?.(selected.message);
    const controller = selected?.controller;
    hide();
    if (target) controller.modifyMessage(target);
  });
  deleteAction.addEventListener("click", async () => {
    const message = selected?.message;
    const controller = selected?.controller;
    hide();
    if (!message) return;
    // The chat controller owns message identity. Its reference remains valid
    // even when streaming has replaced this wrapper while the menu was open.
    try {
      if (!await window.YAAM?.confirm?.("Delete", "Delete this message?")) return;
      const target = controller?.currentMessageElement?.(message);
      if (!target || !controller.canDeleteMessage(target)) return;
      const result = await controller.deleteMessage(target);
      if (!result?.ok) await reportError("Could not delete the message.", controller, result?.detail);
    } catch { await reportError("Could not delete the message.", controller); }
  });
  document.addEventListener("pointerdown", (event) => { if (!menu.contains(event.target)) hide(); }, true);
  document.addEventListener("contextmenu", (event) => { if (!elementOf(event.target)?.closest(threadSelector)) hide(); }, true);
  document.addEventListener("keydown", (event) => {
    if (!menu.classList.contains("hidden") && ["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      const actions = [...menu.querySelectorAll("button")].filter((button) => !button.classList.contains("hidden"));
      const current = actions.indexOf(document.activeElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? actions.length - 1
        : (current + (event.key === "ArrowUp" ? -1 : 1) + actions.length) % actions.length;
      actions[next]?.focus({ preventScroll: true });
    }
    if (event.key === "Escape" || event.key === "Tab") hide();
  });
  document.addEventListener("scroll", hide, true);
  window.addEventListener("resize", hide);
  window.addEventListener("blur", hide);
})();
