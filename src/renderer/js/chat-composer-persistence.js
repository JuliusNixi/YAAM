/* Coalesced, serialized draft/queue writes, separate from transcript autosaves. */
(() => {
  function create({ getChat, getSnapshot, getSeed, canSave, deferCapture = () => false,
    canDiscardDraft = () => false, onSaved = () => {}, onError = () => {} }) {
    let pending = null;
    let latest = "";
    let saved = "";
    let saving = Promise.resolve();
    let stopped = false;
    let failed = false;

    function capture() {
      if (stopped || !canSave() || deferCapture()) return null;
      const chat = getChat();
      if (!chat) return null;
      const state = getSnapshot();
      const signature = JSON.stringify(state);
      chat.composerState = state;
      const seed = getSeed();
      return { id: chat.id, state, signature, seed: chat.messageDeletionVersion
        ? { ...seed, messageDeletionVersion: chat.messageDeletionVersion } : seed };
    }

    function changed() {
      const snapshot = capture();
      if (!snapshot || snapshot.signature === latest) return;
      latest = snapshot.signature;
      if (pending) { pending.snapshot = snapshot; return; }
      const batch = { snapshot };
      pending = batch;
      saving = saving.catch(() => {}).then(() => {
        if (pending === batch) pending = null;
        return write(batch.snapshot);
      });
      // Background failures are surfaced by write(). A close flush can retry.
      saving.catch(() => {});
    }

    async function write(snapshot) {
      if (!window.YAAM?.saveChatComposerState || !canSave() || snapshot.signature === saved) return;
      try {
        // The first save may still have been creating this draft when the
        // field was cleared. Check the live pane after that write settles.
        const seed = canDiscardDraft() ? { ...snapshot.seed, discardIfEmpty: true } : snapshot.seed;
        const result = await window.YAAM.saveChatComposerState(snapshot.id, snapshot.state, seed);
        if (!result?.ok) throw new Error("Could not save the chat draft.");
        if (!result.missing) saved = snapshot.signature;
        failed = false;
        await onSaved(result);
      } catch (error) {
        if (!failed) { failed = true; onError("Could not save the chat draft."); }
        throw error;
      }
    }

    function flush() {
      const snapshot = capture();
      if (!snapshot || !window.YAAM?.saveChatComposerState) return saving;
      latest = snapshot.signature;
      pending = null;
      saving = saving.catch(() => {}).then(() => write(snapshot));
      return saving;
    }

    return {
      changed,
      flush,
      // Waits for the writes already started, without saving the current state.
      settle: () => saving.catch(() => {}),
      destroy() {
        const result = flush();
        stopped = true;
        return result;
      },
    };
  }
  window.YAAMChatComposerPersistence = { create };
})();
