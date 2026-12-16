const fs = require("node:fs/promises");
const { constants } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { decodeImageInWorker, imageFormat, previewImageSource, MAX_IMAGE_BYTES } = require("./image-preview-decoder");
const { parseDocumentInWorker } = require("./document-worker");
const kinds = require("../shared/chat-attachment-kinds");
const { readTextPreview } = require('./text-preview');
const { parseDelimitedTable } = require('./delimited-table');
const { MISSING_FILE_KEY, isMissingFile } = require('./preview-file-watch');
const THUMBNAIL_SIZE = 96;
const PREVIEW_SIZE = 1600;
const THUMBNAIL_CACHE_LIMIT = 64;
const MAX_PDF_BYTES = 32 * 1024 * 1024;
const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_SVG_BYTES = 512 * 1024;
const MAX_MEDIA_BYTES = 32 * 1024 * 1024;
const PDF_MARK = Buffer.from("%PDF-");
const FAILURE = { ok: false, errorKey: "Could not preview the image." };
const DOCUMENT_FAILURE = { ok: false, errorKey: "Could not preview the file." };

function localPath(source) {
  return typeof source === "string" && source.length <= 32768 && !/[\u0000-\u001f\u007f]/.test(source) && path.isAbsolute(source) ? path.resolve(source) : "";
}

const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp|avif|bmp)$/i;

function containedBy(target, root) {
  if (!root) return false;
  const resolved = path.resolve(target);
  const base = path.resolve(root);
  if (process.platform === "win32") {
    return resolved.toLowerCase() === base.toLowerCase()
      || resolved.toLowerCase().startsWith(base.toLowerCase() + path.sep);
  }
  return resolved === base || resolved.startsWith(base + path.sep);
}
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
const regularImage = stat => stat.isFile() && stat.size > 0 && stat.size <= MAX_IMAGE_BYTES;
const looksLikePdf = bytes => bytes.subarray(0, Math.min(1024, bytes.length)).includes(PDF_MARK);

function decodeUtf8(bytes) {
  if (!bytes.length || bytes.includes(0)) return null;
  const text = bytes.toString("utf8");
  if (text.includes("\u0000")) return null;
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function createChatImagePreviews({
  decoder = decodeImageInWorker, fileSystem = fs, parseDocument = parseDocumentInWorker,
  trustedRoots = () => [], tmpdir = os.tmpdir, authorizeFile = null,
} = {}) {
  const allowed = new WeakMap();
  let active = 0;
  const waiting = [];
  async function withDecodeSlot(work, signal) {
    if (signal.aborted) throw new Error("Cancelled");
    if (active >= 2) await new Promise((resolve, reject) => {
      const item = { resolve: () => { signal.removeEventListener("abort", cancel); resolve(); } };
      const cancel = () => { const index = waiting.indexOf(item); if (index !== -1) waiting.splice(index, 1); reject(new Error("Cancelled")); };
      signal.addEventListener("abort", cancel, { once: true });
      waiting.push(item);
    });
    else active += 1;
    try { if (signal.aborted) throw new Error("Cancelled"); return await work(); }
    finally { const next = waiting.shift(); if (next) next.resolve(); else active -= 1; }
  }

  function revoke(owner) {
    const state = allowed.get(owner);
    if (!state) return;
    state.generation += 1;
    state.paths.clear();
    state.picked.clear();
    state.thumbnails.clear();
    for (const controller of state.controllers) controller.abort();
  }

  function allowFiles(owner, files, { picked = false } = {}) {
    if (!owner || (typeof owner !== "object" && typeof owner !== "function") || !Array.isArray(files)) return;
    let state = allowed.get(owner);
    if (!state) {
      state = { paths: new Map(), picked: new Map(), thumbnails: new Map(), generation: 0, controllers: new Set() };
      allowed.set(owner, state);
      owner.once?.("destroyed", () => revoke(owner));
      owner.on?.("did-start-navigation", (_event, _url, inPlace, isMainFrame) => { if (isMainFrame && !inPlace) revoke(owner); });
    }
    for (const file of files) {
      if (file?.kind === "folder") continue;
      const target = localPath(typeof file === "string" ? file : file?.path);
      // Capture the selected/loaded attachment's destination. A later symlink
      // replacement cannot authorize another file through the same spelling.
      if (!target) continue;
      const realPath = fileSystem.realpath(target).catch(() => null);
      state.paths.set(target, realPath);
      if (picked) state.picked.set(target, localPath(file?.realPath) || target);
    }
  }

  function pickedFile(owner, source) {
    const target = localPath(source);
    const realPath = allowed.get(owner)?.picked.get(target);
    return realPath ? {path:target, realPath} : null;
  }

  function inTmpChat(target) {
    const tmp = path.resolve(typeof tmpdir === "function" ? tmpdir() : tmpdir);
    return containedBy(target, tmp) && /^YAAM-chat-/i.test(path.relative(tmp, target).split(path.sep)[0] || "");
  }

  async function authorizeGenerated(owner, target) {
    if (!IMAGE_FILE.test(target)) return false;
    let real;
    try { real = await fileSystem.realpath(target); }
    catch (error) {
      // A generated image recorded under a trusted root can disappear with its
      // provider's per-turn directory. Say so instead of failing silently; a
      // path elsewhere stays opaque, existing or not.
      if (isMissingFile(error) && (inTmpChat(target) || (trustedRoots() || []).some((root) => root && containedBy(target, root)))) throw error;
      return false;
    }
    const roots = [];
    for (const root of trustedRoots() || []) {
      if (!root) continue;
      try { roots.push(await fileSystem.realpath(root)); } catch { roots.push(path.resolve(root)); }
    }
    if (!inTmpChat(real) && !roots.some((root) => containedBy(real, root))) return false;
    allowFiles(owner, [target]);
    return allowed.get(owner)?.paths.has(target);
  }

  async function access(owner, target, options, generated = false) {
    // File-picker grants are immediately available, before the draft is saved.
    // Reopened/parked chats can recover missing grants from their own durable
    // attachment scope. Never turn that recovery into a window-wide grant.
    allowFiles(owner, []);
    const state = allowed.get(owner), generation = state.generation;
    const current = () => state.generation === generation && !owner.isDestroyed?.();
    if (!state.paths.has(target) && options?.conversationId && typeof authorizeFile === "function") {
      const selected = await authorizeFile(owner, target, options);
      if (current() && selected?.ok && localPath(selected.path)) {
        return { state, canonical: selected.path,
          current: () => current() && selected.current?.() !== false,
          verify: async () => {
            const latest = await authorizeFile(owner, target, options);
            return current() && selected.current?.() !== false && latest?.ok && latest.path === selected.path && latest.current?.() !== false;
          } };
      }
      // A conversation grant covers its saved attachments. Generated images live
      // in the project's media cache or a provider cache instead: keep their own
      // route before failing a request that merely named the conversation.
      const missing = selected?.errorKey === MISSING_FILE_KEY;
      if (!current() || missing || !generated || !await authorizeGenerated(owner, target)) {
        throw Object.assign(new Error("Attachment is not authorized"), missing ? { code: "ENOENT" } : {});
      }
    } else if (!state.paths.has(target) && (!generated || !await authorizeGenerated(owner, target))) return null;
    if (!current() || !state.paths.has(target)) return null;
    return { state, canonical: await state.paths.get(target),
      current: () => current() && state.paths.has(target), verify: async () => true };
  }

  async function preview(owner, source, options = {}) {
    const target = localPath(source);
    if (!target || !owner || owner.isDestroyed?.()) return { ...FAILURE };
    let selected;
    try { selected = await access(owner, target, options, true); }
    catch (error) { return { ...FAILURE, ...(isMissingFile(error) ? { errorKey: MISSING_FILE_KEY } : {}) }; }
    if (!selected) return { ...FAILURE };
    const { state } = selected;
    const controller = new AbortController(), generation = state.generation;
    state.controllers.add(controller);
    const current = () => !controller.signal.aborted && state.generation === generation && selected.current();
    const thumbnail = options?.thumbnail !== false;
    const size = thumbnail ? THUMBNAIL_SIZE : PREVIEW_SIZE;
    const failure = (extra = {}) => {
      state.thumbnails.delete(target);
      return { ...FAILURE, ...extra };
    };
    try {
      return await withDecodeSlot(async () => {
        const canonical = selected.canonical;
        if (!canonical) await fileSystem.realpath(target);
        if (!canonical || !current() || await fileSystem.realpath(target) !== canonical) return failure();
        const before = await fileSystem.stat(canonical);
        if (!regularImage(before)) return failure();
        const file = await fileSystem.open(canonical, constants.O_RDONLY | (constants.O_NONBLOCK || 0) | (constants.O_NOFOLLOW || 0));
        try {
          const stat = await file.stat();
          if (!regularImage(stat) || !sameFile(before, stat) || await fileSystem.realpath(target) !== canonical) return failure();
          const cached = thumbnail && state.thumbnails.get(target);
          if (cached && cached.canonical === canonical && sameFile(cached.stat, stat) && current()) {
            // Revalidate the source on every request, including after history
            // navigation. A cached PNG cannot stand in for a missing file.
            if (!sameFile(stat, await file.stat()) || await fileSystem.realpath(target) !== canonical
                || !sameFile(stat, await fileSystem.stat(canonical)) || !current() || !await selected.verify()) return failure();
            state.thumbnails.delete(target);
            state.thumbnails.set(target, cached);
            return { ok: true, src: cached.src, path:canonical };
          }
          if (thumbnail) state.thumbnails.delete(target);
          const bytes = Buffer.alloc(stat.size);
          let offset = 0;
          while (offset < bytes.length) {
            const result = await file.read(bytes, offset, bytes.length - offset, offset);
            if (!result.bytesRead) return failure();
            offset += result.bytesRead;
          }
          const format = imageFormat(bytes);
          if (!format) return failure({ unsupported: true });
          if (!current()) return failure();
          const output = await decoder({ bytes, size, format, preserveAnimation: !thumbnail }, { signal: controller.signal });
          if (!current() || !sameFile(stat, await file.stat()) || await fileSystem.realpath(target) !== canonical || !sameFile(stat, await fileSystem.stat(canonical)) || !await selected.verify()) return failure();
          const src = previewImageSource(output, format, size, thumbnail);
          if (thumbnail) {
            state.thumbnails.delete(target);
            state.thumbnails.set(target, { canonical, stat, src });
            if (state.thumbnails.size > THUMBNAIL_CACHE_LIMIT) state.thumbnails.delete(state.thumbnails.keys().next().value);
          }
          return { ok: true, src, path:canonical };
        } finally { await file.close(); }
      }, controller.signal);
    } catch (error) { return failure(isMissingFile(error) ? {errorKey:MISSING_FILE_KEY} : {}); }
    finally { state.controllers.delete(controller); }
  }

  async function withAllowedFile(owner, source, maxBytes, work, textOptions, options = {}) {
    const target = localPath(source);
    if (!target || !owner || owner.isDestroyed?.()) return { ...DOCUMENT_FAILURE };
    let selected;
    try { selected = await access(owner, target, options); }
    catch (error) { return { ...DOCUMENT_FAILURE, ...(isMissingFile(error) ? { errorKey: MISSING_FILE_KEY } : {}) }; }
    if (!selected) return { ...DOCUMENT_FAILURE };
    const { state } = selected;
    const controller = new AbortController(), generation = state.generation;
    state.controllers.add(controller);
    const current = () => !controller.signal.aborted && state.generation === generation && selected.current();
    const statOnly = options.statOnly === true;
    const extension = kinds.extensionOf(selected.canonical);
    const allowEmpty = textOptions && (extension === "txt" || extension === "tex");
    const regular = stat => stat.isFile() && (statOnly || ((stat.size > 0 || allowEmpty) && stat.size <= maxBytes));
    try {
      // Acquire before reading bytes, not just before parsing: a burst of
      // attachment thumbnails must not allocate many 32 MiB buffers at once.
      return await withDecodeSlot(async () => {
      const canonical = selected.canonical;
      if (!canonical) await fileSystem.realpath(target);
      if (!canonical || !current() || await fileSystem.realpath(target) !== canonical) return { ...DOCUMENT_FAILURE };
      const before = await fileSystem.stat(canonical);
      if (!statOnly && before.isFile() && before.size > maxBytes) return current() && await selected.verify()
        ? {ok:true, path:canonical, kind:'limited', name:path.basename(canonical), noticeKey:'This file is too large for an inline preview. Open or save the original file.'} : { ...DOCUMENT_FAILURE };
      if (!regular(before)) return { ...DOCUMENT_FAILURE };
      const file = await fileSystem.open(canonical, constants.O_RDONLY | (constants.O_NONBLOCK || 0) | (constants.O_NOFOLLOW || 0));
      try {
        const stat = await file.stat();
        if (!regular(stat) || !sameFile(before, stat) || await fileSystem.realpath(target) !== canonical) return { ...DOCUMENT_FAILURE };
        if (statOnly) {
          if (!current() || !sameFile(stat, await file.stat()) || await fileSystem.realpath(target) !== canonical
              || !sameFile(stat, await fileSystem.stat(canonical)) || !await selected.verify()) return { ...DOCUMENT_FAILURE };
          const result = await work({ canonical, bytes: Buffer.alloc(0), textContent: null, current, signal: controller.signal });
          if (!current() || !await selected.verify()) return { ...DOCUMENT_FAILURE };
          return result?.ok ? { ...result, path: canonical } : result;
        }
        const textContent = textOptions ? await readTextPreview(file, stat, textOptions, extension) : null;
        const bytes = Buffer.alloc(textContent ? 0 : stat.size);
        let offset = 0;
        while (offset < bytes.length) {
          if (!current()) return { ...DOCUMENT_FAILURE };
          const result = await file.read(bytes, offset, Math.min(256 * 1024, bytes.length - offset), offset);
          if (!result.bytesRead) return { ...DOCUMENT_FAILURE };
          offset += result.bytesRead;
        }
        if (!current() || !sameFile(stat, await file.stat())
            || await fileSystem.realpath(target) !== canonical || !sameFile(stat, await fileSystem.stat(canonical))) {
          return { ...DOCUMENT_FAILURE };
        }
        const result = await work({ canonical, bytes, textContent, current, signal: controller.signal });
        if (!current() || !await selected.verify()) return { ...DOCUMENT_FAILURE };
        return result?.ok ? {...result, path:canonical} : result;
      } finally { await file.close(); }
      }, controller.signal);
    } catch (error) { return { ...DOCUMENT_FAILURE, ...(isMissingFile(error) ? {errorKey:MISSING_FILE_KEY} : {}) }; }
    finally { state.controllers.delete(controller); }
  }

  // Cross-platform first-page previews rasterize these bytes in the renderer
  // with pdf.js. No OS thumbnailer, converter or project-root restriction.
  async function readPdf(owner, source) {
    const result = await previewDocument(owner, source);
    if (!result?.ok) return result || { ...DOCUMENT_FAILURE };
    if (result.kind !== "pdf") return { ...DOCUMENT_FAILURE };
    return result;
  }

  async function previewDocument(owner, source, options = {}) {
    const target = localPath(source);
    const kind = kinds.kindFromName(target);
    if (kind === "pdf") {
      return withAllowedFile(owner, source, MAX_PDF_BYTES, async ({ canonical, bytes, current }) => {
        if (!looksLikePdf(bytes) || !current()) return { ...DOCUMENT_FAILURE };
        return { ok: true, kind: "pdf", name: path.basename(canonical), bytes };
      }, null, options);
    }
    if (kind === "office" || kind === "font") {
      return withAllowedFile(owner, source, MAX_PDF_BYTES, async ({ canonical, bytes, signal }) => {
        try {
          const content = await parseDocument({ extension: kinds.extensionOf(canonical), bytes }, { signal });
          if (!content?.kind) return { ...DOCUMENT_FAILURE };
          return { ...content, ok: true, name: path.basename(canonical) };
        } catch { return { ...DOCUMENT_FAILURE }; }
      }, null, options);
    }
    if (kind === "svg") {
      return withAllowedFile(owner, source, MAX_SVG_BYTES, async ({ canonical, bytes }) => {
        const text = decodeUtf8(bytes);
        if (text == null || /<!DOCTYPE|<!ENTITY/i.test(text)) return { ...DOCUMENT_FAILURE };
        return { ok: true, kind: "svg", name: path.basename(canonical), text };
      }, null, options);
    }
    if (kind === "text" && ["csv", "tsv"].includes(kinds.extensionOf(target))) {
      return withAllowedFile(owner, source, MAX_TEXT_BYTES, async ({ canonical, bytes }) => {
        const text = decodeUtf8(bytes);
        if (text == null) return { ...DOCUMENT_FAILURE };
        return { ...parseDelimitedTable(text, kinds.extensionOf(canonical)), ok: true, name: path.basename(canonical) };
      }, null, options);
    }
    if (kind === "text") {
      return withAllowedFile(owner, source, Number.MAX_SAFE_INTEGER, async ({ canonical, textContent }) => {
        return {
          ...textContent, ok: true, name: path.basename(canonical),
          language: kinds.languageFor(canonical),
        };
      }, options || {}, options);
    }
    if (kind === "media") {
      return withAllowedFile(owner, source, MAX_MEDIA_BYTES, async ({ canonical, bytes }) => {
        const content = await require('./content-renderer').renderMedia(kinds.extensionOf(canonical), bytes);
        return { ...content, ok: true, name: path.basename(canonical) };
      }, null, options);
    }
    if (kind === "html") {
      return withAllowedFile(owner, source, MAX_TEXT_BYTES, async ({ canonical, bytes }) => {
        const text = decodeUtf8(bytes);
        if (text == null) return { ...DOCUMENT_FAILURE };
        return { ok: true, kind: "page", name: path.basename(canonical), html: text };
      }, null, options);
    }
    if (kind === "mermaid") {
      return withAllowedFile(owner, source, 100000, async ({ canonical, bytes }) => {
        const text = decodeUtf8(bytes);
        if (text == null) return { ...DOCUMENT_FAILURE };
        return { ok: true, kind: "mermaid", name: path.basename(canonical), text };
      }, null, options);
    }
    // Unsupported types keep the ZIP file card: badge, name, path, Save.
    return withAllowedFile(owner, source, Number.MAX_SAFE_INTEGER, async ({ canonical }) => ({
      ok: true, kind: "fallback", name: path.basename(canonical), extension: kinds.extensionOf(canonical),
    }), null, { ...options, statOnly: true });
  }

  return { allowFiles, pickedFile, preview, readPdf, previewDocument, revoke };
}

module.exports = { createChatImagePreviews, imageFormat, MAX_IMAGE_BYTES, MAX_PDF_BYTES, MAX_TEXT_BYTES, MAX_SVG_BYTES, MAX_MEDIA_BYTES, THUMBNAIL_SIZE, PREVIEW_SIZE };
