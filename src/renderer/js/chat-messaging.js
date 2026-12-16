(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.YAAMChatMessaging = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  function contact(value) {
    const id = value?.chatId || value?.id;
    const name = value?.identifierLabel || value?.name || id;
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(id) || typeof name !== "string" || !name) return null;
    return { kind: "chat", id, chatId: id, path: `chat:${id}`, name, identifierLabel: name,
      title: String(value.title || name), color: value.identifierColor || value.color || "",
      ...(value.identifier ? { identifier: value.identifier } : {}),
      ...(value.deleted === true ? { deleted: true } : {}) };
  }

  // Presentation metadata only: unlike contacts(), this never grants access.
  // Keep historical spellings and every translated identifier when the UI
  // changes language, and use saved metadata while the history is loading.
  // Old snapshots only stored a translated label. Recover a canonical word
  // from the aligned dictionaries only when that spelling is unambiguous.
  // Explicit custom identifiers remain literal. Cache the small dictionary
  // index once per i18n payload, rather than scanning it for every message.
  const dictionaryIndexes = new WeakMap();
  function localizeContact(raw, i18n, live) {
    const lists = i18n?.chatIdentifierLists;
    if (!raw || !lists || !Array.isArray(lists.en)) return raw;
    let index = dictionaryIndexes.get(lists);
    if (!index) {
      index = { aliases: new Map(), canonical: new Map(lists.en.map((word, position) => [word, position])) };
      for (const words of Object.values(lists)) {
        if (!Array.isArray(words)) continue;
        words.forEach((word, position) => {
          const key = nameKey(word);
          index.aliases.set(key, index.aliases.has(key) && index.aliases.get(key) !== position ? -1 : position);
        });
      }
      dictionaryIndexes.set(lists, index);
    }
    let identifier = raw.identifier || live?.identifier;
    const original = raw.identifierLabel || raw.name;
    if (!identifier) {
      const match = /^(.*?)([1-9][0-9]*)?$/.exec(original || "");
      const position = match ? index.aliases.get(nameKey(match[1])) : undefined;
      if (position === undefined || position < 0) return raw;
      identifier = { word: lists.en[position], suffix: match[2] || "1" };
    }
    if (Object.hasOwn(identifier, "custom")) return raw;
    const position = index.canonical.get(identifier.word);
    if (position === undefined || !/^[1-9][0-9]*$/.test(identifier.suffix || "")) return raw;
    const suffix = identifier.suffix === "1" ? "" : identifier.suffix;
    const label = (lists[i18n.language]?.[position] || identifier.word) + suffix;
    const aliases = [...new Set([original, ...(raw.aliases || []), ...(raw.identifierLabels || []),
      ...Object.values(lists).filter(Array.isArray).map(words => words[position] && words[position] + suffix)].filter(Boolean))];
    return { ...raw, identifier, identifierLabel: label, aliases };
  }

  function displayContacts(history = [], saved = [], i18n) {
    const result = new Map();
    const available = new Set(history.map(item => item?.id || item?.chatId));
    const live = new Map(history.map(item => [item?.id || item?.chatId, item]));
    for (let raw of [...saved, ...history]) {
      raw = localizeContact(raw, i18n, live.get(raw?.id || raw?.chatId));
      const item = contact(raw);
      if (!item) continue;
      const previous = result.get(item.id);
      const aliases = new Set([...(previous?.aliases || []), previous?.name, item.name,
        ...(Array.isArray(raw.identifierLabels) ? raw.identifierLabels : []),
        ...(Array.isArray(raw.aliases) ? raw.aliases : [])]);
      const identifier = raw.identifier;
      if (/^[a-z]+$/.test(identifier?.word || "") && /^[1-9][0-9]*$/.test(identifier?.suffix || "")) {
        aliases.add(identifier.word + (identifier.suffix === "1" ? "" : identifier.suffix));
      }
      const deleted = previous?.deleted === true || item.deleted === true;
      result.set(item.id, { ...item, ...(deleted ? { deleted: true } : {}), available: !deleted && available.has(item.id), aliases: [...aliases].filter(name => typeof name === "string" && name) });
    }
    return [...result.values()];
  }

  // These snapshots describe rendered references, never model permissions.
  // Prefer the message's original owner of a word over its later reuse.
  const nameKey = value => String(value).normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
  function messageContacts(history, message, inherited = [], i18n) {
    const saved = [], names = new Set(), ids = new Set();
    const live = new Map((history || []).map(item => [item?.id || item?.chatId, item]));
    for (let raw of [...(message?.chatMentionRefs || []), ...(message?.chatTargets || []), ...inherited]) {
      raw = localizeContact(raw, i18n, live.get(raw?.id || raw?.chatId));
      const item = contact(raw);
      if (!item || ids.has(item.id) || names.has(nameKey(item.name))) continue;
      saved.push(raw); ids.add(item.id);
      for (const name of [item.name, ...(raw.aliases || []), ...(raw.identifierLabels || [])]) names.add(nameKey(name));
    }
    const candidates = (history || []).filter(raw => ids.has(raw.id || raw.chatId)
      || ![raw.identifierLabel || raw.name, ...(raw.identifierLabels || [])].some(name => names.has(nameKey(name))));
    return displayContacts(candidates, saved, i18n);
  }

  function rememberMentions(message, items, historyReady, exists = item => item.available) {
    const refs = new Map((message.chatMentionRefs || []).map(item => [item.id, item]));
    let changed = false;
    for (const item of items) {
      const id = item.id || item.chatId;
      if (!id) continue;
      let ref = refs.get(id);
      if (!ref) {
        ref = { id, identifierLabel: item.name, title: item.title, color: item.color,
          aliases: [...(item.aliases || [])], ...(item.identifier ? { identifier: item.identifier } : {}) };
        refs.set(id, ref); changed = true;
      }
      // Upgrade snapshots written before canonical identifiers were stored.
      if (item.identifier && !ref.identifier) {
        ref.identifier = item.identifier;
        ref.aliases = [...new Set([...(ref.aliases || []), ...(item.aliases || [])])];
        changed = true;
      }
      if ((item.deleted || (historyReady && !exists(item))) && !ref.deleted) {
        ref.deleted = true; changed = true;
      }
    }
    if (changed) message.chatMentionRefs = [...refs.values()];
    return changed;
  }

  // Saves from parked/streaming views cannot erase an already sealed reference.
  function mergeMentionRefs(previous = [], incoming = []) {
    const refs = new Map(previous.map(item => [item.id, item]));
    for (const item of incoming) {
      const old = refs.get(item.id);
      refs.set(item.id, old ? { ...item, ...old, ...(item.deleted || old.deleted ? { deleted: true } : {}) } : item);
    }
    return [...refs.values()];
  }

  function mergeTransfers(current = [], incoming = []) {
    const result = new Map(current.map(item => [item.id, item]));
    const rank = item => ({ pending: 0, processing: 1, complete: 2, cancelled: 2 })[item.status] ?? -1;
    for (const item of incoming) {
      if (!item || typeof item.id !== "string") continue;
      const previous = result.get(item.id);
      if (!previous || (Number.isSafeInteger(item.revision) || Number.isSafeInteger(previous.revision)
        ? (item.revision || 0) >= (previous.revision || 0) : rank(item) >= rank(previous))) result.set(item.id, item);
    }
    return [...result.values()];
  }

  // The mailbox is shared with the other participant. A global refresh (or an
  // already in-flight delivery) can still contain mail retired in this chat.
  function visibleTransfers(chat, transfers) {
    const state = chat?.rewindState;
    if (!state || state.chatId !== chat.id) return transfers;
    const hidden = new Set(state.hiddenTransferIds || []);
    const removed = new Set(state.removedEntryIds || []);
    const replies = new Map();
    for (const item of transfers) {
      if (item.sourceId === chat.id && removed.has(item.sourceQueueEntryId)) hidden.add(item.id);
      if (!item.replyTo) continue;
      if (!replies.has(item.replyTo)) replies.set(item.replyTo, []);
      replies.get(item.replyTo).push(item.id);
    }
    for (const id of hidden) for (const reply of replies.get(id) || []) hidden.add(reply);
    return transfers.filter(item => !hidden.has(item.id));
  }

  // Knowledge is conversation-scoped. The global history only refreshes names
  // and colors of already known UUIDs; it never grants a new contact to an LLM.
  function contacts(chat, history, explicit = []) {
    const known = [...(chat?.messages || []).flatMap(message => message.chatTargets || []), ...explicit];
    for (const transfer of chat?.correspondence || []) {
      known.push(transfer.sourceId === chat.id ? transfer.target : transfer.source);
      if (transfer.targetId === chat.id) for (const grant of transfer.chatPermissions || []) {
        const metadata = (history || []).find(item => item.id === grant.chatId);
        if (metadata) known.push(metadata);
      }
    }
    const current = new Map((history || []).map(item => [item.id, item]));
    const result = new Map();
    for (const raw of known) {
      const saved = contact(raw);
      if (!saved || saved.id === chat?.id) continue;
      // A deleted chat cannot be silently replaced by a new owner of its name.
      const latest = current.get(saved.id);
      if (Array.isArray(history) && !latest) continue;
      result.set(saved.id, contact(latest || saved));
    }
    return [...result.values()].filter(Boolean);
  }

  function timeline(chat, events = []) {
    const messages = chat?.messages || [];
    if (!chat?.correspondence?.length && !events.length) return messages;
    const before = new Map(), after = new Map(), trailing = [];
    const turns = new Map(), received = new Map(), liveReplies = new Map();
    messages.forEach((message, index) => {
      if (message.queueEntryId) turns.set(message.queueEntryId, index);
      if (message.inReplyToTransferId) received.set(message.inReplyToTransferId, index);
      for (const id of message.inReplyToTransferIds || []) received.set(id, index);
      for (const id of message.receivedReplyIds || []) liveReplies.set(id, index);
    });
    for (const transfer of [...(chat?.correspondence || [])].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)
      || Number(!!a.replyTo) - Number(!!b.replyTo))) {
      const sent = transfer.sourceId === chat.id;
      const notice = { role: "chat-mail", transfer, sent };
      let index = sent ? received.get(transfer.replyTo) ?? turns.get(transfer.sourceQueueEntryId)
        : liveReplies.get(transfer.id) ?? received.get(transfer.id) ?? turns.get(`mail-${transfer.id}`);
      if (sent && messages[index]?.role === "user" && messages[index + 1]?.role === "assistant") index++;
      if (index === undefined) trailing.push(notice);
      else {
        // A linked input or an explicit send happened inside the turn. An
        // automatic reply was created when its recipient settled the turn.
        // These relations also order older records without a completion time.
        const automatic = transfer.replyTo && (!transfer.sourceRequestId || transfer.sourceRequestId === `reply-${transfer.replyTo}`);
        const position = sent && (automatic || messages[index]?.role !== "assistant") ? after : before;
        if (!position.has(index)) position.set(index, []);
        position.get(index).push(notice);
      }
    }
    for (const event of events) {
      const index = Math.min(messages.length, event.through) - 1;
      if (!after.has(index)) after.set(index, []);
      after.get(index).push(event);
    }
    return [...(after.get(-1) || []), ...messages.flatMap((message, i) =>
      [...(before.get(i) || []), message, ...(after.get(i) || [])]), ...trailing];
  }

  function context(chat, excludeId, { unbounded = true } = {}) {
    // Context construction validates the checkpoint before replacing covered
    // mail. Keep the source complete here so invalid checkpoints lose nothing.
    let remaining = unbounded ? Infinity : 64000;
    return (chat?.correspondence || []).filter(item => item.id !== excludeId).slice().reverse().map(item => {
      const text = String(item.content || "");
      const content = text.slice(0, Math.min(unbounded ? text.length : 16000, remaining));
      remaining -= content.length;
      return {
      id: item.id,
      direction: item.sourceId === chat.id ? "sent" : "received",
      chat: (item.sourceId === chat.id ? item.target : item.source)?.identifierLabel || "",
      chatId: item.sourceId === chat.id ? item.targetId : item.sourceId,
      sourceId: item.sourceId,
      targetId: item.targetId,
      content,
      ...(item.replyTo ? { replyTo: item.replyTo } : {}),
      ...(item.attachments?.length ? { attachments: item.attachments } : {}),
      ...(item.chatPermissions?.length ? { chatPermissions: item.chatPermissions } : {}),
      ...(text.length > content.length ? { contentTruncated: true } : {}),
      status: item.status,
    }; }).filter(item => item.content).reverse();
  }

  return { contact, contacts, displayContacts, messageContacts, rememberMentions, mergeMentionRefs, timeline, context, mergeTransfers, visibleTransfers };
});
