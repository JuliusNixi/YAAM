const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { createGit, parseStatus, parseLog, parseBranches, parseRemotes, parseNameStatus, parseRefs, findGitExecutable, ERRORS } = require("../src/main/git");

let gitBinary = null;
try { gitBinary = execFileSync("git", ["--version"], { encoding: "utf8" }).trim(); } catch { gitBinary = null; }
const withGit = { skip: gitBinary ? false : "git is not installed" };

// A scratch project with an empty codebase folder and a throwaway identity.
async function project(t) {
  const root = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "YAAM-git-")));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  await fsp.mkdir(path.join(root, "codebase"));
  const home = path.join(root, "home");
  await fsp.mkdir(home);
  const env = { ...process.env, HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Tester", GIT_AUTHOR_EMAIL: "tester@example.com",
    GIT_COMMITTER_NAME: "Tester", GIT_COMMITTER_EMAIL: "tester@example.com" };
  const git = createGit({ getProjectRoot: () => root, env });
  const codebase = path.join(root, "codebase");
  const write = (rel, content) => { fs.mkdirSync(path.dirname(path.join(codebase, rel)), { recursive: true }); fs.writeFileSync(path.join(codebase, rel), content); };
  const raw = (args, cwd = codebase) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  return { root, codebase, git, env, write, raw, read: rel => fs.readFileSync(path.join(codebase, rel), "utf8"), exists: rel => fs.existsSync(path.join(codebase, rel)) };
}

test("porcelain formats are parsed into plain objects", () => {
  const status = parseStatus(["# branch.oid abc123", "# branch.head feature", "# branch.upstream origin/feature", "# branch.ab +2 -1",
    "1 M. N... 100644 100644 100644 aaa bbb src/a.c", "1 .M N... 100644 100644 100644 aaa bbb src/b.c", "1 MM N... 100644 100644 100644 aaa bbb both.txt",
    "2 R. N... 100644 100644 100644 aaa bbb R100 new name.txt", "old name.txt", "u UU N... 100644 100644 100644 100644 a b c conflict.txt", "? untracked file.md", "! ignored.log", ""].join("\0"));
  assert.deepEqual(status.branch, { name: "feature", detached: false, initial: false, oid: "abc123", upstream: "origin/feature", ahead: 2, behind: 1 });
  assert.deepEqual(status.staged, [{ path: "src/a.c", status: "M" }, { path: "both.txt", status: "M" }, { path: "new name.txt", status: "R", origPath: "old name.txt" }]);
  assert.deepEqual(status.unstaged, [{ path: "src/b.c", status: "M" }, { path: "both.txt", status: "M" }, { path: "untracked file.md", status: "U", untracked: true }]);
  assert.deepEqual(status.conflicts, [{ path: "conflict.txt", status: "!", code: "UU" }]);
  const initial = parseStatus("# branch.oid (initial)\0# branch.head (detached)\0");
  assert.deepEqual([initial.branch.initial, initial.branch.detached, initial.branch.name], [true, true, ""]);
  const log = parseLog(`${["a".repeat(40), "aaaaaaa", `${"b".repeat(40)} ${"c".repeat(40)}`, "Ada", "ada@x.y", "2026-09-22T10:00:00+02:00", "HEAD -> main, origin/main, tag: v1", "Merge it"].join("\u001f")}\u001e\n${["b".repeat(40), "bbbbbbb", "", "Bo", "bo@x.y", "2026-09-21T10:00:00+02:00", "", "Root"].join("\u001f")}\u001e\n`);
  assert.deepEqual(log.map(commit => [commit.short, commit.parents.length, commit.author, commit.subject, commit.refs]),
    [["aaaaaaa", 2, "Ada", "Merge it", [{ name: "main", kind: "head" }, { name: "origin/main", kind: "remote" }, { name: "v1", kind: "tag" }]], ["bbbbbbb", 0, "Bo", "Root", []]]);
  assert.deepEqual(parseRefs("HEAD, feature"), [{ name: "HEAD", kind: "head" }, { name: "feature", kind: "branch" }]);
  const branches = parseBranches([["refs/heads/main", "main", "abc", "origin/main", "[ahead 1, behind 2]", "*", "2026-01-01T00:00:00+00:00", "Subject"].join("\u001f"),
    ["refs/heads/old", "old", "def", "origin/old", "[gone]", "", "2025-01-01T00:00:00+00:00", "Old"].join("\u001f"),
    ["refs/remotes/origin/HEAD", "origin/HEAD", "abc", "", "", "", "", ""].join("\u001f"),
    ["refs/remotes/origin/main", "origin/main", "abc", "", "", "", "2026-01-01T00:00:00+00:00", "Subject"].join("\u001f")].join("\n"));
  assert.deepEqual(branches.local.map(branch => [branch.name, branch.current, branch.upstream, branch.ahead, branch.behind, branch.gone]), [["main", true, "origin/main", 1, 2, false], ["old", false, "origin/old", 0, 0, true]]);
  assert.deepEqual(branches.remote, [{ name: "origin/main", remote: "origin", branch: "main", oid: "abc", date: "2026-01-01T00:00:00+00:00", subject: "Subject" }]);
  assert.deepEqual(parseRemotes("origin\tgit@host:a/b.git (fetch)\norigin\tgit@host:a/b.git (push)\nmirror\thttps://x/y (push)\n"), [{ name: "origin", url: "git@host:a/b.git" }, { name: "mirror", url: "https://x/y" }]);
  assert.deepEqual(parseNameStatus("M\0a.txt\0R100\0old.txt\0new.txt\0A\0dir/b.txt\0"), [{ status: "M", path: "a.txt" }, { status: "R", path: "new.txt", origPath: "old.txt" }, { status: "A", path: "dir/b.txt" }]);
});

test("git is looked up on the PATH and in the usual places; the macOS stub counts only with the command line tools", () => {
  const found = new Set(["/opt/homebrew/bin/git", "/usr/bin/git", "C:\\Program Files\\Git\\cmd\\git.exe"]);
  const resolve = candidate => (found.has(candidate) ? candidate : null);
  assert.equal(findGitExecutable("darwin", {}, resolve, () => {}), "/opt/homebrew/bin/git");
  assert.equal(findGitExecutable("darwin", {}, candidate => (candidate === "/usr/bin/git" ? candidate : null), () => {}), "/usr/bin/git");
  assert.equal(findGitExecutable("darwin", {}, candidate => (candidate === "/usr/bin/git" ? candidate : null), () => { throw new Error("no tools"); }), null);
  assert.equal(findGitExecutable("win32", { ProgramFiles: "C:\\Program Files" }, resolve, () => {}), "C:\\Program Files\\Git\\cmd\\git.exe");
  assert.equal(findGitExecutable("linux", {}, () => null, () => {}), null);
});

test("without git or a repository every operation answers with a key instead of throwing", async (t) => {
  const { root } = await project(t);
  const none = createGit({ getProjectRoot: () => root, resolve: () => null });
  assert.deepEqual(await none.repository(), { ok: true, git: false, repository: false, errorKey: ERRORS.missing });
  assert.deepEqual(await none.status(), { ok: false, errorKey: ERRORS.missing });
  assert.deepEqual(await none.init(), { ok: false, errorKey: ERRORS.missing });
  const closed = createGit({ getProjectRoot: () => null });
  assert.deepEqual(await closed.repository(), { ok: false, errorKey: ERRORS.repository });
  assert.deepEqual(await closed.commit({ message: "x" }), { ok: false, errorKey: ERRORS.repository });
});

test("a repository is created in the codebase folder and its status, log and branches are read", withGit, async (t) => {
  const { root, codebase, git, write, exists } = await project(t);
  assert.deepEqual(await git.repository(), { ok: true, git: true, repository: false });
  assert.deepEqual(await git.status(), { ok: false, errorKey: ERRORS.repository });
  assert.deepEqual(await git.init(), { ok: true });
  assert.ok(exists(".git") && !fs.existsSync(path.join(root, ".git")), "the repository lives in codebase, not in the project");
  assert.deepEqual(await git.repository(), { ok: true, git: true, repository: true });
  let status = await git.status();
  assert.deepEqual([status.ok, status.branch.name, status.branch.initial, status.staged, status.unstaged, status.merging, status.stashes], [true, "main", true, [], [], false, 0]);
  assert.deepEqual(await git.log(), { ok: true, commits: [], more: false });
  write("src/main.c", "int main() {}\n");
  write("README.md", "# Demo\n");
  status = await git.status();
  assert.deepEqual(status.unstaged, [{ path: "README.md", status: "U", untracked: true }, { path: "src/main.c", status: "U", untracked: true }]);
  assert.deepEqual(await git.stage({ paths: ["src/main.c"] }), { ok: true, output: "" });
  status = await git.status();
  assert.deepEqual([status.staged, status.unstaged], [[{ path: "src/main.c", status: "A" }], [{ path: "README.md", status: "U", untracked: true }]]);
  const first = await git.commit({ message: "First commit\n\nWith a body." });
  assert.equal(first.ok, true);
  assert.match(first.hash, /^[0-9a-f]{40}$/);
  assert.deepEqual(await git.stageAll(), { ok: true, output: "" });
  write("src/main.c", "int main() { return 0; }\n");
  const second = await git.commit({ message: "Add README" });
  await git.stage({ paths: ["src/main.c"] });
  const third = await git.commit({ message: "Return zero" });
  const log = await git.log({ limit: 2 });
  assert.deepEqual([log.ok, log.more, log.commits.map(commit => commit.subject)], [true, true, ["Return zero", "Add README"]]);
  assert.deepEqual(log.commits[0].refs, [{ name: "main", kind: "head" }]);
  assert.deepEqual([log.commits[0].author, log.commits[0].email, log.commits[0].parents], ["Tester", "tester@example.com", [second.hash]]);
  assert.match(log.commits[0].date, /^\d{4}-\d{2}-\d{2}T/);
  const rest = await git.log({ skip: 2, limit: 2 });
  assert.deepEqual([rest.more, rest.commits.map(commit => [commit.hash, commit.parents])], [false, [[first.hash, []]]]);
  assert.deepEqual(await git.commitFiles({ hash: first.hash }), { ok: true, files: [{ status: "A", path: "src/main.c" }] });
  assert.deepEqual(await git.commitFiles({ hash: third.hash, parent: second.hash }), { ok: true, files: [{ status: "M", path: "src/main.c" }] });
  assert.deepEqual(await git.showFile({ rev: "HEAD", path: "src/main.c" }), { ok: true, missing: false, content: "int main() { return 0; }\n" });
  assert.deepEqual(await git.showFile({ rev: first.hash, path: "src/main.c" }), { ok: true, missing: false, content: "int main() {}\n" });
  assert.deepEqual(await git.showFile({ rev: first.hash, path: "README.md" }), { ok: true, missing: true, content: "" });
  write("src/main.c", "int main() { return 1; }\n");
  assert.deepEqual(await git.showFile({ rev: ":0", path: "src/main.c" }), { ok: true, missing: false, content: "int main() { return 0; }\n" });
  write("logo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
  await git.stageAll();
  assert.deepEqual(await git.showFile({ rev: ":0", path: "logo.png" }), { ok: false, errorKey: ERRORS.binary });
  const branches = await git.branches();
  assert.deepEqual([branches.ok, branches.local.map(branch => [branch.name, branch.current, branch.upstream]), branches.remote, branches.remotes], [true, [["main", true, ""]], [], []]);
  void codebase;
});

test("changes are staged, unstaged, discarded, stashed and restored; a rename and an empty message are handled", withGit, async (t) => {
  const { git, write, read, exists, raw } = await project(t);
  await git.init();
  write("a.txt", "a\n");
  write("b.txt", "b\n");
  await git.stageAll();
  assert.deepEqual(await git.commit({ message: "   " }), { ok: false, errorKey: ERRORS.message });
  await git.commit({ message: "base" });
  write("a.txt", "a2\n");
  write("c.txt", "c\n");
  fs.unlinkSync(path.join(t.name ? raw(["rev-parse", "--show-toplevel"]) : "", "b.txt"));
  let status = await git.status();
  assert.deepEqual(status.unstaged, [{ path: "a.txt", status: "M" }, { path: "b.txt", status: "D" }, { path: "c.txt", status: "U", untracked: true }]);
  assert.deepEqual(await git.stage({ paths: ["a.txt", "b.txt"] }), { ok: true, output: "" });
  status = await git.status();
  assert.deepEqual([status.staged, status.unstaged], [[{ path: "a.txt", status: "M" }, { path: "b.txt", status: "D" }], [{ path: "c.txt", status: "U", untracked: true }]]);
  assert.deepEqual(await git.unstage({ paths: ["b.txt"] }), { ok: true });
  status = await git.status();
  assert.deepEqual([status.staged, status.unstaged.map(item => item.path)], [[{ path: "a.txt", status: "M" }], ["b.txt", "c.txt"]]);
  assert.deepEqual(await git.unstage(), { ok: true });
  assert.deepEqual((await git.status()).staged, []);
  assert.deepEqual(await git.discard({ entries: [{ path: "b.txt" }, { path: "c.txt", untracked: true }] }), { ok: true });
  assert.deepEqual([read("b.txt"), exists("c.txt")], ["b\n", false]);
  assert.deepEqual((await git.status()).unstaged, [{ path: "a.txt", status: "M" }]);
  write("d.txt", "d\n");
  assert.deepEqual(await git.stash({ message: "wip" }), { ok: true, output: "Saved working directory and index state On main: wip" });
  status = await git.status();
  assert.deepEqual([status.unstaged, status.stashes, read("a.txt"), exists("d.txt")], [[], 1, "a\n", false]);
  assert.equal((await git.stashPop()).ok, true);
  status = await git.status();
  assert.deepEqual([status.unstaged.map(item => item.path), status.stashes, read("a.txt")], [["a.txt", "d.txt"], 0, "a2\n"]);
  assert.deepEqual(await git.discardAll(), { ok: true });
  status = await git.status();
  assert.deepEqual([status.unstaged, read("a.txt"), exists("d.txt")], [[], "a\n", false]);
  raw(["mv", "a.txt", "renamed.txt"]);
  status = await git.status();
  assert.deepEqual(status.staged, [{ path: "renamed.txt", status: "R", origPath: "a.txt" }]);
  const commit = await git.commit({ message: "rename" });
  assert.deepEqual(await git.commitFiles({ hash: commit.hash, parent: raw(["rev-parse", "HEAD~1"]) }), { ok: true, files: [{ status: "R", path: "renamed.txt", origPath: "a.txt" }] });
  const amended = await git.commit({ message: "rename it", amend: true });
  assert.equal((await git.log({ limit: 1 })).commits[0].subject, "rename it");
  assert.notEqual(amended.hash, commit.hash);
  // Before the first commit, unstaging forgets the paths.
  const fresh = await project(t);
  await fresh.git.init();
  fresh.write("x.txt", "x\n");
  await fresh.git.stageAll();
  assert.deepEqual(await fresh.git.unstage({ paths: ["x.txt"] }), { ok: true });
  assert.deepEqual((await fresh.git.status()).staged, []);
});

test("branches are created, switched, merged (fast-forward and with conflicts), aborted and deleted", withGit, async (t) => {
  const { git, write, read, raw } = await project(t);
  await git.init();
  write("shared.txt", "line\n");
  await git.stageAll();
  await git.commit({ message: "base" });
  assert.deepEqual(await git.createBranch({ name: "bad name" }), { ok: false, errorKey: ERRORS.branch });
  assert.deepEqual(await git.createBranch({ name: "-evil" }), { ok: false, errorKey: ERRORS.branch });
  assert.deepEqual(await git.createBranch({ name: "feature" }), { ok: true });
  assert.equal((await git.status()).branch.name, "feature");
  write("feature.txt", "f\n");
  await git.stageAll();
  await git.commit({ message: "feature work" });
  assert.deepEqual(await git.checkout({ branch: "main" }), { ok: true });
  assert.equal((await git.status()).branch.name, "main");
  const merged = await git.merge({ branch: "feature" });
  assert.deepEqual([merged.ok, merged.conflicts], [true, undefined]);
  assert.equal(read("feature.txt"), "f\n");
  let branches = await git.branches();
  assert.deepEqual(branches.local.map(branch => [branch.name, branch.current]), [["feature", false], ["main", true]], "branches are listed by name");
  assert.deepEqual(await git.deleteBranch({ name: "feature" }), { ok: true });
  // Two branches editing the same line conflict; the panel gets the conflict, not a failure.
  await git.createBranch({ name: "left" });
  write("shared.txt", "left\n");
  await git.stageAll();
  await git.commit({ message: "left" });
  await git.checkout({ branch: "main" });
  write("shared.txt", "right\n");
  await git.stageAll();
  await git.commit({ message: "right" });
  const conflict = await git.merge({ branch: "left" });
  assert.deepEqual([conflict.ok, conflict.conflicts], [true, true]);
  let status = await git.status();
  assert.deepEqual([status.merging, status.conflicts], [true, [{ path: "shared.txt", status: "!", code: "UU" }]]);
  assert.match(read("shared.txt"), /<<<<<<< HEAD/);
  assert.equal((await git.abortMerge()).ok, true);
  status = await git.status();
  assert.deepEqual([status.merging, status.conflicts, read("shared.txt")], [false, [], "right\n"]);
  const unmerged = await git.deleteBranch({ name: "left" });
  assert.equal(unmerged.ok, false);
  assert.match(unmerged.detail, /not fully merged/);
  assert.deepEqual(await git.deleteBranch({ name: "left", force: true }), { ok: true });
  const missing = await git.checkout({ branch: "nowhere" });
  assert.equal(missing.ok, false);
  assert.match(missing.detail, /pathspec 'nowhere' did not match|invalid reference/);
  branches = await git.branches();
  assert.deepEqual(branches.local.map(branch => branch.name), ["main"]);
  assert.equal(raw(["rev-parse", "--abbrev-ref", "HEAD"]), "main");
});

test("push publishes to a remote and pull brings its commits back; without a remote the key says so", withGit, async (t) => {
  const { root, git, write, raw, env } = await project(t);
  await git.init();
  write("a.txt", "a\n");
  await git.stageAll();
  await git.commit({ message: "base" });
  assert.deepEqual(await git.push(), { ok: false, errorKey: ERRORS.remote });
  const bare = path.join(root, "remote.git");
  execFileSync("git", ["-c", "init.defaultBranch=main", "init", "--bare", "-q", bare], { env });
  raw(["remote", "add", "origin", bare]);
  const pushed = await git.push();
  assert.equal(pushed.ok, true, JSON.stringify(pushed));
  let status = await git.status();
  assert.deepEqual([status.branch.upstream, status.branch.ahead, status.branch.behind], ["origin/main", 0, 0]);
  const branches = await git.branches();
  assert.deepEqual([branches.remote.map(branch => branch.name), branches.remotes.map(remote => remote.name), branches.local[0].upstream], [["origin/main"], ["origin"], "origin/main"]);
  // Someone else pushes from a clone: fetch shows it behind, pull takes it.
  const clone = path.join(root, "clone");
  execFileSync("git", ["clone", "-q", bare, clone], { env });
  fs.writeFileSync(path.join(clone, "b.txt"), "b\n");
  execFileSync("git", ["add", "b.txt"], { cwd: clone, env });
  execFileSync("git", ["commit", "-q", "-m", "from clone"], { cwd: clone, env });
  execFileSync("git", ["push", "-q"], { cwd: clone, env });
  assert.equal((await git.fetch()).ok, true);
  status = await git.status();
  assert.deepEqual([status.branch.ahead, status.branch.behind], [0, 1]);
  assert.equal((await git.pull()).ok, true);
  assert.deepEqual((await git.log({ limit: 1 })).commits[0].subject, "from clone");
  assert.ok(fs.existsSync(path.join(root, "codebase", "b.txt")));
  write("c.txt", "c\n");
  await git.stageAll();
  await git.commit({ message: "local" });
  assert.equal((await git.push()).ok, true);
  assert.equal(execFileSync("git", ["log", "-1", "--format=%s"], { cwd: bare, env, encoding: "utf8" }).trim(), "local");
  // A remote branch can be checked out as a tracking branch.
  execFileSync("git", ["checkout", "-q", "-b", "topic"], { cwd: clone, env });
  execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "topic"], { cwd: clone, env });
  execFileSync("git", ["push", "-q", "-u", "origin", "topic"], { cwd: clone, env });
  await git.fetch();
  assert.deepEqual(await git.checkout({ branch: "origin/topic", remote: true }), { ok: true });
  status = await git.status();
  assert.deepEqual([status.branch.name, status.branch.upstream], ["topic", "origin/topic"]);
});

test("paths outside the codebase, unsafe revisions and bad names are refused before git runs", withGit, async (t) => {
  const { git, write } = await project(t);
  await git.init();
  write("ok.txt", "x\n");
  assert.deepEqual(await git.stage({ paths: ["../secret"] }), { ok: false, errorKey: ERRORS.path });
  assert.equal((await git.stage({ paths: ["/etc/passwd"] })).ok, false, "an absolute path stays inside the codebase, where it does not exist");
  assert.deepEqual(await git.stage({ paths: [] }), { ok: false, errorKey: ERRORS.path });
  assert.deepEqual(await git.discard({ entries: [{ path: "../x" }] }), { ok: false, errorKey: ERRORS.path });
  assert.deepEqual(await git.showFile({ rev: "HEAD; rm -rf /", path: "ok.txt" }), { ok: false, errorKey: ERRORS.path });
  assert.deepEqual(await git.showFile({ rev: "--output=/tmp/x", path: "ok.txt" }), { ok: false, errorKey: ERRORS.path });
  assert.deepEqual(await git.commitFiles({ hash: "--all" }), { ok: false, errorKey: ERRORS.failed });
  assert.deepEqual(await git.merge({ branch: "--no-verify" }), { ok: false, errorKey: ERRORS.branch });
  assert.deepEqual(await git.checkout({ branch: "" }), { ok: false, errorKey: ERRORS.branch });
  assert.deepEqual(await git.deleteBranch({ name: "a..b" }), { ok: false, errorKey: ERRORS.branch });
  assert.deepEqual(await git.stage({ paths: ["ok.txt"] }), { ok: true, output: "" });
});
