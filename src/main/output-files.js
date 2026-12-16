const fs = require("node:fs/promises");
const { constants } = require("node:fs");
const path = require("node:path");
const { fileURLToPath } = require("node:url");
const { parseDocumentInWorker } = require("./document-worker");
const { decodeImageInWorker, imageFormat, previewImageSource, MAX_IMAGE_BYTES } = require("./image-preview-decoder");
const kinds = require("../shared/chat-attachment-kinds");
const { readTextPreview } = require('./text-preview');
const { parseDelimitedTable } = require('./delimited-table');
const { MISSING_FILE_KEY, isMissingFile } = require('./preview-file-watch');
const { authorizePreview } = require('./content-renderer');
const { ARCHIVE_EXTENSIONS, openArchive } = require("./open-archive");

const OPEN_EXTENSIONS = Object.freeze([
  "xls", "xlsx", "doc", "docx", "ppt", "pptx", "pdf", "csv", "tsv", "txt", "md", "markdown", "rtf",
  "c", "h", "cc", "cpp", "cxx", "hpp", "json", "yaml", "yml", "toml", "css", "log", "tex",
  "png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "tif", "tiff", "heic",
  "ttf", "otf", ...kinds.HTML,
  "ods", "odt", "odp", ...Object.keys(kinds.MEDIA),
  ...ARCHIVE_EXTENSIONS,
]);
const openable = new Set(OPEN_EXTENSIONS);
const PREVIEW_EXTENSIONS = Object.freeze(kinds.previewExtensions());
const previewable = new Set(PREVIEW_EXTENSIONS);
const MAX_DOCUMENT_BYTES = 32 * 1024 * 1024;
const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_SVG_BYTES = 512 * 1024;
const PDF_MARK = Buffer.from("%PDF-");

function decodeUtf8(bytes) {
  if (!bytes.length || bytes.includes(0)) return null;
  const text = bytes.toString("utf8");
  if (text.includes("\u0000")) return null;
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function previewLimit(kind) {
  if (kind === "text" || kind === "html") return MAX_TEXT_BYTES;
  if (kind === "mermaid") return 100000;
  if (kind === "svg") return MAX_SVG_BYTES;
  if (kind === "image") return MAX_IMAGE_BYTES;
  return MAX_DOCUMENT_BYTES;
}

function within(root, target) {
  const relative = path.relative(root, target);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function localSource(source, root, platform = process.platform) {
  if (typeof source !== "string" || !source || source.length > 32768 || /[\u0000-\u001f\u007f]/.test(source)) throw new Error("Invalid file path");
  let target = source;
  if (/^sandbox:\/(?!\/)/i.test(target)) target = target.slice(8);
  if (/^file:/i.test(target)) {
    const url = new URL(target);
    if (url.search || url.hash || url.username || url.password || (url.hostname && url.hostname !== "localhost")) throw new Error("Invalid file URL");
    target = fileURLToPath(url, { windows: platform === "win32" });
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(target) && !(platform === "win32" && /^[a-z]:[\\/]/i.test(target))) {
    throw new Error("Unsupported file scheme");
  }
  if (/[\u0000-\u001f\u007f]/.test(target)) throw new Error("Invalid file path");
  if (platform === "win32" && /^\/[a-z]:[\\/]/i.test(target)) target = target.slice(1);
  const paths = platform === "win32" ? path.win32 : path.posix;
  if (platform === "win32" && (target.startsWith("\\\\") || target.startsWith("//") || /:/.test(target.slice(/^[a-z]:/i.test(target) ? 2 : 0)))) throw new Error("Invalid local Windows path");
  return paths.resolve(root, target);
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

function createOutputFiles({ getProjectRoot, openPath, openHtmlInBrowser, dialog, translate = (key) => key, defaultDirectory = () => "", parseDocument = parseDocumentInWorker, decoder = decodeImageInWorker, authorize = authorizePreview, getScopeRequest = () => null }) {
  // Reading/parsing is cancellable; all platforms display the same renderer UI.
  const previews = new Map();

  function closePreview(owner) {
    previews.get(owner)?.abort();
    previews.delete(owner);
  }

  async function authorizedTarget(project, candidate, options, ownerId) {
    const {conversationId, attachment} = options;
    const result = await authorize({root:project, source:candidate, conversationId,
      scopeRequest:getScopeRequest({project, conversationId, ownerId, source:candidate, attachment})});
    if (!result?.ok || typeof result.path !== 'string') {
      throw Object.assign(new Error('File is not authorized for this conversation'),
        result?.errorKey === MISSING_FILE_KEY ? {code:'ENOENT'} : {});
    }
    return result.path;
  }

  async function sourceFile(source, options = {}, ownerId) {
    const project = getProjectRoot();
    if (!project) throw new Error("No open project");
    const root = await fs.realpath(project);
    const lexicalRoot = path.resolve(project);
    const candidate = localSource(source, lexicalRoot);
    const conversationId = typeof options?.conversationId === 'string' ? options.conversationId : '';
    const outside = !within(lexicalRoot, candidate) && !within(root, candidate);
    // Chat-scoped access is resolved by the Python engine. No renderer path or
    // attachment label can grant an external file by itself.
    const scoped = Boolean(conversationId);
    if (outside && !scoped) throw new Error("Outside project");
    const scope = {conversationId, attachment: options?.attachment === true};
    const allowed = scoped ? await authorizedTarget(project, candidate, scope, ownerId) : null;
    const target = await fs.realpath(candidate);
    if (scoped ? target !== allowed : !within(root, target)) throw new Error("Outside project");
    const file = await fs.open(target, constants.O_RDONLY | (constants.O_NONBLOCK || 0) | (constants.O_NOFOLLOW || 0));
    try {
      const stat = await file.stat();
      if (!stat.isFile()) throw new Error("Not a regular file");
      const selected = { project, root, candidate, target, file, stat, scope, scoped, ownerId };
      await verifySource(selected);
      return selected;
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  async function verifySource(selected) {
    if (getProjectRoot() !== selected.project
      || await fs.realpath(selected.project) !== selected.root
      || await fs.realpath(selected.candidate) !== selected.target
      || await fs.realpath(selected.target) !== selected.target) throw new Error("Project or file changed");
    if (selected.scoped) {
      if (await authorizedTarget(selected.project, selected.candidate, selected.scope, selected.ownerId) !== selected.target) throw new Error('File authorization changed');
    } else if (!within(selected.root, selected.target)) throw new Error('Outside project');
    const current = await fs.stat(selected.target);
    if (!current.isFile() || !sameFile(current, selected.stat)
      || current.size !== selected.stat.size || current.mtimeMs !== selected.stat.mtimeMs) throw new Error("File changed");
  }

  return {
    closePreview,
    closePreviews() {
      for (const owner of previews.keys()) closePreview(owner);
    },

    async previewFile(owner, source, options = {}) {
      let selected;
      let controller;
      try {
        if (!owner || owner.isDestroyed?.()) throw new Error("Preview window unavailable");
        closePreview(owner);
        controller = new AbortController();
        previews.set(owner, controller);
        selected = await sourceFile(source, options, owner?.webContents?.id);
        const extension = path.extname(selected.target).slice(1).toLowerCase();
        const kind = kinds.kindFromName(selected.target);
        // No inline renderer: the same file card already used for .zip in chat.
        if (!previewable.has(extension) || !kind) {
          await verifySource(selected);
          if (controller.signal.aborted || previews.get(owner) !== controller || owner.isDestroyed?.()) throw new Error("Preview request expired");
          return { ok: true, path: selected.target, kind: "fallback", name: path.basename(selected.target), extension };
        }
        if (kind === 'text' && extension !== 'csv' && extension !== 'tsv') {
          const content = await readTextPreview(selected.file, selected.stat, options, extension);
          await verifySource(selected);
          if (controller.signal.aborted || previews.get(owner) !== controller || owner.isDestroyed?.()) throw new Error('Preview request expired');
          return {...content, ok:true, path:selected.target, name:path.basename(selected.target), extension, language:kinds.languageFor(selected.target)};
        }
        const limit = previewLimit(kind);
        if (!selected.stat.size) throw new Error("Invalid document size");
        if (selected.stat.size > limit) {
          await verifySource(selected);
          if (controller.signal.aborted || previews.get(owner) !== controller || owner.isDestroyed?.()) throw new Error('Preview request expired');
          return {ok:true, path:selected.target, kind:'limited', name:path.basename(selected.target), noticeKey:'This file is too large for an inline preview. Open or save the original file.'};
        }
        const bytes = Buffer.alloc(selected.stat.size);
        let offset = 0;
        while (offset < bytes.length) {
          if (controller.signal.aborted) throw new Error("Cancelled");
          const part = await selected.file.read(bytes, offset, Math.min(256 * 1024, bytes.length - offset), offset);
          if (!part.bytesRead) throw new Error("Incomplete document");
          offset += part.bytesRead;
        }
        let content;
        if (kind === "pdf") {
          if (!bytes.subarray(0, Math.min(1024, bytes.length)).includes(PDF_MARK)) throw new Error("Invalid PDF");
          content = { kind: "pdf", bytes };
        } else if (kind === "office" || kind === "font") {
          content = await parseDocument({ extension, bytes }, { signal: controller.signal });
        } else if (kind === "text") {
          const text = decodeUtf8(bytes);
          if (text == null) throw new Error("Invalid text file");
          content = extension === "csv" || extension === "tsv"
            ? parseDelimitedTable(text, extension)
            : { kind: "text", text, language: kinds.languageFor(selected.target), truncated: false };
        } else if (kind === "svg") {
          const text = decodeUtf8(bytes);
          if (text == null || /<!DOCTYPE|<!ENTITY/i.test(text)) throw new Error("Invalid SVG");
          content = { kind: "svg", text };
        } else if (kind === "media") {
          content = await require('./content-renderer').renderMedia(extension, bytes);
        } else if (kind === "html") {
          const text = decodeUtf8(bytes);
          if (text == null) throw new Error("Invalid text file");
          content = { kind: "page", html: text };
        } else if (kind === "mermaid") {
          const text = decodeUtf8(bytes);
          if (text == null) throw new Error("Invalid text file");
          content = { kind: "mermaid", text };
        } else if (kind === "image") {
          const format = imageFormat(bytes);
          if (!format) throw new Error("Unsupported image format");
          const output = await decoder({ bytes, size: 1600, format, preserveAnimation: true }, { signal: controller.signal });
          content = { kind: "image", src: previewImageSource(output, format, 1600) };
        } else throw new Error("File type cannot be previewed from the chat");
        await verifySource(selected);
        if (controller.signal.aborted || previews.get(owner) !== controller || owner.isDestroyed?.() || getProjectRoot() !== selected.project) {
          throw new Error("Preview request expired");
        }
        return { ...content, ok: true, path:selected.target, name: path.basename(selected.target), extension };
      } catch (error) {
        if (controller?.signal.aborted) return { ok: false, canceled: true };
        return { ok: false, errorKey: isMissingFile(error) ? MISSING_FILE_KEY : "Could not preview the file." };
      } finally {
        if (previews.get(owner) === controller) previews.delete(owner);
        await selected?.file.close();
      }
    },

    async openFile(source, options = {}, ownerId) {
      let selected;
      try {
        selected = await sourceFile(source, options, ownerId);
        const extension = path.extname(selected.target).slice(1).toLowerCase();
        if (!openable.has(extension)) throw new Error("File type cannot be opened from the chat");
        await verifySource(selected);
        if (kinds.HTML.includes(extension)) {
          await openHtmlInBrowser(selected.target);
          return { ok: true };
        }
        if (ARCHIVE_EXTENSIONS.includes(extension)) {
          await openArchive(selected, defaultDirectory() || require("node:os").tmpdir(), verifySource, openPath);
          return { ok: true };
        }
        const error = await openPath(selected.target);
        if (error) throw new Error(error);
        return { ok: true };
      } catch {
        return { ok: false, errorKey: "Could not open the file." };
      } finally {
        await selected?.file.close();
      }
    },

    async saveFile(owner, source, context = {}) {
      let selected;
      try {
        selected = await sourceFile(source, context, owner?.webContents?.id);
        const name = path.basename(selected.target);
        const extension = path.extname(name).slice(1).toLowerCase();
        const options = {
          title: translate("Save file"), buttonLabel: translate("Save"),
          defaultPath: path.join(defaultDirectory() || selected.root, name),
          properties: ["createDirectory", "showOverwriteConfirmation"],
        };
        if (/^[a-z0-9]{1,16}$/.test(extension)) options.filters = [{ name: extension.toUpperCase(), extensions: [extension] }];
        const destination = await dialog.showSaveDialog(owner, options);
        if (destination.canceled || !destination.filePath) return { ok: true, canceled: true };
        // A native dialog can remain open while the user changes project or an
        // LLM replaces its output. Revalidate before touching the chosen target.
        await verifySource(selected);
        let existing;
        try { existing = await fs.stat(destination.filePath); } catch (error) { if (error.code !== "ENOENT") throw error; }
        if (existing && sameFile(existing, selected.stat)) return { ok: true };
        const target = await fs.open(destination.filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o600);
        try {
          // Pin the validated source descriptor throughout the copy. A replaced
          // path cannot redirect Save to a file outside the open project.
          const buffer = Buffer.alloc(64 * 1024);
          let offset = 0;
          while (offset < selected.stat.size) {
            const { bytesRead } = await selected.file.read(buffer, 0, Math.min(buffer.length, selected.stat.size - offset), offset);
            if (!bytesRead) throw new Error("Source file changed during Save");
            let written = 0;
            while (written < bytesRead) {
              const result = await target.write(buffer, written, bytesRead - written, offset + written);
              if (!result.bytesWritten) throw new Error("Could not write output file");
              written += result.bytesWritten;
            }
            offset += bytesRead;
          }
        } finally { await target.close(); }
        return { ok: true };
      } catch {
        return { ok: false, errorKey: "Could not save the file." };
      } finally {
        await selected?.file.close();
      }
    },
  };
}

module.exports = { createOutputFiles, OPEN_EXTENSIONS, PREVIEW_EXTENSIONS, MAX_DOCUMENT_BYTES, localSource };
