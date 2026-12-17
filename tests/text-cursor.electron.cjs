/* The text cursor ("|") over editable text, with real pointer events in an
 * isolated YAAM project/profile (hidden window, scratch HOME and project).
 * - Chat composer: the message field and the empty parts of its box (the
 *   padding, the row of the collapse button, the space between the message
 *   and the toolbar) show the text cursor, and pressing such a part edits the
 *   message; toolbar controls keep their own cursor; a collapsed composer is
 *   not a text field.
 * - Code section: notebook code cells (mounted editors and the source
 *   previews shown until an editor is mounted) and the plain code editor,
 *   including the empty area below the last line.
 * Run: node_modules/.bin/electron tests/text-cursor.electron.cjs
 */
const assert = require("node:assert/strict");
const { launch } = require("./code-editor-app.cjs");
const NB = require("../src/shared/notebook");

const notebook = NB.empty();
notebook.metadata.language_info = { name: "ocaml" };
notebook.cells = [Object.assign(NB.cell("markdown"), { source: "# Cursori\n\nUna cella Markdown." })];
for (let i = 0; i < 40; i++) {
  notebook.cells.push(Object.assign(NB.cell("code"), { source: `let value_${i} = ${i}\nlet double_${i} = value_${i} * 2\nlet () = print_int double_${i}` }));
}
const app = launch({ files: { "cursor.ipynb": NB.serialize(notebook), "short.ml": "let a = 1\nlet b = 2\n" },
  connectors: { openai: "connected" }, width: 1280, height: 860,
  beforeMain() {
    // No real kernel: the harness only hovers code.
    const kernels = require("../src/main/notebook-kernels"), create = kernels.createNotebookKernels;
    kernels.createNotebookKernels = (...args) => { const manager = create(...args); manager.kernels = async () => ({ ok: true, kernels: [] }); return manager; };
  } });
const { page, until, wait } = app;
let cursor = "", passed = 0;
const move = point => app.win.webContents.sendInputEvent({ type: "mouseMove", x: point.x, y: point.y });
const press = point => {
  app.win.webContents.sendInputEvent({ type: "mouseDown", x: point.x, y: point.y, button: "left", clickCount: 1 });
  app.win.webContents.sendInputEvent({ type: "mouseUp", x: point.x, y: point.y, button: "left", clickCount: 1 });
};
// A point of the element (fractions of its box), checked to hit it.
async function pointIn(selector, fx = 0.5, fy = 0.5, { offsetY = 0 } = {}) {
  const point = await page(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element || !element.getClientRects().length) return null;
    const r = element.getBoundingClientRect();
    return { x: Math.round(r.left + r.width * ${fx}), y: Math.round(r.top + r.height * ${fy} + ${offsetY}) };
  })()`);
  assert.ok(point, `${selector} must be visible`);
  return point;
}
// The cursor shown at a point (Electron names: "text", "hand" for CSS
// pointer, "default"): moving there from a point with the arrow.
let neutral = null;
async function cursorAt(point) {
  move(neutral); await wait(120);
  cursor = "default";
  move({ x: point.x - 2, y: point.y }); await wait(40);
  move(point); await wait(220);
  return cursor;
}
function ok(name) { console.log(`ok ${++passed} - ${name}`); }

(async () => {
  const watchdog = setTimeout(() => { console.error("text cursor harness timed out"); app.app.exit(2); }, 4 * 60 * 1000);
  try {
    await app.start();
    app.win.webContents.on("cursor-changed", (_event, type) => { cursor = type; });
    app.win.webContents.focus();
    await page(`document.getElementById('nav-chat').click(); 0`);
    await until(() => page(`Boolean(document.getElementById('chat-input')?.getClientRects().length)`), "chat input");
    await wait(500);
    neutral = await pointIn(".chat-pane.is-active .chat-thread", 0.5, 0.2);
    assert.equal(await page(`getComputedStyle(document.elementFromPoint(${neutral.x}, ${neutral.y})).cursor`), "auto");

    // The message field, empty and with text.
    assert.equal(await cursorAt(await pointIn("#chat-input", 0.3, 0.5)), "text", "empty message field");
    await page(`(() => { const input = document.getElementById('chat-input'); input.focus(); input.value = 'Ciao, un testo di prova'; input.dispatchEvent(new Event('input', { bubbles: true })); input.setSelectionRange(0, 0); input.blur(); return 0; })()`);
    assert.equal(await cursorAt(await pointIn("#chat-input", 0.05, 0.5)), "text", "message field with text");
    ok("the message field shows the text cursor");

    // Empty parts of the composer box: between the message and the toolbar,
    // the row of the collapse button, the padding of the box.
    const box = ".chat-pane.is-active .chat-composer-box";
    const gap = await page(`(() => {
      const input = document.querySelector('${box} #chat-input').getBoundingClientRect();
      const tools = document.querySelector('${box} .chat-context-tools').getBoundingClientRect();
      return { x: Math.round(input.left + input.width * 0.4), y: Math.round((input.bottom + tools.top) / 2), space: tools.top - input.bottom };
    })()`);
    assert.ok(gap.space >= 8, `the composer leaves space between the message and the toolbar (${gap.space}px)`);
    assert.equal(await page(`document.querySelector('${box} .chat-composer-bar').contains(document.elementFromPoint(${gap.x}, ${gap.y}))`), true);
    assert.equal(await cursorAt(gap), "text", "space between the message and the toolbar");
    assert.equal(await cursorAt(await pointIn(`${box} .chat-composer-collapse-controls`, 0.3, 0.5)), "text", "row of the collapse button");
    assert.equal(await cursorAt(await pointIn(box, 0.5, 0, { offsetY: 2 })), "text", "padding of the box");
    ok("the empty parts of the composer box show the text cursor");

    // Controls keep their cursor; the toolbar group is not part of the field.
    assert.equal(await cursorAt(await pointIn(`${box} #chat-attach`)), "hand", "attach button");
    assert.equal(await cursorAt(await pointIn(`${box} #chat-provider-button`)), "hand", "provider button");
    assert.equal(await cursorAt(await pointIn(`${box} .chat-composer-collapse`)), "hand", "collapse button");
    const toolsEnd = await page(`(() => {
      const tools = document.querySelector('${box} .chat-context-tools'), r = tools.getBoundingClientRect();
      const last = [...tools.children].filter(child => child.getClientRects().length).map(child => child.getBoundingClientRect().right).reduce((a, b) => Math.max(a, b), r.left);
      return { x: Math.round((last + r.right) / 2), y: Math.round(r.top + r.height / 2), free: r.right - last };
    })()`);
    if (toolsEnd.free > 12) assert.notEqual(await cursorAt(toolsEnd), "text", "empty part of the toolbar");
    ok("toolbar controls keep their own cursor");

    // Pressing the space below the message edits it, caret at the end.
    press(gap);
    await until(() => page(`document.activeElement?.id === 'chat-input'`), "message field focused");
    assert.deepEqual(await page(`(() => { const i = document.getElementById('chat-input'); return [i.selectionStart, i.selectionEnd, i.value.length]; })()`), [23, 23, 23]);
    // Pressing a control does not move the focus to the message field.
    await page(`document.getElementById('chat-input').blur(); 0`);
    ok("pressing an empty part of the box edits the message, with the caret at the end");

    // A collapsed composer is not a text field.
    press(await pointIn(`${box} .chat-composer-collapse`));
    await until(() => page(`document.querySelector('${box}').classList.contains('is-composer-collapsed')`), "composer collapsed");
    await wait(200);
    const collapsed = await page(`(() => { const r = document.querySelector('${box}').getBoundingClientRect(); return { x: Math.round(r.left + 6), y: Math.round(r.top + r.height / 2) }; })()`);
    assert.notEqual(await cursorAt(collapsed), "text", "collapsed composer");
    press(await pointIn(`${box} .chat-composer-restore`));
    await until(() => page(`!document.querySelector('${box}').classList.contains('is-composer-collapsed')`), "composer restored");
    // A disabled field (an archived subagent conversation) is not a text field.
    assert.equal(await page(`(() => { const b = document.querySelector('${box}'); b.classList.add('is-input-disabled'); const c = getComputedStyle(b).cursor; b.classList.remove('is-input-disabled'); return c; })()`), "auto");
    ok("collapsed and disabled composers do not show the text cursor");

    // Code section: notebook code cells.
    await page(`document.getElementById('nav-code').click(); 0`);
    await until(() => page(`!document.getElementById('code-view').classList.contains('hidden')`), "code view");
    await page(`YAAMCode.open('cursor.ipynb', { focus: true }).then(() => 0)`);
    await until(() => page(`document.querySelectorAll('.notebook-cell[data-cell-type="code"] .monaco-editor').length > 0`), "notebook editors", 30000);
    await wait(600);
    // The empty end of the file list shows the arrow.
    neutral = await pointIn("#code-explorer-scroll", 0.5, 0.95);
    assert.match(await page(`getComputedStyle(document.elementFromPoint(${neutral.x}, ${neutral.y})).cursor`), /^(auto|default)$/);
    const firstCode = `.notebook-cell[data-cell-type="code"] .monaco-editor`;
    assert.equal(await cursorAt(await pointIn(`${firstCode} .view-lines`, 0.15, 0.3)), "text", "notebook code");
    assert.equal(await cursorAt(await pointIn(`${firstCode} .view-lines`, 0.8, 0.5)), "text", "notebook code, right of the text");
    // Cells whose editor is not mounted yet show a preview of their source.
    const preview = await page(`(() => {
      const previews = [...document.querySelectorAll('.notebook-cell[data-cell-type="code"] .notebook-source-preview')];
      return previews.length ? getComputedStyle(previews.at(-1)).cursor : null;
    })()`);
    assert.equal(preview, "text", "source preview of a cell without an editor");
    ok("notebook code cells show the text cursor, mounted or not");

    // The plain code editor, including the empty area below the last line.
    await page(`YAAMCode.open('short.ml', { focus: true }).then(() => 0)`);
    await until(() => page(`[...document.querySelectorAll('.monaco-editor')].some(e => e.getClientRects().length && !e.closest('.notebook-cell') && /let\\sb\\s=/.test(e.textContent))`), "plain editor");
    await wait(500);
    const editor = await page(`(() => {
      const node = [...document.querySelectorAll('.monaco-editor')].find(e => e.getClientRects().length && !e.closest('.notebook-cell') && /let\\sb\\s=/.test(e.textContent));
      node.id = 'plain-editor-under-test';
      const r = node.querySelector('.view-lines').getBoundingClientRect(), box = node.getBoundingClientRect();
      return { text: { x: Math.round(r.left + 20), y: Math.round(r.top + 8) }, below: { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height * 0.8) } };
    })()`);
    assert.equal(await cursorAt(editor.text), "text", "plain editor text");
    assert.equal(await cursorAt(editor.below), "text", "plain editor below the last line");
    ok("the code editor shows the text cursor over and below its text");

    console.log(`${passed}/${passed} text cursor scenarios passed`);
  } catch (error) {
    console.error(error.stack || error);
    console.error("scratch kept:", app.scratch);
    process.exitCode = 1;
  } finally {
    clearTimeout(watchdog);
    if (!process.exitCode) app.cleanup();
    app.app.exit(process.exitCode || 0);
  }
})();
