/* End-to-end test of the terminals of the Code section in the real
 * application: real main process, preload, IPC, engine-managed shells and xterm.js,
 * inside an isolated HOME and a scratch project (see code-editor-app.cjs).
 * The window stays hidden. Every shell started here is ended by the test.
 * Run: npm run build:css && node_modules/.bin/electron tests/code-terminal.electron.cjs
 * YAAM_CODE_TEST_FILTER selects tests by name (regular expression);
 * YAAM_CODE_ARTIFACT_DIR receives the screenshots.
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { launch } = require("./code-editor-app.cjs");

const filter = process.env.YAAM_CODE_TEST_FILTER ? new RegExp(process.env.YAAM_CODE_TEST_FILTER) : null;
const artifacts = process.env.YAAM_CODE_ARTIFACT_DIR || os.tmpdir();
const failures = [];
const WINDOWS = process.platform === "win32";
const files = { "src/main.py": "print('ciao')\n", "docs/guide.md": "# Guide\n", "docs/notes.txt": "first note\n" };

const app = launch({ files });
const { page, until, wait, native } = app;
let win;
const startedPids = new Set();

const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; } };
// The shell names itself: "$0" is "-bash" for a login bash, "sh" for sh.
const shellName = async id => {
  await run(id, "echo shell=$0", null);
  const line = await until(() => page(`window.fx.text(${JSON.stringify(id)}).split("\\n").reverse().find(line => /^shell=\\S+$/.test(line.trim())) || null`), "the shell's name", 15000);
  return line.trim().slice("shell=".length).replace(/^-/, "").split("/").pop();
};
const dead = (pid, label) => until(() => !alive(pid), label || `process ${pid} to end`, 10000);
const realCodebase = fs.realpathSync(app.codebase);

async function test(name, run) {
  if (filter && !filter.test(name)) return;
  try { native.dialogs.length = 0; native.dialogResponses.length = 0; await run(); process.stdout.write(`PASS ${name}\n`); }
  catch (error) {
    failures.push(name);
    process.stdout.write(`FAIL ${name}: ${error.stack}\n`);
    try { await app.screenshot(path.join(artifacts, `YAAM-terminal-failure-${failures.length}.png`)); } catch { /* window gone */ }
  }
}

// Helpers living in the page. They only read the DOM and the workspace's test accessors.
function pageHelpers() {
  const rows = () => [...document.querySelectorAll("#code-explorer-list [data-kb-path]")];
  window.fx = {
    row: rel => rows().find(row => row.dataset.kbPath === rel) || null,
    panes: () => [...document.querySelectorAll("#code-layout .code-pane")],
    editorPanes: () => [...document.querySelectorAll("#code-layout .code-pane:not(.code-terminal-pane)")],
    terminalPanes: () => [...document.querySelectorAll("#code-layout .code-terminal-pane")],
    paneOf: id => document.querySelector(`.code-terminal-tab[data-session-id="${id}"]`)?.closest(".code-terminal-pane") || null,
    tab: id => document.querySelector(`.code-terminal-tab[data-session-id="${id}"]`),
    tabs: pane => [...pane.querySelectorAll(".code-terminal-tab")].map(tab => ({ id: tab.dataset.sessionId, label: tab.querySelector(".code-terminal-tab-label").textContent,
      selected: tab.getAttribute("aria-selected") === "true", exited: tab.classList.contains("is-exited"), title: tab.title })),
    sessions: () => window.YAAMCode.terminals(),
    session: id => window.YAAMCode.terminals().find(session => session.id === id) || null,
    text: id => (window.YAAMCode.terminalText(id) || []).join("\n"),
    focusedSession: () => document.activeElement?.closest?.(".code-terminal-session")?.dataset.sessionId || "",
    shellMenu() {
      const menu = document.getElementById("code-shell-menu");
      return { visible: !menu.classList.contains("hidden"), title: menu.querySelector(".code-shell-menu-title").textContent,
        items: [...menu.querySelectorAll("#code-shell-menu-items button")].map(button => ({ id: button.dataset.shellId || "", name: button.querySelector(".code-shell-name")?.textContent || button.textContent,
          badge: button.querySelector(".code-shell-badge")?.textContent || "", disabled: button.disabled })), focused: document.activeElement?.dataset?.shellId || "" };
    },
    async until(check, label = "page condition", timeout = 15000) {
      const started = performance.now();
      for (;;) {
        const value = await check();
        if (value) return value;
        if (performance.now() - started > timeout) throw new Error(`Timed out waiting for ${label}`);
        await new Promise(resolve => setTimeout(resolve, 30));
      }
    },
    async expand(rel) {
      const row = await window.fx.until(() => window.fx.row(rel), `row ${rel}`);
      if (row.getAttribute("aria-expanded") !== "true") row.click();
      await window.fx.until(() => { const current = window.fx.row(rel); return current?.getAttribute("aria-expanded") === "true" && current.getAttribute("aria-busy") === "false" && !current.nextElementSibling.hidden; }, `expanded ${rel}`);
    },
    async openFile(rel) {
      const parts = rel.split("/");
      for (let depth = 1; depth < parts.length; depth += 1) await window.fx.expand(parts.slice(0, depth).join("/"));
      (await window.fx.until(() => window.fx.row(rel), `row ${rel}`)).click();
      const name = parts.at(-1);
      await window.fx.until(() => window.fx.editorPanes().some(pane => pane.querySelector(".code-pane-title").textContent === name && pane.querySelector(".view-line")), `editor for ${rel}`);
      return name;
    },
    async chooseShell(button, shellId) {
      button.click();
      await window.fx.until(() => window.fx.shellMenu().visible && window.fx.shellMenu().items.length, "the shell menu");
      const item = document.querySelector(`#code-shell-menu [data-shell-id="${shellId}"]`);
      if (!item) throw new Error(`Shell not offered: ${shellId}`);
      const before = window.fx.sessions().length;
      item.click();
      return window.fx.until(() => { const sessions = window.fx.sessions(); return sessions.length === before + 1 ? sessions.at(-1) : null; }, `a ${shellId} session`, 20000);
    },
    rgb(color) { const canvas = document.createElement("canvas"); canvas.width = canvas.height = 1; const context = canvas.getContext("2d"); context.fillStyle = color; context.fillRect(0, 0, 1, 1); return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3).join(","); },
    point(element, where = "center") {
      const rect = element.getBoundingClientRect();
      const x = where === "left" ? rect.left + 10 : where === "right" ? rect.right - 10 : rect.left + rect.width / 2;
      const y = where === "top" ? rect.top + 10 : where === "bottom" ? rect.bottom - 10 : rect.top + rect.height / 2;
      return { clientX: Math.round(x), clientY: Math.round(y) };
    },
    // Drags a tab (or a row) and reports what the page previewed before the drop.
    drag(source, target, { clientX, clientY, drop = true } = {}) {
      const dataTransfer = new DataTransfer();
      source.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer }));
      const at = { clientX, clientY };
      const over = document.elementFromPoint(clientX, clientY) || target;
      over.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer, ...at }));
      const preview = document.querySelector("#code-view .chat-drop-preview:not(.hidden)");
      const mark = document.querySelector(".code-terminal-tab.is-drop-before, .code-terminal-tab.is-drop-after");
      const seen = { types: [...dataTransfer.types], preview: preview ? { edge: preview.dataset.edge, text: preview.textContent } : null,
        mark: mark ? { id: mark.dataset.sessionId, side: mark.classList.contains("is-drop-before") ? "before" : "after" } : null,
        strip: Boolean(document.querySelector(".code-terminal-tabs.is-drop-target")), dragging: document.getElementById("code-view").classList.contains("is-dragging-terminal") };
      if (drop) over.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer, ...at }));
      source.dispatchEvent(new DragEvent("dragend", { bubbles: true, dataTransfer }));
      return seen;
    },
  };
}

const key = async (keyCode, modifiers = []) => {
  win.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
  win.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
  await wait(60);
};
const type = async text => {
  for (const char of text) win.webContents.sendInputEvent({ type: "char", keyCode: char });
  await wait(80);
};
const run = async (sessionId, command, marker) => {
  await type(command);
  await key("Return");
  if (marker) await until(() => page(`window.fx.text(${JSON.stringify(sessionId)}).includes(${JSON.stringify(marker)})`), `output "${marker}"`, 20000);
};
const sessions = () => page("window.fx.sessions()");
// Long paths wrap at the terminal's width: compare without line breaks.
const unwrapped = text => text.replace(/\n/g, "");
// Closes every terminal panel (answering the question asked for several sessions) and waits for its shells to end.
async function closeTerminals() {
  const pids = (await sessions()).map(session => session.pid);
  for (;;) {
    const info = await page(`(() => { const pane = window.fx.terminalPanes()[0]; return pane ? { count: window.fx.terminalPanes().length, live: window.fx.sessions().filter(s => s.pane === pane.dataset.codePaneId && !s.exited).length } : null; })()`);
    if (!info) break;
    if (info.live > 1) native.dialogResponses.push("Yes");
    await page(`window.fx.terminalPanes()[0].querySelector(".chat-pane-close:not(.code-terminal-add)").click()`);
    await until(() => page(`window.fx.terminalPanes().length < ${info.count}`), "a terminal panel to close");
  }
  for (const pid of pids) await dead(pid);
}
const settings = name => JSON.parse(fs.readFileSync(path.join(app.project, "YAAM-data", "editor", name), "utf8"));
const posixShell = WINDOWS ? "cmd" : "bash";
const otherShell = WINDOWS ? "powershell" : "sh";
const echo = (text) => (WINDOWS ? `echo ${text}` : `echo ${text}`);

async function main() {
  win = await app.start();
  await page(`(${pageHelpers})()`);
  await page(`document.getElementById("nav-code").click()`);
  await until(() => page(`window.fx.row("src") && typeof monaco === "object"`), "the Code section");

  await test("the Files toolbar has a New terminal button listing the shells of this computer, the default marked and focused", async () => {
    const button = await page(`(() => { const b = document.getElementById("code-new-terminal"); return { label: b.getAttribute("aria-label"), title: b.title, icon: getComputedStyle(b.querySelector(".code-action-icon")).maskImage, visible: b.checkVisibility(),
      after: b.previousElementSibling.id, before: b.nextElementSibling.id }; })()`);
    assert.deepEqual([button.label, button.title, button.visible, button.after, button.before], ["New terminal", "New terminal", true, "code-new-folder", "code-refresh"]);
    assert.match(button.icon, /icons\/console\.png/);
    await page(`document.getElementById("code-new-terminal").click()`);
    await until(() => page(`window.fx.shellMenu().visible && window.fx.shellMenu().items.length > 0`), "the shell menu");
    const menu = await page("window.fx.shellMenu()");
    assert.equal(menu.title, "Choose a shell");
    const ids = menu.items.map(item => item.id);
    if (WINDOWS) assert.ok(ids.includes("cmd"), ids.join());
    else {
      assert.ok(ids.includes("bash") && ids.includes("sh"), ids.join());
      if (process.platform === "darwin") assert.ok(ids.includes("zsh"), ids.join());
    }
    const marked = menu.items.filter(item => item.badge);
    assert.equal(marked.length, 1, "exactly one shell is marked as default");
    assert.equal(marked[0].badge, "Default");
    assert.equal(menu.focused, marked[0].id, "the default shell is focused");
    assert.ok(menu.items.every(item => !item.disabled));
    await key("Escape");
    await until(() => page("!window.fx.shellMenu().visible"), "the menu to close");
    assert.equal(await page("window.fx.terminalPanes().length"), 0, "Escape opens nothing");
  });

  let bash, sh;
  await test("choosing a shell opens a terminal panel whose session runs that shell in the codebase folder", async () => {
    bash = await page(`window.fx.chooseShell(document.getElementById("code-new-terminal"), ${JSON.stringify(posixShell)})`);
    startedPids.add(bash.pid);
    assert.deepEqual([bash.shell, bash.name, bash.current, bash.visible, bash.exited], [posixShell, posixShell, true, true, false]);
    assert.ok(bash.pid > 0 && alive(bash.pid), "the shell process is running");
    const shown = await page(`(() => { const pane = window.fx.terminalPanes()[0]; return { panes: window.fx.panes().length, tabs: window.fx.tabs(pane), label: pane.getAttribute("aria-label"),
      icon: getComputedStyle(pane.querySelector(".code-terminal-icon")).maskImage, empty: document.getElementById("code-empty").classList.contains("hidden"),
      session: pane.querySelector(".code-terminal-session").dataset.sessionId, xterm: Boolean(pane.querySelector(".xterm")), headerVisible: pane.querySelector(".chat-pane-header").checkVisibility() }; })()`);
    assert.deepEqual(shown.tabs.map(tab => [tab.label, tab.selected, tab.exited]), [[posixShell, true, false]]);
    assert.deepEqual([shown.panes, shown.label, shown.empty, shown.session, shown.xterm, shown.headerVisible], [1, `Terminal: ${posixShell}`, true, bash.id, true, true]);
    assert.match(shown.icon, /icons\/console\.png/);
    await until(() => page(`window.fx.text(${JSON.stringify(bash.id)}).trim().length > 0`), "the prompt", 20000);
    assert.equal(await page("window.fx.focusedSession()"), bash.id, "the new terminal has the keyboard");
    await run(bash.id, `${echo("hello-$((1+2))")}; pwd`, "hello-3");
    const text = unwrapped(await page(`window.fx.text(${JSON.stringify(bash.id)})`));
    assert.ok(text.includes(realCodebase) || text.includes(app.codebase), `the shell works in the codebase folder:\n${text}`);
    if (!WINDOWS) assert.equal(await shellName(bash.id), "bash");
  });

  await test("the + button adds a session with another shell to the same panel; tabs switch sessions and each keeps its own output", async () => {
    sh = await page(`window.fx.chooseShell(document.querySelector(".code-terminal-add"), ${JSON.stringify(otherShell)})`);
    startedPids.add(sh.pid);
    assert.deepEqual([sh.shell, sh.name, sh.current, sh.visible], [otherShell, otherShell, true, true]);
    assert.notEqual(sh.pid, bash.pid);
    const state = await page(`(() => { const pane = window.fx.terminalPanes()[0]; return { panes: window.fx.terminalPanes().length, tabs: window.fx.tabs(pane), bashVisible: window.fx.session(${JSON.stringify(bash.id)}).visible,
      samePane: window.fx.paneOf(${JSON.stringify(bash.id)}) === window.fx.paneOf(${JSON.stringify(sh.id)}), focused: window.fx.focusedSession() }; })()`);
    assert.deepEqual(state.tabs.map(tab => [tab.label, tab.selected]), [[posixShell, false], [otherShell, true]]);
    assert.deepEqual([state.panes, state.bashVisible, state.samePane, state.focused], [1, false, true, sh.id]);
    await until(() => page(`window.fx.text(${JSON.stringify(sh.id)}).trim().length > 0`), "the second prompt", 20000);
    if (!WINDOWS) assert.equal(await shellName(sh.id), "sh");
    await run(sh.id, echo("two-$((2+2))"), "two-4");
    const texts = await page(`({ bash: window.fx.text(${JSON.stringify(bash.id)}), sh: window.fx.text(${JSON.stringify(sh.id)}) })`);
    assert.ok(!texts.bash.includes("two-4") && texts.bash.includes("hello-3"), "the first session keeps its own screen");
    assert.ok(!texts.sh.includes("hello-3"), "the second session has its own screen");
    // A click on the first tab shows the first session again and gives it the keyboard.
    await page(`window.fx.tab(${JSON.stringify(bash.id)}).click()`);
    await until(() => page(`window.fx.session(${JSON.stringify(bash.id)}).visible && window.fx.focusedSession() === ${JSON.stringify(bash.id)}`), "the first session shown");
    assert.deepEqual((await page(`window.fx.tabs(window.fx.terminalPanes()[0])`)).map(tab => [tab.label, tab.selected]), [[posixShell, true], [otherShell, false]]);
    assert.equal(await page(`window.fx.session(${JSON.stringify(sh.id)}).visible`), false);
    // The keyboard moves between tabs too.
    await page(`window.fx.tab(${JSON.stringify(bash.id)}).focus()`);
    await key("Right");
    await until(() => page(`window.fx.session(${JSON.stringify(sh.id)}).current`), "the arrow key to select the next tab");
    await key("Left");
    await until(() => page(`window.fx.session(${JSON.stringify(bash.id)}).current`), "the arrow key to select the previous tab");
    assert.ok(alive(bash.pid) && alive(sh.pid), "switching never restarts the shells");
  });

  await test("a session moves to another panel by dragging its tab onto an edge, and back by dropping it among the tabs", async () => {
    const split = await page(`(() => { const pane = window.fx.terminalPanes()[0]; return window.fx.drag(window.fx.tab(${JSON.stringify(sh.id)}), pane, window.fx.point(pane.querySelector(".code-terminal-body"), "right")); })()`);
    assert.deepEqual(split.preview, { edge: "right", text: "Open terminal here" });
    assert.deepEqual([split.types, split.dragging], [["application/x-yaam-terminal"], true]);
    await until(() => page("window.fx.terminalPanes().length === 2"), "a second terminal panel");
    let state = await page(`(() => { const panes = window.fx.terminalPanes(); return { tabs: panes.map(pane => window.fx.tabs(pane).map(tab => tab.label)), axis: document.querySelector("#code-layout > .chat-split")?.dataset.axis,
      order: panes[0].getBoundingClientRect().right <= panes[1].getBoundingClientRect().left, sessions: window.fx.sessions().map(session => [session.name, session.current, session.visible]), focused: window.fx.focusedSession(),
      dragging: document.getElementById("code-view").classList.contains("is-dragging-terminal") }; })()`);
    assert.deepEqual(state.tabs, [[posixShell], [otherShell]]);
    assert.deepEqual([state.axis, state.order, state.focused, state.dragging], ["horizontal", true, sh.id, false]);
    assert.deepEqual(state.sessions, [[posixShell, true, true], [otherShell, true, true]]);
    assert.ok(alive(sh.pid) && alive(bash.pid), "moving never restarts the shell");
    assert.ok((await page(`window.fx.text(${JSON.stringify(sh.id)})`)).includes("two-4"), "the moved session keeps its screen");
    await run(sh.id, echo("after-move"), "after-move");
    // Back among the tabs of the first panel, before the first tab.
    const merge = await page(`(() => { const tab = window.fx.tab(${JSON.stringify(bash.id)}); const at = window.fx.point(tab); return window.fx.drag(window.fx.tab(${JSON.stringify(sh.id)}), tab, { clientX: at.clientX - 8, clientY: at.clientY }); })()`);
    assert.deepEqual([merge.preview, merge.mark], [null, { id: bash.id, side: "before" }]);
    await until(() => page("window.fx.terminalPanes().length === 1"), "the empty panel to close");
    state = await page(`(() => { const pane = window.fx.terminalPanes()[0]; return { tabs: window.fx.tabs(pane).map(tab => [tab.label, tab.selected]), panes: window.fx.panes().length, focused: window.fx.focusedSession() }; })()`);
    assert.deepEqual(state, { tabs: [[otherShell, true], [posixShell, false]], panes: 1, focused: sh.id });
    // A panel below, then the other session dropped in its middle joins it; the panel left empty closes.
    await page(`(() => { const pane = window.fx.terminalPanes()[0]; return window.fx.drag(window.fx.tab(${JSON.stringify(bash.id)}), pane, window.fx.point(pane.querySelector(".code-terminal-body"), "bottom")); })()`);
    await until(() => page("window.fx.terminalPanes().length === 2"), "a panel below");
    assert.equal(await page(`document.querySelector("#code-layout > .chat-split")?.dataset.axis`), "vertical");
    const center = await page(`(() => { const target = window.fx.paneOf(${JSON.stringify(bash.id)}); return window.fx.drag(window.fx.tab(${JSON.stringify(sh.id)}), target, window.fx.point(target.querySelector(".code-terminal-body"))); })()`);
    assert.deepEqual(center.preview, { edge: "center", text: "Move terminal here" });
    await until(() => page("window.fx.terminalPanes().length === 1"), "one panel again");
    state = await page(`(() => { const pane = window.fx.terminalPanes()[0]; return { tabs: window.fx.tabs(pane).map(tab => [tab.label, tab.selected]), split: Boolean(document.querySelector("#code-layout .chat-split")) }; })()`);
    assert.deepEqual(state, { tabs: [[posixShell, false], [otherShell, true]], split: false });
    assert.ok(alive(sh.pid) && alive(bash.pid));
    assert.ok((await page(`window.fx.text(${JSON.stringify(sh.id)})`)).includes("after-move"));
  });

  await test("a file opened while the terminal has the focus goes to an editor panel above it, and later files reuse that panel", async () => {
    const name = await page(`window.fx.openFile("src/main.py")`);
    assert.equal(name, "main.py");
    const state = await page(`(() => { const split = document.querySelector("#code-layout > .chat-split"); return { axis: split?.dataset.axis, first: split?.children[0].classList.contains("code-terminal-pane"), last: split?.children[2].classList.contains("code-terminal-pane"),
      editors: window.fx.editorPanes().length, terminals: window.fx.terminalPanes().length, sessions: window.fx.sessions().length }; })()`);
    assert.deepEqual(state, { axis: "vertical", first: false, last: true, editors: 1, terminals: 1, sessions: 2 });
    await page(`window.fx.openFile("docs/guide.md")`);
    assert.deepEqual(await page(`({ editors: window.fx.editorPanes().length, titles: window.fx.editorPanes().map(pane => pane.querySelector(".code-pane-title").textContent), terminals: window.fx.terminalPanes().length })`),
      { editors: 1, titles: ["guide.md"], terminals: 1 });
    assert.ok(alive(sh.pid) && alive(bash.pid));
  });

  await test("sessions are remembered in YAAM-data/editor and come back after a reload with their shells, folders and screens", async () => {
    await page(`window.fx.tab(${JSON.stringify(bash.id)}).click()`);
    await until(() => page(`window.fx.focusedSession() === ${JSON.stringify(bash.id)}`), "the first session focused");
    await run(bash.id, "cd docs", null);
    await run(bash.id, echo("in-docs"), "in-docs");
    await page("window.YAAMCode.flush()");
    const saved = settings("terminal-sessions.json");
    assert.deepEqual(saved.sessions.map(session => [session.id, session.shell, session.name, session.cwd]),
      [[bash.id, posixShell, posixShell, "codebase/docs"], [sh.id, otherShell, otherShell, "codebase"]]);
    assert.ok(saved.sessions[0].history.includes("hello-3") && saved.sessions[0].history.includes("in-docs"), "the screens are remembered");
    assert.ok(saved.sessions[1].history.includes("after-move"));
    assert.ok(saved.sessions.every(session => session.cols > 10 && session.rows > 3));
    const state = settings("code-editor.json");
    const leaves = node => (!node ? [] : node.axis ? [...leaves(node.first), ...leaves(node.second)] : [node]);
    assert.deepEqual(leaves(state.layout), [{ file: "docs/guide.md" }, { terminal: true, sessions: [bash.id, sh.id], active: bash.id }]);
    assert.deepEqual([state.activeTerminal, state.terminalShell, state.active], [bash.id, otherShell, "docs/guide.md"]);
    const oldPids = [bash.pid, sh.pid];
    await Promise.all([new Promise(resolve => win.webContents.once("did-finish-load", resolve)), page("location.reload(); 0")]);
    await until(() => page("Boolean(window.YAAMCode && window.saveWorkflowProject)"), "the project page again");
    await page(`(${pageHelpers})()`);
    await page(`document.getElementById("nav-code").click()`);
    await until(() => page("window.fx.sessions().length === 2 && window.fx.editorPanes().length === 1"), "the restored panels", 30000);
    const restored = await sessions();
    for (const session of restored) startedPids.add(session.pid);
    assert.deepEqual(restored.map(session => [session.id, session.name, session.shell, session.current]), [[bash.id, posixShell, posixShell, true], [sh.id, otherShell, otherShell, false]]);
    assert.ok(restored.every(session => !oldPids.includes(session.pid) && alive(session.pid)), "new shells run");
    for (const pid of oldPids) await dead(pid, "the previous shell to end");
    bash = restored[0]; sh = restored[1];
    const view = await page(`(() => { const split = document.querySelector("#code-layout > .chat-split"); return { axis: split?.dataset.axis, editor: window.fx.editorPanes()[0].querySelector(".code-pane-title").textContent,
      tabs: window.fx.tabs(window.fx.terminalPanes()[0]).map(tab => [tab.label, tab.selected]), focused: window.fx.focusedSession(), text: window.fx.text(${JSON.stringify(bash.id)}) }; })()`);
    assert.deepEqual([view.axis, view.editor, view.tabs, view.focused], ["vertical", "guide.md", [[posixShell, true], [otherShell, false]], bash.id]);
    assert.ok(view.text.includes("hello-3") && view.text.includes("in-docs") && view.text.includes("Session restored"), `the old screen precedes the new prompt:\n${view.text}`);
    await until(() => page(`window.fx.text(${JSON.stringify(bash.id)}).split("Session restored")[1]?.trim().length > 0`), "the new prompt", 20000);
    await run(bash.id, "pwd", null);
    await until(() => page(`window.fx.text(${JSON.stringify(bash.id)}).split("Session restored")[1]?.includes("docs")`), "the shell to start in the remembered folder", 20000);
    const after = unwrapped(await page(`window.fx.text(${JSON.stringify(bash.id)}).split("Session restored")[1]`));
    assert.ok(after.includes(path.join(realCodebase, "docs")) || after.includes(path.join(app.codebase, "docs")), after);
  });

  await test("a shell that exits marks its tab and any key closes it; closing tabs and panels ends the shells, asking first for several", async () => {
    await page(`window.fx.tab(${JSON.stringify(sh.id)}).click()`);
    await until(() => page(`window.fx.focusedSession() === ${JSON.stringify(sh.id)}`), "the second session focused");
    await until(() => page(`window.fx.text(${JSON.stringify(sh.id)}).split("Session restored")[1]?.trim().length > 0`), "the restored prompt", 20000);
    await run(sh.id, "exit 3", "Press any key to close the terminal.");
    await dead(sh.pid);
    const exited = await page(`({ tab: window.fx.tabs(window.fx.terminalPanes()[0]).find(tab => tab.id === ${JSON.stringify(sh.id)}), text: window.fx.text(${JSON.stringify(sh.id)}), session: window.fx.session(${JSON.stringify(sh.id)}) })`);
    assert.deepEqual([exited.tab.exited, exited.tab.title, exited.session.exited], [true, "The process exited with code 3.", true]);
    assert.ok(exited.text.includes("The process exited with code 3."));
    await key("Return");
    await until(() => page("window.fx.sessions().length === 1"), "the exited session to close");
    assert.deepEqual((await page("window.fx.tabs(window.fx.terminalPanes()[0])")).map(tab => [tab.label, tab.selected]), [[posixShell, true]]);
    assert.equal(await page("window.fx.focusedSession()"), bash.id, "the remaining session takes the keyboard");
    // Two running sessions: the panel asks before ending both.
    const extra = await page(`window.fx.chooseShell(document.querySelector(".code-terminal-add"), ${JSON.stringify(otherShell)})`);
    startedPids.add(extra.pid);
    native.dialogResponses.push("No");
    await page(`window.fx.terminalPanes()[0].querySelector(".chat-pane-close:not(.code-terminal-add)").click()`);
    await until(() => native.dialogs.length === 1, "the question");
    assert.deepEqual([native.dialogs[0].title, native.dialogs[0].message], ["Close terminal", "Close 2 terminals?"]);
    await wait(200);
    assert.equal(await page("window.fx.terminalPanes().length"), 1, "No keeps the panel");
    assert.ok(alive(bash.pid) && alive(extra.pid));
    native.dialogResponses.push("Yes");
    await page(`window.fx.terminalPanes()[0].querySelector(".chat-pane-close:not(.code-terminal-add)").click()`);
    await until(() => page("window.fx.terminalPanes().length === 0"), "the panel to close");
    await dead(bash.pid);
    await dead(extra.pid);
    assert.deepEqual(await page(`({ panes: window.fx.panes().length, editor: window.fx.editorPanes()[0]?.querySelector(".code-pane-title").textContent, split: Boolean(document.querySelector("#code-layout .chat-split")) })`), { panes: 1, editor: "guide.md", split: false });
    // One session: its tab's x ends it without questions, and the panel goes with it.
    const single = await page(`window.fx.chooseShell(document.getElementById("code-new-terminal"), ${JSON.stringify(posixShell)})`);
    startedPids.add(single.pid);
    assert.equal(await page(`document.querySelector("#code-layout > .chat-split")?.dataset.axis`), "vertical", "a new terminal panel opens under the editor");
    await page(`window.fx.tab(${JSON.stringify(single.id)}).querySelector(".code-terminal-tab-close").click()`);
    await until(() => page("window.fx.terminalPanes().length === 0 && window.fx.panes().length === 1"), "the single-session panel to close");
    await dead(single.pid);
    assert.equal(native.dialogs.length, 2, "no question for one session");
    // The memory follows shortly after (saves are debounced).
    await until(() => settings("terminal-sessions.json").sessions.length === 0, "closed sessions to be forgotten", 5000);
  });

  await test("a flood of output reaches the screen without freezing the app", async () => {
    await closeTerminals();
    const session = await page(`window.fx.chooseShell(document.getElementById("code-new-terminal"), ${JSON.stringify(posixShell)})`);
    startedPids.add(session.pid);
    await until(() => page(`window.fx.text(${JSON.stringify(session.id)}).trim().length > 0`), "the prompt", 20000);
    const started = Date.now();
    let slowest = 0;
    // The marker is computed by the shell, so the echoed command line cannot match it.
    await type(WINDOWS ? "for /l %i in (1,1,100000) do @echo %i" : "seq 1 100000; echo done-$((3+3))");
    await key("Return");
    for (;;) {
      const before = Date.now();
      const done = await page(`window.fx.text(${JSON.stringify(session.id)}).includes(${JSON.stringify(WINDOWS ? "100000" : "done-6")})`);
      slowest = Math.max(slowest, Date.now() - before);
      if (done) break;
      if (Date.now() - started > 60000) throw new Error("the output never finished");
      await wait(50);
    }
    assert.ok(slowest < 2000, `the page stayed responsive (slowest round trip ${slowest} ms)`);
    const text = await page(`window.fx.text(${JSON.stringify(session.id)})`);
    assert.ok(text.includes("99999\n100000"), "the last lines are complete and in order");
    await run(session.id, echo("still-alive"), "still-alive");
    await page(`window.fx.tab(${JSON.stringify(session.id)}).querySelector(".code-terminal-tab-close").click()`);
    await until(() => page("window.fx.terminalPanes().length === 0"), "the panel to close");
    await dead(session.pid);
  });

  await test("Italian labels, the context menu and the dark theme reach the terminals", async () => {
    await closeTerminals();
    await page(`(async () => { await window.YAAM.setLanguage("it"); window.dispatchEvent(new Event("YAAM:language-changed")); })()`);
    await until(() => page(`document.getElementById("code-new-terminal").getAttribute("aria-label") === "Nuovo terminale"`), "Italian labels");
    await page(`document.getElementById("code-new-terminal").click()`);
    await until(() => page("window.fx.shellMenu().visible"), "the shell menu");
    const menu = await page("window.fx.shellMenu()");
    assert.equal(menu.title, "Scegli una shell");
    assert.equal(menu.items.find(item => item.badge)?.badge, "Predefinita");
    await page(`document.querySelector('#code-shell-menu [data-shell-id="${posixShell}"]').click()`);
    const session = await until(() => page("window.fx.sessions()[0] || null"), "the session", 20000);
    startedPids.add(session.pid);
    const labels = await page(`(() => { const pane = window.fx.terminalPanes()[0]; return { pane: pane.getAttribute("aria-label"), close: pane.querySelector(".code-terminal-tab-close").getAttribute("aria-label"), add: pane.querySelector(".code-terminal-add").title,
      tabs: pane.querySelector(".code-terminal-tabs").getAttribute("aria-label") }; })()`);
    assert.deepEqual(labels, { pane: `Terminale: ${session.name}`, close: "Chiudi terminale", add: "Nuovo terminale", tabs: "Terminali" });
    assert.equal(session.name, posixShell);
    await page(`(() => { const tab = window.fx.tab(${JSON.stringify(session.id)}); const at = window.fx.point(tab); tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: at.clientX, clientY: at.clientY })); })()`);
    await until(() => page(`!document.getElementById("code-terminal-menu").classList.contains("hidden")`), "the terminal menu");
    const items = await page(`[...document.querySelectorAll("#code-terminal-menu button")].map(button => [button.dataset.codeAction, button.textContent.trim(), button.disabled])`);
    assert.deepEqual(items, [["copy", "Copia", true], ["paste", "Incolla", false], ["select-all", "Seleziona tutto", false], ["clear", "Pulisci il terminale", false], ["close-terminal", "Chiudi terminale", false]]);
    await key("Escape");
    await until(() => page(`document.getElementById("code-terminal-menu").classList.contains("hidden")`), "the menu to close");
    await page(`document.documentElement.setAttribute("data-theme", "dark")`);
    await wait(200);
    const colors = await page(`(() => { const body = window.fx.terminalPanes()[0].querySelector(".code-terminal-body"); const base = window.fx.rgb(getComputedStyle(document.documentElement).getPropertyValue("--color-base-100"));
      return { body: window.fx.rgb(getComputedStyle(body).backgroundColor), base, theme: window.YAAMCodeTerminal.theme().background, page: window.fx.rgb(getComputedStyle(document.getElementById("code-view")).backgroundColor) }; })()`);
    assert.equal(colors.body, colors.base, "the terminal background follows the dark theme");
    assert.equal(await page(`window.fx.rgb(${JSON.stringify(colors.theme)})`), colors.base, "xterm's own colours follow it too");
    await until(() => page(`window.fx.text(${JSON.stringify(session.id)}).trim().length > 0`), "the prompt", 20000);
    await app.screenshot(path.join(artifacts, "YAAM-terminal-dark-it.png"));
    await page(`document.documentElement.setAttribute("data-theme", "light")`);
    await page(`(async () => { await window.YAAM.setLanguage("en"); window.dispatchEvent(new Event("YAAM:language-changed")); })()`);
    await until(() => page(`document.getElementById("code-new-terminal").getAttribute("aria-label") === "New terminal"`), "English again");
    await app.screenshot(path.join(artifacts, "YAAM-terminal-light-en.png"));
  });

  await test("closing the project remembers the sessions and ends every shell", async () => {
    const before = await sessions();
    assert.equal(before.length, 1);
    const { Menu } = require("electron");
    Menu.getApplicationMenu().items.flatMap(item => item.submenu?.items || []).find(item => item.label === "Close project").click();
    await until(() => !win.webContents.isLoading() && win.webContents.getURL().endsWith("index.html"), "the loaded home page");
    for (const session of before) await dead(session.pid);
    const saved = settings("terminal-sessions.json");
    assert.deepEqual(saved.sessions.map(session => [session.id, session.shell, session.cwd]), [[before[0].id, posixShell, "codebase"]]);
    for (const pid of startedPids) assert.ok(!alive(pid), `shell ${pid} was ended`);
  });

  await test("no script errors were reported", async () => {
    assert.deepEqual(native.consoleErrors, []);
  });
}

main().catch(error => { failures.push("harness"); process.stdout.write(`FAIL harness: ${error.stack}\n`); }).finally(() => {
  for (const pid of startedPids) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
  process.stdout.write(failures.length ? `\n${failures.length} failed\n` : "\nAll terminal tests passed\n");
  app.cleanup();
  app.app.exit(failures.length ? 1 : 0);
});
