const service = require("./engine-service");

function candidates(messages) {
  const batch = [], indices = [];
  for (let i = 0; i < messages.length; i++) {
    const item = messages[i], text = item?.content;
    if (item?.role !== "assistant" || typeof text !== "string") continue;
    if (!text.includes("YAAM_chat_preview") && !text.includes("bdnf_chat_preview") &&
        !(text.includes("File: `file://") && text.includes("/.cache/codex-runtimes/"))) continue;
    indices.push(i);
    batch.push({role: "assistant", content: text, ...(typeof item.answerText === "string" ? {answerText: item.answerText} : {})});
  }
  return {batch, indices};
}

function apply(messages, indices, changes) {
  if (!changes.length) return messages;
  const result = messages.slice();
  for (const {index, fields} of changes) {
    const i = indices[index];
    result[i] = {...result[i], ...fields};
  }
  return result;
}

function repairLegacyChatFiles(messages) {
  if (!Array.isArray(messages)) return [];
  const {batch, indices} = candidates(messages);
  return batch.length ? apply(messages, indices, service.callSync("history.repair", {messages: batch})) : messages;
}

async function repairLegacyChatFilesAsync(messages) {
  if (!Array.isArray(messages)) return [];
  const {batch, indices} = candidates(messages);
  return batch.length ? apply(messages, indices, await service.call("history.repair", {messages: batch})) : messages;
}

module.exports = {repairLegacyChatFiles, repairLegacyChatFilesAsync};
