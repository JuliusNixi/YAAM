const path = require('node:path');
const { createHash } = require('node:crypto');
const tasks = require('../renderer/js/chat-tasks');

// Python owns native task mutations. Transcript saves may overlap them in a
// different process, so the sidecar is authoritative, including an empty list.
async function withNativeTasks(filename, chat, fileSystem) {
  if (!/^subchat-[a-f0-9]{40}$/.test(chat?.id || '')) return chat;
  const stateFile = path.join(path.dirname(filename), 'native-tasks.json');
  let state;
  try {
    if (await fileSystem.realpath(stateFile) !== path.resolve(stateFile)) throw new Error('Invalid child task state path.');
    state = JSON.parse(await fileSystem.readFile(stateFile, 'utf8'));
  } catch (error) { if (error.code === 'ENOENT') return chat; throw error; }
  const expected = `subchat-${createHash('sha256').update(JSON.stringify([state?.parentChatId, state?.agentId])).digest('hex').slice(0, 40)}`;
  if (state?.version !== 1 || state.chatId !== chat.id || expected !== chat.id
      || !Number.isSafeInteger(state.revision) || state.revision < 1 || !Array.isArray(state.tasks)) {
    throw new Error('Invalid authoritative child task state.');
  }
  const result = { ...chat, tasksRevision: state.revision };
  const normalized = tasks.normalize(state.tasks);
  if (normalized.length) result.tasks = normalized;
  else delete result.tasks;
  return result;
}

function taskEvent(event) {
  return { stream: 'tasks', tasks: event.tasks, ...(typeof event.conversationId === 'string'
    ? { conversationId: event.conversationId, parentConversationId: event.parentConversationId,
        tasksRevision: event.tasksRevision } : {}) };
}

// The user emptied the completed tasks of a subagent conversation. Python owns
// that state and its lock, so the engine rewrites native-tasks.json itself.
async function clearNativeTasks(projectRoot, conversationId, taskIds) {
  if (!/^subchat-[a-f0-9]{40}$/.test(conversationId || '')) return { ok: false, error: 'Invalid subagent conversation.' };
  try {
    return await require('./engine-service').call('records.clearChildTasks', {root: projectRoot, chatId: conversationId, taskIds});
  } catch (error) { return {ok: false, error: error.message}; }
}

async function taskAwareVersion(filename, version, fileSystem) {
  if (!/^subchat-[a-f0-9]{40}\.json$/.test(path.basename(filename))) return version;
  try {
    const stat = await fileSystem.stat(path.join(path.dirname(filename), 'native-tasks.json'));
    return `${version}:tasks:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch (error) { if (error.code === 'ENOENT') return version; throw error; }
}

module.exports = { withNativeTasks, taskEvent, taskAwareVersion, clearNativeTasks };
