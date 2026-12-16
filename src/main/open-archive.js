const fs = require("node:fs/promises");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { ENGINE_CWD } = require("./paths");
const { cliEnv } = require("../shared/connectors");

const ARCHIVE_EXTENSIONS = Object.freeze(["zip", "rar", "7z", "tar", "gz", "tgz"]);

async function openExtractedFolder(selected, parent, verifySource, openPath, extract) {
  const stem = Array.from(path.parse(selected.target).name).slice(0, 48).join("");
  await fs.mkdir(parent, {recursive:true});
  const folder = await fs.mkdtemp(path.join(parent, stem + "-"));
  try {
    await extract(folder);
    await verifySource(selected);
    const error = await openPath(folder);
    if (error) throw new Error(error);
  } catch (error) {
    await fs.rm(folder, {recursive:true, force:true});
    throw error;
  }
}

async function openArchive(selected, parent, verifySource, openPath) {
  if (path.extname(selected.target).toLowerCase() === ".zip") {
    return require("./open-zip").openZip(selected, parent, verifySource, openPath);
  }
  const python = await require("./engine").resolvePythonAsync();
  if (!python) throw new Error("Python archive decoder unavailable");
  return openExtractedFolder(selected, parent, verifySource, openPath, folder =>
    new Promise((resolve, reject) => {
      // Stdin is the pinned regular file, so a decoder can seek without reopening a path.
      const child = spawn(python, ["-I", "-B", path.join(ENGINE_CWD, "engine", "extract_archive.py"),
        folder, path.basename(selected.target)], {
        cwd: ENGINE_CWD, env: cliEnv({ engineRoot: ENGINE_CWD }), stdio: [selected.file.fd, "ignore", "ignore"], windowsHide: true,
      });
      child.once("error", reject);
      child.once("close", code => code === 0 ? resolve() : reject(new Error("Archive extraction failed")));
    }));
}

module.exports = { ARCHIVE_EXTENSIONS, openExtractedFolder, openArchive };
