/* The Code section: editor and terminal panels on the left of a file explorer
 * limited to <project>/codebase. Panels split like chats do (shared
 * YAAMPaneLayout): one file per editor panel, one or more shell sessions per
 * terminal panel, switched with tabs and moved between panels by dragging a
 * tab. A file with unsaved edits stays in memory when another file takes its
 * panel, so nothing typed is lost without an explicit choice. */
(() => {
  "use strict";
  const view = document.getElementById("code-view");
  const layout = document.getElementById("code-layout");
  const template = document.getElementById("code-pane-template");
  const terminalTemplate = document.getElementById("code-terminal-pane-template");
  const tabTemplate = document.getElementById("code-terminal-tab-template");
  const diffTemplate = document.getElementById("code-diff-pane-template");
  const sidebar = document.getElementById("code-explorer");
  if (!view || !layout || !template || !terminalTemplate || !tabTemplate || !diffTemplate || !sidebar || !window.YAAMPaneLayout || !window.YAAMCodeEditor || !window.YAAMCodeExplorer || !window.YAAMCodeTerminal || !window.YAAMCodeGit) return;
  const emptyState = document.getElementById("code-empty"), emptyText = document.getElementById("code-empty-text");
  const explorerMenu = document.getElementById("code-explorer-menu"), editorMenu = document.getElementById("code-editor-menu");
  const terminalMenu = document.getElementById("code-terminal-menu"), shellMenu = document.getElementById("code-shell-menu");
  const shellMenuItems = document.getElementById("code-shell-menu-items");
  const menus = [explorerMenu, editorMenu, terminalMenu, shellMenu];
  const FILE_DRAG = window.YAAMCodeExplorer.FILE_DRAG;
  // DataTransfer reports formats in lowercase: keep these lowercase so types.includes() matches.
  const TERMINAL_DRAG = "application/x-yaam-terminal";
  const TERMINAL_SAVE_MS = 15000;  // how often the screens of busy terminals are remembered
  const docs = new Map();      // path -> document (shown in a panel, or parked with unsaved edits)
  const opening = new Map();   // path -> pending load, so double clicks read the file once
  const records = new Set();   // visible panels: { kind: "editor", doc, editor } or { kind: "terminal", sessions, current }
  const panes = window.YAAMPaneLayout.create({ view, layout, minWidth: 280, minHeight: 200, onRender: renderedLayout, onResizeEnd: changed });
  let monaco = null, explorer = null, git = null, active = null, ready = null, unwatch = null;
  let lastEditor = null, lastTerminal = null, diffRecord = null;   // the panel of each kind used last; the comparison panel
  let views = {};              // path -> cursor, scroll and folds of files opened before
  let preferredShell = "";     // the shell chosen last, offered first
  let draggedPath = "", draggedSession = null, stateTimer = 0, changeTimer = 0, terminalTimer = 0, outputTimer = 0;
  let stale = false, serial = 0, menuTarget = null, shellChoice = null;

  const visible = () => !view.classList.contains("hidden");
  const baseName = rel => rel.split("/").pop();
  const folderOf = rel => rel.split("/").slice(0, -1).join("/");
  const recordOf = doc => [...records].find(record => record.doc === doc) || null;
  const inLayout = record => (record && panes.leafFor(record) ? record : null);
  const isUnder = (rel, parent) => rel === parent || rel.startsWith(`${parent}/`);
  const showError = (key, vars) => window.YAAM?.showError?.("Code", key, vars);
  async function call(name, fallbackKey, ...args) {
    try { return (await window.YAAM?.[name]?.(...args)) || { ok: false, errorKey: fallbackKey }; }
    catch { return { ok: false, errorKey: fallbackKey }; }
  }

  /* ---------------------------------------------------------------- state */

  function persist() {
    clearTimeout(stateTimer);
    stateTimer = 0;
    // Prepared in the background but never visited: the saved state stays as
    // the last session left it (see start).
    if (!explorer || !visited) return Promise.resolve();
    for (const record of records) if (record.doc) remember(record.doc.path, viewStateOf(record));
    const editor = active?.kind === "editor" ? active : inLayout(lastEditor);
    return call("saveCodeEditorState", "", {
      expanded: explorer.expanded,
      layout: panes.snapshot(record => (record.kind === "terminal"
        ? { terminal: true, sessions: rememberedSessions(record).map(session => session.id), active: record.current?.id || "" }
        : record.kind === "diff" ? { diff: true } : { file: record.doc.path })),
      active: editor?.doc?.path || "",
      activeTerminal: active?.kind === "terminal" ? active.current?.id || "" : "",
      terminalShell: preferredShell,
      views,
      git: git?.uiState,
    });
  }
  function changed() {
    if (!stateTimer) stateTimer = setTimeout(() => { void persist(); }, 400);
  }
  // A panel restored while the section was hidden has not applied its saved
  // reading position yet (see start): that position is still its view state.
  function viewStateOf(record) {
    return record.pendingView !== undefined ? record.pendingView : record.editor.viewState();
  }
  // Re-inserting keeps the most recently used files last (the oldest are dropped first).
  function remember(path, viewState) {
    if (!viewState) return;
    delete views[path];
    views[path] = JSON.parse(JSON.stringify(viewState));
  }

  // Every running session, in panel order, with its recent screens: the
  // shells are started again from this description when the project reopens.
  function persistTerminals() {
    clearTimeout(terminalTimer); terminalTimer = 0;
    clearTimeout(outputTimer); outputTimer = 0;
    if (!explorer || !visited) return Promise.resolve();
    const sessions = panes.leaves().flatMap(leaf => (leaf.record.kind === "terminal" ? rememberedSessions(leaf.record) : []));
    for (const session of sessions) session.output = false;
    return call("saveTerminalSessions", "", { sessions: sessions.map(session => session.describe()) });
  }
  function terminalsChanged() {
    changed();
    if (!terminalTimer) terminalTimer = setTimeout(() => { void persistTerminals(); }, 400);
  }
  function outputArrived() {
    if (!terminalTimer && !outputTimer) outputTimer = setTimeout(() => { void persistTerminals(); }, TERMINAL_SAVE_MS);
  }

  function updateDirty() {
    const dirty = [...docs.values()].filter(doc => doc.dirty).map(doc => doc.path);
    explorer?.setDirty(dirty);
    window.YAAM?.setCodeDirty?.(dirty.length > 0);
  }

  /* ------------------------------------------------------------ documents */

  // silent: restoring a session skips files that no longer open, without dialogs.
  function openDocument(path, { silent = false } = {}) {
    if (docs.has(path)) return Promise.resolve(docs.get(path));
    if (!opening.has(path)) opening.set(path, (async () => {
      const result = await call("readCodebaseFile", "Could not open the file.", path);
      if (!result.ok) { if (!silent) await showError(result.errorKey || "Could not open the file."); return null; }
      const doc = window.YAAMCodeEditor.createDocument(monaco, { ...result, path: result.path || path });
      window.YAAMCodeNotebook?.prepareDocument(doc);
      doc.viewState = views[doc.path] || null;
      doc.stat = { mtimeMs: result.mtimeMs, size: result.size };
      doc.onChange(() => { paintHeader(recordOf(doc)); updateDirty(); });
      docs.set(doc.path, doc);
      return doc;
    })().finally(() => opening.delete(path)));
    return opening.get(path);
  }

  function discard(doc) {
    docs.delete(doc.path);
    doc.dispose();
    updateDirty();
  }
  // A document leaves its panel: clean ones are closed, edited ones wait.
  function release(doc, viewState) {
    if (!doc) return;
    remember(doc.path, viewState);
    doc.viewState = viewState || doc.viewState;
    if (!doc.dirty && !doc.notebook?.kernelId && !doc.notebook?.busy) discard(doc);
  }

  let saving = Promise.resolve();
  const saves = new Set();     // documents being written right now
  function save(doc) {
    // One write at a time: a slow disk must not reorder two saves of a file.
    const next = saving.catch(() => {}).then(async () => {
      doc?.notebook?.flush();
      if (!doc || !docs.has(doc.path) || !doc.dirty) return true;
      saves.add(doc);
      // A save is an undo boundary: undoing later edits returns exactly to the saved text.
      doc.model.pushStackElement();
      const content = doc.model.getValue(), savedVersionId = doc.model.getAlternativeVersionId(), path = doc.path;
      const write = overwrite => call("writeCodebaseFile", "Could not write the file.", path, content,
        { encoding: doc.encoding, expectedVersion: doc.version, overwrite });
      let result = await write(false);
      if (result.conflict) {
        const overwrite = await window.YAAM?.confirm?.("Save",
          t("{name} has changed on disk. Overwrite it with your version?", { name: baseName(path) }));
        if (!overwrite) return false;
        result = await write(true);
      }
      if (!result.ok) { await showError(result.errorKey || "Could not write the file."); return false; }
      doc.stat = { mtimeMs: result.mtimeMs, size: result.size };
      doc.markSaved(result, savedVersionId);
      // A malformed notebook is initially a repairable JSON editor. Saving a
      // valid repair opens its cells without requiring a project reload.
      if (doc.notebookError) {
        window.YAAMCodeNotebook?.prepareDocument(doc);
        const record = recordOf(doc);
        if (doc.notebook && record) { record.doc = null; setDocument(record, doc); }
      }
      return true;
    }).finally(() => saves.delete(doc));
    saving = next;
    return next;
  }
  async function saveAll() {
    for (const doc of docs.values()) doc.notebook?.flush();
    for (const doc of [...docs.values()]) if (doc.dirty && !(await save(doc))) return false;
    return true;
  }

  /* --------------------------------------------------------------- panels */

  function paintHeader(record) {
    if (!record?.doc) return;
    const { root, doc } = record;
    const folder = folderOf(doc.path);
    root.querySelector(".code-pane-title").textContent = doc.name;
    root.querySelector(".code-pane-folder").textContent = folder;
    root.querySelector(".code-file-icon").dataset.icon = window.YAAMCodeFileTypes?.iconFor(doc.name) || "file";
    root.querySelector(".code-pane-dirty").hidden = !doc.dirty;
    root.classList.toggle("is-modified", doc.dirty);
    root.setAttribute("aria-label", doc.dirty ? `${doc.path} · ${t("Unsaved changes")}` : doc.path);
    root.querySelector(".chat-pane-header").title = doc.path;
    for (const { extension, run, settings } of record.runControls) {
      run.hidden = settings.hidden = Boolean(doc.notebook) || !extension.test(doc.path);
      run.disabled = Boolean(record.fileStarting);
    }
  }

  function localize(scope) {
    for (const element of scope.querySelectorAll("[data-i18n]")) element.textContent = t(element.dataset.i18n);
    for (const element of scope.querySelectorAll("[data-i18n-placeholder]")) element.placeholder = t(element.dataset.i18nPlaceholder);
    for (const element of scope.querySelectorAll("[data-i18n-aria]")) {
      element.setAttribute("aria-label", t(element.dataset.i18nAria));
      if (element.hasAttribute("title")) element.title = t(element.dataset.i18nAria);
    }
  }

  function createRecord() {
    const root = template.content.firstElementChild.cloneNode(true);
    root.dataset.codePaneId = `code-pane-${++serial}`;
    localize(root);
    const record = { kind: "editor", root, doc: null, editor: null };
    record.editorOptions = {
      onFocus: () => activate(record),
      onSave: () => { void save(record.doc); },
      onContextMenu: event => { activate(record); openMenu(editorMenu, event, record); },
    };
    record.editor = window.YAAMCodeEditor.createEditor(monaco, root, record.editorOptions);
    record.runControls = Object.entries(runners).map(([language, { extension }]) => {
      const run = root.querySelector(`.code-${language}-run`), settings = root.querySelector(`.code-${language}-settings`);
      run.addEventListener("click", () => { void runFile(record, language); });
      settings.addEventListener("click", () => { void openRunSettings(record, language); });
      return { extension, run, settings };
    });
    root.querySelector(".chat-pane-close").addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      void closePane(record);
    });
    root.addEventListener("pointerdown", () => activate(record), true);
    records.add(record);
    return record;
  }

  function setDocument(record, doc) {
    const previous = record.doc;
    if (previous === doc) return;
    const viewState = previous ? viewStateOf(record) : null;
    delete record.pendingView;
    if (Boolean(record.editor.notebook) !== Boolean(doc.notebook)) {
      record.editor.dispose();
      record.editor = (doc.notebook ? window.YAAMCodeNotebook : window.YAAMCodeEditor).createEditor(monaco, record.root, record.editorOptions);
    }
    record.doc = doc;
    record.editor.show(doc);
    const status = record.root.querySelector(".code-pane-status");
    status.hidden = !doc.notebookError;
    status.textContent = doc.notebookError ? t("This file is not a valid nbformat 4 notebook. Open it as JSON to repair it.") : "";
    release(previous, viewState);
    paintHeader(record);
  }

  function destroyRecord(record) {
    records.delete(record);
    if (record.kind === "diff") {
      if (diffRecord === record) diffRecord = null;
      record.editor.dispose();
      record.root.remove();
      return { doc: null, viewState: null };
    }
    if (record.kind === "terminal") {
      for (const session of record.sessions) session.dispose();
      record.sessions = [];
      record.current = null;
      record.root.remove();
      return { doc: null, viewState: null };
    }
    const viewState = record.doc ? viewStateOf(record) : null;
    const doc = record.doc;
    record.doc = null;
    record.editor.dispose();
    record.root.remove();
    return { doc, viewState };
  }

  function activate(record, { focus = false } = {}) {
    if (!record || !panes.leafFor(record)) return;
    if (record.kind === "editor") lastEditor = record; else if (record.kind === "terminal") lastTerminal = record;
    if (active !== record) {
      active = record;
      for (const item of records) item.root.classList.toggle("is-active", item === record);
      if (record.doc) explorer?.select(record.doc.path, { focus: false });
      changed();
    }
    if (focus) { if (record.kind === "terminal") record.current?.focus(); else record.editor.focus(); }
  }

  function renderedLayout() {
    emptyState.classList.toggle("hidden", !panes.isEmpty);
    explorer?.setOpen([...records].map(record => record.doc?.path).filter(Boolean));
    changed();
  }

  // edge: open beside the target panel instead of replacing its file. Without
  // a target the file goes to the editor panel used last; when only a
  // terminal is there, the file opens above it.
  async function openFile(path, { focus = false, target, edge = "" } = {}) {
    await start();
    if (!monaco) return;
    const doc = await openDocument(path);
    if (!doc) return;
    let record = recordOf(doc);
    if (record) focus = true; // already open: bring its panel forward
    else {
      let host = target === undefined ? (active?.kind === "editor" ? active : inLayout(lastEditor) || inLayout(active)) : inLayout(target);
      if (host && host.kind !== "editor" && !edge) edge = host.kind === "terminal" ? "top" : "left";
      const leaf = host && panes.leafFor(host);
      if (leaf && !edge) {
        record = host;
        setDocument(record, doc);
        renderedLayout();
      } else {
        record = createRecord();
        setDocument(record, doc);
        if (leaf) panes.split(leaf, record, edge);
        else panes.show(record);
        focus ||= Boolean(edge);
      }
    }
    activate(record, { focus });
    explorer?.select(doc.path, { focus: false });
  }

  async function closePane(record) {
    const leaf = panes.leafFor(record);
    if (!leaf) return false;
    if (record.kind === "diff") {
      destroyRecord(record);
      panes.close(leaf);
      if (active === record) { active = null; activate(panes.leaves()[0]?.record, { focus: true }); }
      return true;
    }
    if (record.kind === "terminal") {
      const running = liveSessions(record).length;
      if (running > 1 && !await window.YAAM?.confirm?.(t("Close terminal"), t("Close {count} terminals?", { count: running }))) return false;
      if (!panes.leafFor(record)) return false;
      closeTerminalRecord(record);
      return true;
    }
    if (record.doc?.dirty) {
      activate(record);
      const choice = await askUnsaved(record.doc);
      if (choice === "cancel" || !panes.leafFor(record)) return false;
      if (choice === "save" && !(await save(record.doc))) return false;
    }
    const { doc, viewState } = destroyRecord(record);
    if (doc) { remember(doc.path, viewState); discard(doc); }
    panes.close(leaf);
    if (active === record) { active = null; activate(panes.leaves()[0]?.record, { focus: true }); }
    return true;
  }

  /* ------------------------------------------------------- Runnable files */

  const runners = {
    python: { api: "pythonSettings", error: "Could not save Python interpreter settings.", title: "Python interpreter settings", extension: /\.py$/i, label: "Python", option: "pythonFile" },
    c: { api: "cSettings", error: "Could not save C compiler settings.", title: "C compiler settings", extension: /\.c$/i, label: "C", option: "cFile" },
    node: { api: "nodeSettings", error: "Could not save Node.js interpreter settings.", title: "Node.js interpreter settings", extension: /\.(?:js|mjs|cjs)$/i, label: "Node.js", option: "nodeFile" },
  };

  let runSettingsOpen = false;
  async function openRunSettings(record, language) {
    const runner = runners[language];
    if (runSettingsOpen) return false;
    runSettingsOpen = true;
    try {
      const result = await call(runner.api, runner.error);
      if (!result.ok) { await showError(result.errorKey); return false; }
      if (!records.has(record)) return false;
      const dialog = document.getElementById(`code-${language}-settings-template`).content.firstElementChild.cloneNode(true);
      localize(dialog);
      dialog.setAttribute("aria-label", t(runner.title));
      const field = dialog.querySelector('[name="executable"]'), failure = dialog.querySelector('[role="alert"]');
      const buttons = [...dialog.querySelectorAll("button")];
      field.value = result.config.executable;
      let saved = false, applying = false;
      dialog.querySelector(`[data-${language}-action="browse"]`).addEventListener("click", async () => {
        const picked = await call("pickNotebookFile", "Could not read the selected file.", "executable");
        if (picked.ok && picked.path) field.value = picked.path;
        else if (!picked.ok) failure.textContent = t(picked.errorKey);
      });
      dialog.querySelector(`[data-${language}-action="cancel"]`).addEventListener("click", () => dialog.close());
      dialog.querySelector("form").addEventListener("submit", async event => {
        event.preventDefault(); if (applying) return;
        applying = true; failure.textContent = ""; buttons.forEach(button => { button.disabled = true; });
        const result = await call(runner.api, runner.error, { executable: field.value.trim() });
        applying = false; buttons.forEach(button => { button.disabled = false; });
        if (result.ok) { saved = true; dialog.close(); } else failure.textContent = t(result.errorKey);
      });
      dialog.addEventListener("cancel", event => { if (applying) event.preventDefault(); });
      dialog.addEventListener("keydown", event => event.stopPropagation());
      const closed = new Promise(resolve => dialog.addEventListener("close", () => {
        dialog.remove(); record.root.querySelector(`.code-${language}-settings`)?.focus({ preventScroll: true }); resolve(saved);
      }, { once: true }));
      document.body.append(dialog); dialog.showModal(); field.focus();
      return await closed;
    } finally { runSettingsOpen = false; }
  }

  async function runFile(record, language) {
    const doc = record.doc, runner = runners[language];
    if (record.fileStarting || !doc || doc.notebook || !runner.extension.test(doc.path)) return;
    record.fileStarting = true; paintHeader(record);
    try {
      const result = await call(runner.api, runner.error);
      if (!result.ok) { await showError(result.errorKey); return; }
      if (!result.config.executable && !await openRunSettings(record, language)) return;
      if (!await save(doc) || !records.has(record) || record.doc !== doc) return;
      await openTerminal({ target: record, [runner.option]: doc.path, name: sessionName(`${runner.label} · ${doc.name}`) });
    } finally { record.fileStarting = false; paintHeader(record); }
  }

  /* ------------------------------------------------------------ terminals */

  const liveSessions = record => record.sessions.filter(session => !session.exitInfo);
  const rememberedSessions = record => liveSessions(record).filter(session => session.persistent !== false);
  const sessionOf = (record, id) => record.sessions.find(session => session.id === id) || null;
  const recordOfSession = session => [...records].find(record => record.kind === "terminal" && record.sessions.includes(session)) || null;
  const allSessions = () => panes.leaves().flatMap(leaf => (leaf.record.kind === "terminal" ? leaf.record.sessions : []));

  // "zsh", then "zsh 2", "zsh 3"... among the sessions open right now.
  function sessionName(base) {
    const names = new Set(allSessions().map(session => session.name));
    for (let index = 1; ; index += 1) {
      const name = index === 1 ? base : `${base} ${index}`;
      if (!names.has(name)) return name;
    }
  }

  function createTerminalRecord() {
    const root = terminalTemplate.content.firstElementChild.cloneNode(true);
    root.dataset.codePaneId = `code-pane-${++serial}`;
    localize(root);
    const record = { kind: "terminal", root, doc: null, editor: null, sessions: [], current: null,
      body: root.querySelector(".code-terminal-body"), tabs: root.querySelector(".code-terminal-tabs") };
    root.querySelector(".chat-pane-close:not(.code-terminal-add)").addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      void closePane(record);
    });
    const add = root.querySelector(".code-terminal-add");
    add.addEventListener("click", event => {
      event.stopPropagation();
      activate(record);
      void openShellMenu(add, shell => openTerminal({ shell, target: record }));
    });
    root.addEventListener("pointerdown", () => activate(record), true);
    record.tabs.addEventListener("click", event => {
      const tab = event.target.closest(".code-terminal-tab");
      const session = tab && sessionOf(record, tab.dataset.sessionId);
      if (!session) return;
      if (event.target.closest(".code-terminal-tab-close")) { void closeSession(session); return; }
      selectSession(record, session);
      activate(record, { focus: true });
    });
    record.tabs.addEventListener("contextmenu", event => {
      const tab = event.target.closest(".code-terminal-tab");
      const session = tab && sessionOf(record, tab.dataset.sessionId);
      if (!session) return;
      event.preventDefault();
      event.stopPropagation();
      selectSession(record, session);
      activate(record);
      openMenu(terminalMenu, event, session);
    });
    record.tabs.addEventListener("keydown", event => {
      const index = record.sessions.indexOf(record.current);
      if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
        const next = record.sessions[(index + (event.key === "ArrowRight" ? 1 : -1) + record.sessions.length) % record.sessions.length];
        if (!next) return;
        event.preventDefault();
        selectSession(record, next);
        record.tabs.querySelector('[aria-selected="true"]')?.focus();
      } else if (event.key === "Enter" || event.key === " ") { event.preventDefault(); activate(record, { focus: true }); }
      else if (event.key === "Delete" || event.key === "Backspace") { event.preventDefault(); if (record.current) void closeSession(record.current); }
    });
    record.tabs.addEventListener("dragstart", event => {
      const tab = event.target.closest(".code-terminal-tab");
      const session = tab && sessionOf(record, tab.dataset.sessionId);
      if (!session || !event.dataTransfer) { event.preventDefault(); return; }
      // Like explorer drags, this intentional drag must not reach the global
      // handler that cancels accidental dragging of the app's content.
      event.stopPropagation();
      draggedSession = session;
      event.dataTransfer.setData(TERMINAL_DRAG, session.id);
      event.dataTransfer.effectAllowed = "move";
      tab.classList.add("is-dragging");
      view.classList.add("is-dragging-terminal");
    });
    records.add(record);
    return record;
  }

  function paintTerminalHeader(record) {
    if (record?.kind !== "terminal") return;
    const existing = new Map([...record.tabs.querySelectorAll(".code-terminal-tab")].map(tab => [tab.dataset.sessionId, tab]));
    const tabs = record.sessions.map(session => {
      let tab = existing.get(session.id);
      if (!tab) {
        tab = tabTemplate.content.firstElementChild.cloneNode(true);
        tab.dataset.sessionId = session.id;
        localize(tab);
      }
      existing.delete(session.id);
      tab.querySelector(".code-terminal-tab-label").textContent = session.name;
      tab.title = session.exitInfo ? t("The process exited with code {code}.", { code: session.exitInfo.exitCode ?? 0 }) : session.title || session.name;
      tab.classList.toggle("is-exited", Boolean(session.exitInfo));
      const selected = session === record.current;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      return tab;
    });
    for (const tab of existing.values()) tab.remove();
    tabs.forEach((tab, index) => { if (record.tabs.children[index] !== tab) record.tabs.insertBefore(tab, record.tabs.children[index] || null); });
    const name = record.current?.name || t("Terminal");
    record.root.setAttribute("aria-label", `${t("Terminal")}: ${name}`);
    record.root.querySelector(".chat-pane-header").title = name;
  }

  function selectSession(record, session) {
    if (!session || !record.sessions.includes(session)) return;
    record.current = session;
    for (const item of record.sessions) { if (item === session) item.show(); else item.hide(); }
    paintTerminalHeader(record);
    changed();
  }

  const terminalHost = {
    onOutput: () => outputArrived(),
    onTitle: session => paintTerminalHeader(recordOfSession(session)),
    onExit: session => { paintTerminalHeader(recordOfSession(session)); terminalsChanged(); },
    onClose: session => { void closeSession(session); },
    onFocus: session => activate(recordOfSession(session)),
    onContextMenu: (event, session) => { activate(recordOfSession(session)); openMenu(terminalMenu, event, session); },
  };

  // silent: restoring skips shells that no longer start, without dialogs.
  async function addSession(record, { shell = "", id = "", cwd = "", name = "", history = "", pythonFile, cFile, nodeFile, silent = false } = {}) {
    // The new session takes the panel while its shell starts, so the shell
    // opens with the panel's size.
    for (const item of record.sessions) item.hide();
    const result = await window.YAAMCodeTerminal.createSession(record.body, { shell, id, cwd, name, history, pythonFile, cFile, nodeFile }, terminalHost);
    if (!records.has(record)) { result.session?.dispose(); return null; }
    if (!result.ok) {
      record.current?.show();
      if (!silent) await showError(result.errorKey || "The terminal could not be started.");
      return null;
    }
    const session = result.session;
    if (!name) session.name = sessionName(session.shell.name);
    record.sessions.push(session);
    selectSession(record, session);
    terminalsChanged();
    return session;
  }

  // A new shell: in the given terminal panel, else the terminal panel used
  // last, else a new panel under the active one (or alone).
  async function openTerminal({ shell = "", target = null, edge = "", pythonFile, cFile, nodeFile, name = "" } = {}) {
    await start();
    if (!explorer) return null;
    if (shell && shell !== preferredShell) { preferredShell = shell; changed(); }
    let record = null;
    if (!edge) {
      const wanted = inLayout(target);
      record = wanted?.kind === "terminal" ? wanted : active?.kind === "terminal" ? active : inLayout(lastTerminal);
    }
    if (!record) {
      record = createTerminalRecord();
      const beside = inLayout(target) || inLayout(active);
      if (beside) panes.split(panes.leafFor(beside), record, edge || "bottom");
      else panes.show(record);
    }
    const session = await addSession(record, { shell, pythonFile, cFile, nodeFile, name });
    if (!session && records.has(record) && !record.sessions.length) { closeTerminalRecord(record); return null; }
    activate(record, { focus: true });
    return session;
  }

  function closeTerminalRecord(record) {
    const leaf = panes.leafFor(record);
    destroyRecord(record);
    if (leaf) panes.close(leaf);
    if (lastTerminal === record) lastTerminal = null;
    if (active === record) { active = null; activate(panes.leaves()[0]?.record, { focus: true }); }
    terminalsChanged();
  }

  async function closeSession(session) {
    const record = recordOfSession(session);
    if (!record) return;
    const index = record.sessions.indexOf(session);
    record.sessions.splice(index, 1);
    session.dispose();
    if (!record.sessions.length) { closeTerminalRecord(record); return; }
    if (record.current === session) selectSession(record, record.sessions[Math.min(index, record.sessions.length - 1)]);
    else paintTerminalHeader(record);
    if (active === record) record.current?.focus();
    terminalsChanged();
  }

  // Puts the session into the target panel at the index (last when omitted);
  // a panel left without sessions closes.
  function moveSession(session, target, index = target.sessions.length) {
    const source = recordOfSession(session);
    if (!source || !panes.leafFor(target)) return;
    const from = source.sessions.indexOf(session);
    source.sessions.splice(from, 1);
    if (source === target) {
      if (index > from) index -= 1;
      source.sessions.splice(index, 0, session);
      selectSession(source, session);
      activate(source, { focus: true });
      terminalsChanged();
      return;
    }
    target.sessions.splice(index, 0, session);
    const element = session.element;
    // Moving keeps the terminal's renderer and scrollback untouched.
    if (element.isConnected && typeof target.body.moveBefore === "function") target.body.moveBefore(element, null);
    else target.body.append(element);
    selectSession(target, session);
    if (!source.sessions.length) closeTerminalRecord(source);
    else if (source.current === session) selectSession(source, source.sessions[Math.min(from, source.sessions.length - 1)]);
    else paintTerminalHeader(source);
    activate(target, { focus: true });
    terminalsChanged();
  }

  // A new panel on the given edge of the target, holding the session.
  function splitSession(session, target, edge) {
    const source = recordOfSession(session), leaf = panes.leafFor(target);
    if (!source || !leaf) return;
    if (source === target && source.sessions.length === 1) { activate(source, { focus: true }); return; }
    const record = createTerminalRecord();
    panes.split(leaf, record, edge);
    moveSession(session, record);
  }

  /* ------------------------------------------------------- Git and diffs */

  function createDiffRecord() {
    const root = diffTemplate.content.firstElementChild.cloneNode(true);
    root.dataset.codePaneId = `code-pane-${++serial}`;
    localize(root);
    const record = { kind: "diff", root, doc: null, editor: null, spec: null };
    record.editor = window.YAAMCodeEditor.createDiffEditor(monaco, root, { onFocus: () => activate(record) });
    root.querySelector(".chat-pane-close").addEventListener("click", event => { event.preventDefault(); event.stopPropagation(); void closePane(record); });
    root.addEventListener("pointerdown", () => activate(record), true);
    records.add(record);
    return record;
  }
  function paintDiffHeader(record) {
    if (record?.kind !== "diff" || !record.spec) return;
    const { spec } = record;
    record.root.querySelector(".code-pane-title").textContent = spec.name;
    record.root.querySelector(".code-pane-folder").textContent = [folderOf(spec.path), spec.description].filter(Boolean).join(" · ");
    record.root.setAttribute("aria-label", `${spec.path} · ${spec.description || ""}`);
    record.root.querySelector(".chat-pane-header").title = `${spec.path}${spec.description ? ` · ${spec.description}` : ""}`;
  }
  // One side of a comparison: a revision of the file, the working file, or nothing.
  async function diffText(side) {
    if (!side) return "";
    const result = side.worktree
      ? await call("readCodebaseFile", "Could not open the file.", side.path)
      : await call("gitQuery", "Could not open the file.", "showFile", { rev: side.rev, path: side.path });
    if (!result.ok) throw result;
    return result.content || "";
  }
  // Shows a comparison in the comparison panel (one panel, reused), opened
  // beside the editor panel used last.
  async function openDiff(spec) {
    await start();
    if (!monaco || !spec) return;
    let original, modified;
    try { [original, modified] = await Promise.all([diffText(spec.original), diffText(spec.modified)]); }
    catch (result) { await showError(result?.errorKey || "Could not open the file."); return; }
    let record = inLayout(diffRecord);
    if (!record) {
      record = createDiffRecord();
      diffRecord = record;
      const host = inLayout(lastEditor) || inLayout(active);
      if (host) panes.split(panes.leafFor(host), record, host.kind === "terminal" ? "top" : "right");
      else panes.show(record);
    }
    record.spec = spec;
    record.editor.show({ name: spec.name, original, modified });
    paintDiffHeader(record);
    activate(record, { focus: true });
  }

  const gitSection = document.getElementById("code-git");
  function createGitPanel(saved) {
    const dialogRoot = document.getElementById("code-git-dialog");
    git = window.YAAMCodeGit.create({
      root: gitSection, body: document.getElementById("code-git-body"), toggle: document.getElementById("code-git-toggle"),
      badge: document.getElementById("code-git-branch"), badgeName: document.getElementById("code-git-branch-name"), badgeSync: document.getElementById("code-git-branch-sync"),
      refreshButton: document.getElementById("code-git-refresh"), moreButton: document.getElementById("code-git-more"), menu: document.getElementById("code-git-menu"),
      dialog: { root: dialogRoot, form: document.getElementById("code-git-form"), title: document.getElementById("code-git-dialog-title"), label: document.getElementById("code-git-dialog-label"),
        input: document.getElementById("code-git-dialog-input"), error: document.getElementById("code-git-dialog-error"), confirm: document.getElementById("code-git-dialog-confirm"), cancel: document.getElementById("code-git-dialog-cancel") },
      host: {
        openFile: path => openFile(path, { focus: true }),
        openDiff,
        confirm: (title, message) => window.YAAM?.confirm?.(title, message),
        copy: text => window.YAAM?.copyOutputCode?.(text),
        changed,
      },
    });
    git.applyState(saved);
  }
  // Dragging the divider above the Git panel changes its height.
  (() => {
    const divider = document.getElementById("code-git-divider");
    if (!divider || !gitSection) return;
    let dragging = false, startY = 0, startHeight = 0;
    divider.addEventListener("pointerdown", event => {
      if (event.button !== 0 || !git || gitSection.classList.contains("is-collapsed")) return;
      dragging = true;
      startY = event.clientY;
      startHeight = gitSection.getBoundingClientRect().height;
      divider.classList.add("is-dragging");
      divider.setPointerCapture(event.pointerId);
      event.preventDefault();
    });
    divider.addEventListener("pointermove", event => {
      if (!dragging) return;
      const total = divider.parentElement.getBoundingClientRect().height;
      const next = Math.max(96, Math.min(startHeight + (startY - event.clientY), total - 120));
      gitSection.style.setProperty("--code-git-height", `${Math.round(next)}px`);
    });
    const end = () => {
      if (!dragging) return;
      dragging = false;
      divider.classList.remove("is-dragging");
      git?.setHeight(gitSection.getBoundingClientRect().height);
    };
    divider.addEventListener("pointerup", end);
    divider.addEventListener("pointercancel", end);
  })();

  /* -------------------------------------------------------------- dialogs */

  const unsavedDialog = document.getElementById("code-unsaved-dialog");
  function askUnsaved(doc) {
    return new Promise(resolve => {
      document.getElementById("code-unsaved-message").textContent = t("Save the changes to {name} before closing?", { name: doc.name });
      let choice = "cancel";
      const buttons = { save: "code-unsaved-save", discard: "code-unsaved-discard", cancel: "code-unsaved-cancel" };
      const events = new AbortController();
      for (const [name, id] of Object.entries(buttons)) {
        document.getElementById(id).addEventListener("click", () => { choice = name; unsavedDialog.close(); }, { signal: events.signal });
      }
      unsavedDialog.addEventListener("close", () => { events.abort(); resolve(choice); }, { once: true });
      unsavedDialog.showModal();
      document.getElementById(buttons.save).focus();
    });
  }

  const nameDialog = document.getElementById("code-name-dialog");
  const nameInput = document.getElementById("code-name-input"), nameError = document.getElementById("code-name-error");
  let nameSubmit = null, submitting = null;
  // submit(name) performs the operation and returns an error key, or "" when done.
  function askName({ title, confirm, value = "", location, submit }) {
    document.getElementById("code-name-title").textContent = t(title);
    document.getElementById("code-name-confirm").textContent = t(confirm);
    document.getElementById("code-name-confirm").dataset.i18n = confirm;
    document.getElementById("code-name-location").textContent = `codebase/${location ? `${location}/` : ""}`;
    nameInput.value = value;
    nameError.textContent = "";
    nameError.classList.add("hidden");
    nameSubmit = submit;
    nameDialog.showModal();
    nameInput.focus();
    // Renaming "main.test.js" preselects "main.test", ready to be retyped.
    const dot = value.lastIndexOf(".");
    nameInput.setSelectionRange(0, dot > 0 ? dot : value.length);
  }
  document.getElementById("code-name-form")?.addEventListener("submit", async event => {
    event.preventDefault();
    const submit = nameSubmit;
    if (!submit || submit === submitting) return;
    submitting = submit;
    let errorKey = "";
    try { errorKey = await submit(nameInput.value); }
    catch { errorKey = "Could not create the file."; }
    finally { if (submitting === submit) submitting = null; }
    if (nameSubmit !== submit || !nameDialog.open) return;
    if (!errorKey) { nameDialog.close(); return; }
    nameError.textContent = t(errorKey);
    nameError.classList.remove("hidden");
    nameInput.focus();
  });
  nameInput?.addEventListener("input", () => nameError.classList.add("hidden"));
  document.getElementById("code-name-cancel")?.addEventListener("click", () => nameDialog.close());
  nameDialog?.addEventListener("close", () => { if (!nameDialog.open) nameSubmit = null; });

  /* ---------------------------------------------------- explorer commands */

  // Open documents, remembered views and the tree follow a renamed or moved entry.
  function retarget(from, to) {
    for (const doc of [...docs.values()]) {
      if (!isUnder(doc.path, from)) continue;
      docs.delete(doc.path);
      doc.rename(`${to}${doc.path.slice(from.length)}`);
      docs.set(doc.path, doc);
      paintHeader(recordOf(doc));
    }
    views = Object.fromEntries(Object.entries(views).map(([path, value]) => [isUnder(path, from) ? `${to}${path.slice(from.length)}` : path, value]));
    explorer.retarget(from, to);
    renderedLayout();
    updateDirty();
  }

  // Entries that vanished from the disk close their clean panels; edited ones
  // stay so the text can be saved again.
  function forget(rel) {
    for (const doc of [...docs.values()]) {
      if (!isUnder(doc.path, rel) || doc.dirty) continue;
      const record = recordOf(doc);
      if (record) { const leaf = panes.leafFor(record); destroyRecord(record); panes.close(leaf); if (active === record) active = null; }
      discard(doc);
    }
    for (const path of Object.keys(views)) if (isUnder(path, rel)) delete views[path];
    explorer.forget(rel);
    if (!active) activate(panes.leaves()[0]?.record);
  }

  function create(kind, item) {
    const dir = explorer.targetFolder(item === undefined ? explorer.selected : item);
    const isFolder = kind === "folder";
    askName({ title: isFolder ? "New folder" : "New file", confirm: "Create", location: dir, submit: async name => {
      const fallback = isFolder ? "Could not create the folder." : "Could not create the file.";
      const result = await call(isFolder ? "createCodebaseFolder" : "createCodebaseFile", fallback, dir, name);
      if (!result.ok) return result.errorKey || fallback;
      await explorer.reveal(result.path);
      if (!isFolder) void openFile(result.path, { focus: true });
      return "";
    } });
  }

  const movingPaths = new Set();
  const isMoving = path => [...movingPaths].some(from => isUnder(path, from));
  async function changePath(method, fallback, from, value) {
    movingPaths.add(from);
    try {
      const result = await call(method, fallback, from, value);
      if (result.ok && result.path !== from) retarget(from, result.path);
      return result;
    } finally { movingPaths.delete(from); }
  }

  function rename(item) {
    if (!item) return;
    const fallback = item.kind === "folder" ? "Could not rename the folder." : "Could not rename the file.";
    askName({ title: "Rename", confirm: "Rename", value: item.name, location: folderOf(item.path), submit: async name => {
      const result = await changePath("renameCodebaseEntry", fallback, item.path, name);
      if (!result.ok) return result.errorKey || fallback;
      await explorer.reveal(result.path);
      return "";
    } });
  }

  async function remove(item) {
    if (!item) return;
    const isFolder = item.kind === "folder";
    const fallback = isFolder ? "Could not delete the folder." : "Could not delete the file.";
    const question = isFolder ? "Delete folder {name} and its contents?" : "Delete file {name}?";
    if (!await window.YAAM?.confirm?.("Delete", t(question, { name: item.name }))) return;
    // Deleting is the explicit choice to drop the unsaved edits of the entry.
    for (const doc of [...docs.values()]) if (isUnder(doc.path, item.path) && doc.dirty) {
      const record = recordOf(doc);
      if (record) { const leaf = panes.leafFor(record); destroyRecord(record); panes.close(leaf); if (active === record) active = null; }
      discard(doc);
    }
    let result = await call("deleteCodebaseEntry", fallback, item.path, false);
    if (!result.ok && result.trashFailed) {
      if (!await window.YAAM?.confirm?.("Delete", t("{name} could not be moved to the trash. Delete it permanently?", { name: item.name }))) return;
      result = await call("deleteCodebaseEntry", fallback, item.path, true);
    }
    if (!result.ok) { await showError(result.errorKey || fallback); return; }
    forget(item.path);
    await explorer.refresh();
  }

  // cut: the move completes a cut and paste, which can be pasted only once.
  async function move(from, toDir, kind, { cut = false } = {}) {
    const fallback = kind === "folder" ? "Could not move the folder." : "Could not move the file.";
    const result = await changePath("moveCodebaseEntry", fallback, from, toDir);
    if (!result.ok) { await showError(result.errorKey || fallback); return false; }
    if (cut) explorer.clipboard = null;
    await explorer.reveal(result.path);
    return true;
  }

  async function paste(item) {
    const clip = explorer.clipboard;
    if (!clip) return;
    const dir = explorer.targetFolder(item === undefined ? explorer.selected : item);
    if (clip.cut) { await move(clip.path, dir, clip.kind, { cut: true }); return; }
    const fallback = clip.kind === "folder" ? "Could not copy the folder." : "Could not copy the file.";
    const result = await call("copyCodebaseEntry", fallback, clip.path, dir);
    if (!result.ok) { await showError(result.errorKey || fallback); return; }
    await explorer.reveal(result.path);
  }

  async function importFiles(paths, dir) {
    const result = await call("importCodebaseFiles", "Could not import the files.", paths, dir);
    if (!result.ok) { await showError(result.errorKey || "Could not import the files."); return; }
    await explorer.reveal(result.imported[0].path);
    if (result.skipped) await showError("Some items could not be imported.");
  }

  async function action(name, item) {
    if (name === "new-file") return create("file", item);
    if (name === "new-folder") return create("folder", item);
    if (name === "paste") return paste(item);
    if (!item) return undefined;
    if (name === "open") return item.kind === "file" ? openFile(item.path, { focus: true }) : undefined;
    if (name === "open-side") return item.kind === "file" ? openFile(item.path, { focus: true, edge: "right" }) : undefined;
    if (name === "rename") return rename(item);
    if (name === "delete") return remove(item);
    if (name === "cut" || name === "copy") { explorer.clipboard = { path: item.path, kind: item.kind, cut: name === "cut" }; return undefined; }
    const bridge = { "copy-path": ["copyCodebasePath", "Could not copy the path.", item.path, false],
      "copy-relative-path": ["copyCodebasePath", "Could not copy the path.", item.path, true],
      reveal: ["revealCodebaseEntry", "Could not show the file.", item.path] }[name];
    if (!bridge) return undefined;
    const result = await call(...bridge);
    if (!result.ok) await showError(result.errorKey || bridge[1]);
    return undefined;
  }

  /* ---------------------------------------------------------------- menus */

  function hideMenus() {
    for (const menu of menus) menu.classList.add("hidden");
    menuTarget = null;
    shellChoice = null;
    git?.closeMenu();
  }
  function placeMenu(menu, left, top) {
    menu.classList.remove("hidden");
    const rect = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(left, innerWidth - rect.width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(top, innerHeight - rect.height - 8))}px`;
  }
  function openMenu(menu, event, target) {
    document.querySelectorAll(".workflow-menu").forEach(item => item.classList.add("hidden"));
    shellChoice = null;
    menuTarget = target;
    if (menu === explorerMenu) {
      const show = { open: target?.kind === "file", "open-side": target?.kind === "file", paste: Boolean(explorer.clipboard),
        cut: Boolean(target), copy: Boolean(target), "copy-path": true, "copy-relative-path": true, reveal: true,
        rename: Boolean(target), delete: Boolean(target) };
      for (const button of menu.querySelectorAll("[data-code-action]")) {
        button.classList.toggle("hidden", Object.hasOwn(show, button.dataset.codeAction) && !show[button.dataset.codeAction]);
      }
    } else if (menu === terminalMenu) {
      menu.querySelector('[data-code-action="copy"]').disabled = !target.hasSelection();
    } else {
      const selection = target.editor.editor.getSelection();
      for (const button of menu.querySelectorAll('[data-code-action="cut"], [data-code-action="copy"]')) button.disabled = !selection || selection.isEmpty();
      menu.querySelector('[data-code-action="save"]').disabled = !target.doc?.dirty;
    }
    placeMenu(menu, event.clientX, event.clientY);
  }

  // The shells found on this computer, the one chosen last marked; choose(id)
  // runs when one is picked.
  async function openShellMenu(anchor, choose) {
    hideMenus();
    const result = await call("listTerminalShells", "No shell was found.");
    const shells = result.ok && Array.isArray(result.shells) ? result.shells : [];
    const wanted = shells.some(shell => shell.id === preferredShell) ? preferredShell : shells.find(shell => shell.default)?.id || shells[0]?.id || "";
    shellMenuItems.replaceChildren();
    if (!shells.length) {
      const note = document.createElement("button");
      note.type = "button";
      note.disabled = true;
      note.textContent = t(result.errorKey || "No shell was found.");
      shellMenuItems.append(note);
    }
    for (const shell of shells) {
      const button = document.createElement("button");
      button.type = "button";
      button.setAttribute("role", "menuitem");
      button.dataset.shellId = shell.id;
      const icon = document.createElement("span");
      icon.className = "menu-icon-shell";
      icon.setAttribute("aria-hidden", "true");
      const name = document.createElement("span");
      name.className = "code-shell-name";
      name.textContent = shell.name;
      button.append(icon, name);
      if (shell.id === wanted) {
        const badge = document.createElement("span");
        badge.className = "code-shell-badge";
        badge.textContent = t("Default");
        button.append(badge);
      }
      shellMenuItems.append(button);
    }
    shellChoice = choose;
    const rect = anchor.getBoundingClientRect();
    placeMenu(shellMenu, rect.left, rect.bottom + 4);
    (shellMenuItems.querySelector(`[data-shell-id="${CSS.escape(wanted)}"]`) || shellMenuItems.querySelector("button"))?.focus();
  }
  shellMenu.addEventListener("click", event => {
    const id = event.target.closest("[data-shell-id]")?.dataset.shellId;
    const choose = shellChoice;
    hideMenus();
    if (id && choose) void choose(id);
  });
  shellMenu.addEventListener("keydown", event => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const items = [...shellMenuItems.querySelectorAll("button:not(:disabled)")];
    if (!items.length) return;
    event.preventDefault();
    const index = items.indexOf(document.activeElement);
    items[(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length].focus();
  });
  explorerMenu.addEventListener("click", event => {
    const name = event.target.closest("[data-code-action]")?.dataset.codeAction;
    const target = menuTarget;
    hideMenus();
    // A menu opened on the empty area acts on the codebase root.
    if (name) void action(name, target || (["copy-path", "copy-relative-path", "reveal"].includes(name) ? { kind: "folder", path: "", name: "codebase" } : null));
  });
  editorMenu.addEventListener("click", event => {
    const name = event.target.closest("[data-code-action]")?.dataset.codeAction;
    const record = menuTarget;
    hideMenus();
    if (!name || !record || !records.has(record)) return;
    if (name === "save") void save(record.doc);
    else record.editor.run(name);
  });
  terminalMenu.addEventListener("click", event => {
    const name = event.target.closest("[data-code-action]")?.dataset.codeAction;
    const session = menuTarget;
    hideMenus();
    if (!name || !session || !recordOfSession(session)) return;
    if (name === "close-terminal") void closeSession(session);
    else void session.run(name);
  });
  document.addEventListener("pointerdown", event => {
    if (!menus.some(menu => menu.contains(event.target))) hideMenus();
  }, true);
  window.addEventListener("blur", hideMenus);
  window.addEventListener("resize", hideMenus);

  /* ------------------------------------ drag files and sessions into panels */

  function clearTabMarks() {
    for (const element of view.querySelectorAll(".is-drop-before, .is-drop-after, .code-terminal-tabs.is-drop-target")) {
      element.classList.remove("is-drop-before", "is-drop-after", "is-drop-target");
    }
  }
  function endDrag() {
    if (!draggedPath && !draggedSession && !panes.previewPane) return;
    draggedPath = "";
    draggedSession = null;
    panes.clearPreview();
    clearTabMarks();
    for (const tab of view.querySelectorAll(".code-terminal-tab.is-dragging")) tab.classList.remove("is-dragging");
    view.classList.remove("is-dragging-file", "is-dragging-terminal", "is-drop-target");
  }
  const recordAt = element => {
    const id = element?.closest?.(".code-pane")?.dataset.codePaneId;
    return [...records].find(record => record.root.dataset.codePaneId === id) || null;
  };
  // Where a dragged session would land: among the tabs of a terminal panel
  // (at an index), in the middle of a terminal panel, or on an edge of any panel.
  function sessionDropTarget(event) {
    const record = recordAt(event.target);
    if (!record) return null;
    if (record.kind === "terminal" && event.target.closest(".chat-pane-header")) {
      const tab = event.target.closest(".code-terminal-tab");
      if (!tab) return { record, zone: "tabs", index: record.sessions.length, tab: null };
      const rect = tab.getBoundingClientRect();
      const before = event.clientX < rect.left + rect.width / 2;
      return { record, zone: "tabs", index: record.sessions.findIndex(session => session.id === tab.dataset.sessionId) + (before ? 0 : 1), tab, before };
    }
    const edge = panes.edgeAt(record.root, event, { center: record.kind === "terminal" ? 0.5 : 0 });
    return { record, zone: edge === "center" ? "center" : "edge", edge };
  }
  // A file dropped from the operating system would replace the app page (and
  // every unsaved edit) with that file: the editor area refuses such drops.
  const refuseOsDrop = event => {
    if (window.YAAMChatFileDrop?.isOsFileDrag(event) !== true) return false;
    event.preventDefault();
    event.dataTransfer.dropEffect = "none";
    return true;
  };
  view.addEventListener("dragover", event => {
    if (refuseOsDrop(event)) return;
    if (draggedSession && event.dataTransfer?.types.includes(TERMINAL_DRAG)) {
      const target = sessionDropTarget(event);
      if (!target) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      clearTabMarks();
      if (target.zone === "tabs") {
        panes.clearPreview();
        if (target.tab) target.tab.classList.add(target.before ? "is-drop-before" : "is-drop-after");
        else target.record.tabs.classList.add("is-drop-target");
      } else if (target.zone === "center") panes.showPreview(target.record, "center", t("Move terminal here"));
      else panes.showPreview(target.record, target.edge, t("Open terminal here"));
      return;
    }
    if (!draggedPath || !event.dataTransfer?.types.includes(FILE_DRAG)) return;
    const record = recordAt(event.target);
    if (!record && !panes.isEmpty) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    if (!record) { view.classList.add("is-drop-target"); return; }
    panes.showPreview(record, panes.edgeAt(record.root, event),
      t(recordOf(docs.get(draggedPath)) ? "Show open file" : "Open file here"));
  });
  view.addEventListener("dragleave", event => {
    if (view.contains(event.relatedTarget)) return;
    panes.clearPreview();
    clearTabMarks();
    view.classList.remove("is-drop-target");
  });
  view.addEventListener("drop", event => {
    if (refuseOsDrop(event)) return;
    if (draggedSession) {
      const session = draggedSession, target = sessionDropTarget(event);
      const own = event.dataTransfer?.getData(TERMINAL_DRAG) === session.id;
      endDrag();
      if (!own || !target) return;
      event.preventDefault();
      event.stopPropagation();
      if (target.zone === "tabs") moveSession(session, target.record, target.index);
      else if (target.zone === "center") moveSession(session, target.record);
      else splitSession(session, target.record, target.edge);
      return;
    }
    const path = draggedPath, record = recordAt(event.target);
    view.classList.remove("is-drop-target");
    if (!path || event.dataTransfer?.getData(FILE_DRAG) !== path || (!record && !panes.isEmpty)) { panes.clearPreview(); return; }
    event.preventDefault();
    event.stopPropagation();
    const edge = record ? panes.edgeAt(record.root, event) : "";
    endDrag();
    void openFile(path, { focus: true, target: record, edge });
  });
  document.addEventListener("dragend", endDrag);
  window.addEventListener("blur", endDrag);

  /* -------------------------------------------------------- disk changes */

  // Someone else (often an agent) changed the codebase: refresh the tree and
  // reload untouched files. Edited files keep the user's text; saving them
  // then asks before overwriting.
  let syncing = null;
  function syncWithDisk() {
    if (syncing) { stale = true; return syncing; }
    syncing = syncDocuments().catch(() => {}).finally(() => {
      syncing = null;
      // Events that arrived meanwhile are handled by one more pass.
      if (stale && visible()) diskChanged();
    });
    return syncing;
  }
  async function syncDocuments() {
    stale = false;
    await explorer.refresh();
    for (const doc of [...docs.values()]) {
      const file = doc.path;
      if (isMoving(file)) continue;
      const stat = await call("statCodebaseEntry", "", file);
      if (docs.get(file) !== doc || isMoving(file)) continue;
      if (!stat.ok) { if (stat.missing && !doc.dirty) forget(doc.path); continue; }
      if (stat.mtimeMs === doc.stat?.mtimeMs && stat.size === doc.stat?.size) continue;
      const result = await call("readCodebaseFile", "", file);
      if (!result.ok || docs.get(file) !== doc || isMoving(file)) continue;
      // Still being written (by an agent, or by our own save): a half-written
      // file must never replace the text on screen. The next event retries.
      if (result.mtimeMs !== stat.mtimeMs || result.size !== stat.size || saves.has(doc)) { stale = true; continue; }
      doc.stat = { mtimeMs: result.mtimeMs, size: result.size };
      if (result.version === doc.version) continue;
      if (doc.dirty || doc.notebook?.busy) { doc.changedOnDisk = true; continue; }
      // Replacing the text moves the cursor: keep the reader where they were.
      const record = recordOf(doc), viewState = record?.editor.viewState();
      doc.reload(result);
      if (viewState) record.editor.editor.restoreViewState(viewState);
    }
  }
  function diskChanged() {
    if (!visible()) { stale = true; return; }
    clearTimeout(changeTimer);
    changeTimer = setTimeout(() => { changeTimer = 0; void syncWithDisk(); }, 150);
    git?.refresh();
  }

  /* ------------------------------------------------------------ lifecycle */

  // Lazy loading with prediction. The Code section starts on its first visit
  // (or when a file is opened from elsewhere). When the last session left
  // files open there, the section is prepared beforehand in the background,
  // one step per idle period: Monaco, the file tree, the documents of the
  // saved layout with their models and their panels (hidden). The first
  // visit then only lays out what is ready, at the saved reading positions;
  // a visit during the preparation finishes it at full speed. Shells start on
  // the first visit, and nothing is saved before it: until then the saved
  // state stays exactly as the last session left it.
  let visited = false, idleWake = null, deferredTerminals = null, terminalsStarting = null;
  function idleStep(background) {
    if (!background || visited) return Promise.resolve();
    return new Promise(resolve => {
      let handle = 0;
      const wake = () => { if (idleWake === wake) idleWake = null; cancelIdleCallback(handle); resolve(); };
      handle = requestIdleCallback(wake, { timeout: 3000 });
      idleWake = wake;
    });
  }
  // Shells of the restored terminal panels, once their panels are placed.
  async function restoreTerminals(pending, remembered) {
    for (const { record, ids, activeId } of pending) {
      for (const id of ids) {
        const data = remembered.get(id);
        await addSession(record, { id, shell: data.shell, cwd: data.cwd, name: data.name, history: data.history, silent: true });
      }
      if (!records.has(record)) continue;
      if (!record.sessions.length) closeTerminalRecord(record);
      else selectSession(record, sessionOf(record, activeId) || record.sessions[0]);
    }
  }
  function startDeferredTerminals() {
    if (!deferredTerminals) return terminalsStarting;
    const { pending, remembered, activeTerminal } = deferredTerminals;
    deferredTerminals = null;
    terminalsStarting = restoreTerminals(pending, remembered).then(() => {
      const record = activeTerminal ? [...records].find(item => item.kind === "terminal" && sessionOf(item, activeTerminal)) : null;
      if (record) activate(record);
    }).catch(() => {});
    return terminalsStarting;
  }
  function start({ background = false } = {}) {
    if (!background && !visited) { visited = true; idleWake?.(); }
    ready ||= (async () => {
      emptyText.textContent = t("Loading...");
      // The file tree does not need Monaco. Waiting for the editor first left
      // the codebase invisible whenever that load failed or never finished.
      const editorReady = window.YAAMCodeEditor.load();
      const [saved, savedTerminals] = await Promise.all([call("loadCodeEditorState", ""), call("loadTerminalSessions", "")]);
      const state = saved.state || {};
      views = state.views && typeof state.views === "object" ? state.views : {};
      preferredShell = typeof state.terminalShell === "string" ? state.terminalShell : "";
      await idleStep(background);
      explorer = window.YAAMCodeExplorer.create({
        list: document.getElementById("code-explorer-list"), scroll: document.getElementById("code-explorer-scroll"),
        empty: document.getElementById("code-explorer-empty"), error: document.getElementById("code-explorer-error"),
        host: { openFile, isMoving, showMenu: (event, item) => openMenu(explorerMenu, event, item), move, action, importFiles, changed,
          error: showError, dragStart: path => { draggedPath = path; view.classList.add("is-dragging-file"); }, dragEnd: endDrag },
      });
      explorer.expanded = state.expanded;
      createGitPanel(state.git);
      unwatch?.();
      unwatch = window.YAAM?.onCodebaseChanged?.(diskChanged) || null;
      await Promise.all([explorer.refresh(), git.refreshNow()]);
      try {
        monaco = await editorReady;
      } catch {
        emptyText.textContent = t("Could not load the code editor.");
        return;
      }
      // Reopen the panels of the last session; files that vanished are skipped.
      const files = [];
      const collect = node => { if (node?.file) files.push(node.file); else if (node && !node.terminal) { collect(node.first); collect(node.second); } };
      collect(state.layout);
      let restored;
      if (background && !visited) {
        // In the background one file per idle period, the active one first.
        restored = new Map();
        for (const file of [...files].sort((a, b) => (b === state.active) - (a === state.active))) {
          await idleStep(background);
          restored.set(file, await openDocument(file, { silent: true }));
        }
      } else restored = new Map(await Promise.all(files.map(async file => [file, await openDocument(file, { silent: true })])));
      const remembered = new Map((savedTerminals.state?.sessions || []).map(session => [session.id, session]));
      const pendingTerminals = [];
      await idleStep(background);
      const hidden = !visible();
      panes.restore(state.layout, node => {
        if (node.terminal) {
          const ids = (node.sessions || []).filter(id => remembered.has(id));
          if (!ids.length) return null;
          const record = createTerminalRecord();
          pendingTerminals.push({ record, ids, activeId: node.active });
          return record;
        }
        const doc = restored.get(node.file);
        if (!doc) return null;
        const record = createRecord();
        setDocument(record, doc);
        // A hidden panel has no scroll box: its reading position is applied
        // when it is first shown.
        if (hidden) record.pendingView = doc.viewState || null;
        return record;
      });
      emptyText.textContent = t("Select a file to open it here.");
      const editorRecord = () => [...records].find(record => record.doc?.path === state.active) || panes.leaves()[0]?.record;
      if (background && !visited) {
        // Shells start on the first visit (see startDeferredTerminals).
        deferredTerminals = { pending: pendingTerminals, remembered, activeTerminal: state.activeTerminal };
        activate(editorRecord());
        return;
      }
      // Shells start once their panels are placed, so they open at the right
      // size, in the folders they were working in, with yesterday's screens.
      await restoreTerminals(pendingTerminals, remembered);
      const activeTerminal = state.activeTerminal ? [...records].find(record => record.kind === "terminal" && sessionOf(record, state.activeTerminal)) : null;
      activate(activeTerminal || editorRecord());
    })().catch(async () => {
      ready = null;
      emptyText.textContent = t("Could not load the code editor.");
    });
    return background ? ready : ready.then(startDeferredTerminals);
  }
  // The prediction: a project whose last session left files open in Code.
  function prestart() {
    if (ready || visited) return;
    void call("loadCodeEditorState", "").then(saved => {
      if (ready || visited || !saved?.ok || !saved.state?.layout) return;
      void start({ background: true });
    });
  }
  // After the opening work of the project (the Chat section, its history).
  const schedulePrestart = () => setTimeout(() => requestIdleCallback(prestart, { timeout: 10000 }), 2500);
  if (document.readyState === "complete") schedulePrestart();
  else window.addEventListener("load", schedulePrestart, { once: true });

  document.addEventListener("keydown", event => {
    // Typed characters leave here before any layout query: getClientRects()
    // on every key forced a reflow of the open notebook for each keystroke.
    const key = String(event.key || "").toLowerCase();
    const shortcut = (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && !event.isComposing && (key === "s" || key === "f");
    if (key !== "escape" && !shortcut) return;
    if (!window.YAAMProjectSections.ownsKeys("code") || !visible() || !view.getClientRects().length || document.querySelector("dialog[open]")) return;
    if (key === "escape") { if (menus.some(menu => !menu.classList.contains("hidden"))) hideMenus(); if (draggedPath || draggedSession) endDrag(); return; }
    // Inside a terminal Ctrl+F belongs to the shell; Ctrl/Cmd+S saves the
    // file edited last instead of freezing the terminal.
    const inTerminal = Boolean(event.target?.closest?.(".code-terminal-session"));
    if (key === "f" && inTerminal) return;
    // Inside the editor Monaco answers first; here the shortcut reaches the
    // active panel from the explorer, the find bar or the empty area.
    event.preventDefault();
    event.stopPropagation();
    if (key === "s") void save((active?.kind === "editor" ? active : inLayout(lastEditor))?.doc);
    else if (active?.kind === "editor") active.editor.run("find");
  }, true);

  for (const [id, name] of [["code-new-file", "new-file"], ["code-new-folder", "new-folder"]]) {
    document.getElementById(id)?.addEventListener("click", () => { if (explorer) void action(name, undefined); });
  }
  const newTerminal = document.getElementById("code-new-terminal");
  newTerminal?.addEventListener("click", () => {
    void start().then(() => { if (explorer) return openShellMenu(newTerminal, shell => openTerminal({ shell })); return undefined; });
  });
  document.getElementById("code-refresh")?.addEventListener("click", () => { if (explorer) { stale = true; void syncWithDisk(); } });
  document.getElementById("code-collapse-all")?.addEventListener("click", () => explorer?.collapseAll());
  document.getElementById("code-explorer-expand")?.addEventListener("click", () => { sidebar.classList.remove("is-collapsed"); explorer?.focus(); });
  window.addEventListener("YAAM:language-changed", () => {
    localize(sidebar);
    for (const record of records) { localize(record.root); if (record.kind === "terminal") paintTerminalHeader(record); else if (record.kind === "diff") paintDiffHeader(record); else paintHeader(record); }
    if (explorer) void explorer.refresh();
    git?.localize();
  });
  window.addEventListener("beforeunload", () => { unwatch?.(); void persist(); void persistTerminals(); });

  window.YAAMCode = {
    async show() {
      localize(sidebar);
      const expand = document.getElementById("code-explorer-expand");
      expand.title = `${t("Open")}: ${t("Files")}`;
      expand.setAttribute("aria-label", expand.title);
      await start();
      if (!explorer) return;
      if (stale && !syncing) await syncWithDisk();
      for (const record of records) { if (record.kind === "terminal") record.current?.fit(); else record.editor.editor.layout(); }
      // Panels prepared in the background take their saved reading position
      // now that they have a size.
      for (const record of records) {
        if (record.pendingView === undefined) continue;
        const viewState = record.pendingView;
        delete record.pendingView;
        if (viewState) record.editor.editor.restoreViewState(viewState);
      }
      git?.refresh();
      if (visible() && window.YAAMProjectSections.ownsKeys("code")) {
        if (active?.kind === "terminal") active.current?.focus(); else active?.editor.focus();
      }
    },
    hide() { hideMenus(); endDrag(); void persist(); void persistTerminals(); },
    openDiff,
    get git() { return git; },
    open: (path, options) => openFile(path, options),
    openTerminal: options => openTerminal(options),
    save: () => save((active?.kind === "editor" ? active : inLayout(lastEditor))?.doc),
    saveAll,
    get hasUnsavedChanges() { return [...docs.values()].some(doc => doc.dirty); },
    flush: () => Promise.all([persist(), persistTerminals()]),
    // Sessions in panel order, for tests and diagnostics.
    terminals: () => allSessions().map(session => { const record = recordOfSession(session); return { id: session.id, name: session.name, shell: session.shell.id, pid: session.pid,
      exited: Boolean(session.exitInfo), pane: record.root.dataset.codePaneId, current: record.current === session, visible: session.visible }; }),
    terminalText: id => allSessions().find(session => session.id === id)?.text() || null,
  };
})();
