const fs = require("fs");
const path = require("path");

function isExecutable(file) {
  try {
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function which(cmd) {
  const pathEnv = process.env.PATH || "";
  const exts =
    process.platform === "win32"
      ? String(process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .filter(Boolean)
      : [""];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const full = path.join(dir, cmd + ext);
      if (isExecutable(full)) {
        try {
          return fs.realpathSync(full);
        } catch {
          return full;
        }
      }
    }
  }
  return null;
}

function resolveCandidate(item) {
  if (!item) return null;
  const text = String(item);
  const abs =
    text.includes(path.sep) ||
    (process.platform === "win32" && /^[A-Za-z]:/.test(text));
  if (abs) {
    if (!isExecutable(text)) return null;
    try {
      return fs.realpathSync(text);
    } catch {
      return text;
    }
  }
  return which(text);
}

function listShells() {
  return require("../main/engine-service").callSync("shells.list");
}

function listShellsAsync() {
  return require("../main/engine-service").call("shells.list");
}

module.exports = { listShells, listShellsAsync, resolveCandidate };
