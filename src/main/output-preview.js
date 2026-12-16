const fs = require("node:fs/promises");
const { constants } = require("node:fs");
const path = require("node:path");
const { fileURLToPath } = require("node:url");

const MAX_HTML_BYTES = 2 * 1024 * 1024;
const ERROR_KEY = "Could not load the preview.";

function within(root, target) {
  const relative = path.relative(root, target);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function localSource(source, root, platform = process.platform) {
  if (typeof source !== "string" || !source || source.length > 32768 || /[\u0000-\u001f\u007f]/.test(source)) throw new Error("Invalid path");
  const paths = platform === "win32" ? path.win32 : path.posix;
  let target = source.replace(/^sandbox:(?=\/(?!\/))/i, "");
  if (/^file:/i.test(target)) {
    const url = new URL(target);
    if (url.search || url.hash || url.hostname) throw new Error("Invalid file URL");
    target = fileURLToPath(url, { windows: platform === "win32" });
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(target) && !(platform === "win32" && /^[a-z]:[\\/]/i.test(target))) throw new Error("Invalid scheme");
  if (/^(?:\/\/|\\\\)/.test(target)) throw new Error("Network path");
  if (platform === "win32") {
    target = target.replace(/^\/(?=[a-z]:[\\/])/i, "");
    // A colon after the drive separator addresses an NTFS alternate stream.
    if (target.replace(/^[a-z]:/i, "").includes(":")) throw new Error("Invalid stream");
  }
  if (/[\u0000-\u001f\u007f]/.test(target) || !/\.html?$/i.test(target)) throw new Error("Not an HTML file");
  return paths.resolve(root, target);
}

function createOutputPreviews({ getProjectRoot, d3Path, getScopeRequest = () => null }) {
  const { renderArtifact } = require("./content-renderer");
  return async function loadOutputPreview(source, options = {}, ownerId) {
    const project = getProjectRoot();
    if (!project) return { ok: false, errorKey: ERROR_KEY };
    try {
      const result = await renderArtifact({root:project, source, conversationId:options?.conversationId,
        scopeRequest:getScopeRequest({project, conversationId:options?.conversationId, ownerId, source, attachment:options?.attachment}),
        options:{page:options?.page, offset:options?.offset, version:options?.version, thumbnail:options?.thumbnail === true}});
      if (getProjectRoot() !== project) return {ok:false, errorKey:ERROR_KEY};
      // A cited source file is not necessarily a project artifact. Preserve the
      // reference without attempting to publish files outside the project.
      if (!result.ok && result.detail === 'Outside project') return {ok:true, kind:'reference', html:'', d3:'', noticeKey:'Preview is only available for project files or this chat’s authorized attachments.'};
      if (result.ok && result.d3 && d3Path) result.d3 = await fs.readFile(d3Path, "utf8");
      return result;
    } catch { return {ok:false, errorKey:ERROR_KEY}; }
  };
}

function guardOutputPreviewNavigation(contents, allowPreview = () => false) {
  contents.on("will-frame-navigate", (event) => {
    // Offline widgets stay in srcdoc. Saved websites may navigate only through
    // their owning window's live, scoped protocol tickets.
    if (!event.isMainFrame && !["about:blank", "about:srcdoc"].includes(event.url) && !allowPreview(event.url)) event.preventDefault();
  });
}

module.exports = { createOutputPreviews, guardOutputPreviewNavigation, localSource, MAX_HTML_BYTES, ERROR_KEY };
