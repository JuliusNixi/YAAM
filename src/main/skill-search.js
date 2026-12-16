const service = require("./engine-service");
const os = require("os");
const path = require("path");

const SKILL_FILE = "skill.md";

function currentUserHome(platformOs = os) {
  let username = "";
  let home = "";
  try {
    const info = platformOs.userInfo();
    username = String(info?.username || "");
    home = String(info?.homedir || "");
  } catch {
    /* fall back to homedir */
  }
  if (!home) {
    try { home = String(platformOs.homedir() || ""); } catch { home = ""; }
  }
  if (!username && home) username = path.basename(home);
  return { username, home };
}

function isSkillFileName(name) {
  return String(name || "").toLowerCase() === SKILL_FILE;
}

function isInsideHome(file, home) {
  if (!file || !home) return false;
  const resolved = path.resolve(file);
  const root = path.resolve(home);
  const rel = path.relative(root, resolved);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function findSkillFiles(home) {
  return service.call("skills.find", {home});
}

module.exports = {
  SKILL_FILE,
  currentUserHome,
  isSkillFileName,
  isInsideHome,
  findSkillFiles,
};
