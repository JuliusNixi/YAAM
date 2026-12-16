// Encode stable legacy wire IDs only when the engine cannot reconcile by ID.
const {createHash} = require("node:crypto");
const service = require("./engine-service");
const wireFields = ["role", "content", "answerText", "contextAnswer", "promptText", "sentAt", "queueEntryId"];
const metadata = ["role", "status", "id", "queueEntryId", "chatMentionRefs", "subagentSeed"];
const index = message => Object.fromEntries(metadata.filter(k => message?.[k] !== undefined).map(k => [k, message[k]]));
const fingerprints = rows => rows.map(fields => createHash("sha256").update(JSON.stringify(fields)).digest("hex"));

async function reconcile(current, messages, invalidated, worker) {
  const previous = Array.isArray(current?.messages) ? current.messages : [];
  const tombstones = {};
  for (const key of ["deletedMessageIds", "deletedMessageKeys", "deletedMessageCounts"]) {
    if (current?.[key]) tombstones[key] = current[key];
  }
  const args = {previous: previous.map(index), incoming: messages.map(index), tombstones, invalidated: invalidated === true};
  for (;;) {
    const result = await service.call("records.mergeIndex", args);
    if (!result.needed) {
      for (const [i, patch] of Object.entries(result.patches)) Object.assign(messages[i], patch);
      const excluded = new Set(result.excluded);
      return {...result, messages: excluded.size ? messages.filter((_, i) => !excluded.has(i)) : messages,
        staleDeletedHistory: excluded.size > 0};
    }
    const entries = [["previous", previous], ["incoming", messages]];
    for (const [key, source] of entries) {
      const selected = result.needed[key];
      if (!selected.length) continue;
      const rows = selected.map(i => wireFields.map(k => source[i]?.[k]));
      const hashes = worker ? await worker.request("fingerprints", {rows}) : fingerprints(rows);
      selected.forEach((i, at) => { args[key][i].fingerprint = hashes[at]; });
    }
  }
}

module.exports = {reconcile, fingerprints};
