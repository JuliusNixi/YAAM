(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.YAAMChatFolders = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const FOLDER_ID = /^folder-[a-f0-9]{16}$/;
  const CHAT_ID = /^[A-Za-z0-9_-]{1,80}$/;
  const MAX_NAME_LENGTH = 120;
  const MAX_FOLDERS = 500;
  const MAX_DEPTH = 32;

  function isFolderId(value) { return typeof value === "string" && FOLDER_ID.test(value); }
  function isChatId(value) { return typeof value === "string" && CHAT_ID.test(value); }

  function normalizeName(value) {
    if (typeof value !== "string" || /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(value)) return null;
    const name = value.trim();
    return name && name.length <= MAX_NAME_LENGTH ? name : null;
  }

  function blank() { return { version: 1, folders: [], placements: {} }; }

  function mapOf(folders) { return new Map(folders.map(folder => [folder.id, folder])); }

  function parentOf(folder) { return folder?.parentId || ""; }

  function depthOf(folders, id) {
    const map = folders instanceof Map ? folders : mapOf(folders);
    let depth = 0;
    let current = id || "";
    const seen = new Set();
    while (current) {
      if (seen.has(current) || depth > MAX_DEPTH + 8) return Infinity;
      seen.add(current);
      const folder = map.get(current);
      if (!folder) return depth;
      depth += 1;
      current = parentOf(folder);
    }
    return depth;
  }

  function descendantIds(state, id) {
    const children = new Map();
    for (const folder of state.folders || []) {
      const parent = parentOf(folder);
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(folder.id);
    }
    const out = new Set();
    const stack = [...(children.get(id) || [])];
    while (stack.length) {
      const next = stack.pop();
      if (!next || out.has(next)) continue;
      out.add(next);
      for (const child of children.get(next) || []) stack.push(child);
    }
    return out;
  }

  function subtreeHeight(state, id) {
    let height = 1;
    const map = mapOf(state.folders);
    for (const child of descendantIds(state, id)) {
      let steps = 0;
      let current = child;
      const seen = new Set();
      while (current && current !== id && !seen.has(current)) {
        seen.add(current);
        steps += 1;
        current = parentOf(map.get(current));
      }
      height = Math.max(height, steps + 1);
    }
    return height;
  }

  function canMoveFolder(folders, id, parentId) {
    const state = { folders: Array.isArray(folders) ? folders : [] };
    const parent = parentId || "";
    if (!isFolderId(id) || !state.folders.some(folder => folder.id === id)) return false;
    if (!parent) return subtreeHeight(state, id) <= MAX_DEPTH;
    if (!isFolderId(parent) || parent === id || !state.folders.some(folder => folder.id === parent)) return false;
    if (descendantIds(state, id).has(parent)) return false;
    return depthOf(state.folders, parent) + subtreeHeight(state, id) <= MAX_DEPTH;
  }

  function descendantChatIds(folders, placements, folderId, chatIds) {
    if (!isFolderId(folderId)) return [];
    const state = {
      folders: Array.isArray(folders) ? folders : [],
      placements: placements && typeof placements === "object" && !Array.isArray(placements) ? placements : {},
    };
    const tree = descendantIds(state, folderId);
    tree.add(folderId);
    return (Array.isArray(chatIds) ? chatIds : []).filter(id => tree.has(state.placements[id] || ""));
  }

  // Aggregate the catalog once, then visit each folder once. Pins, names and
  // expanded state do not affect the latest activity anywhere in a subtree.
  function activityByFolder(folders, placements, chats, activityForChat) {
    const latest = new Map(folders.map(folder => [folder.id, 0]));
    const children = new Map();
    for (const folder of folders) {
      const parent = parentOf(folder);
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(folder.id);
    }
    for (const chat of chats) {
      const parent = placements[chat.id];
      if (!latest.has(parent)) continue;
      const activity = activityForChat(chat);
      if (Number.isFinite(activity)) latest.set(parent, Math.max(latest.get(parent), activity));
    }
    const visited = new Set();
    function collect(id) {
      if (visited.has(id)) return latest.get(id);
      visited.add(id);
      let activity = latest.get(id);
      for (const child of children.get(id) || []) activity = Math.max(activity, collect(child));
      latest.set(id, activity);
      return activity;
    }
    for (const folder of folders) collect(folder.id);
    return latest;
  }

  // Older Node consumers use the pure engine transformations on private snapshots.
  const compatibility = {};
  if (typeof module === "object" && module.exports) {
    const sync = (...args) => require("../main/engine-service").callSync(...args);
    const change = (state, action, params) => sync("folders.transform", {state, action, ...params});
    Object.assign(compatibility, {
      normalizeState: raw => sync("folders.normalize", {raw}),
      createFolder: (s, p) => change(s, "create", p),
      renameFolder: (s, id, name) => change(s, "rename", {id, name}),
      setAvatar: (s, id, value) => change(s, "setAvatar", {id, value}),
      setPinned: (s, id, value) => change(s, "setPinned", {id, value}),
      setExpanded: (s, id, value) => change(s, "setExpanded", {id, value}),
      removeFolder: (s, id) => change(s, "remove", {id}),
      moveItem: (s, kind, id, parentId) => change(s, "move", {kind, id, parentId}),
      forgetChats: (s, ids) => change(s, "forgetChats", {ids}),
      prunePlacements(s, known) {
        const ids = Object.keys(s.placements).filter(id => !known.has(id));
        const {state, changed} = change(s, "forgetChats", {ids});
        return {state, changed};
      },
    });
  }

  return {
    FOLDER_ID, CHAT_ID, MAX_FOLDERS, MAX_DEPTH, FILE_NAME: "YAAM-chat-folders.index.json",
    isFolderId, isChatId, normalizeName, blank, ...compatibility, descendantIds, descendantChatIds, canMoveFolder, activityByFolder,
  };
});
