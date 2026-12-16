const path = require("node:path");
const service = require("./engine-service");
const {CHAT_ID} = require("../shared/project-layout");

const LEDGER_FILENAME = ".chat-messages.json";
const MAX_CONTENT_LENGTH = 64 * 1024;
const pending = new Map();
const errors = {send:"Could not send the chat message.", claim:"Could not receive the chat message.",
  list:"Could not load chat messages.", activity:"Could not load chat messages.",
  settle:"Could not update the chat message.", recover:"Could not recover chat messages."};

function createChatMailbox({request = service.call, beforeAccess, labels, getChat, now, makeId} = {}) {
  const active = new Set();

  function invoke(action, folder, payload) {
    if (!folder || typeof folder !== "string") return Promise.resolve({ok:false, errorKey:errors[action]});
    const directory = path.resolve(folder);
    const data = structuredClone(payload);
    const previous = pending.get(directory) || Promise.resolve();
    const result = previous.then(async () => {
      const params = {directory, data};
      if (action === "send" || action === "settle") {
        if (now) params.now = now();
        if (makeId) params.identity = makeId();
      }
      if (action === "send" || action === "claim") await beforeAccess?.();
      if (action === "send") {
        if (labels) params.labels = labels();
        if (getChat && [data?.sourceId, data?.targetId].every(id => typeof id === "string" && CHAT_ID.test(id))) {
          const entries = await Promise.all([data.sourceId, data.targetId].map(async id => {
            const chat = await getChat(directory, id);
            if (!chat) return [id, null];
            const {title, identifier, identifierColor, identifierLabel} = chat;
            return [id, {id:chat.id, title, identifier, identifierColor, identifierLabel}];
          }));
          params.snapshots = Object.fromEntries(entries);
        }
      }
      return request("mail." + action, params);
    }).catch(() => ({ok:false, errorKey:errors[action]}));
    pending.set(directory, result);
    active.add(result);
    result.then(() => {
      active.delete(result);
      if (pending.get(directory) === result) pending.delete(directory);
    });
    return result;
  }

  return {
    send: (folder, data) => invoke("send", folder, data),
    claim: (folder, data) => invoke("claim", folder, data),
    settle: (folder, data) => invoke("settle", folder, data),
    list: (folder, id) => invoke("list", folder, {id}),
    activity: folder => invoke("activity", folder),
    recover: (folder, data = {}) => data === null ? Promise.resolve({ok:false, errorKey:"Invalid chat message."})
      : invoke("recover", folder, data),
    async drain() { while (active.size) await Promise.all(active); },
  };
}

module.exports = {createChatMailbox, LEDGER_FILENAME, MAX_CONTENT_LENGTH};
