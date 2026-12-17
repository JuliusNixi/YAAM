/* End-to-end test of the Git panel of the Code section in the real
 * application: real main process, preload, IPC, git and Monaco, inside an
 * isolated HOME and a scratch project (see code-editor-app.cjs). The window
 * stays hidden; the repository, its remote and the clone live in the scratch
 * folder and are deleted at the end.
 * Run: npm run build:css && node_modules/.bin/electron tests/code-git.electron.cjs
 * YAAM_CODE_TEST_FILTER selects tests by name (regular expression);
 * YAAM_CODE_ARTIFACT_DIR receives the screenshots.
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

// The app's git commands inherit this identity; the scratch HOME has no config.
Object.assign(process.env, { GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Tester", GIT_AUTHOR_EMAIL: "tester@example.com", GIT_COMMITTER_NAME: "Tester", GIT_COMMITTER_EMAIL: "tester@example.com" });
const { launch } = require("./code-editor-app.cjs");

const filter = process.env.YAAM_CODE_TEST_FILTER ? new RegExp(process.env.YAAM_CODE_TEST_FILTER) : null;
const artifacts = process.env.YAAM_CODE_ARTIFACT_DIR || os.tmpdir();
const failures = [];
const files = { "src/main.py": "print('ciao')\n", "docs/guide.md": "# Guide\n", "docs/notes.txt": "first note\n" };

const app = launch({ files });
const { page, until, wait, native } = app;
let win;
const git = (args, cwd = app.codebase) => execFileSync("git", args, { cwd, env: process.env, encoding: "utf8" }).trim();

async function test(name, run) {
  if (filter && !filter.test(name)) return;
  try { native.dialogs.length = 0; native.dialogResponses.length = 0; await run(); process.stdout.write(`PASS ${name}\n`); }
  catch (error) {
    failures.push(name);
    process.stdout.write(`FAIL ${name}: ${error.stack}\n`);
    try { await app.screenshot(path.join(artifacts, `YAAM-git-failure-${failures.length}.png`)); } catch { /* window gone */ }
  }
}

// Helpers living in the page. They only read the DOM and the public Monaco API.
function pageHelpers() {
  const text = element => (element ? element.textContent.trim() : "");
  const visible = element => Boolean(element && element.checkVisibility());
  const rows = id => [...document.querySelectorAll(`#${id} .code-git-row`)].map(row => ({ path: row.dataset.gitPath, status: row.dataset.gitStatus || "", kind: row.dataset.gitKind || "" }));
  window.fx = {
    row: rel => [...document.querySelectorAll("#code-explorer-list [data-kb-path]")].find(row => row.dataset.kbPath === rel) || null,
    panes: () => [...document.querySelectorAll("#code-layout .code-pane")],
    diffPane: () => document.querySelector("#code-layout .code-diff-pane"),
    diff() {
      const pane = window.fx.diffPane();
      if (!pane) return null;
      const editor = monaco.editor.getDiffEditors().find(item => pane.contains(item.getContainerDomNode()));
      const model = editor?.getModel();
      return { title: text(pane.querySelector(".code-pane-title")), folder: text(pane.querySelector(".code-pane-folder")), original: model?.original.getValue() ?? null, modified: model?.modified.getValue() ?? null,
        language: model?.modified.getLanguageId() || "", readOnly: editor?.getModifiedEditor().getOption(monaco.editor.EditorOption.readOnly) };
    },
    git() {
      const root = document.getElementById("code-git");
      return {
        visible: visible(root), collapsed: root.classList.contains("is-collapsed"), busy: root.getAttribute("aria-busy") === "true",
        note: text(document.querySelector("#code-git-body > .code-git-note:not(.hidden)")), init: visible(document.getElementById("code-git-init")),
        badge: visible(document.getElementById("code-git-branch")) ? text(document.getElementById("code-git-branch-name")) : null, sync: text(document.getElementById("code-git-branch-sync")),
        badgeTitle: document.getElementById("code-git-branch").title, commitBox: visible(document.querySelector(".code-git-commit-box")), message: document.getElementById("code-git-message")?.value ?? "",
        error: text(document.querySelector(".code-git-error:not(.hidden)")), banner: visible(document.querySelector(".code-git-banner")),
        sections: [...document.querySelectorAll("#code-git-body .code-git-section")].map(section => ({ id: section.id, title: text(section.querySelector(".code-git-section-head > span:nth-child(2)")), count: text(section.querySelector(".code-git-count")), collapsed: section.classList.contains("is-collapsed") })),
        conflicts: rows("code-git-conflicts"), staged: rows("code-git-staged"), changes: rows("code-git-changes"),
        branches: [...document.querySelectorAll("#code-git-branches .code-git-branch-row")].map(row => ({ name: row.dataset.gitBranch, current: row.classList.contains("is-current"), remote: row.dataset.gitRemote === "true", track: text(row.querySelector(".code-git-track")) })),
        commits: [...document.querySelectorAll("#code-git-commits .code-git-commit")].map(commit => ({ hash: commit.dataset.gitHash, subject: text(commit.querySelector(".code-git-commit-subject")), meta: text(commit.querySelector(".code-git-commit-meta > span:first-child")),
          refs: [...commit.querySelectorAll(".code-git-ref")].map(ref => [ref.textContent, ref.className.replace("code-git-ref ", "")]), open: commit.classList.contains("is-open"), files: [...commit.querySelectorAll(".code-git-commit-files .code-git-row")].map(row => ({ path: row.dataset.gitPath, status: text(row.querySelector(".code-git-row-status")) })) })),
        loadMore: visible(document.getElementById("code-git-load-more")), noChanges: text(document.querySelector("#code-git-changes .code-git-note")),
        menu: !document.getElementById("code-git-menu").classList.contains("hidden") ? [...document.querySelectorAll("#code-git-menu button")].map(button => [button.dataset.gitAction, text(button)]) : null,
        dialog: document.getElementById("code-git-dialog").open,
      };
    },
    changeRow: (rel, kind) => document.querySelector(`.code-git-row[data-git-path="${rel}"][data-git-kind="${kind}"]`),
    rowAction: (rel, kind, action) => { const row = window.fx.changeRow(rel, kind); const button = row?.querySelector(`[data-git-action="${action}"]`); if (!button) throw new Error(`No ${action} action on ${rel}`); button.click(); },
    sectionAction: (id, action) => { const button = document.querySelector(`#${id} .code-git-section-head [data-git-action="${action}"]`); if (!button) throw new Error(`No ${action} action in ${id}`); button.click(); },
    branchRow: name => document.querySelector(`.code-git-branch-row[data-git-branch="${name}"]`),
    commitRow: index => document.querySelectorAll("#code-git-commits .code-git-commit-row")[index] || null,
    menuItem: action => { const button = document.querySelector(`#code-git-menu [data-git-action="${action}"]`); if (!button) throw new Error(`No menu item ${action}`); button.click(); },
    async until(check, label = "page condition", timeout = 15000) {
      const started = performance.now();
      for (;;) {
        const value = await check();
        if (value) return value;
        if (performance.now() - started > timeout) throw new Error(`Timed out waiting for ${label}`);
        await new Promise(resolve => setTimeout(resolve, 30));
      }
    },
    async setMessage(value) { const input = document.getElementById("code-git-message"); input.value = value; input.dispatchEvent(new Event("input", { bubbles: true })); },
    async dialogSubmit(value) {
      const dialog = document.getElementById("code-git-dialog");
      await window.fx.until(() => dialog.open, "the Git dialog");
      const input = document.getElementById("code-git-dialog-input");
      input.value = value;
      document.getElementById("code-git-form").requestSubmit();
    },
    rgb(color) { const canvas = document.createElement("canvas"); canvas.width = canvas.height = 1; const context = canvas.getContext("2d"); context.fillStyle = color; context.fillRect(0, 0, 1, 1); return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3).join(","); },
  };
}

const state = () => JSON.parse(fs.readFileSync(path.join(app.project, "YAAM-data", "editor", "code-editor.json"), "utf8"));
const gitState = () => page("window.fx.git()");
const untilGit = (check, label, timeout) => until(async () => { const info = await gitState(); return check(info) ? info : null; }, label, timeout);
const busyDone = () => until(async () => !(await gitState()).busy, "the panel to finish");

async function main() {
  win = await app.start();
  await page(`(${pageHelpers})()`);
  await page(`document.getElementById("nav-code").click()`);
  await until(() => page(`window.fx.row("src") && typeof monaco === "object" && document.getElementById("code-git-body").childElementCount > 0`), "the Code section");

  await test("the sidebar has a Git panel under the files, offering to initialize a repository when the codebase has none", async () => {
    const info = await untilGit(git => git.note, "the Git note");
    assert.deepEqual([info.visible, info.note, info.init, info.badge, info.commitBox, info.sections], [true, "There is no Git repository in the codebase folder.", true, null, false, []]);
    const layout = await page(`(() => { const files = document.getElementById("code-files").getBoundingClientRect(), git = document.getElementById("code-git").getBoundingClientRect(), side = document.getElementById("code-explorer").getBoundingClientRect();
      return { below: files.bottom <= git.top, inside: git.left >= side.left && git.right <= side.right, icon: getComputedStyle(document.querySelector("#code-git .code-git-icon")).maskImage, title: document.querySelector("#code-git .chat-history-label").textContent,
        more: document.getElementById("code-git-more").getAttribute("aria-label"), height: git.height }; })()`);
    assert.deepEqual([layout.below, layout.inside, layout.title, layout.more], [true, true, "Git", "More actions"]);
    assert.match(layout.icon, /icons\/git\/git\.png/);
    assert.ok(layout.height > 60);
    assert.ok(!fs.existsSync(path.join(app.codebase, ".git")));
  });

  await test("initializing creates the repository in codebase; the files appear as untracked changes with icons and status letters", async () => {
    await page(`document.getElementById("code-git-init").click()`);
    const info = await untilGit(git => git.badge === "main" && git.changes.length === 3, "the new repository");
    assert.ok(fs.existsSync(path.join(app.codebase, ".git")) && !fs.existsSync(path.join(app.project, ".git")), "the repository lives in codebase");
    assert.deepEqual([info.note, info.init, info.commitBox, info.sync], ["", false, true, ""]);
    assert.deepEqual(info.changes, [{ path: "docs/guide.md", status: "U", kind: "unstaged" }, { path: "docs/notes.txt", status: "U", kind: "unstaged" }, { path: "src/main.py", status: "U", kind: "unstaged" }]);
    assert.deepEqual(info.sections.map(section => [section.id, section.title, section.count]), [["code-git-changes", "Changes", "3"], ["code-git-branches", "Branches", "1"], ["code-git-commits", "Commits", "0"]]);
    assert.deepEqual(info.branches, [{ name: "main", current: true, remote: false, track: "" }]);
    assert.deepEqual([info.commits, info.badgeTitle], [[], "Not published yet"]);
    assert.equal(await page(`document.querySelector("#code-git-commits .code-git-note").textContent`), "No commits yet.");
    const icons = await page(`[...document.querySelectorAll("#code-git-changes .code-git-row")].map(row => [row.querySelector(".code-file-icon").dataset.icon, getComputedStyle(row.querySelector(".code-git-row-status")).color !== getComputedStyle(row).color])`);
    assert.deepEqual(icons, [["markdown", true], ["text", true], ["python", true]]);
  });

  let first;
  await test("changes are staged and unstaged from the rows and the section header, and a commit records them in the history", async () => {
    await page(`window.fx.rowAction("src/main.py", "unstaged", "stage")`);
    let info = await untilGit(git => git.staged.length === 1, "one staged file");
    assert.deepEqual([info.staged, info.changes.map(row => row.path)], [[{ path: "src/main.py", status: "A", kind: "staged" }], ["docs/guide.md", "docs/notes.txt"]]);
    assert.deepEqual(info.sections.map(section => [section.id, section.count]), [["code-git-staged", "1"], ["code-git-changes", "2"], ["code-git-branches", "1"], ["code-git-commits", "0"]]);
    await page(`window.fx.rowAction("src/main.py", "staged", "unstage")`);
    info = await untilGit(git => git.staged.length === 0 && git.changes.length === 3, "the file unstaged");
    await page(`window.fx.sectionAction("code-git-changes", "stage")`);
    info = await untilGit(git => git.staged.length === 3, "everything staged");
    assert.deepEqual(info.staged.map(row => [row.path, row.status]), [["docs/guide.md", "A"], ["docs/notes.txt", "A"], ["src/main.py", "A"]]);
    await page(`document.getElementById("code-git-commit").click()`);
    info = await untilGit(git => git.error, "the empty-message error");
    assert.equal(info.error, "The commit message is empty.");
    await page(`window.fx.setMessage("First commit\\n\\nWith a body.")`);
    await page(`document.getElementById("code-git-commit").click()`);
    info = await untilGit(git => git.commits.length === 1 && !git.staged.length && git.message === "", "the commit and its form reset");
    first = info.commits[0];
    assert.deepEqual([first.subject, first.refs, info.message, info.error, info.noChanges], ["First commit", [["main", "is-head"]], "", "", "No changes."]);
    assert.match(first.hash, /^[0-9a-f]{40}$/);
    assert.match(first.meta, /^Tester · /);
    assert.equal(git(["log", "-1", "--format=%s%n%n%b"]), "First commit\n\nWith a body.");
    assert.equal(git(["status", "--porcelain"]), "");
    assert.deepEqual(info.sections.map(section => [section.id, section.count]), [["code-git-changes", "0"], ["code-git-branches", "1"], ["code-git-commits", "1"]]);
  });

  await test("a changed file opens a read-only comparison panel; commits expand to their files, compared with the parent", async () => {
    fs.writeFileSync(path.join(app.codebase, "src", "main.py"), "print('ciao')\nprint('mondo')\n");
    const info = await untilGit(git => git.changes.some(row => row.path === "src/main.py" && row.status === "M"), "the modification to be noticed");
    assert.deepEqual(info.changes, [{ path: "src/main.py", status: "M", kind: "unstaged" }]);
    await page(`window.fx.changeRow("src/main.py", "unstaged").click()`);
    let diff = await until(() => page(`(() => { const diff = window.fx.diff(); return diff && diff.original !== null ? diff : null; })()`), "the comparison panel");
    assert.deepEqual(diff, { title: "main.py", folder: "src · Staging area ↔ Working tree", original: "print('ciao')\n", modified: "print('ciao')\nprint('mondo')\n", language: "python", readOnly: true });
    assert.equal(await page(`window.fx.panes().length`), 1, "the comparison is the only panel");
    assert.equal(await page(`document.querySelector(".code-git-row.is-selected")?.dataset.gitPath`), "src/main.py");
    // Stage it: the staged row compares HEAD with the staging area.
    await page(`window.fx.rowAction("src/main.py", "unstaged", "stage")`);
    await untilGit(git => git.staged.length === 1, "staged");
    await page(`window.fx.changeRow("src/main.py", "staged").click()`);
    diff = await until(() => page(`(() => { const diff = window.fx.diff(); return diff && diff.folder.includes("HEAD") ? diff : null; })()`), "the staged comparison");
    assert.deepEqual([diff.folder, diff.original, diff.modified], ["src · HEAD ↔ Staging area", "print('ciao')\n", "print('ciao')\nprint('mondo')\n"]);
    assert.equal(await page(`window.fx.panes().length`), 1, "the comparison panel is reused");
    await page(`window.fx.rowAction("src/main.py", "staged", "unstage")`);
    await untilGit(git => git.staged.length === 0 && git.changes.length === 1, "unstaged again");
    // The first commit added the file: its comparison starts from nothing.
    await page(`window.fx.commitRow(0).click()`);
    const opened = await untilGit(git => git.commits[0]?.files.length === 3, "the files of the commit");
    assert.deepEqual(opened.commits[0].files, [{ path: "docs/guide.md", status: "A" }, { path: "docs/notes.txt", status: "A" }, { path: "src/main.py", status: "A" }]);
    await page(`document.querySelector('#code-git-commits .code-git-commit-files .code-git-row[data-git-path="src/main.py"]').click()`);
    diff = await until(() => page(`(() => { const diff = window.fx.diff(); return diff && diff.folder.includes(${JSON.stringify(first.hash.slice(0, 7))}) ? diff : null; })()`), "the commit comparison");
    assert.deepEqual([diff.folder, diff.original, diff.modified], [`src · ${first.hash.slice(0, 7)}`, "", "print('ciao')\n"]);
    await page(`window.fx.commitRow(0).click()`);
    await untilGit(git => !git.commits[0].open, "the commit folded");
    await page(`window.fx.diffPane().querySelector(".chat-pane-close").click()`);
    await until(() => page(`!window.fx.diffPane()`), "the comparison closed");
  });

  await test("discarding asks first and restores the file; stashing puts the changes aside and pop brings them back", async () => {
    native.dialogResponses.push("No");
    await page(`window.fx.rowAction("src/main.py", "unstaged", "discard")`);
    await until(() => native.dialogs.length === 1, "the question");
    assert.deepEqual([native.dialogs[0].title, native.dialogs[0].message], ["Discard changes", "Discard the changes to main.py?"]);
    await wait(300);
    assert.equal(fs.readFileSync(path.join(app.codebase, "src", "main.py"), "utf8"), "print('ciao')\nprint('mondo')\n", "No keeps the change");
    await page(`document.getElementById("code-git-more").click()`);
    let info = await untilGit(git => git.menu, "the actions menu");
    assert.deepEqual(info.menu.map(item => item[0]), ["fetch", "pull", "push", "new-branch", "stash", "amend"]);
    await page(`window.fx.menuItem("stash")`);
    await page(`window.fx.dialogSubmit("wip")`);
    info = await untilGit(git => git.changes.length === 0 && !git.busy, "the stash");
    assert.equal(fs.readFileSync(path.join(app.codebase, "src", "main.py"), "utf8"), "print('ciao')\n");
    assert.equal(git(["stash", "list"]).split("\n").length, 1);
    await page(`document.getElementById("code-git-more").click()`);
    info = await untilGit(git => git.menu, "the actions menu");
    assert.ok(info.menu.some(item => item[0] === "stash-pop"), "pop is offered while a stash exists");
    await page(`window.fx.menuItem("stash-pop")`);
    info = await untilGit(git => git.changes.length === 1 && !git.busy, "the stash popped");
    assert.equal(fs.readFileSync(path.join(app.codebase, "src", "main.py"), "utf8"), "print('ciao')\nprint('mondo')\n");
    native.dialogResponses.push("Yes");
    await page(`window.fx.rowAction("src/main.py", "unstaged", "discard")`);
    await untilGit(git => git.changes.length === 0 && !git.busy, "the discard");
    assert.equal(fs.readFileSync(path.join(app.codebase, "src", "main.py"), "utf8"), "print('ciao')\n", "Yes restores the file");
  });

  await test("branches are created, switched, merged and deleted from the panel; conflicts are shown and the merge can be aborted", async () => {
    await page(`window.fx.sectionAction("code-git-branches", "plus")`);
    await page(`window.fx.dialogSubmit("feature")`);
    let info = await untilGit(git => git.badge === "feature" && !git.busy, "the new branch");
    assert.deepEqual(info.branches, [{ name: "feature", current: true, remote: false, track: "" }, { name: "main", current: false, remote: false, track: "" }]);
    fs.writeFileSync(path.join(app.codebase, "docs", "guide.md"), "# Guide\n\nMore.\n");
    await untilGit(git => git.changes.length === 1, "the change on the branch");
    await page(`window.fx.sectionAction("code-git-changes", "stage")`);
    await untilGit(git => git.staged.length === 1, "staged");
    await page(`window.fx.setMessage("feature work")`);
    await page(`document.getElementById("code-git-commit").click()`);
    info = await untilGit(git => git.commits.length === 2 && !git.busy, "the branch commit");
    assert.deepEqual(info.commits.map(commit => [commit.subject, commit.refs.map(ref => ref[0])]), [["feature work", ["feature"]], ["First commit", ["main"]]]);
    await page(`window.fx.branchRow("main").click()`);
    info = await untilGit(git => git.badge === "main" && !git.busy, "main checked out");
    assert.equal(fs.readFileSync(path.join(app.codebase, "docs", "guide.md"), "utf8"), "# Guide\n", "the working tree follows the branch");
    assert.deepEqual(info.commits.map(commit => commit.subject), ["First commit"]);
    // Merge through the actions menu: a submenu lists the other branches.
    await page(`document.getElementById("code-git-more").click()`);
    await untilGit(git => git.menu, "the actions menu");
    await page(`window.fx.menuItem("merge")`);
    info = await untilGit(git => git.menu && git.menu.some(item => item[0] === "merge:feature"), "the branch list");
    native.dialogResponses.push("Yes");
    await page(`window.fx.menuItem("merge:feature")`);
    await until(() => native.dialogs.length === 1, "the merge question");
    assert.deepEqual([native.dialogs[0].title, native.dialogs[0].message], ["Merge branch", "Merge feature into main?"]);
    info = await untilGit(git => git.commits.length === 2 && !git.busy, "the fast-forward merge");
    assert.deepEqual(info.commits[0].refs.map(ref => ref[0]).sort(), ["feature", "main"]);
    assert.equal(fs.readFileSync(path.join(app.codebase, "docs", "guide.md"), "utf8"), "# Guide\n\nMore.\n");
    native.dialogResponses.push("Yes");
    await page(`window.fx.branchRow("feature").querySelector('[data-git-action="delete"]').click()`);
    await until(() => native.dialogs.length === 2, "the delete question");
    assert.equal(native.dialogs[1].message, "Delete branch feature?");
    info = await untilGit(git => git.branches.length === 1 && !git.busy, "the branch deleted");
    // Conflicting edits on two branches: the panel shows the conflict and the merge can be abandoned.
    await page(`document.getElementById("code-git-branch").click()`);
    info = await untilGit(git => git.menu, "the branch menu");
    assert.deepEqual(info.menu.map(item => item[0]), ["new-branch", "checkout:main"]);
    await page(`window.fx.menuItem("new-branch")`);
    await page(`window.fx.dialogSubmit("left")`);
    await untilGit(git => git.badge === "left" && !git.busy, "left");
    fs.writeFileSync(path.join(app.codebase, "docs", "notes.txt"), "left note\n");
    await untilGit(git => git.changes.length === 1, "the left change");
    await page(`window.fx.sectionAction("code-git-changes", "stage")`);
    await untilGit(git => git.staged.length === 1, "staged");
    await page(`window.fx.setMessage("left")`);
    await page(`document.getElementById("code-git-commit").click()`);
    await untilGit(git => git.commits[0]?.subject === "left" && !git.busy, "the left commit");
    await page(`window.fx.branchRow("main").click()`);
    await untilGit(git => git.badge === "main" && !git.busy, "main again");
    fs.writeFileSync(path.join(app.codebase, "docs", "notes.txt"), "right note\n");
    await untilGit(git => git.changes.length === 1, "the right change");
    await page(`window.fx.sectionAction("code-git-changes", "stage")`);
    await untilGit(git => git.staged.length === 1, "staged");
    await page(`window.fx.setMessage("right")`);
    await page(`document.getElementById("code-git-commit").click()`);
    await untilGit(git => git.commits[0]?.subject === "right" && !git.busy, "the right commit");
    native.dialogResponses.push("Yes");
    await page(`window.fx.branchRow("left").querySelector('[data-git-action="merge"]').click()`);
    info = await untilGit(git => git.banner && git.conflicts.length === 1, "the conflict");
    assert.deepEqual(info.conflicts, [{ path: "docs/notes.txt", status: "!", kind: "conflict" }]);
    assert.deepEqual(info.sections.map(section => [section.id, section.title]).slice(0, 1), [["code-git-conflicts", "Merge conflicts"]]);
    assert.match(fs.readFileSync(path.join(app.codebase, "docs", "notes.txt"), "utf8"), /<<<<<<< HEAD/);
    native.dialogResponses.push("Yes");
    await page(`document.querySelector('.code-git-banner [data-git-action="abort-merge"]').click()`);
    await until(() => native.dialogs.at(-1)?.message === "Abort the merge in progress?", "the abort question");
    info = await untilGit(git => !git.banner && !git.conflicts.length && !git.busy, "the merge aborted");
    assert.equal(fs.readFileSync(path.join(app.codebase, "docs", "notes.txt"), "utf8"), "right note\n");
    assert.equal(info.badge, "main");
  });

  await test("push publishes the branch to the remote, fetch shows commits behind and pull brings them in", async () => {
    const bare = path.join(app.scratch, "remote.git");
    execFileSync("git", ["-c", "init.defaultBranch=main", "init", "--bare", "-q", bare], { env: process.env });
    git(["remote", "add", "origin", bare]);
    await page(`document.getElementById("code-git-more").click()`);
    await untilGit(git => git.menu, "the actions menu");
    await page(`window.fx.menuItem("push")`);
    let info = await untilGit(git => git.branches.some(branch => branch.remote) && !git.busy, "the remote branch", 30000);
    assert.deepEqual(info.branches, [{ name: "main", current: true, remote: false, track: "origin/main" }, { name: "left", current: false, remote: false, track: "" }, { name: "origin/main", current: false, remote: true, track: "" }].sort((a, b) => Number(a.remote) - Number(b.remote) || a.name.localeCompare(b.name)));
    assert.deepEqual([info.badgeTitle, info.sync, info.error], ["0 ahead, 0 behind origin/main", "", ""]);
    assert.equal(execFileSync("git", ["log", "-1", "--format=%s"], { cwd: bare, env: process.env, encoding: "utf8" }).trim(), "right");
    const clone = path.join(app.scratch, "clone");
    execFileSync("git", ["clone", "-q", bare, clone], { env: process.env });
    fs.writeFileSync(path.join(clone, "from-clone.txt"), "hello\n");
    git(["add", "from-clone.txt"], clone);
    git(["commit", "-q", "-m", "from clone"], clone);
    git(["push", "-q"], clone);
    await page(`document.getElementById("code-git-more").click()`);
    await untilGit(git => git.menu, "the actions menu");
    await page(`window.fx.menuItem("fetch")`);
    info = await untilGit(git => git.sync === "↓1" && !git.busy, "one commit behind", 30000);
    assert.equal(info.badgeTitle, "0 ahead, 1 behind origin/main");
    await page(`document.getElementById("code-git-more").click()`);
    await untilGit(git => git.menu, "the actions menu");
    await page(`window.fx.menuItem("pull")`);
    info = await untilGit(git => git.commits[0]?.subject === "from clone" && !git.busy, "the pulled commit", 30000);
    assert.deepEqual([info.sync, fs.existsSync(path.join(app.codebase, "from-clone.txt"))], ["", true]);
    await until(() => page(`window.fx.row("from-clone.txt") !== null`), "the explorer to show the pulled file");
  });

  await test("commits made outside the app appear on their own, and the history pages", async () => {
    for (let index = 1; index <= 55; index += 1) git(["commit", "-q", "--allow-empty", "-m", `bulk ${index}`]);
    const info = await untilGit(git => git.commits[0]?.subject === "bulk 55", "the external commits", 20000);
    assert.deepEqual([info.commits.length, info.loadMore], [50, true]);
    assert.equal(info.sections.find(section => section.id === "code-git-commits").count, "50+");
    await page(`document.getElementById("code-git-load-more").click()`);
    const more = await untilGit(git => git.commits.length > 50, "more commits");
    // First commit, feature work, right, from clone, then the 55 external ones.
    assert.deepEqual([more.commits.length, more.loadMore, more.commits.at(-1).subject], [59, false, "First commit"]);
  });

  await test("the panel folds, resizes and remembers its sections; Italian labels and the dark theme reach it", async () => {
    await page(`document.getElementById("code-git-toggle").click()`);
    let info = await untilGit(git => git.collapsed, "the panel folded");
    assert.equal(await page(`document.getElementById("code-git-body").checkVisibility()`), false);
    await until(() => state().git?.open === false, "the fold to be remembered", 5000);
    await page(`document.getElementById("code-git-toggle").click()`);
    await untilGit(git => !git.collapsed, "the panel shown");
    await page(`document.querySelector("#code-git-commits .code-git-section-head").click()`);
    info = await untilGit(git => git.sections.find(section => section.id === "code-git-commits").collapsed, "the section folded");
    await until(() => JSON.stringify(state().git?.collapsed) === JSON.stringify(["commits"]) && state().git?.open === true, "the sections to be remembered", 5000);
    const before = await page(`document.getElementById("code-git").getBoundingClientRect().height`);
    await page(`(() => { const divider = document.getElementById("code-git-divider"); const rect = divider.getBoundingClientRect(); const y = rect.top + 3;
      divider.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 10, clientY: y, button: 0, pointerId: 1 }));
      divider.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 10, clientY: y - 80, pointerId: 1 }));
      divider.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: 10, clientY: y - 80, pointerId: 1 })); })()`);
    const after = await page(`document.getElementById("code-git").getBoundingClientRect().height`);
    assert.ok(after > before + 60, `dragging the divider up makes the panel taller (${before} → ${after})`);
    await until(() => state().git?.height > before, "the height to be remembered", 5000);
    await page(`(async () => { await window.YAAM.setLanguage("it"); window.dispatchEvent(new Event("YAAM:language-changed")); })()`);
    info = await untilGit(git => git.sections.some(section => section.title === "Modifiche"), "Italian labels");
    assert.deepEqual(info.sections.map(section => section.title), ["Modifiche", "Branch", "Commit"]);
    const labels = await page(`({ more: document.getElementById("code-git-more").getAttribute("aria-label"), commit: document.getElementById("code-git-commit").textContent.trim(), placeholder: document.getElementById("code-git-message").placeholder,
      noChanges: document.querySelector("#code-git-changes .code-git-note")?.textContent, badgeTitle: document.getElementById("code-git-branch").title })`);
    assert.deepEqual(labels, { more: "Altre azioni", commit: "Commit", placeholder: `Messaggio (${process.platform === "darwin" ? "⌘↩" : "Ctrl+Enter"} per il commit)`, noChanges: "Nessuna modifica.", badgeTitle: "55 avanti, 0 indietro rispetto a origin/main" });
    await page(`document.getElementById("code-git-more").click()`);
    info = await untilGit(git => git.menu, "the actions menu");
    assert.deepEqual(info.menu.map(item => item[1]), ["Fetch", "Pull", "Push", "Unisci un branch…", "Nuovo branch…", "Modifica l'ultimo commit"]);
    await page(`document.documentElement.setAttribute("data-theme", "dark")`);
    await wait(200);
    const colors = await page(`(() => { const base = window.fx.rgb(getComputedStyle(document.documentElement).getPropertyValue("--color-base-200")); return { side: window.fx.rgb(getComputedStyle(document.getElementById("code-explorer")).backgroundColor), base }; })()`);
    assert.equal(colors.side, colors.base);
    await app.screenshot(path.join(artifacts, "YAAM-git-dark-it.png"));
    await page(`document.getElementById("code-git-menu").classList.add("hidden")`);
    await page(`document.documentElement.setAttribute("data-theme", "light")`);
    await page(`(async () => { await window.YAAM.setLanguage("en"); window.dispatchEvent(new Event("YAAM:language-changed")); })()`);
    await untilGit(git => git.sections.some(section => section.title === "Changes"), "English again");
    await page(`document.querySelector("#code-git-commits .code-git-section-head").click()`);
    await untilGit(git => !git.sections.find(section => section.id === "code-git-commits").collapsed, "the section shown");
    await app.screenshot(path.join(artifacts, "YAAM-git-light-en.png"));
  });

  await test("no script errors were reported", async () => {
    assert.deepEqual(native.consoleErrors, []);
  });
}

main().catch(error => { failures.push("harness"); process.stdout.write(`FAIL harness: ${error.stack}\n`); }).finally(() => {
  process.stdout.write(failures.length ? `\n${failures.length} failed\n` : "\nAll Git panel tests passed\n");
  app.cleanup();
  app.app.exit(failures.length ? 1 : 0);
});
