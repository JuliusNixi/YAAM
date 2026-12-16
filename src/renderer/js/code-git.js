/* The Git panel of the Code section's sidebar: changes to stage and commit,
 * the branches and the history of the repository in <project>/codebase.
 * Everything is read and changed through the main process (git.js); this
 * module draws the panel, asks the questions and keeps the lists fresh. */
(() => {
  "use strict";
  const MAC = /Mac|iPhone|iPad/.test(navigator.platform);
  const PAGE = 50;
  const SECTIONS = ["changes", "branches", "commits"];
  const translate = (key, vars) => (typeof t === "function" ? t(key, vars) : key);
  const baseName = rel => rel.split("/").pop();
  const folderOf = rel => rel.split("/").slice(0, -1).join("/");

  // "3 hours ago" in the app language, from an ISO date.
  function relativeTime(iso) {
    const time = Date.parse(iso);
    if (!Number.isFinite(time)) return "";
    const language = String(window.YAAM?.getI18nSync?.()?.language || "en");
    let formatter;
    try { formatter = new Intl.RelativeTimeFormat(language, { numeric: "auto" }); }
    catch { formatter = new Intl.RelativeTimeFormat("en", { numeric: "auto" }); }
    const seconds = Math.round((time - Date.now()) / 1000);
    const steps = [["year", 31536000], ["month", 2592000], ["week", 604800], ["day", 86400], ["hour", 3600], ["minute", 60]];
    for (const [unit, span] of steps) if (Math.abs(seconds) >= span) return formatter.format(Math.round(seconds / span), unit);
    return formatter.format(seconds, "second");
  }

  function create({ root, body, toggle, badge, badgeName, badgeSync, refreshButton, moreButton, menu, dialog, host }) {
    const state = { open: true, height: 0, collapsed: new Set() };
    let repo = null;          // null: unknown, false: none, true: present
    let gitMissing = false;
    let status = null, branches = null, commits = [], more = false, error = "", busy = 0;
    let unwatch = null, refreshTimer = 0, refreshing = null, again = false, menuClose = null;
    const openCommits = new Map();   // hash -> files (or null while loading)
    const scrollKeep = { top: 0 };
    let selected = "";               // key of the highlighted row

    /* --------------------------------------------------------------- pieces */

    const el = (tag, className, text) => { const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; };
    const icon = name => { const node = el("span", `code-git-mini-icon code-git-mini-${name}`); node.setAttribute("aria-hidden", "true"); return node; };
    const action = (name, label, onClick, { danger = false } = {}) => {
      const button = el("button", "code-git-action");
      button.type = "button";
      button.dataset.gitAction = name;
      button.title = label;
      button.setAttribute("aria-label", label);
      if (danger) button.classList.add("text-error");
      button.append(icon(name));
      button.addEventListener("click", event => { event.stopPropagation(); onClick(); });
      return button;
    };

    const errorBox = el("div", "code-git-error hidden");
    errorBox.setAttribute("role", "alert");
    const errorText = el("span");
    const errorClose = el("button", "code-git-error-close");
    errorClose.type = "button";
    errorClose.setAttribute("aria-label", translate("Close"));
    errorClose.append(Object.assign(el("span", "home-icon-close"), { ariaHidden: "true" }));
    errorClose.addEventListener("click", () => showError(""));
    errorBox.append(errorText, errorClose);

    const banner = el("div", "code-git-banner hidden");
    const bannerText = el("div");
    const abortButton = el("button", "code-git-button");
    abortButton.type = "button";
    abortButton.dataset.gitAction = "abort-merge";
    abortButton.addEventListener("click", () => abortMerge());
    banner.append(bannerText, abortButton);

    const commitBox = el("div", "code-git-commit-box hidden");
    const message = el("textarea", "code-git-message");
    message.rows = 2;
    message.id = "code-git-message";
    message.spellcheck = true;
    const commitControls = el("div", "flex items-center gap-2");
    const commitButton = el("button", "code-git-button is-primary");
    commitButton.type = "button";
    commitButton.id = "code-git-commit";
    commitButton.append(icon("commit"), el("span"));
    commitButton.addEventListener("click", () => commit());
    commitControls.append(commitButton);
    commitBox.append(message, commitControls);
    message.addEventListener("keydown", event => {
      if ((MAC ? event.metaKey : event.ctrlKey) && event.key === "Enter" && !event.isComposing) { event.preventDefault(); void commit(); }
    });

    const sections = el("div", "code-git-sections");
    const note = el("p", "code-git-note hidden");
    const initRow = el("div", "hidden");
    const initButton = el("button", "code-git-button");
    initButton.type = "button";
    initButton.id = "code-git-init";
    initButton.append(Object.assign(el("span", "code-action-icon code-action-git-init"), { ariaHidden: "true" }), el("span"));
    initButton.addEventListener("click", () => init());
    initRow.append(initButton);
    body.append(errorBox, banner, note, initRow, commitBox, sections);

    function localize() {
      commitButton.lastChild.textContent = translate("Commit");
      message.placeholder = translate("Message ({shortcut} to commit)", { shortcut: MAC ? "⌘↩" : "Ctrl+Enter" });
      message.setAttribute("aria-label", translate("Commit"));
      abortButton.textContent = translate("Abort merge");
      bannerText.textContent = translate("Merge in progress: resolve the conflicts, stage the files and commit.");
      initButton.lastChild.textContent = translate("Initialize repository");
      errorClose.setAttribute("aria-label", translate("Close"));
      toggle.title = translate(state.open ? "Hide Git panel" : "Show Git panel");
      toggle.setAttribute("aria-label", toggle.title);
      render();
    }

    function showError(text) {
      error = text || "";
      errorText.textContent = error;
      errorBox.classList.toggle("hidden", !error);
    }
    const describe = result => (result?.detail ? `${translate(result.errorKey || "The Git command failed.")}\n${translate(result.detail)}` : translate(result?.errorKey || "The Git command failed."));

    /* ------------------------------------------------------------ requests */

    async function query(name, payload) {
      try { return (await window.YAAM?.gitQuery?.(name, payload)) || { ok: false, errorKey: "The Git command failed." }; }
      catch { return { ok: false, errorKey: "The Git command failed." }; }
    }
    // An action: the panel is busy meanwhile, errors show inline, and the
    // lists are refreshed afterwards.
    async function act(name, payload, { refresh = true } = {}) {
      busy += 1;
      root.setAttribute("aria-busy", "true");
      let result;
      try { result = (await window.YAAM?.gitAction?.(name, payload)) || { ok: false, errorKey: "The Git command failed." }; }
      catch { result = { ok: false, errorKey: "The Git command failed." }; }
      finally { busy -= 1; if (!busy) root.removeAttribute("aria-busy"); }
      if (!result.ok) showError(describe(result));
      else showError("");
      if (refresh) await refreshNow();
      return result;
    }

    function refresh() {
      if (!refreshTimer) refreshTimer = setTimeout(() => { refreshTimer = 0; void refreshNow(); }, 150);
    }
    async function refreshNow() {
      if (refreshing) { again = true; return refreshing; }
      refreshing = load().catch(() => {}).finally(() => { refreshing = null; if (again) { again = false; refresh(); } });
      return refreshing;
    }
    async function load() {
      const info = await query("repository");
      gitMissing = info.ok && info.git === false;
      repo = Boolean(info.ok && info.repository);
      if (!repo) { status = null; branches = null; commits = []; more = false; openCommits.clear(); render(); return; }
      const [nextStatus, nextBranches, nextLog] = await Promise.all([query("status"), query("branches"), query("log", { limit: Math.max(PAGE, commits.length) })]);
      status = nextStatus.ok ? nextStatus : null;
      branches = nextBranches.ok ? nextBranches : null;
      if (nextLog.ok) { commits = nextLog.commits; more = nextLog.more; }
      const failed = [nextStatus, nextBranches, nextLog].find(result => !result.ok);
      if (failed) showError(describe(failed));
      for (const hash of [...openCommits.keys()]) if (!commits.some(commit => commit.hash === hash)) openCommits.delete(hash);
      render();
    }
    async function loadMore() {
      const result = await query("log", { skip: commits.length, limit: PAGE });
      if (!result.ok) { showError(describe(result)); return; }
      commits = [...commits, ...result.commits];
      more = result.more;
      render();
    }

    /* ------------------------------------------------------------- actions */

    async function init() {
      const result = await act("init", {}, { refresh: false });
      if (result.ok) { watch(); await refreshNow(); }
    }
    async function commit({ amend = false } = {}) {
      if (!status) return;
      const text = message.value.trim();
      if (!text && !amend) { showError(translate("The commit message is empty.")); message.focus(); return; }
      if (!status.staged.length && !amend) {
        if (!status.unstaged.length && !status.conflicts.length) { showError(translate("Nothing to commit.")); return; }
        if (!await host.confirm(translate("Commit"), translate("There are no staged changes. Stage all changes and commit?"))) return;
        const staged = await act("stageAll", {}, { refresh: false });
        if (!staged.ok) { await refreshNow(); return; }
      }
      const result = await act("commit", { message: text, amend });
      if (result.ok) { message.value = ""; message.focus(); }
    }
    const stage = paths => act("stage", { paths });
    const unstage = paths => act("unstage", paths ? { paths } : {});
    async function discard(entries) {
      const question = entries.length === 1 ? translate("Discard the changes to {name}?", { name: baseName(entries[0].path) }) : translate("Discard all changes? Untracked files will be deleted.");
      if (!await host.confirm(translate("Discard changes"), question)) return;
      await (entries.length === 1 ? act("discard", { entries }) : act("discardAll"));
    }
    async function abortMerge() {
      if (!await host.confirm(translate("Abort merge"), translate("Abort the merge in progress?"))) return;
      await act("abortMerge");
    }
    async function merge(name) {
      const current = status?.branch?.name || "HEAD";
      if (!await host.confirm(translate("Merge branch…").replace("…", ""), translate("Merge {name} into {current}?", { name, current }))) return;
      await act("merge", { branch: name });
    }
    async function createBranch() {
      const name = await ask({ title: translate("New branch…").replace("…", ""), label: translate("Branch name"), confirm: translate("Create") });
      if (name) await act("createBranch", { name, checkout: true });
    }
    async function deleteBranch(name) {
      if (!await host.confirm(translate("Delete branch"), translate("Delete branch {name}?", { name }))) return;
      const result = await act("deleteBranch", { name }, { refresh: false });
      if (!result.ok && /not fully merged/i.test(result.detail || "")) {
        showError("");
        if (await host.confirm(translate("Delete branch"), translate("The branch is not fully merged. Delete it anyway?"))) await act("deleteBranch", { name, force: true }, { refresh: false });
      }
      await refreshNow();
    }
    const checkout = (name, remote) => act("checkout", { branch: name, remote: Boolean(remote) });
    async function stash() {
      const text = await ask({ title: translate("Stash changes"), label: translate("Commit"), confirm: translate("Stash changes"), optional: true });
      if (text !== null) await act("stash", { message: text });
    }

    // The local branches; before the first commit git has no ref yet for the
    // branch HEAD points to, which is still the current one.
    function localBranches() {
      const local = [...(branches?.local || [])];
      const name = status?.branch?.name;
      if (name && !status.branch.detached && !local.some(branch => branch.name === name)) {
        local.unshift({ name, oid: "", upstream: status.branch.upstream || "", ahead: status.branch.ahead || 0, behind: status.branch.behind || 0, gone: false, current: true, date: "", subject: "", unborn: true });
      }
      return local;
    }

    /* --------------------------------------------------------------- diffs */

    function changeSpec(entry, kind) {
      const path = entry.path, name = baseName(path);
      if (kind === "staged") return { name, path, description: `HEAD ↔ ${translate("Staging area")}`, original: entry.status === "A" ? null : { rev: "HEAD", path: entry.origPath || path }, modified: entry.status === "D" ? null : { rev: ":0", path } };
      if (kind === "conflict") return { name, path, description: `HEAD ↔ ${translate("Working tree")}`, original: { rev: "HEAD", path }, modified: { worktree: true, path } };
      return { name, path, description: `${translate("Staging area")} ↔ ${translate("Working tree")}`, original: entry.untracked ? null : { rev: ":0", path }, modified: entry.status === "D" ? null : { worktree: true, path } };
    }
    function commitSpec(commit, file) {
      const parent = commit.parents[0] || "";
      return { name: baseName(file.path), path: file.path, description: `${commit.short}${parent ? ` ↔ ${parent.slice(0, 7)}` : ""}`,
        original: file.status === "A" || !parent ? null : { rev: parent, path: file.origPath || file.path }, modified: file.status === "D" ? null : { rev: commit.hash, path: file.path } };
    }

    /* --------------------------------------------------------------- menus */

    function openMenu(items, { anchor = null, event = null, title = "" } = {}) {
      closeMenu();
      menu.replaceChildren();
      if (title) menu.append(el("p", "code-git-menu-title", title));
      for (const item of items) {
        if (item.hidden) continue;
        const button = el("button");
        button.type = "button";
        button.setAttribute("role", "menuitem");
        button.dataset.gitAction = item.action;
        if (item.danger) button.classList.add("text-error");
        if (item.icon) button.append(icon(item.icon));
        button.append(el("span", "", item.label));
        button.addEventListener("click", () => { closeMenu(); void item.run(); });
        menu.append(button);
      }
      document.querySelectorAll(".workflow-menu").forEach(other => { if (other !== menu) other.classList.add("hidden"); });
      menu.classList.remove("hidden");
      const rect = menu.getBoundingClientRect();
      let left, top;
      if (event) { left = event.clientX; top = event.clientY; }
      else { const box = anchor.getBoundingClientRect(); left = box.left; top = box.bottom + 4; }
      menu.style.left = `${Math.max(8, Math.min(left, innerWidth - rect.width - 8))}px`;
      menu.style.top = `${Math.max(8, Math.min(top, innerHeight - rect.height - 8))}px`;
      menu.querySelector("button")?.focus();
      const onPointer = pointer => { if (!menu.contains(pointer.target)) closeMenu(); };
      const onKey = key => {
        if (key.key === "Escape") { key.preventDefault(); closeMenu(); return; }
        if (key.key !== "ArrowDown" && key.key !== "ArrowUp") return;
        const buttons = [...menu.querySelectorAll("button")];
        if (!buttons.length) return;
        key.preventDefault();
        const index = buttons.indexOf(document.activeElement);
        buttons[(index + (key.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length].focus();
      };
      document.addEventListener("pointerdown", onPointer, true);
      menu.addEventListener("keydown", onKey);
      window.addEventListener("blur", closeMenu);
      menuClose = () => { document.removeEventListener("pointerdown", onPointer, true); menu.removeEventListener("keydown", onKey); window.removeEventListener("blur", closeMenu); };
    }
    function closeMenu() {
      menu.classList.add("hidden");
      menuClose?.();
      menuClose = null;
    }

    function moreMenu() {
      const merging = Boolean(status?.merging);
      const others = localBranches().filter(branch => !branch.current && !branch.unborn);
      openMenu([
        { action: "fetch", icon: "fetch", label: translate("Fetch"), run: () => act("fetch"), hidden: !repo },
        { action: "pull", icon: "pull", label: translate("Pull"), run: () => act("pull"), hidden: !repo },
        { action: "push", icon: "push", label: translate("Push"), run: () => act("push"), hidden: !repo },
        { action: "merge", icon: "merge", label: translate("Merge branch…"), hidden: !repo || merging || !others.length,
          run: () => openMenu(others.map(branch => ({ action: `merge:${branch.name}`, icon: "branch", label: branch.name, run: () => merge(branch.name) })), { anchor: moreButton, title: translate("Merge branch…") }) },
        { action: "new-branch", icon: "plus", label: translate("New branch…"), run: createBranch, hidden: !repo },
        { action: "stash", icon: "stash", label: translate("Stash changes"), run: stash, hidden: !repo || !status || (!status.staged.length && !status.unstaged.length) },
        { action: "stash-pop", icon: "stash", label: translate("Pop stash"), run: () => act("stashPop"), hidden: !repo || !status?.stashes },
        { action: "amend", icon: "edit", label: translate("Amend last commit"), run: () => commit({ amend: true }), hidden: !repo || !commits.length || merging },
        { action: "abort-merge", icon: "discard", label: translate("Abort merge"), run: abortMerge, hidden: !merging, danger: true },
        { action: "init", icon: "plus", label: translate("Initialize repository"), run: init, hidden: repo || gitMissing },
      ], { anchor: moreButton });
    }
    function branchMenu() {
      const locals = localBranches();
      openMenu([
        { action: "new-branch", icon: "plus", label: translate("New branch…"), run: createBranch },
        ...locals.map(branch => ({ action: `checkout:${branch.name}`, icon: branch.current ? "current" : "branch", label: branch.name, run: () => (branch.current ? undefined : checkout(branch.name)) })),
      ], { anchor: badge, title: translate("Branches") });
    }
    function rowMenu(event, entry, kind) {
      const staged = kind === "staged";
      openMenu([
        { action: "open", icon: "open", label: translate("Open file"), run: () => host.openFile(entry.path), hidden: entry.status === "D" },
        { action: "diff", icon: "diff", label: translate("Show changes"), run: () => host.openDiff(changeSpec(entry, kind)) },
        { action: staged ? "unstage" : "stage", icon: staged ? "unstage" : "stage", label: translate(staged ? "Unstage" : "Stage"), run: () => (staged ? unstage([entry.path]) : stage([entry.path])), hidden: kind === "conflict" ? false : false },
        { action: "discard", icon: "discard", label: translate("Discard changes"), run: () => discard([entry]), hidden: kind !== "unstaged", danger: true },
      ], { event });
    }
    function branchRowMenu(event, branch, remote) {
      openMenu([
        { action: "checkout", icon: "branch", label: translate("Checkout"), run: () => checkout(branch.name, remote), hidden: branch.current },
        { action: "merge", icon: "merge", label: translate("Merge into current branch"), run: () => merge(branch.name), hidden: branch.current || remote || status?.merging },
        { action: "delete", icon: "delete", label: translate("Delete branch"), run: () => deleteBranch(branch.name), hidden: branch.current || remote, danger: true },
      ], { event });
    }
    function commitMenu(event, commit) {
      openMenu([
        { action: "copy-hash", icon: "copy", label: translate("Copy hash"), run: () => host.copy(commit.hash) },
        { action: "copy-message", icon: "copy", label: translate("Copy message"), run: () => host.copy(commit.subject) },
      ], { event });
    }

    /* -------------------------------------------------------------- dialog */

    let dialogResolve = null;
    function ask({ title, label, confirm, value = "", optional = false }) {
      return new Promise(resolve => {
        dialog.title.textContent = title;
        dialog.label.textContent = label;
        dialog.input.value = value;
        dialog.input.required = !optional;
        dialog.error.textContent = "";
        dialog.error.classList.add("hidden");
        dialog.confirm.textContent = confirm;
        dialogResolve = resolve;
        dialog.root.showModal();
        dialog.input.focus();
        dialog.input.select();
      });
    }
    dialog.form.addEventListener("submit", event => {
      event.preventDefault();
      const value = dialog.input.value.trim();
      if (!value && dialog.input.required) { dialog.error.textContent = translate("The branch name is not valid."); dialog.error.classList.remove("hidden"); return; }
      const resolve = dialogResolve;
      dialogResolve = null;
      dialog.root.close();
      resolve?.(value);
    });
    dialog.cancel.addEventListener("click", () => dialog.root.close());
    dialog.root.addEventListener("close", () => { const resolve = dialogResolve; dialogResolve = null; resolve?.(null); });

    /* -------------------------------------------------------------- render */

    function section(name, title, count, { actions = [], id = "" } = {}) {
      const wrap = el("section", `code-git-section code-git-section-${name}`);
      if (id) wrap.id = id;
      wrap.classList.toggle("is-collapsed", state.collapsed.has(name));
      const head = el("div", "code-git-section-head");
      head.setAttribute("role", "button");
      head.tabIndex = 0;
      head.setAttribute("aria-expanded", String(!state.collapsed.has(name)));
      head.append(Object.assign(el("span", "code-action-icon code-action-expand code-git-chevron"), { ariaHidden: "true" }), el("span", "", title));
      if (count !== null) head.append(el("span", "code-git-count", String(count)));
      const toggleSection = () => { if (state.collapsed.has(name)) state.collapsed.delete(name); else state.collapsed.add(name); wrap.classList.toggle("is-collapsed"); head.setAttribute("aria-expanded", String(!state.collapsed.has(name))); host.changed(); };
      head.addEventListener("click", event => { if (!event.target.closest(".code-git-action")) toggleSection(); });
      head.addEventListener("keydown", event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); toggleSection(); } });
      if (actions.length) { const box = el("div", "code-git-section-actions"); box.append(...actions); head.append(box); }
      const content = el("div", "code-git-section-body");
      wrap.append(head, content);
      return { wrap, content };
    }

    function changeRow(entry, kind) {
      const row = el("div", "code-git-row");
      row.setAttribute("role", "button");
      row.tabIndex = 0;
      row.dataset.gitPath = entry.path;
      row.dataset.gitKind = kind;
      row.dataset.gitStatus = entry.status;
      row.title = entry.origPath ? `${entry.origPath} → ${entry.path}` : entry.path;
      row.classList.toggle("is-deleted", entry.status === "D");
      const key = `${kind}:${entry.path}`;
      row.classList.toggle("is-selected", selected === key);
      const fileIcon = el("span", "kb-row-icon code-file-icon");
      fileIcon.dataset.icon = window.YAAMCodeFileTypes?.iconFor(baseName(entry.path)) || "file";
      fileIcon.setAttribute("aria-hidden", "true");
      row.append(fileIcon, el("span", "code-git-row-name", baseName(entry.path)), el("span", "code-git-row-dir", folderOf(entry.path)));
      const actions = el("span", "code-git-row-actions");
      if (entry.status !== "D") actions.append(action("open", translate("Open file"), () => host.openFile(entry.path)));
      if (kind === "unstaged") {
        actions.append(action("discard", translate("Discard changes"), () => discard([entry]), { danger: true }));
        actions.append(action("stage", translate("Stage"), () => stage([entry.path])));
      } else if (kind === "staged") actions.append(action("unstage", translate("Unstage"), () => unstage([entry.path])));
      else actions.append(action("stage", translate("Stage"), () => stage([entry.path])));
      const statusMark = el("span", "code-git-row-status", entry.status);
      statusMark.dataset.status = entry.status;
      row.append(actions, statusMark);
      const open = () => { selected = key; for (const other of sections.querySelectorAll(".code-git-row.is-selected")) other.classList.remove("is-selected"); row.classList.add("is-selected"); void host.openDiff(changeSpec(entry, kind)); };
      row.addEventListener("click", event => { if (!event.target.closest(".code-git-action")) open(); });
      row.addEventListener("keydown", event => { if (event.key === "Enter") { event.preventDefault(); open(); } });
      row.addEventListener("contextmenu", event => { event.preventDefault(); event.stopPropagation(); rowMenu(event, entry, kind); });
      return row;
    }

    function branchRow(branch, remote) {
      const row = el("div", "code-git-row code-git-branch-row");
      row.setAttribute("role", "button");
      row.tabIndex = 0;
      row.dataset.gitBranch = branch.name;
      row.dataset.gitRemote = String(remote);
      row.classList.toggle("is-current", Boolean(branch.current));
      row.classList.toggle("is-remote", remote);
      const parts = [];
      if (branch.upstream) parts.push(branch.upstream);
      if (branch.ahead || branch.behind) parts.push(`${branch.ahead ? `↑${branch.ahead}` : ""}${branch.behind ? ` ↓${branch.behind}` : ""}`.trim());
      if (branch.gone) parts.push("gone");
      row.title = [translate("Branch {name}", { name: branch.name }), branch.date ? relativeTime(branch.date) : "", branch.subject].filter(Boolean).join(" · ");
      row.append(icon(branch.current ? "current" : remote ? "remote" : "branch"), el("span", "code-git-row-name", branch.name), el("span", "code-git-row-dir", ""));
      if (parts.length) row.append(el("span", "code-git-track", parts.join(" ")));
      const actions = el("span", "code-git-row-actions");
      if (!branch.current && !remote && !status?.merging) actions.append(action("merge", translate("Merge into current branch"), () => merge(branch.name)));
      if (!branch.current && !remote) actions.append(action("delete", translate("Delete branch"), () => deleteBranch(branch.name), { danger: true }));
      row.append(actions);
      const go = () => { if (!branch.current) void checkout(branch.name, remote); };
      row.addEventListener("click", event => { if (!event.target.closest(".code-git-action")) go(); });
      row.addEventListener("keydown", event => { if (event.key === "Enter") { event.preventDefault(); go(); } });
      row.addEventListener("contextmenu", event => { event.preventDefault(); event.stopPropagation(); branchRowMenu(event, branch, remote); });
      return row;
    }

    function commitRow(commit) {
      const wrap = el("div", "code-git-commit");
      wrap.dataset.gitHash = commit.hash;
      const opened = openCommits.has(commit.hash);
      wrap.classList.toggle("is-open", opened);
      const row = el("div", "code-git-commit-row");
      row.setAttribute("role", "button");
      row.tabIndex = 0;
      row.setAttribute("aria-expanded", String(opened));
      row.title = `${translate("Commit {hash}", { hash: commit.hash })}\n${commit.author} <${commit.email}>\n${commit.date}`;
      const line = el("div", "code-git-commit-line");
      line.append(el("span", "code-git-commit-hash", commit.short), el("span", "code-git-commit-subject", commit.subject));
      const meta = el("div", "code-git-commit-meta");
      meta.append(el("span", "", `${commit.author} · ${relativeTime(commit.date)}`));
      for (const ref of commit.refs) {
        const chip = el("span", `code-git-ref is-${ref.kind}`, ref.name);
        meta.append(chip);
      }
      row.append(line, meta);
      wrap.append(row);
      if (opened) {
        const files = el("div", "code-git-commit-files");
        const loaded = openCommits.get(commit.hash);
        if (!loaded) files.append(el("p", "code-git-note", translate("Loading...")));
        else if (!loaded.length) files.append(el("p", "code-git-note", translate("No changes.")));
        else for (const file of loaded) {
          const fileRow = el("div", "code-git-row");
          fileRow.setAttribute("role", "button");
          fileRow.tabIndex = 0;
          fileRow.dataset.gitPath = file.path;
          fileRow.title = file.origPath ? `${file.origPath} → ${file.path}` : file.path;
          fileRow.classList.toggle("is-deleted", file.status === "D");
          const fileIcon = el("span", "kb-row-icon code-file-icon");
          fileIcon.dataset.icon = window.YAAMCodeFileTypes?.iconFor(baseName(file.path)) || "file";
          fileIcon.setAttribute("aria-hidden", "true");
          const statusMark = el("span", "code-git-row-status", file.status);
          statusMark.dataset.status = file.status;
          fileRow.append(fileIcon, el("span", "code-git-row-name", baseName(file.path)), el("span", "code-git-row-dir", folderOf(file.path)), statusMark);
          const open = () => host.openDiff(commitSpec(commit, file));
          fileRow.addEventListener("click", open);
          fileRow.addEventListener("keydown", event => { if (event.key === "Enter") { event.preventDefault(); open(); } });
          files.append(fileRow);
        }
        wrap.append(files);
      }
      const toggleCommit = async () => {
        if (openCommits.has(commit.hash)) { openCommits.delete(commit.hash); render(); return; }
        openCommits.set(commit.hash, null);
        render();
        const result = await query("commitFiles", { hash: commit.hash, parent: commit.parents[0] || "" });
        if (!openCommits.has(commit.hash)) return;
        if (!result.ok) { openCommits.delete(commit.hash); showError(describe(result)); render(); return; }
        openCommits.set(commit.hash, result.files);
        render();
      };
      row.addEventListener("click", () => { void toggleCommit(); });
      row.addEventListener("keydown", event => { if (event.key === "Enter") { event.preventDefault(); void toggleCommit(); } });
      row.addEventListener("contextmenu", event => { event.preventDefault(); event.stopPropagation(); commitMenu(event, commit); });
      return wrap;
    }

    function render() {
      scrollKeep.top = body.scrollTop;
      const hasRepo = repo === true;
      note.classList.toggle("hidden", hasRepo);
      note.textContent = gitMissing ? translate("Git is not installed.") : repo === false ? translate("There is no Git repository in the codebase folder.") : "";
      initRow.classList.toggle("hidden", hasRepo || gitMissing || repo === null);
      commitBox.classList.toggle("hidden", !hasRepo);
      banner.classList.toggle("hidden", !hasRepo || !status?.merging);
      badge.classList.toggle("hidden", !hasRepo || !status);
      if (hasRepo && status) {
        const branch = status.branch;
        badgeName.textContent = branch.detached ? translate("Detached HEAD") : branch.name || "HEAD";
        badgeSync.textContent = `${branch.ahead ? `↑${branch.ahead}` : ""}${branch.behind ? ` ↓${branch.behind}` : ""}`.trim();
        badge.title = branch.upstream ? translate("{ahead} ahead, {behind} behind {upstream}", { ahead: branch.ahead, behind: branch.behind, upstream: branch.upstream }) : translate("Not published yet");
        badge.setAttribute("aria-label", `${translate("Current branch")}: ${badgeName.textContent}`);
      }
      sections.replaceChildren();
      if (!hasRepo || !status) { body.scrollTop = scrollKeep.top; return; }
      const conflicts = status.conflicts, staged = status.staged, unstaged = status.unstaged;
      if (conflicts.length) {
        const part = section("changes", translate("Merge conflicts"), conflicts.length, { id: "code-git-conflicts" });
        for (const entry of conflicts) part.content.append(changeRow(entry, "conflict"));
        sections.append(part.wrap);
      }
      if (staged.length) {
        const part = section("changes", translate("Staged changes"), staged.length, { id: "code-git-staged",
          actions: [action("unstage", translate("Unstage all"), () => unstage())] });
        for (const entry of staged) part.content.append(changeRow(entry, "staged"));
        sections.append(part.wrap);
      }
      const changes = section("changes", translate("Changes"), unstaged.length, { id: "code-git-changes",
        actions: unstaged.length ? [action("discard", translate("Discard all changes"), () => discard(unstaged), { danger: true }), action("stage", translate("Stage all"), () => act("stageAll"))] : [] });
      if (!unstaged.length && !staged.length && !conflicts.length) changes.content.append(el("p", "code-git-note", translate("No changes.")));
      for (const entry of unstaged) changes.content.append(changeRow(entry, "unstaged"));
      if (status.truncated) changes.content.append(el("p", "code-git-note", translate("{count} more items are not shown.", { count: "…" })));
      sections.append(changes.wrap);
      const local = localBranches(), remote = branches?.remote || [];
      const branchPart = section("branches", translate("Branches"), local.length, { id: "code-git-branches", actions: [action("plus", translate("New branch…"), createBranch)] });
      for (const branch of local) branchPart.content.append(branchRow(branch, false));
      if (remote.length) {
        branchPart.content.append(el("p", "code-git-note", translate("Remote branches")));
        for (const branch of remote) branchPart.content.append(branchRow(branch, true));
      }
      sections.append(branchPart.wrap);
      const history = section("commits", translate("Commits"), commits.length ? `${commits.length}${more ? "+" : ""}` : 0, { id: "code-git-commits" });
      if (!commits.length) history.content.append(el("p", "code-git-note", translate("No commits yet.")));
      for (const commit of commits) history.content.append(commitRow(commit));
      if (more) {
        const moreRow = el("div", "code-git-more-row");
        const button = el("button", "code-git-button", translate("Load more"));
        button.type = "button";
        button.id = "code-git-load-more";
        button.addEventListener("click", () => { void loadMore(); });
        moreRow.append(button);
        history.content.append(moreRow);
      }
      sections.append(history.wrap);
      body.scrollTop = scrollKeep.top;
    }

    /* ------------------------------------------------------------ lifecycle */

    function watch() {
      unwatch?.();
      unwatch = window.YAAM?.onGitChanged?.(() => refresh()) || null;
    }
    function applyState(saved) {
      state.open = saved?.open !== false;
      state.height = Number(saved?.height) > 0 ? Number(saved.height) : 0;
      state.collapsed = new Set(Array.isArray(saved?.collapsed) ? saved.collapsed.filter(name => SECTIONS.includes(name)) : []);
      paintState();
    }
    function paintState() {
      root.classList.toggle("is-collapsed", !state.open);
      toggle.setAttribute("aria-expanded", String(state.open));
      toggle.title = translate(state.open ? "Hide Git panel" : "Show Git panel");
      toggle.setAttribute("aria-label", toggle.title);
      root.style.setProperty("--code-git-height", state.height ? `${state.height}px` : "");
    }
    toggle.addEventListener("click", () => { state.open = !state.open; paintState(); host.changed(); if (state.open) refresh(); });
    refreshButton.addEventListener("click", () => { showError(""); void refreshNow(); });
    moreButton.addEventListener("click", event => { event.stopPropagation(); moreMenu(); });
    badge.addEventListener("click", event => { event.stopPropagation(); branchMenu(); });

    localize();
    watch();
    return {
      refresh, refreshNow, localize, applyState, closeMenu,
      get uiState() { return { open: state.open, height: state.height, collapsed: [...state.collapsed] }; },
      setHeight(height) { state.height = Math.max(0, Math.round(height)); paintState(); host.changed(); },
      get hasRepository() { return repo === true; },
      dispose() { unwatch?.(); unwatch = null; clearTimeout(refreshTimer); closeMenu(); },
    };
  }

  window.YAAMCodeGit = { create, relativeTime };
})();
