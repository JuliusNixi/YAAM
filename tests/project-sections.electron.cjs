/* Full project window, isolated profile and project, no connected providers. */
const assert = require("node:assert/strict");
const { launch } = require("./code-editor-app.cjs");
const app = launch({ width: 1680, files: { "example.txt": "Initial text" } });
const { page, until } = app;

async function main() {
  await app.start();
  const nav = (name, beside = false) => page(`document.getElementById("nav-" + ${JSON.stringify(name)})
    .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, shiftKey: ${beside} }))`);
  const shown = () => page(`[...document.querySelectorAll(".project-section-layout .project-section-pane")].map(el => el.dataset.section)`);
  const close = name => page(`document.querySelector('.project-section-tab[data-section="${name}"] [data-i18n-aria="Close panel"]').click()`);

  const drag = (sourceSelector, targetSelector, x, y) => page(`(() => {
    const transfer = new DataTransfer();
    const source = document.querySelector(${JSON.stringify(sourceSelector)});
    const target = document.querySelector(${JSON.stringify(targetSelector)});
    const rect = target.closest(".project-section-pane").getBoundingClientRect();
    const args = { bubbles: true, cancelable: true, dataTransfer: transfer, clientX: rect.left + rect.width * ${x}, clientY: rect.top + rect.height * ${y} };
    source.dispatchEvent(new DragEvent("dragstart", args));
    target.dispatchEvent(new DragEvent("dragover", args));
    target.dispatchEvent(new DragEvent("drop", args));
    source.dispatchEvent(new DragEvent("dragend", args));
  })()`);

  const sidebarLabels = await page(`[...document.querySelectorAll("#project-sidebar ul:first-child .sidebar-label")]
    .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
    .map(label => label.textContent)`);
  assert.deepEqual(sidebarLabels, ["Chat", "Usage", "Knowledge Base", "Workflow", "Code", "Connections"]);
  const sectionCursors = await page(`[...document.querySelectorAll(
    '#project-sidebar a[draggable="true"], #project-sidebar a[draggable="true"] *, .project-section-tab button[aria-controls]'
  )].map(el => getComputedStyle(el).cursor)`);
  assert.deepEqual([...new Set(sectionCursors)], ["default"], "section selectors show the arrow");
  assert.deepEqual(await shown(), ["chat"], "a project opens in Chat");
  assert.equal(await page(`document.querySelector("#nav-chat").classList.contains("menu-active") &&
    document.activeElement === document.getElementById("chat-input") &&
    document.getElementById("chat-input").value === "" &&
    YAAMChat.active().chat.messages.length === 0`), true, "the new conversation is ready to type in");
  await nav("workflow");
  await nav("code");
  await page('YAAMCode.open("example.txt")');
  await until(() => page('window.monaco?.editor.getModels().some(model => model.getValue() === "Initial text")'), "opened file");
  await page(`window.testModel = monaco.editor.getModels().find(model => model.getValue() === "Initial text");
    testModel.setValue("Unsaved edit");`);
  await nav("chat", true);
  assert.deepEqual(await shown(), ["code", "chat"]);
  assert.equal(await page(`document.getElementById("code-explorer").checkVisibility() &&
    document.getElementById("chat-history").checkVisibility() &&
    document.getElementById("code-explorer").getBoundingClientRect().right <= document.getElementById("chat-view").getBoundingClientRect().left`), true);
  await page(`const draft = document.querySelector("#chat-view .chat-input");
    draft.value = "Unsent draft"; draft.dispatchEvent(new Event("input", { bubbles: true }));
    draft.focus(); draft.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true, bubbles: true, cancelable: true }));`);
  assert.equal(await page('document.querySelector("#chat-view .chat-search-input").checkVisibility()'), true);
  await page(`document.querySelector("#chat-view .chat-search-input").dispatchEvent(
    new KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true, cancelable: true }));`);
  assert.equal(app.read("example.txt"), "Initial text");

  await nav("usage");
  assert.deepEqual(await shown(), ["code", "usage"]);
  await page('document.querySelector(\'.project-section-tab[data-section="chat"] button\').click()');
  assert.deepEqual(await shown(), ["code", "chat"]);
  assert.equal(await page('document.querySelector("#chat-view .chat-input").value'), "Unsent draft");
  await nav("code");
  assert.deepEqual(await shown(), ["code", "chat"], "selecting a visible tab focuses its existing pane");
  assert.equal(await page("testModel.getValue()"), "Unsaved edit");

  // Drag a sidebar entry to the bottom of the chat. Use renderer drag events
  // so the hidden test window never takes over the desktop pointer.
  await drag("#nav-kb", "#chat-view", .5, .99);
  assert.deepEqual(await shown(), ["code", "chat", "kb"]);
  assert.equal(await page(`document.getElementById("chat-view").getBoundingClientRect().bottom <= document.getElementById("kb-view").getBoundingClientRect().top`), true);
  // Reposition an already visible tab. Both surviving siblings and the
  // editor's live model must remain attached when the split tree collapses.
  await drag('.project-section-tab[data-section="code"] button', "#kb-view", .01, .5);
  assert.deepEqual(await shown(), ["chat", "code", "kb"]);
  assert.equal(await page("testModel.getValue()"), "Unsaved edit");
  await page(`document.querySelector("#code-view").dispatchEvent(
    new KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true, cancelable: true }));`);
  await until(() => app.read("example.txt") === "Unsaved edit", "saving in the focused Code pane");
  await close("chat");
  assert.deepEqual(await shown(), ["code", "kb"]);
  await nav("kb");
  await nav("connections");
  assert.deepEqual(await shown(), ["code", "connections"]);
  await close("connections");
  assert.deepEqual(await shown(), ["code"]);
  await page('document.querySelector(\'.project-section-tab[data-section="workflow"] [data-i18n-aria="Open to the side"]\').click()');
  assert.deepEqual(await shown(), ["code", "workflow"]);
  await close("workflow");
  await close("code");
  assert.equal((await shown()).length, 1, "closing the last visible pane restores a background tab");
  assert.deepEqual(app.native.consoleErrors, []);
  console.log("PASS section tabs, split geometry, inspectors, focus, drafts, nested drag and close");
}

main().then(
  () => { app.cleanup(); app.app.exit(0); },
  error => { console.error(error); app.cleanup(); app.app.exit(1); },
);
