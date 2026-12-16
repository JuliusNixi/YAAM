const path = require("node:path");
const agents = require("../renderer/js/chat-subagents");
const {projectRootFromChats} = require("../shared/project-layout");

// Older parent histories could lose every child link when a reply was deleted.
// A task ID is a lookup hint. Only the engine's verified child data supplies a row.
async function recover(filename, chat) {
  if (!chat || chat.subagentOrigin || !(chat.messageDeletionVersion || chat.tasks?.some(task => task?.agentId))) return chat;
  const directory = path.dirname(path.dirname(filename));
  if (!projectRootFromChats(directory) || chat.id !== path.basename(path.dirname(filename))) return chat;
  const known = new Set();
  for (const row of [chat, ...(chat.messages || [])]) {
    for (const item of row?.subagents || []) for (const id of agents.idsOf(item)) known.add(id);
  }
  const assignedIds = [...new Set((chat.tasks || []).map(task => task?.agentId).filter(id => typeof id === "string" && !known.has(id)))];
  if (!chat.messageDeletionVersion && !assignedIds.length) return chat;
  const recovered = await require("./engine-service").call("records.recoverChildren", {
    directory, id: chat.id, knownIds: [...known], assignedIds,
    deletedIds: chat.deletedSubagents || [], deletedContinuations: chat.deletedSubagentContinuations || [],
  });
  if (!recovered.length) return chat;
  const frozen = recovered.filter(row => row.archived).map(row => row.id);
  return {...chat, subagents: [...(chat.subagents || []), ...recovered],
    ...(frozen.length ? {dismissedSubagents: [...new Set([...(chat.dismissedSubagents || []), ...frozen])]} : {})};
}

async function withRecoveredSubagents(filename, chat) {
  const view = await recover(filename, chat);
  if (!view || view.subagentOrigin) return view;
  const directory = path.dirname(path.dirname(filename));
  if (!projectRootFromChats(directory) || view.id !== path.basename(path.dirname(filename))) return view;
  const records = [];
  for (const turn of [view, ...(view.messages || [])]) {
    for (const row of turn?.subagents || []) {
      if (row?.id) records.push({id: row.id, aliases: row.aliases});
    }
  }
  if (!records.length) return view;
  const changed = await require("./engine-service").call("records.rewoundChildren", {
    directory, parentId: view.id, records,
  });
  if (!Object.keys(changed).length) return view;
  const project = turn => Array.isArray(turn?.subagents) ? {...turn,
    subagents: turn.subagents.map(row => Object.hasOwn(changed, row?.id) ? changed[row.id] : row)} : turn;
  return {...project(view), messages: (view.messages || []).map(project)};
}

module.exports = {withRecoveredSubagents};
