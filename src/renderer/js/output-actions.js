/* Clicked file references and follow-up suggestions share the output renderer. */
(() => {
  const scope = ".chat-thread, #chat-thread, #chat-attachments, [data-chat-field='chat-attachments'], #execution-output, #kb-editor-preview, .document-preview-stage";
  const text = (key) => typeof t === "function" ? t(key) : key;
  const timers = new WeakMap();

  function status(owner, key = "", error = false) {
    const label = owner.querySelector(".markdown-output-action-status");
    if (!label) return;
    clearTimeout(timers.get(label));
    label.hidden = !key;
    label.textContent = key ? text(key) : "";
    label.classList.toggle("is-error", error);
    if (key && !error) timers.set(label, setTimeout(() => {
      label.hidden = true;
      label.textContent = "";
    }, 1800));
  }

  function decorate(root) {
    const previewSelector = 'button[data-output-file-action="preview"]';
    const previews = root.matches?.(previewSelector) ? [root] : root.querySelectorAll?.(previewSelector) || [];
    for (const button of previews) button.hidden = window.YAAM?.canPreviewOutputFiles === false;
    const buttons = root.matches?.(".markdown-followup") ? [root] : root.querySelectorAll?.(".markdown-followup") || [];
    for (const button of buttons) {
      const workflow = Boolean(button.closest("#execution-output, #kb-editor-preview, .document-preview-stage"));
      button.title = text(workflow ? "Copy prompt" : "Use suggestion");
      const icon = button.querySelector('[aria-hidden="true"]');
      if (icon) icon.className = workflow ? "menu-icon-copy" : "menu-icon-rename";
    }
  }

  document.addEventListener("click", async (event) => {
    const button = event.target.closest?.("button[data-output-file-action]");
    const card = button?.closest(".markdown-output-file");
    if (!card?.closest(scope) || button.disabled) return;
    event.preventDefault();
    const action = button.dataset.outputFileAction;
    if (!["open", "save", "preview"].includes(action)) return;
    if (action === "preview" && window.YAAM?.canPreviewOutputFiles === false) return;
    const controls = [...card.querySelectorAll("button[data-output-file-action]")];
    controls.forEach(control => { control.disabled = true; });
    status(card);
    const errorKey = { open: "Could not open the file.", save: "Could not save the file.", preview: "Could not preview the file." }[action];
    try {
      const source = card.dataset.outputPath;
      const controller = window.YAAMChat?.forElement?.(card);
      const conversationId = controller?.chat?.id || controller?.id;
      const options = window.YAAMOutputPreview?.optionsFor?.(card) || (conversationId ? {conversationId} : {});
      const method = { open: "openOutputFile", save: "saveOutputFile" }[action];
      const result = action === "preview"
        ? await window.YAAMDocumentPreview?.open?.(source, {conversationId:options.conversationId, pickedAttachment:options.attachment})
        : await window.YAAM?.[method]?.(source, options);
      if (!result?.ok && !result?.canceled) throw new Error(errorKey);
    } catch { status(card, errorKey, true); }
    finally { controls.forEach(control => { control.disabled = false; }); }
  });

  document.addEventListener("click", async (event) => {
    const button = event.target.closest?.("button.markdown-followup");
    if (!button?.closest(scope) || button.disabled) return;
    event.preventDefault();
    const owner = button.closest(".markdown-followup-wrap");
    const prompt = button.dataset.followupPrompt;
    if (!owner || typeof prompt !== "string" || !prompt.trim() || prompt.length > 8192) return;
    const inChat = Boolean(button.closest(".chat-thread, #chat-thread"));
    const controller = inChat
      ? (typeof window.YAAMChat?.forElement === "function" ? window.YAAMChat.forElement(button) : window.YAAMChat) : null;
    button.disabled = true;
    status(owner);
    try {
      if (inChat) {
        if (!controller?.composeFollowup?.(prompt)) throw new Error("Unavailable composer");
      } else {
        // Workflow test output has no conversation composer. Copy the prompt
        // without changing an agent's configuration or an unrelated chat.
        const result = await window.YAAM?.copyOutputCode?.(prompt);
        if (!result?.ok) throw new Error("Copy failed");
        status(owner, "Copied!");
      }
    } catch { status(owner, inChat ? "Could not use the suggestion." : "Could not copy the prompt.", true); }
    finally { button.disabled = false; }
  });

  new MutationObserver(mutations => {
    for (const mutation of mutations) for (const node of mutation.addedNodes) if (node.nodeType === 1) decorate(node);
  }).observe(document.body, { childList: true, subtree: true });
  decorate(document.body);
})();
