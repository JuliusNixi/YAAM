const path = require("node:path");
const service = require("./engine-service");
const { QUERIES, ACTIONS } = require("./git-ipc");
const ERRORS = {
  missing: "Git is not installed.",
  failed: "The Git command failed.",
  repository: "There is no Git repository in the codebase folder.",
  path: "Could not open the file.",
  branch: "The branch name is not valid.",
  remote: "No remote is configured.",
  message: "The commit message is empty.",
  binary: "Binary files cannot be opened in the editor.",
  large: "The file is too large to open in the editor.",
};


function findGitExecutable(platform, env, resolve, exec) {
  const candidates = service.callSync("git.candidates", {platform, env});
  for (const candidate of candidates) {
    const file = resolve(candidate);
    if (!file) continue;
    if (platform === "darwin" && file === "/usr/bin/git") {
      try { exec("xcode-select", ["-p"], { timeout: 3000 }); } catch { continue; }
    }
    return file;
  }
  return null;
}


function createGit({getProjectRoot, env, resolve} = {}) {
  const root = () => {
    const project = getProjectRoot();
    return project ? path.join(project, "codebase") : null;
  };
  const api = {root, ERRORS, executable: () => service.callSync("git.executable")};
  const unavailable = resolve ? !resolve("git") : false;
  for (const action of [...QUERIES, ...ACTIONS]) {
    api[action] = payload => service.call("git.execute", {root: getProjectRoot(), action, payload, env, unavailable});
  }
  return api;
}

const parsers = {};
for (const name of ["parseStatus", "parseLog", "parseBranches", "parseRemotes", "parseNameStatus", "parseRefs"]) {
  parsers[name] = text => service.callSync("git." + name, {text});
}
module.exports = {createGit, findGitExecutable, ERRORS, ...parsers};
