(function () {
  function typeList(types) {
    if (!types) return [];
    if (typeof types.contains === "function") {
      return ["Files", "application/x-yaam-chat"].filter((type) => types.contains(type));
    }
    return [...types];
  }

  function isOsFileDrag(event) {
    const list = typeList(event?.dataTransfer?.types);
    return list.includes("Files") && !list.includes("application/x-yaam-chat");
  }

  const api = { isOsFileDrag };
  if (typeof window === "object" && window) window.YAAMChatFileDrop = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})();
