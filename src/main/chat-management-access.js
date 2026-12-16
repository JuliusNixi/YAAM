// Host-owned provenance, separate from renderer snapshots and model arguments.
const service = require('./engine-service');

const FILE_NAME = '.chat-management.json';

function loadOwnership(directory) {
  return service.call('chat.ownership', { directory });
}

function recordCreation(directory, kind, item, actor) {
  return service.call('chat.recordCreation', { directory, kind, id: item.id, createdAt: item.createdAt, actor });
}

function owns(data, kind, item, actor) {
  const record = data?.[kind === 'chat' ? 'chats' : 'folders']?.[item?.id];
  return Boolean(actor && record?.creatorChatId === actor && record.createdAt && record.createdAt === item?.createdAt);
}

async function messageRequiresCreatorTag(dir, actor, target) {
  // Knowing the sender of received mail never reverses creation ownership.
  const data = await loadOwnership(dir);
  return data.chats[actor]?.creatorChatId === target;
}

function resolveOwnedChat(directory, actor, query) {
  return service.call('chat.resolveOwned', {directory, actor, query});
}

function readMessages(params) {
  return service.call('chat.messages', params);
}

function folderTargets(folders, quote, action, clarifiedId) {
  return service.call('chat.folderTargets', {folders, quote, action, clarifiedId});
}

function deletionObjects(quote, kind, {folders, chats}) {
  return service.call('chat.deletionObjects', {quote, kind, folders, chats});
}

module.exports = { FILE_NAME, loadOwnership, recordCreation, owns, resolveOwnedChat, messageRequiresCreatorTag, folderTargets, deletionObjects, readMessages };
