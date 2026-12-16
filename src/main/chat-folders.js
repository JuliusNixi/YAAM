const engine = require("./engine-service");
const { FILE_NAME } = require("../shared/chat-folders");

function createChatFolderStore({ now, createId, call = engine.call } = {}) {
  const pending = new Map();

  function schedule(directory, operation) {
    // Keep a renderer's commands in issue order, including asynchronous authorization.
    const result = (pending.get(directory) || Promise.resolve()).then(operation);
    const settled = result.then(() => {}, () => {});
    pending.set(directory, settled);
    settled.then(() => { if (pending.get(directory) === settled) pending.delete(directory); });
    return result;
  }

  function request(directory, action, params = {}, authorize) {
    return schedule(directory, async () => {
      const args = { directory, ...params };
      for (;;) {
        if (authorize) {
          const snapshot = await call("folders.snapshot", {directory});
          if (!snapshot.ok) return snapshot;
          const denied = await authorize(snapshot.state);
          if (denied) return denied;
          args.revision = snapshot.revision;
        }
        const result = await call("folders." + action, args);
        if (!authorize || !result.conflict) return result;
      }
    });
  }

  function create(directory, name, parentId) {
    const params = {name, parentId};
    if (now) params.now = now();
    if (createId) params.id = createId();
    return request(directory, "create", params);
  }
  return {
    list: dir => request(dir, "list"),
    create,
    rename: (dir, id, name) => request(dir, "rename", {id, name}),
    setAvatar: (dir, id, value) => request(dir, "setAvatar", {id, value}),
    setPinned: (dir, id, value) => request(dir, "setPinned", {id, value}),
    setExpanded: (dir, id, value) => request(dir, "setExpanded", {id, value}),
    remove: (dir, id, authorize) => request(dir, "remove", {id}, authorize),
    move: (dir, kind, id, parentId, authorize) => request(dir, "move", {kind, id, parentId}, authorize),
    forgetChats: (dir, ids) => request(dir, "forgetChats", {ids}),
  };
}

module.exports = { createChatFolderStore, FILE_NAME };
