const service = require("./engine-service");
const quoteReferences = require("../renderer/js/chat-quotes");
const MAX_TEXT_BYTES = 8 * 1024 * 1024, MAX_STATE_BYTES = 32 * 1024 * 1024, MAX_ITEMS = 1024;

// Only project fields on the wire. Live composer objects can reference a
// conversation cyclically or contain image buffers and running processes.
const attachment = {path: true, name: true, realPath: true, kind: true};
const kb = {kind: true, name: true, path: true, server: true, docType: true};
const target = {id: true, title: true, identifierLabel: true, color: true};
const descriptor = {version: true, chatId: true, messageId: true, field: true, digest: true,
  parts: [{start: true, end: true, separator: true}]};
const draft = {text: true, provider: true, model: true, effort: true, permissionMode: true,
  attachments: [attachment], kb: [kb], quotes: [descriptor]};
const entry = {...draft, id: true, kind: true, sentAt: true, promptText: true, composerMessage: {text: true, attachmentPaths: [true], chatMentionRefs: [{...target, deleted: true}]}, chatTargets: [target]};
const schema = {version: true, collapsed: true, draft, queue: {paused: true, held: true, pending: [entry]},
  edit: {index: true, entry, draft}, scheduled: [{...entry, sendAt: true}]};

function snapshotComposer(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  let units = 0;
  function copy(item, shape) {
    if (typeof item === "string") {
      units += item.length;
      if (item.length > MAX_TEXT_BYTES || units > MAX_STATE_BYTES) throw new RangeError();
      return item;
    }
    if (item === null || typeof item === "number" || typeof item === "boolean") return item;
    if (Array.isArray(shape)) {
      if (!Array.isArray(item) || item.length > MAX_ITEMS) return null;
      return item.map(child => copy(child, shape[0]));
    }
    if (shape === true || typeof item !== "object" || Array.isArray(item)) return null;
    const result = {};
    for (const key of Object.keys(shape)) {
      if (Object.hasOwn(item, key) && item[key] !== undefined) result[key] = copy(item[key], shape[key]);
    }
    return result;
  }
  try { return copy(value, schema); } catch { return null; }
}

function normalizeComposerState(value) {
  const input = snapshotComposer(value);
  return input ? service.callSync("composer.normalize", {value: input}) : null;
}
function normalizeComposerStateAsync(value) {
  const input = snapshotComposer(value);
  return input ? service.call("composer.normalize", {value: input}) : null;
}

function hasComposerContent(state) {
  const draft = state?.draft;
  return Boolean(draft?.text.trim() || draft?.quotes.some(item => typeof item === "string" ? item.trim() : quoteReferences.isReference(item)) || draft?.attachments.length || draft?.kb.length
    || state?.queue.pending.length || state?.edit || state?.scheduled?.length);
}
function composerTitleSource(state) {
  const draft = state.draft;
  const source = item => item?.text.trim();
  return draft.text.trim() || draft.quotes.find(item => typeof item === "string" && item.trim()) || source(state.queue.pending[0])
    || source(state.edit?.entry) || source(state.scheduled?.[0]) || "";
}
function composerAttachments(state) {
  return [state?.draft, ...(state?.queue?.pending || []), state?.edit?.entry, state?.edit?.draft, ...(state?.scheduled || [])]
    .flatMap(item => item?.attachments || []);
}

module.exports = { normalizeComposerState, normalizeComposerStateAsync, snapshotComposer, hasComposerContent, composerTitleSource, composerAttachments, MAX_TEXT_BYTES, MAX_STATE_BYTES, MAX_ITEMS };
