const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const MISSING_FILE_KEY = 'File not found. It may have been deleted, renamed or moved.';
const isMissingFile = error => ['ENOENT', 'ENOTDIR'].includes(error?.code);

// Only successful, already-authorized preview reads can mint a ticket. A
// renderer activates it after installing its listener, closing the read/watch
// race. Directory watches are shared; no interval scans or content reads.
function createPreviewFileWatches({ fileSystem = fs, debounceMs = 80 } = {}) {
  const owners = new Map(), directories = new Map(), observed = new WeakSet();
  function release(owner, id) {
    const state = owners.get(owner), ticket = state?.get(id);
    if (!ticket) return;
    clearTimeout(ticket.expiry);
    state.delete(id);
    for (const dirname of ticket.directories) {
      const directory = directories.get(dirname);
      directory?.tickets.delete(ticket);
      if (directory && !directory.tickets.size) {
        clearTimeout(directory.timer); directory.watcher?.close();
        directories.delete(dirname);
      }
    }
  }
  function clear(owner) {
    for (const id of owners.get(owner)?.keys() || []) release(owner, id);
    owners.delete(owner);
  }
  async function check(ticket) {
    if (owners.get(ticket.owner)?.get(ticket.id) !== ticket) return;
    if (ticket.checking) { ticket.dirty = true; return; }
    ticket.checking = true;
    try {
      const info = await fileSystem.promises.stat(ticket.source);
      if (!info.isFile()) throw Object.assign(new Error('Missing regular file'), {code:'ENOENT'});
      if (ticket.canonical !== ticket.source) await fileSystem.promises.stat(ticket.canonical);
    } catch (error) {
      if (!isMissingFile(error) || owners.get(ticket.owner)?.get(ticket.id) !== ticket) return;
      try { if (!ticket.owner.isDestroyed?.()) ticket.owner.send('preview:file-missing', { id:ticket.id, errorKey:MISSING_FILE_KEY }); }
      catch { /* The owning renderer may have closed between validation and send. */ }
      finally { release(ticket.owner, ticket.id); }
    } finally {
      ticket.checking = false;
      if (ticket.dirty) { ticket.dirty = false; void check(ticket); }
    }
  }
  function activate(owner, id) {
    const ticket = owners.get(owner)?.get(id);
    if (!ticket || ticket.active) return;
    clearTimeout(ticket.expiry); ticket.active = true;
    for (const dirname of ticket.directories) {
    let directory = directories.get(dirname);
    if (!directory) {
      directory = { tickets:new Set(), timer:null, watcher:null };
      directories.set(dirname, directory);
      const changed = () => {
        if (directory.timer) return;
        directory.timer = setTimeout(() => {
          directory.timer = null;
          for (const item of directory.tickets) void check(item);
        }, debounceMs);
        directory.timer.unref?.();
      };
      try {
        directory.watcher = fileSystem.watch(dirname, { persistent:false }, changed);
        directory.watcher.on('error', changed);
      } catch { /* Initial stat still reports a directory removed before activation. */ }
    }
    directory.tickets.add(ticket);
    }
    void check(ticket);
  }
  function track(owner, source, canonical = source) {
    if (!owner || owner.isDestroyed?.() || !path.isAbsolute(source)) return null;
    if (!canonical || !path.isAbsolute(canonical)) canonical = source;
    let state = owners.get(owner);
    if (!state) {
      state = new Map(); owners.set(owner, state);
    }
    if (!observed.has(owner)) {
      observed.add(owner);
      owner.once?.('destroyed', () => clear(owner));
      owner.on?.('did-start-navigation', (_event, _url, inPlace, main) => { if (main && !inPlace) clear(owner); });
    }
    const id = randomUUID(), ticket = { id, owner, source, canonical, directories:new Set([path.dirname(source), path.dirname(canonical)]), active:false };
    // Orphaned replies (e.g. a pane retired during IPC) never retain watches.
    ticket.expiry = setTimeout(() => release(owner, id), 30000); ticket.expiry.unref?.();
    state.set(id, ticket);
    return id;
  }
  return { track, activate, release, clear, close() { for (const owner of owners.keys()) clear(owner); } };
}

module.exports = { createPreviewFileWatches, MISSING_FILE_KEY, isMissingFile };
