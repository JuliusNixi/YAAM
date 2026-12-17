/* End-to-end test of the sidebar button that closes the project: real main
 * process, preload and IPC inside an isolated HOME (see code-editor-app.cjs).
 * Native dialogs are recorded and answered by the harness; nothing reaches
 * the desktop. Run: node_modules/.bin/electron tests/close-project.electron.cjs
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { launch } = require("./code-editor-app.cjs");

const app = launch({ files: { "notes.txt": "ciao\n" } });
const { page, until, wait, native } = app;
const failures = [];
const screenshotRoot = process.env.YAAM_CLOSE_PROJECT_ARTIFACT_DIR || "";
let win;

async function test(name, run) {
  try { await run(); process.stdout.write(`PASS ${name}\n`); }
  catch (error) { failures.push(name); process.stdout.write(`FAIL ${name}: ${error.stack}\n`); }
}

const onHome = () => !win.webContents.isLoading() && win.webContents.getURL().endsWith("index.html");
const onProject = () => win.webContents.getURL().endsWith("project.html");
// Reopen the test project from the home page, as the harness does at start.
async function reopen() {
  const opened = await page(`window.YAAM.openRecentProject(${JSON.stringify(app.project)})`);
  assert.equal(opened?.ok, true, JSON.stringify(opened));
  await Promise.all([new Promise(resolve => win.webContents.once("did-finish-load", resolve)), page('location.href = "project.html"; 0')]);
  await until(() => page("Boolean(window.YAAMCode && window.saveWorkflowProject)"), "the project page");
}
const clickClose = () => page(`document.getElementById("nav-close-project").click(); 0`);

async function main() {
  win = await app.start();

  await test("the sidebar ends with the close-project entry: Icons8 home glyph, label and accessible name", async () => {
    const result = await page(`(() => {
      const sidebar = document.getElementById("project-sidebar"), entry = document.getElementById("nav-close-project");
      const icon = entry.querySelector(".close-project-icon"), lists = [...sidebar.querySelectorAll(":scope > ul")];
      const nav = document.getElementById("nav-code").getBoundingClientRect(), box = entry.getBoundingClientRect(), side = sidebar.getBoundingClientRect();
      return { label: entry.querySelector(".sidebar-label").textContent, aria: entry.getAttribute("aria-label"), title: entry.title, role: entry.getAttribute("role"),
        mask: getComputedStyle(icon).webkitMaskImage || getComputedStyle(icon).maskImage, iconSize: [icon.getBoundingClientRect().width, icon.getBoundingClientRect().height],
        last: lists.at(-1).contains(entry), belowNav: box.top > nav.bottom + 40, nearBottom: side.bottom - box.bottom < 60, left: Math.round(box.left - side.left), navLeft: Math.round(nav.left - side.left) };
    })()`);
    assert.deepEqual({ label: result.label, aria: result.aria, title: result.title, role: result.role, last: result.last, belowNav: result.belowNav, nearBottom: result.nearBottom },
      { label: "Close project", aria: "Close project", title: "Close project", role: "button", last: true, belowNav: true, nearBottom: true });
    assert.match(result.mask, /home-ios\.png/);
    assert.equal(result.left, result.navLeft, "aligned with the section entries");
    assert.ok(result.iconSize[0] > 10 && result.iconSize[1] > 10, "the icon is visible");
    if (screenshotRoot) fs.writeFileSync(path.join(screenshotRoot, "YAAM-close-project.png"), (await win.webContents.capturePage()).toPNG());
  });

  await test("with unsaved workflow changes the button asks whether to save, and Yes saves before returning to the home page", async () => {
    await page(`localStorage.removeItem("closeProjectSaved"); window.YAAM.setProjectDirty(true);
      const original = window.saveWorkflowProject;
      window.saveWorkflowProject = async () => { const saved = await original(); localStorage.setItem("closeProjectSaved", String(saved)); return saved; }; 0`);
    await wait(50);
    const dialogs = native.dialogs.length;
    native.dialogResponses.push("Yes");
    await clickClose();
    await until(() => native.dialogs.length > dialogs, "the unsaved changes question");
    assert.deepEqual([native.dialogs.at(-1).title, native.dialogs.at(-1).message, native.dialogs.at(-1).buttons],
      ["Close project", "The project has unsaved changes. Save before closing?", ["No", "Yes"]]);
    await until(onHome, "the home page");
    assert.equal(await page(`localStorage.getItem("closeProjectSaved")`), "true", "the workflow was saved before leaving");
    assert.equal(await page(`document.getElementById("recent-projects") !== null`), true);
  });

  await test("No closes without saving; a clean project closes without asking; the home page cannot invoke it", async () => {
    assert.deepEqual(await page(`window.YAAM.closeProject()`), { ok: false, closed: false }, "no project is open on the home page");
    await reopen();
    await page(`window.YAAM.setProjectDirty(true); localStorage.removeItem("closeProjectSaved");
      window.saveWorkflowProject = async () => { localStorage.setItem("closeProjectSaved", "called"); return true; }; 0`);
    await wait(50);
    let dialogs = native.dialogs.length;
    native.dialogResponses.push("No");
    await clickClose();
    await until(() => native.dialogs.length > dialogs, "the question");
    await until(onHome, "the home page after No");
    assert.equal(await page(`localStorage.getItem("closeProjectSaved")`), null, "No does not save");
    await reopen();
    dialogs = native.dialogs.length;
    await clickClose();
    await until(onHome, "the home page without a question");
    assert.equal(native.dialogs.length, dialogs, "a clean project asks nothing");
    await reopen();
    assert.ok(onProject());
  });

  await test("creating, opening and reopening from Recents each start a fresh chat", async () => {
    const root = path.join(app.scratch, "new-project");
    const picker = require("node:test").mock.method(require("electron").dialog, "showSaveDialog",
      async () => ({ canceled: false, filePath: root }));
    try {
      const conversations = new Set();
      for (const selector of ["#new-project", "#open-project", "#recent-projects-list button[data-path]"]) {
        await clickClose();
        await until(onHome, "home after closing the project");
        if (selector === "#open-project") native.openResponses.push([root]);
        await page(`document.querySelector(${JSON.stringify(selector)}).click(); 0`);
        await until(() => onProject() && !win.webContents.isLoading(), "the opened project");
        assert.equal(await page("(async () => (await YAAM.getProject()).root)()"), root);
        assert.equal(await page("document.querySelector('#nav-chat.menu-active')?.checkVisibility()"), true);
        assert.equal(await page("document.activeElement === document.getElementById('chat-input')"), true);
        assert.equal(await page("document.getElementById('chat-input').value"), "");
        assert.equal(await page("YAAMChat.active().chat.messages.length"), 0);
        conversations.add(await page("YAAMChat.active().id"));
        const history = await page("(async () => (await YAAM.listChats()).chats.map(chat => chat.id))()");
        if (selector === "#new-project") {
          assert.deepEqual(history, []);
          const saved = await page(`YAAM.saveChat({ id: "chat-before-reopen", title: "Existing conversation",
            messages: [{ role: "user", content: "Saved message" }] })`);
          assert.equal(saved.ok, true);
          await page('YAAMChat.openChat("chat-before-reopen")');
          await page('document.getElementById("nav-workflow").click()');
        } else {
          assert.deepEqual(history, ["chat-before-reopen"]);
          await until(() => page('document.querySelector(\'.chat-history-item[data-chat-id="chat-before-reopen"]\')?.checkVisibility()'),
            "the existing conversation in history");
        }
      }
      assert.equal(conversations.size, 3);
    } finally { picker.mock.restore(); }
  });

  await test("no script errors were reported", async () => {
    assert.deepEqual(native.consoleErrors, []);
  });
}

main().catch(error => { failures.push("harness"); process.stderr.write(`${error.stack}\n`); }).finally(() => {
  process.stdout.write(`${failures.length ? `FAILED ${failures.length}` : "ALL PASSED"}\n`);
  app.cleanup();
  app.app.exit(failures.length ? 1 : 0);
});
