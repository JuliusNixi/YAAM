(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.YAAMChatBroadcast = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const quotation = typeof require === "function" ? require("./chat-quotes") : globalThis.YAAMChatQuotes;
  function cloneList(items) {
    return Array.isArray(items) ? items.map((item) => (item && typeof item === "object" ? { ...item } : item)) : [];
  }

  function clonePrompt(payload) {
    if (!payload || typeof payload !== "object") return null;
    const text = typeof payload.text === "string" ? payload.text : "";
    const attachments = cloneList(payload.attachments).filter((item) => item && typeof item.path === "string" && item.path);
    const quotes = Array.isArray(payload.quotes)
      ? payload.quotes.map(item => typeof item === "string" ? (item.trim() ? item : null) : quotation?.normalize(item)).filter(Boolean) : [];
    if (!text.trim() && !quotes.length && !attachments.length) return null;
    const kb = cloneList(payload.kb).filter((item) => item && (item.path || item.name));
    const chatTargets = cloneList(payload.chatTargets).filter((item) => item && (item.id || item.chatId));
    return {
      text,
      ...(payload.composerMessage && typeof payload.composerMessage.text === "string" ? {
        composerMessage: { text: payload.composerMessage.text,
          attachmentPaths: attachments.filter(file => payload.composerMessage.attachmentPaths?.includes(file.path)).map(file => file.path) },
      } : {}),
      ...(typeof payload.promptText === "string" ? { promptText: payload.promptText } : {}),
      ...(quotes.length ? { quotes } : {}),
      attachments,
      kb,
      ...(chatTargets.length ? { chatTargets } : {}),
    };
  }

  function entryForDestination(payload, destination, id) {
    const prompt = clonePrompt(payload);
    if (!prompt || !destination) return null;
    return {
      id,
      conversation: destination.conversation,
      ...prompt,
      provider: destination.provider,
      model: destination.model,
      effort: destination.effort,
      permissionMode: destination.permissionMode,
      ...(typeof payload.sendAt === "string" && payload.sendAt ? { sendAt: payload.sendAt } : {}),
    };
  }

  return { clonePrompt, entryForDestination };
});
