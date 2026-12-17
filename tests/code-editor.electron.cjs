/* End-to-end test of the Code section in the real application: real main
 * process, preload, IPC, file system and Monaco, inside an isolated HOME and a
 * scratch project (see code-editor-app.cjs). The window stays hidden.
 * Run: npm run build:css && node_modules/.bin/electron tests/code-editor.electron.cjs
 * YAAM_CODE_TEST_FILTER selects tests by name (regular expression);
 * YAAM_CODE_ARTIFACT_DIR receives the screenshots.
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { launch } = require("./code-editor-app.cjs");

const MOD = process.platform === "darwin" ? "meta" : "control";
const filter = process.env.YAAM_CODE_TEST_FILTER ? new RegExp(process.env.YAAM_CODE_TEST_FILTER) : null;
const artifacts = process.env.YAAM_CODE_ARTIFACT_DIR || os.tmpdir();
const failures = [];

const python = `import os


class Greeter:
    def __init__(self, name):
        self.name = name

    def greet(self):
        if self.name:
            return f"Ciao, {self.name}!"
        return "Ciao!"


def main():
    greeter = Greeter(os.environ.get("USER"))
    print(greeter.greet())


if __name__ == "__main__":
    main()
`;
const c = `#include <stdio.h>

/* Entry point */
int main(int argc, char **argv) {
    for (int i = 0; i < argc; i++) {
        printf("%d: %s\\n", i, argv[i]);
    }
    return 0;
}
`;
const samples = {
  "langs/sample.c": ["c", c],
  "langs/sample.h": ["c", "#pragma once\nint add(int a, int b);\n"],
  "langs/sample.js": ["javascript", "export function add(a, b) {\n  return a + b; // sum\n}\n"],
  "langs/sample.py": ["python", python],
  "langs/sample.html": ["html", "<!doctype html>\n<html>\n  <body>\n    <h1 class=\"title\">Ciao</h1>\n  </body>\n</html>\n"],
  "langs/sample.css": ["css", "body {\n  color: #333;\n}\n"],
  "langs/sample.json": ["json", "{\n  \"name\": \"demo\",\n  \"items\": [1, 2, true]\n}\n"],
  "langs/sample.xml": ["xml", "<?xml version=\"1.0\"?>\n<root>\n  <item id=\"1\">uno</item>\n</root>\n"],
  "langs/sample.cpp": ["cpp", "#include <vector>\n\nclass Box {\npublic:\n  int size() const { return 1; }\n};\n"],
  "langs/sample.cs": ["csharp", "using System;\n\nclass Program {\n  static void Main() { Console.WriteLine(\"ciao\"); }\n}\n"],
  "langs/sample.rs": ["rust", "fn main() {\n    let x: i32 = 1;\n    println!(\"{}\", x);\n}\n"],
  "langs/sample.go": ["go", "package main\n\nimport \"fmt\"\n\nfunc main() {\n\tfmt.Println(\"ciao\")\n}\n"],
  "langs/sample.lua": ["lua", "local function add(a, b)\n  return a + b -- sum\nend\n"],
  "langs/sample.ts": ["typescript", "interface Point { x: number }\n\nexport const origin: Point = { x: 0 };\n"],
  "langs/sample.yaml": ["yaml", "name: demo\nitems:\n  - one\n  - two\n"],
  "langs/sample.sql": ["sql", "SELECT id, name FROM users WHERE id = 1;\n"],
  "langs/sample.md": ["markdown", "# Title\n\nSome **bold** text.\n"],
  "langs/sample.txt": ["plaintext", "Just some text.\n"],
  "langs/settings.toml": ["ini", "[server]\nport = 8080\n"],
};
const longLines = Array.from({ length: 400 }, (_, i) => (i % 8 === 0 ? `function block${i}(value) {` : i % 8 === 7 ? "}" : `  const item${i} = value + ${i}; // needle${i % 5}`));
const files = {
  ...Object.fromEntries(Object.entries(samples).map(([rel, [, content]]) => [rel, content])),
  "src/main.py": python,
  "src/native/main.c": c,
  // Blocks that indentation alone cannot fold: an empty body and an unindented
  // loop body; a bracket pair inside a template string and a one-line block
  // must not fold.
  "src/blocks.js": "function ciao() {\n\n}\nconst text = `{\nnot a block\n}`;\nif (ready) { run(); }\nwhile (busy) {\nwait();\n}\n",
  "src/long.js": `${longLines.join("\n")}\n`,
  "src/replace.txt": "alpha beta Alpha\nalphabet alpha_beta\nkey=value other=thing\n",
  "docs/guide.md": "# Guide\n",
  "docs/notes.txt": "first note\n",
  "empty": null,
  ".git/config": "[core]\n",
  ".gitignore": "node_modules\n",
  "image.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]),
  "docs/windows.cs": Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("class Città {\r\n}\r\n", "utf8")]),
  "docs/legacy.c": Buffer.from([0x2f, 0x2f, 0x20, 0xe8, 0x0a, 0x69, 0x6e, 0x74, 0x20, 0x78, 0x3b, 0x0a]),
};

const app = launch({ files });
const { page, until, wait, native } = app;
let win;

async function test(name, run) {
  if (filter && !filter.test(name)) return;
  try { await reset(); native.dialogs.length = 0; native.dialogResponses.length = 0; await run(); process.stdout.write(`PASS ${name}\n`); }
  catch (error) {
    failures.push(name);
    process.stdout.write(`FAIL ${name}: ${error.stack}\n`);
    try { await app.screenshot(path.join(artifacts, `YAAM-code-failure-${failures.length}.png`)); } catch { /* window gone */ }
  }
}

// Helpers living in the page. They only read the DOM and the public Monaco API.
function pageHelpers() {
  const rows = () => [...document.querySelectorAll("#code-explorer-list [data-kb-path]")];
  window.fx = {
    row: rel => rows().find(row => row.dataset.kbPath === rel) || null,
    visibleRows: () => rows().filter(row => row.getClientRects().length).map(row => row.dataset.kbPath),
    panes: () => [...document.querySelectorAll("#code-layout .code-pane")],
    pane: name => window.fx.panes().find(pane => pane.querySelector(".code-pane-title").textContent === name) || null,
    editor: name => { const pane = window.fx.pane(name); return pane ? monaco.editor.getEditors().find(editor => pane.contains(editor.getDomNode())) : null; },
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
    async open(rel) {
      const parts = rel.split("/");
      for (let depth = 1; depth < parts.length; depth += 1) await window.fx.expand(parts.slice(0, depth).join("/"));
      (await window.fx.until(() => window.fx.row(rel), `row ${rel}`)).click();
      const name = parts.at(-1);
      await window.fx.ready(name, rel);
      return name;
    },
    // Ready means laid out at its final size, on the frame after it was attached.
    ready(name, label = name) {
      return window.fx.until(() => { const editor = window.fx.editor(name), host = window.fx.pane(name)?.querySelector(".code-editor-host");
        const box = host?.getBoundingClientRect();
        return editor?.getModel() && box.width > 0 && editor.getLayoutInfo().width === Math.floor(box.width) && editor.getLayoutInfo().height === Math.floor(box.height) && window.fx.pane(name).querySelector(".view-line"); }, `editor for ${label}`);
    },
    rgb(color) { const canvas = document.createElement("canvas"); canvas.width = canvas.height = 1; const context = canvas.getContext("2d"); context.fillStyle = color; context.fillRect(0, 0, 1, 1); return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3).join(","); },
    center(element) { const rect = element.getBoundingClientRect(); return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) }; },
    // Screen point of a text position inside an editor.
    point(name, lineNumber, column) {
      const editor = window.fx.editor(name), at = editor.getScrolledVisiblePosition({ lineNumber, column }), box = editor.getDomNode().getBoundingClientRect();
      return { x: Math.round(box.left + at.left + 2), y: Math.round(box.top + at.top + at.height / 2) };
    },
    menu(id, action) {
      const button = document.querySelector(`#${id} [data-code-action="${action}"]`);
      if (!button || button.classList.contains("hidden") || document.getElementById(id).classList.contains("hidden")) throw new Error(`Menu action not available: ${action}`);
      button.click();
    },
    context(rel) {
      const target = rel ? window.fx.row(rel) : document.getElementById("code-explorer-scroll");
      const rect = target.getBoundingClientRect();
      target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rel ? rect.left + 20 : rect.left + 30, clientY: rel ? rect.top + 8 : rect.bottom - 12 }));
    },
    async name(value) {
      const dialog = document.getElementById("code-name-dialog"), input = document.getElementById("code-name-input");
      await window.fx.until(() => dialog.open, "the name dialog");
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      document.getElementById("code-name-form").requestSubmit();
    },
    drag(source, target, { clientX, clientY, drop = true } = {}) {
      const dataTransfer = new DataTransfer();
      source.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer }));
      const rect = target.getBoundingClientRect();
      const at = { clientX: clientX ?? rect.left + rect.width / 2, clientY: clientY ?? rect.top + rect.height / 2 };
      target.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer, ...at }));
      const preview = document.querySelector("#code-view .chat-drop-preview:not(.hidden)");
      const seen = { types: [...dataTransfer.types], preview: preview ? { edge: preview.dataset.edge, text: preview.textContent } : null };
      if (drop) target.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer, ...at }));
      source.dispatchEvent(new DragEvent("dragend", { bubbles: true, dataTransfer }));
      return seen;
    },
  };
}

const click = async ({ x, y }, modifiers = []) => {
  win.webContents.sendInputEvent({ type: "mouseMove", x, y });
  win.webContents.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1, modifiers });
  win.webContents.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1, modifiers });
  await wait(60);
};
async function dragDivider(axis, dx, dy) {
  const selector = `#code-layout .chat-split[data-axis="${axis}"] > .chat-pane-divider`;
  const handle = `document.querySelector(${JSON.stringify(selector)})`;
  const { x, y } = await page(`window.fx.center(${handle})`);
  win.webContents.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
  win.webContents.sendInputEvent({ type: "mouseMove", x: x + dx, y: y + dy, modifiers: ["leftButtonDown"] });
  win.webContents.sendInputEvent({ type: "mouseUp", x: x + dx, y: y + dy, button: "left", clickCount: 1 });
  await until(() => page(`!${handle}.classList.contains("is-dragging")`), "pointer release");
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
const state = () => JSON.parse(fs.readFileSync(path.join(app.project, "YAAM-data", "editor", "code-editor.json"), "utf8"));
// Every scenario starts without panels; edits left by a failed test are discarded.
const reset = () => page(`(async () => {
  if (!window.fx) return; // the project page was left
  for (;;) {
    const pane = window.fx.panes()[0];
    if (!pane) break;
    pane.querySelector(".chat-pane-close").click();
    await window.fx.until(() => !window.fx.panes().includes(pane) || document.getElementById("code-unsaved-dialog").open, "a panel to close");
    if (document.getElementById("code-unsaved-dialog").open) document.getElementById("code-unsaved-discard").click();
    await window.fx.until(() => !window.fx.panes().includes(pane), "a panel to close");
  }
  for (const menu of document.querySelectorAll(".workflow-menu")) menu.classList.add("hidden");
  if (document.documentElement.getAttribute("data-theme") !== "light") document.documentElement.setAttribute("data-theme", "light");
  if (window.YAAM.getI18nSync().language !== "en") { await window.YAAM.setLanguage("en"); window.dispatchEvent(new Event("YAAM:language-changed")); }
  // Scenarios address rows by path: keep the sample folders open once the section is shown.
  if (!document.getElementById("code-view").classList.contains("hidden") && window.fx.row("src")) for (const rel of ["docs", "src", "src/native"]) if (window.fx.row(rel)) await window.fx.expand(rel);
})()`);

async function main() {
  win = await app.start();
  await page(`(${pageHelpers})()`);

  await test("Code follows Workflow with its own icon and opens the editor with a file sidebar on the right", async () => {
    const before = await page(`({ order: [...document.querySelectorAll("#project-sidebar .menu a")].map(a => a.id), label: document.querySelector("#nav-code .sidebar-label").textContent,
      icon: getComputedStyle(document.querySelector("#nav-code .code-icon")).maskImage, viewHidden: document.getElementById("code-view").classList.contains("hidden"),
      explorerHidden: document.getElementById("code-explorer").classList.contains("hidden") })`);
    assert.deepEqual(before.order, ["nav-chat", "nav-usage", "nav-kb", "nav-workflow", "nav-code", "nav-connections", "nav-close-project"], "the sections, then the close-project entry at the bottom");
    assert.equal(before.label, "Code");
    assert.match(before.icon, /icons\/code\.png/);
    assert.deepEqual([before.viewHidden, before.explorerHidden], [true, true]);
    await page(`document.getElementById("nav-code").click()`);
    await until(() => page(`window.fx.visibleRows().length > 0 && typeof monaco === "object"`), "the explorer");
    const shown = await page(`(() => { const view = document.getElementById("code-view").getBoundingClientRect(), side = document.getElementById("code-explorer").getBoundingClientRect(), left = document.getElementById("project-sidebar").getBoundingClientRect();
      return { active: document.getElementById("nav-code").classList.contains("menu-active"), others: ["workflow-view", "kb-view", "usage-view", "chat-view", "chat-history"].map(id => document.getElementById(id).classList.contains("hidden")),
        order: left.right <= view.left && view.right <= side.left, sideWidth: side.width, title: document.querySelector("#code-explorer .chat-history-label").textContent, empty: document.getElementById("code-empty-text").textContent,
        emptyVisible: document.getElementById("code-empty").checkVisibility() }; })()`);
    assert.equal(shown.active, true);
    assert.deepEqual(shown.others, [true, true, true, true, true]);
    assert.equal(shown.order, true, "the explorer is a sidebar on the right of the editor");
    assert.ok(shown.sideWidth > 200);
    assert.deepEqual([shown.title, shown.empty, shown.emptyVisible], ["Files", "Select a file to open it here.", true]);
  });

  await test("the explorer shows only the codebase folder, folders first, with an icon for every type", async () => {
    const listed = await page(`window.fx.visibleRows().filter(rel => !rel.includes("/"))`);
    assert.deepEqual(listed, ["docs", "empty", "langs", "src", ".gitignore", "image.png"]);
    assert.deepEqual(await page(`window.fx.visibleRows().filter(rel => rel.startsWith("docs/"))`), ["docs/guide.md", "docs/legacy.c", "docs/notes.txt", "docs/windows.cs"]);
    const icons = await page(`(async () => { await window.fx.expand("langs"); await window.fx.expand("src");
      const icon = rel => { const node = window.fx.row(rel).querySelector(".kb-row-icon"); return { name: node.dataset.icon || node.className.replace("kb-row-icon ", ""), mask: getComputedStyle(node).maskImage }; };
      return Object.fromEntries(window.fx.visibleRows().map(rel => [rel, icon(rel)])); })()`);
    const expected = { "langs/sample.c": "c", "langs/sample.h": "c", "langs/sample.js": "javascript", "langs/sample.py": "python", "langs/sample.html": "html", "langs/sample.css": "css",
      "langs/sample.json": "json", "langs/sample.xml": "xml", "langs/sample.cpp": "cpp", "langs/sample.cs": "csharp", "langs/sample.rs": "rust", "langs/sample.go": "go", "langs/sample.lua": "lua",
      "langs/sample.ts": "typescript", "langs/sample.yaml": "config", "langs/sample.sql": "sql", "langs/sample.md": "markdown", "langs/sample.txt": "text", "langs/settings.toml": "config",
      ".gitignore": "git", "image.png": "image" };
    for (const [rel, name] of Object.entries(expected)) {
      assert.equal(icons[rel].name, name, rel);
      assert.match(icons[rel].mask, new RegExp(`icons/filetypes/${name}\\.png`), `${rel} icon asset`);
    }
    assert.equal(icons.src.name, "kb-row-icon-folder");
    assert.match(icons.src.mask, /folder-open\.png/, "an open folder has its own icon");
    assert.match(icons.empty.mask, /icons\/folder\.png/, "a closed folder has its own icon");
    const masks = new Set(Object.values(icons).map(item => item.mask));
    assert.ok(masks.size >= 18, "file types are visually distinct");
    assert.ok(!Object.keys(icons).some(rel => rel.includes(".git/") || rel === ".git"), "version-control internals stay hidden");
  });

  await test("folders expand and collapse vertically on click and load their content on demand", async () => {
    const result = await page(`(async () => {
      await window.fx.expand("src");
      if (window.fx.row("src/native").getAttribute("aria-expanded") === "true") { window.fx.row("src/native").click(); await window.fx.until(() => window.fx.row("src/native").getAttribute("aria-expanded") === "false", "native collapsed"); }
      const before = window.fx.visibleRows().filter(rel => rel.startsWith("src/"));
      window.fx.row("src").click();
      await window.fx.until(() => window.fx.row("src").getAttribute("aria-expanded") === "false", "src collapsed");
      const collapsed = window.fx.visibleRows().filter(rel => rel.startsWith("src/"));
      window.fx.row("src").click();
      await window.fx.until(() => window.fx.visibleRows().includes("src/native"), "src expanded");
      const nestedBefore = window.fx.visibleRows().includes("src/native/main.c");
      await window.fx.expand("src/native");
      const below = (a, b) => window.fx.row(a).getBoundingClientRect().bottom <= window.fx.row(b).getBoundingClientRect().top + 1;
      const indent = rel => window.fx.row(rel).querySelector(".kb-row-icon").getBoundingClientRect().left;
      return { before, collapsed, nestedBefore, nested: window.fx.visibleRows().includes("src/native/main.c"), vertical: below("src", "src/native") && below("src/native", "src/native/main.c"),
        deeper: indent("src/native/main.c") > indent("src/native") && indent("src/native") > indent("src") };
    })()`);
    assert.deepEqual(result.before, ["src/native", "src/blocks.js", "src/long.js", "src/main.py", "src/replace.txt"]);
    assert.deepEqual(result.collapsed, []);
    assert.deepEqual([result.nestedBefore, result.nested, result.vertical, result.deeper], [false, true, true, true]);
  });

  await test("clicking a file opens it in the editor with its name, a saved state and a close button on top", async () => {
    const pane = await page(`(async () => { const name = await window.fx.open("src/main.py"); const pane = window.fx.pane(name), header = pane.querySelector(".chat-pane-header"), editor = window.fx.editor(name);
      await window.fx.until(() => pane.querySelectorAll(".view-line").length > 5, "rendered lines");
      return { title: pane.querySelector(".code-pane-title").textContent, folder: pane.querySelector(".code-pane-folder").textContent, headerVisible: header.checkVisibility(),
        headerAbove: header.getBoundingClientRect().bottom <= pane.querySelector(".code-editor-host").getBoundingClientRect().top + 1, dirtyHidden: pane.querySelector(".code-pane-dirty").hidden,
        close: pane.querySelector(".chat-pane-close").getAttribute("aria-label"), closeVisible: pane.querySelector(".chat-pane-close").checkVisibility(), icon: pane.querySelector(".code-file-icon").dataset.icon,
        value: editor.getValue(), emptyHidden: !document.getElementById("code-empty").checkVisibility(), open: window.fx.row("src/main.py").classList.contains("is-kb-open") }; })()`);
    assert.deepEqual([pane.title, pane.folder, pane.icon, pane.close], ["main.py", "src", "python", "Close panel"]);
    assert.deepEqual([pane.headerVisible, pane.headerAbove, pane.dirtyHidden, pane.closeVisible, pane.emptyHidden, pane.open], [true, true, true, true, true, true]);
    assert.equal(pane.value, python);
    await app.screenshot(path.join(artifacts, "YAAM-code-editor.png"));
  });

  await test("syntax is recognised and coloured for every common language", async () => {
    for (const [rel, [language]] of Object.entries(samples)) {
      const result = await page(`(async () => { const name = await window.fx.open(${JSON.stringify(rel)}); const editor = window.fx.editor(name), pane = window.fx.pane(name);
        // Grammars load on first use: wait for the coloured rendering.
        const colors = () => new Set([...pane.querySelectorAll(".view-line span span")].map(span => getComputedStyle(span).color)).size;
        await window.fx.until(() => colors() >= (${JSON.stringify(language)} === "plaintext" ? 1 : 2), "tokens of ${rel}", 8000).catch(() => {});
        return { language: editor.getModel().getLanguageId(), colors: colors() }; })()`);
      assert.equal(result.language, language, rel);
      if (language !== "plaintext") assert.ok(result.colors >= 2, `${rel} is coloured (${result.colors} colours)`);
      else assert.equal(result.colors, 1, "plain text has one colour");
    }
    assert.equal((await page(`window.fx.panes().length`)), 1, "files opened by click share the active panel");
  });

  await test("lines are numbered and the fold arrow comes before the number", async () => {
    const gutter = await page(`(async () => { const name = await window.fx.open("src/main.py"); const pane = window.fx.pane(name);
      await window.fx.until(() => pane.querySelectorAll(".cldr[class*='codicon-folding']").length >= 5, "fold arrows");
      // capturePage samples the compositor. A decoration can already have a DOM
      // rect while the previously selected file is still on the painted frame.
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const numbers = [...pane.querySelectorAll(".margin-view-overlays .line-numbers")].map(node => node.textContent);
      const line = [...pane.querySelectorAll(".margin-view-overlays > div")].find(row => row.querySelector(".line-numbers")?.textContent === "14");
      const arrow = line.querySelector(".cldr[class*='codicon-folding']"), number = line.querySelector(".line-numbers"), range = document.createRange();
      range.selectNodeContents(number);
      const digits = range.getBoundingClientRect(), box = arrow.getBoundingClientRect(), code = pane.querySelector(".view-lines").getBoundingClientRect();
      return { numbers, arrowLeft: box.left, arrowRight: box.right, arrowTop: box.top, arrowHeight: box.height, digitsLeft: digits.left, digitsRight: digits.right, codeLeft: code.left, arrowSize: box.width,
        mask: getComputedStyle(arrow, "::before").maskImage, always: getComputedStyle(arrow).opacity }; })()`);
    assert.deepEqual(gutter.numbers.slice(0, 20), Array.from({ length: 20 }, (_, index) => String(index + 1)));
    assert.ok(gutter.arrowRight <= gutter.digitsLeft + 0.5, `arrow (${gutter.arrowLeft}-${gutter.arrowRight}) is left of the digits (${gutter.digitsLeft})`);
    assert.ok(gutter.digitsRight < gutter.codeLeft, "numbers are left of the code");
    assert.ok(gutter.arrowSize >= 12, "the arrow is a comfortable target");
    assert.match(gutter.mask, /expand-arrow\.png/);
    assert.equal(gutter.always, "1");
    // The Icons8 arrow is really drawn: its box holds pixels that differ from the gutter background.
    const image = await win.webContents.capturePage({ x: Math.floor(gutter.arrowLeft), y: Math.floor(gutter.arrowTop), width: Math.ceil(gutter.arrowSize), height: Math.ceil(gutter.arrowHeight) });
    const bitmap = image.toBitmap(), size = image.getSize();
    let inked = 0;
    for (let index = 0; index < bitmap.length; index += 4) {
      if (Math.abs(bitmap[index] - bitmap[0]) + Math.abs(bitmap[index + 1] - bitmap[1]) + Math.abs(bitmap[index + 2] - bitmap[2]) > 60) inked += 1;
    }
    assert.ok(inked >= size.width * size.height * 0.03, `the arrow is visible (${inked} inked pixels of ${size.width * size.height})`);
  });

  await test("fold arrows collapse and expand blocks by syntax, such as Python and C functions", async () => {
    // JavaScript has no language service here: the regions come from the bracket pairs, so a
    // function with an empty body and a loop with an unindented body get their arrows, while a
    // one-line block and a pair inside a template string do not.
    const arrows = await page(`(async () => { const name = await window.fx.open("src/blocks.js"); const pane = window.fx.pane(name);
      await window.fx.until(() => pane.querySelectorAll(".cldr[class*='codicon-folding']").length >= 2, "fold arrows of blocks.js");
      await new Promise(resolve => setTimeout(resolve, 500));
      return [...pane.querySelectorAll(".margin-view-overlays > div")].filter(row => row.querySelector(".cldr[class*='codicon-folding']")).map(row => row.querySelector(".line-numbers").textContent).sort((a, b) => a - b); })()`);
    assert.deepEqual(arrows, ["1", "8"], "arrows on the empty function and the unindented loop only");
    for (const [rel, headerLine, hiddenLine, nextLine] of [["src/main.py", 14, 15, 19], ["src/native/main.c", 4, 5, 9], ["src/blocks.js", 1, 2, 3], ["src/blocks.js", 8, 9, 10]]) {
      const name = await page(`window.fx.open(${JSON.stringify(rel)})`);
      const arrowAt = () => page(`(() => { const pane = window.fx.pane(${JSON.stringify(name)});
        const line = [...pane.querySelectorAll(".margin-view-overlays > div")].find(row => row.querySelector(".line-numbers")?.textContent === "${headerLine}");
        const arrow = line?.querySelector(".cldr[class*='codicon-folding']"); return arrow ? { ...window.fx.center(arrow), collapsed: /collapsed/.test(arrow.className) } : null; })()`);
      const hidden = () => page(`(() => { const editor = window.fx.editor(${JSON.stringify(name)}); const lines = new Set(); for (const range of editor.getVisibleRanges()) for (let n = range.startLineNumber; n <= range.endLineNumber; n++) lines.add(n);
        return { hidden: !lines.has(${hiddenLine}), next: lines.has(${nextLine}), selection: editor.getSelection().isEmpty() }; })()`);
      const first = await until(arrowAt, `fold arrow of ${rel}`);
      assert.equal(first.collapsed, false);
      assert.deepEqual(await hidden(), { hidden: false, next: true, selection: true });
      await click(first);
      await until(async () => (await hidden()).hidden, `${rel} folded`);
      assert.deepEqual(await hidden(), { hidden: true, next: true, selection: true }, "folding neither hides the following code nor selects the line");
      assert.equal((await arrowAt()).collapsed, true);
      await click(await arrowAt());
      await until(async () => !(await hidden()).hidden, `${rel} unfolded`);
    }
  });

  await test("the minimap renders the file on the right of the editor and jumps to the clicked point", async () => {
    const name = await page(`window.fx.open("src/long.js")`);
    const map = await page(`(async () => { const pane = window.fx.pane(${JSON.stringify(name)}), map = pane.querySelector(".minimap"), canvas = map.querySelector("canvas");
      const count = () => { if (!canvas.width || !canvas.height) return 0; const pixels = canvas.getContext("2d").getImageData(0, 0, canvas.width, Math.min(canvas.height, 300)).data; let total = 0; for (let i = 3; i < pixels.length; i += 4) if (pixels[i]) total++; return total; };
      await window.fx.until(() => count() > 100, "the minimap to be drawn");
      const box = map.getBoundingClientRect(), host = pane.querySelector(".code-editor-host").getBoundingClientRect(), text = pane.querySelector(".view-lines").getBoundingClientRect(), painted = count();
      return { left: box.left, right: box.right, top: box.top, height: box.height, width: box.width, hostRight: host.right, textLeft: text.left, painted, scrollTop: window.fx.editor(${JSON.stringify(name)}).getScrollTop(),
        explorerLeft: document.getElementById("code-explorer").getBoundingClientRect().left }; })()`);
    assert.ok(map.width > 30 && map.height > 200 && map.painted > 100, `the minimap draws the code: ${JSON.stringify(map)}`);
    assert.ok(map.left > map.textLeft + 300 && map.right <= map.hostRight + 1 && map.right <= map.explorerLeft, "it sits on the right, beside the file sidebar");
    assert.equal(map.scrollTop, 0);
    await click({ x: Math.round(map.left + map.width / 2), y: Math.round(map.top + Math.min(map.height - 20, 380)) });
    const scrolled = await until(() => page(`window.fx.editor(${JSON.stringify(name)}).getScrollTop()`), "the minimap jump");
    assert.ok(scrolled > 1000, `the view moved to the clicked point (${scrolled})`);
  });

  await test("the mouse wheel scrolls the open file", async () => {
    await page(`window.fx.open("src/long.js")`);
    const at = await page(`(() => { const editor = window.fx.editor("long.js"); editor.setScrollTop(0); return window.fx.center(window.fx.pane("long.js").querySelector(".code-editor-host")); })()`);
    // Wheel ticks are what a real mouse sends; Monaco scrolls by them.
    const wheel = ticks => { win.webContents.sendInputEvent({ type: "mouseMove", x: at.x, y: at.y }); win.webContents.sendInputEvent({ type: "mouseWheel", x: at.x, y: at.y, deltaX: 0, deltaY: ticks * 120, wheelTicksX: 0, wheelTicksY: ticks, canScroll: true }); };
    const down = await until(() => { wheel(-6); return page(`window.fx.editor("long.js").getScrollTop()`); }, "scrolling down");
    assert.ok(down >= 200, `scrolled down by ${down}`);
    wheel(60);
    await until(async () => (await page(`window.fx.editor("long.js").getScrollTop()`)) === 0, "scrolling back up");
  });

  await test(`${MOD === "meta" ? "Cmd" : "Ctrl"}+F opens the find bar with counts, navigation, options and Escape`, async () => {
    const name = await page(`window.fx.open("src/replace.txt")`);
    await click(await page(`window.fx.point(${JSON.stringify(name)}, 1, 1)`));
    await key("f", [MOD]);
    await until(() => page(`!window.fx.pane(${JSON.stringify(name)}).querySelector(".code-find").hidden`), "the find bar");
    const bar = await page(`(() => { const pane = window.fx.pane(${JSON.stringify(name)}); return { focused: document.activeElement === pane.querySelector(".code-find-input"), monacoWidget: Boolean(pane.querySelector(".find-widget.visible")),
      replaceHidden: pane.querySelector(".code-replace-row").hidden, placeholder: pane.querySelector(".code-find-input").placeholder,
      above: pane.querySelector(".code-find").getBoundingClientRect().bottom <= pane.querySelector(".code-editor-host").getBoundingClientRect().top + 1 }; })()`);
    assert.deepEqual(bar, { focused: true, monacoWidget: false, replaceHidden: true, placeholder: "Find", above: true });
    await type("alpha");
    const count = () => page(`window.fx.pane(${JSON.stringify(name)}).querySelector(".code-find-count").textContent`);
    await until(async () => (await count()) === "1 / 4", "four matches");
    // The highlights are decorations, painted on the frame after the count.
    await until(() => page(`window.fx.pane(${JSON.stringify(name)}).querySelectorAll(".code-find-match").length === 4`), "four highlighted matches");
    await key("Enter");
    assert.equal(await count(), "2 / 4");
    assert.deepEqual(await page(`(() => { const s = window.fx.editor(${JSON.stringify(name)}).getSelection(); return [s.startLineNumber, s.startColumn, s.endColumn]; })()`), [1, 12, 17]);
    await key("Enter", ["shift"]);
    assert.equal(await count(), "1 / 4");
    await page(`window.fx.pane(${JSON.stringify(name)}).querySelector(".code-find-next").click()`);
    await page(`window.fx.pane(${JSON.stringify(name)}).querySelector(".code-find-prev").click()`);
    assert.equal(await count(), "1 / 4");
    const option = async (nameOfOption, expected) => { await page(`window.fx.pane(${JSON.stringify(name)}).querySelector('[data-find-option="${nameOfOption}"]').click()`); await until(async () => (await count()) === expected, `${nameOfOption} → ${expected}`); };
    await option("matchCase", "1 / 3");
    await option("wholeWord", "1 / 1");
    await option("matchCase", "1 / 2");
    await option("wholeWord", "1 / 4");
    await page(`(() => { const input = window.fx.pane(${JSON.stringify(name)}).querySelector(".code-find-input"); input.value = "zzz"; input.dispatchEvent(new Event("input", { bubbles: true })); })()`);
    await until(async () => (await count()) === "No results", "no results");
    await page(`(() => { const input = window.fx.pane(${JSON.stringify(name)}).querySelector(".code-find-input"); input.focus(); })()`);
    await key("Escape");
    const closed = await page(`(() => { const pane = window.fx.pane(${JSON.stringify(name)}); return { hidden: pane.querySelector(".code-find").hidden, marks: pane.querySelectorAll(".code-find-match").length, editorFocused: window.fx.editor(${JSON.stringify(name)}).hasTextFocus() }; })()`);
    assert.deepEqual(closed, { hidden: true, marks: 0, editorFocused: true });
  });

  await test("replace works for one occurrence, for all, with regular expression groups, and can be undone", async () => {
    const name = await page(`window.fx.open("src/replace.txt")`);
    const pane = `window.fx.pane(${JSON.stringify(name)})`;
    const set = (selector, value) => page(`(() => { const input = ${pane}.querySelector(${JSON.stringify(selector)}); input.value = ${JSON.stringify(value)}; input.dispatchEvent(new Event("input", { bubbles: true })); })()`);
    await page(`(() => { const editor = window.fx.editor(${JSON.stringify(name)}); editor.setPosition({ lineNumber: 1, column: 1 }); editor.focus(); })()`);
    await key(process.platform === "darwin" ? "f" : "h", process.platform === "darwin" ? [MOD, "alt"] : [MOD]);
    await until(() => page(`!${pane}.querySelector(".code-replace-row").hidden`), "the replace row");
    await set(".code-find-input", "alpha");
    await set(".code-replace-input", "omega");
    await until(() => page(`${pane}.querySelector(".code-find-count").textContent === "1 / 4"`), "matches");
    await page(`${pane}.querySelector(".code-replace-one").click()`);
    await until(() => page(`window.fx.editor(${JSON.stringify(name)}).getValue().startsWith("omega beta Alpha")`), "one replacement");
    assert.equal(await page(`${pane}.querySelector(".code-find-count").textContent`), "1 / 3");
    await page(`${pane}.querySelector(".code-replace-all").click()`);
    await until(() => page(`window.fx.editor(${JSON.stringify(name)}).getValue().split("\\n")[1] === "omegabet omega_beta"`), "replace all");
    assert.equal(await page(`window.fx.editor(${JSON.stringify(name)}).getValue()`), "omega beta omega\nomegabet omega_beta\nkey=value other=thing\n");
    await page(`${pane}.querySelector('[data-find-option="regex"]').click()`);
    await set(".code-find-input", "(\\w+)=(\\w+)");
    await set(".code-replace-input", "$2=$1;$$");
    await until(() => page(`${pane}.querySelector(".code-find-count").textContent === "1 / 2"`), "regex matches");
    await page(`${pane}.querySelector(".code-replace-all").click()`);
    await until(() => page(`window.fx.editor(${JSON.stringify(name)}).getValue().endsWith("value=key;$ thing=other;$\\n")`), "regex replace");
    await set(".code-find-input", "(unclosed");
    await until(() => page(`${pane}.querySelector(".code-find-input").getAttribute("aria-invalid") === "true"`), "invalid expression");
    assert.equal(await page(`${pane}.querySelector(".code-find-count").textContent`), "No results");
    assert.equal(await page(`window.YAAMCodeEditor.expandReplacement("$1-$2 $& $$ $9 \\\\n", ["ab", "a", "b"])`), "a-b ab $ $9 \n");
    await page(`(() => { const editor = window.fx.editor(${JSON.stringify(name)}); editor.focus(); editor.trigger("test", "undo"); editor.trigger("test", "undo"); editor.trigger("test", "undo"); })()`);
    assert.equal(await page(`window.fx.editor(${JSON.stringify(name)}).getValue()`), files["src/replace.txt"]);
    await page(`${pane}.querySelector('[data-find-option="regex"]').click(); ${pane}.querySelector(".code-find-close").click()`);
    assert.equal(app.read("src/replace.txt"), files["src/replace.txt"], "nothing reaches the disk before saving");
  });

  await test(`edits mark the file as modified until ${MOD === "meta" ? "Cmd" : "Ctrl"}+S writes it to disk`, async () => {
    const name = await page(`window.fx.open("docs/notes.txt")`);
    await click(await page(`window.fx.point(${JSON.stringify(name)}, 1, 1)`));
    await type("EDITED ");
    const marks = () => page(`(() => { const pane = window.fx.pane(${JSON.stringify(name)}); return { dot: !pane.querySelector(".code-pane-dirty").hidden && pane.querySelector(".code-pane-dirty").checkVisibility(),
      label: pane.getAttribute("aria-label"), row: window.fx.row("docs/notes.txt").classList.contains("is-modified"), rowDot: window.fx.row("docs/notes.txt").querySelector(".code-row-modified").checkVisibility(),
      folder: window.fx.row("docs").classList.contains("is-modified"), value: window.fx.editor(${JSON.stringify(name)}).getValue() }; })()`);
    await until(async () => (await marks()).dot, "the modified mark");
    assert.deepEqual(await marks(), { dot: true, label: "docs/notes.txt · Unsaved changes", row: true, rowDot: true, folder: true, value: "EDITED first note\n" });
    assert.equal(app.read("docs/notes.txt"), "first note\n", "typing does not touch the disk");
    await key("s", [MOD]);
    await until(() => app.read("docs/notes.txt") === "EDITED first note\n", "the saved file");
    await until(async () => !(await marks()).dot, "the mark to clear");
    assert.deepEqual(await marks(), { dot: false, label: "docs/notes.txt", row: false, rowDot: false, folder: false, value: "EDITED first note\n" });
    // Undoing back to the saved text is clean again; redoing is modified again.
    await type("x");
    await until(async () => (await marks()).dot, "modified again");
    await key("z", [MOD]);
    await until(async () => !(await marks()).dot, "clean after undo");
    // The shortcut also works from the explorer, where Monaco has no focus.
    await type("y");
    await page(`window.fx.row("docs/notes.txt").focus()`);
    await key("s", [MOD]);
    await until(() => app.read("docs/notes.txt") === "EDITED yfirst note\n", "saving from the explorer");
    assert.deepEqual(native.dialogs, []);
  });

  await test("encodings, byte order marks and line endings survive editing", async () => {
    const windows = await page(`window.fx.open("docs/windows.cs")`);
    assert.deepEqual(await page(`[window.fx.editor(${JSON.stringify(windows)}).getValue(), window.fx.editor(${JSON.stringify(windows)}).getModel().getEOL()]`), ["class Città {\r\n}\r\n", "\r\n"]);
    await click(await page(`window.fx.point(${JSON.stringify(windows)}, 2, 1)`));
    await type("  int x;");
    await page(`window.fx.editor(${JSON.stringify(windows)}).trigger("test", "type", { text: "\\n" }); 0`);
    await key("s", [MOD]);
    const expected = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("class Città {\r\n  int x;\r\n}\r\n", "utf8")]);
    await until(() => fs.readFileSync(app.at("docs/windows.cs")).equals(expected), "the BOM and CRLF file", 5000).catch(error => {
      throw new Error(`${error.message}: ${JSON.stringify([...fs.readFileSync(app.at("docs/windows.cs"))].map(b => b.toString(16)).join(" "))} editor=${JSON.stringify(fs.readFileSync(app.at("docs/windows.cs"), "utf8"))}`);
    });
    const legacy = await page(`window.fx.open("docs/legacy.c")`);
    assert.equal(await page(`window.fx.editor(${JSON.stringify(legacy)}).getValue()`), "// è\nint x;\n");
    await click(await page(`window.fx.point(${JSON.stringify(legacy)}, 2, 1)`));
    await type("u");
    await key("s", [MOD]);
    await until(() => fs.readFileSync(app.at("docs/legacy.c")).equals(Buffer.from([0x2f, 0x2f, 0x20, 0xe8, 0x0a, 0x75, 0x69, 0x6e, 0x74, 0x20, 0x78, 0x3b, 0x0a])), "the single-byte file");
    assert.deepEqual(native.dialogs, []);
  });

  await test(`${MOD === "meta" ? "Cmd" : "Ctrl"}+click adds cursors that type and delete together; a plain click returns to one`, async () => {
    const name = await page(`window.fx.open("docs/guide.md")`);
    await page(`window.fx.editor(${JSON.stringify(name)}).setValue("one\\ntwo\\nthree\\n")`);
    await click(await page(`window.fx.point(${JSON.stringify(name)}, 1, 1)`));
    await click(await page(`window.fx.point(${JSON.stringify(name)}, 2, 1)`), [MOD]);
    await click(await page(`window.fx.point(${JSON.stringify(name)}, 3, 1)`), [MOD]);
    const cursors = () => page(`window.fx.editor(${JSON.stringify(name)}).getSelections().map(s => [s.positionLineNumber, s.positionColumn])`);
    assert.deepEqual(await cursors(), [[1, 1], [2, 1], [3, 1]]);
    await type("- ");
    assert.equal(await page(`window.fx.editor(${JSON.stringify(name)}).getValue()`), "- one\n- two\n- three\n");
    await key("Backspace");
    assert.equal(await page(`window.fx.editor(${JSON.stringify(name)}).getValue()`), "-one\n-two\n-three\n");
    await click(await page(`window.fx.point(${JSON.stringify(name)}, 2, 3)`));
    assert.deepEqual(await cursors(), [[2, 3]]);
    await type("!");
    assert.equal(await page(`window.fx.editor(${JSON.stringify(name)}).getValue()`), "-one\n-t!wo\n-three\n");
    await page(`window.fx.editor(${JSON.stringify(name)}).setValue(${JSON.stringify(files["docs/guide.md"])})`);
    await key("s", [MOD]);
    await until(() => page(`window.fx.pane(${JSON.stringify(name)}).querySelector(".code-pane-dirty").hidden`), "guide.md saved");
  });

  await test("dragging files from the sidebar opens them side by side, and each panel closes on its own", async () => {
    win.setContentSize(1500, 900);
    await page(`window.fx.open("src/main.py")`);
    const right = await page(`(() => { const pane = window.fx.pane("main.py"), rect = pane.getBoundingClientRect(); return window.fx.drag(window.fx.row("src/native/main.c"), pane.querySelector(".code-editor-host"), { clientX: rect.right - 30, clientY: rect.top + rect.height / 2 }); })()`);
    assert.ok(right.types.includes("application/x-yaam-code-file"));
    assert.deepEqual(right.preview, { edge: "right", text: "Open file here" });
    await until(() => page(`window.fx.panes().length === 2 && Boolean(window.fx.editor("main.c")?.getModel())`), "the second panel");
    const bottom = await page(`(() => { const pane = window.fx.pane("main.c"), rect = pane.getBoundingClientRect(); return window.fx.drag(window.fx.row("src/long.js"), pane.querySelector(".code-editor-host"), { clientX: rect.left + rect.width / 2, clientY: rect.bottom - 20 }); })()`);
    assert.deepEqual(bottom.preview, { edge: "bottom", text: "Open file here" });
    await until(() => page(`window.fx.panes().length === 3 && Boolean(window.fx.editor("long.js")?.getModel())`), "the third panel");
    const layout = await page(`(() => { const box = name => window.fx.pane(name).getBoundingClientRect(); const a = box("main.py"), b = box("main.c"), c = box("long.js");
      return { sideBySide: a.right <= b.left + 1 && Math.abs(a.top - b.top) < 2, stacked: b.bottom <= c.top + 1 && Math.abs(b.left - c.left) < 2, splits: [...document.querySelectorAll("#code-layout .chat-split")].map(node => node.dataset.axis),
        active: window.fx.panes().filter(pane => pane.classList.contains("is-active")).map(pane => pane.querySelector(".code-pane-title").textContent), open: ["src/main.py", "src/native/main.c", "src/long.js"].map(rel => window.fx.row(rel).classList.contains("is-kb-open")),
        preview: Boolean(document.querySelector("#code-view .chat-drop-preview:not(.hidden)")) }; })()`);
    assert.deepEqual(layout, { sideBySide: true, stacked: true, splits: ["horizontal", "vertical"], active: ["long.js"], open: [true, true, true], preview: false });
    const painted = () => page(`window.fx.panes().map(pane => new Set([...pane.querySelectorAll(".view-line span span")].map(span => getComputedStyle(span).color)).size)`);
    await until(async () => (await painted()).every(count => count >= 3), "every panel to be coloured", 5000).catch(() => {});
    assert.ok((await painted()).every(count => count >= 3), `every panel has its own syntax colours: ${JSON.stringify(await painted())}`);
    await app.screenshot(path.join(artifacts, "YAAM-code-split.png"));
    const heights = () => page(`["main.py", "main.c", "long.js"].map(name => window.fx.pane(name).getBoundingClientRect().height)`);
    const before = await heights();
    await dragDivider("vertical", 0, -40);
    const after = await heights();
    assert.equal(after[0], before[0], "resizing the nested split only moves its own divider");
    assert.ok(Math.abs(after[1] - before[1] + 40) < 1 && Math.abs(after[2] - before[2] - 40) < 1, JSON.stringify({ before, after }));
    // A file that is already open is shown instead of being opened twice.
    const again = await page(`window.fx.drag(window.fx.row("src/main.py"), window.fx.pane("long.js").querySelector(".code-editor-host"))`);
    assert.equal(again.preview.text, "Show open file");
    await wait(150);
    assert.deepEqual(await page(`[window.fx.panes().length, window.fx.panes().find(pane => pane.classList.contains("is-active")).querySelector(".code-pane-title").textContent]`), [3, "main.py"]);
    // A cancelled drag changes nothing; so does a foreign drag.
    await page(`window.fx.drag(window.fx.row("docs/guide.md"), window.fx.pane("main.c").querySelector(".code-editor-host"), { drop: false })`);
    await page(`(() => { const foreign = new DataTransfer(); foreign.setData("text/plain", "src/main.py"); for (const type of ["dragover", "drop"]) window.fx.pane("main.c").dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: foreign, clientX: 700, clientY: 300 })); })()`);
    assert.equal(await page(`window.fx.panes().length`), 3);
    // Every panel works on its own file: the find bar of one does not open in another.
    await click(await page(`window.fx.point("main.c", 1, 1)`));
    await key("f", [MOD]);
    await until(() => page(`!window.fx.pane("main.c").querySelector(".code-find").hidden`), "find in main.c");
    assert.deepEqual(await page(`["main.py", "long.js"].map(name => window.fx.pane(name).querySelector(".code-find").hidden)`), [true, true]);
    await key("Escape");
    await page(`window.fx.pane("main.c").querySelector(".chat-pane-close").click()`);
    await until(() => page(`window.fx.panes().length === 2`), "main.c closed");
    const reclaimed = () => page(`(() => { const a = window.fx.pane("main.py").getBoundingClientRect(), c = window.fx.pane("long.js").getBoundingClientRect(), view = document.getElementById("code-view").getBoundingClientRect();
      return { full: Math.abs(c.top - view.top) < 2 && Math.abs(c.bottom - view.bottom) < 2, beside: a.right <= c.left + 1, open: window.fx.row("src/native/main.c").classList.contains("is-kb-open"), box: [c.top, c.bottom, view.top, view.bottom] }; })()`);
    await until(async () => (await reclaimed()).full, "the sibling to reclaim the space", 3000).catch(() => {});
    assert.deepEqual({ ...(await reclaimed()), box: undefined }, { full: true, beside: true, open: false, box: undefined }, JSON.stringify(await reclaimed()));
    await page(`window.fx.pane("long.js").querySelector(".chat-pane-close").click()`);
    await page(`window.fx.pane("main.py").querySelector(".chat-pane-close").click()`);
    await until(() => page(`window.fx.panes().length === 0 && document.getElementById("code-empty").checkVisibility()`), "the empty editor");
    // With no panel open, a file can be dropped anywhere on the editor area.
    await page(`window.fx.drag(window.fx.row("src/main.py"), document.getElementById("code-view"))`);
    await until(() => page(`window.fx.panes().length === 1 && Boolean(window.fx.editor("main.py")?.getModel())`), "a drop on the empty area");
    assert.equal(await page(`monaco.editor.getModels().length`), 1, "closed files release their models");
    win.setContentSize(1280, 800);
  });

  await test("the divider resizes both editors and restores the chosen widths", async () => {
    win.setContentSize(1500, 900);
    await page(`document.getElementById("nav-code").click()`);
    await page(`window.fx.open("src/main.py")`);
    await page(`(async () => { await window.fx.expand("docs"); window.fx.context("docs/guide.md"); window.fx.menu("code-explorer-menu", "open-side"); await window.fx.ready("guide.md"); })()`);
    const handle = 'document.querySelector("#code-layout .chat-pane-divider")';
    const widths = () => page(`window.fx.panes().map(pane => pane.getBoundingClientRect().width)`);
    assert.equal(await page(`getComputedStyle(${handle}).cursor`), "col-resize");
    const initial = await widths();
    await dragDivider("horizontal", 60, 0);
    const resized = await widths();
    assert.ok(Math.abs(resized[0] - initial[0] - 60) < 1 && Math.abs(resized[1] - initial[1] + 60) < 1, JSON.stringify({ initial, resized }));
    await page(`Promise.all([window.fx.ready("main.py"), window.fx.ready("guide.md")])`);
    await dragDivider("horizontal", -Math.floor(resized[0]), 0);
    assert.equal(Math.round((await widths())[0]), 280, "the left editor stops at its minimum");
    await page(`${handle}.focus()`);
    await key("Right");
    const chosen = await widths();
    assert.equal(Math.round(chosen[0]), 296, "a focused separator also accepts arrow keys");
    const ratio = chosen[0] / (chosen[0] + chosen[1]);
    await until(() => fs.existsSync(path.join(app.project, "YAAM-data", "editor", "code-editor.json")) &&
      Math.abs(state().layout?.ratio - ratio) < 0.0001, "the split ratio to be saved");
    await Promise.all([new Promise(resolve => win.webContents.once("did-finish-load", resolve)), page("location.reload(); 0")]);
    await until(() => page("Boolean(window.YAAMCode)"), "the project page");
    await page(`(${pageHelpers})()`);
    await page(`document.getElementById("nav-code").click()`);
    await page(`Promise.all([window.fx.ready("main.py"), window.fx.ready("guide.md")])`);
    const restored = await widths();
    assert.ok(restored.every((value, index) => Math.abs(value - chosen[index]) < 1), JSON.stringify({ chosen, restored }));
    await page(`window.fx.pane("main.py").querySelector(".chat-pane-close").click()`);
    await until(() => page(`window.fx.panes().length === 1`), "the sibling to close");
    const available = await page(`document.getElementById("code-layout").getBoundingClientRect().width`);
    assert.ok(Math.abs((await widths())[0] - available) < 1, "the remaining panel fills the layout");
    win.setContentSize(1280, 800);
  });

  await test("closing a modified file asks to save, discard or cancel", async () => {
    const name = await page(`window.fx.open("docs/notes.txt")`);
    const saved = app.read("docs/notes.txt");
    assert.equal(await page(`window.fx.editor(${JSON.stringify(name)}).getValue()`), saved, "the editor shows the file");
    await click(await page(`window.fx.point(${JSON.stringify(name)}, 1, 1)`));
    assert.deepEqual(await page(`window.fx.editor(${JSON.stringify(name)}).getSelections().map(s => [s.startLineNumber, s.startColumn, s.endLineNumber, s.endColumn])`), [[1, 1, 1, 1]], "one collapsed cursor");
    await type("draft ");
    const closeWith = async button => {
      await page(`window.fx.pane(${JSON.stringify(name)}).querySelector(".chat-pane-close").click()`);
      await until(() => page(`document.getElementById("code-unsaved-dialog").open`), "the unsaved dialog");
      const message = await page(`document.getElementById("code-unsaved-message").textContent`);
      await page(`document.getElementById(${JSON.stringify(button)}).click()`);
      await until(() => page(`!document.getElementById("code-unsaved-dialog").open`), "the dialog to close");
      return message;
    };
    assert.equal(await closeWith("code-unsaved-cancel"), "Save the changes to notes.txt before closing?");
    await wait(100);
    assert.deepEqual(await page(`[window.fx.panes().length, window.fx.editor(${JSON.stringify(name)}).getValue()]`), [1, `draft ${saved}`]);
    await closeWith("code-unsaved-discard");
    await until(() => page(`window.fx.panes().length === 0`), "the panel to close");
    assert.equal(app.read("docs/notes.txt"), saved, "discarded edits never reach the disk");
    assert.equal(await page(`window.fx.row("docs/notes.txt").classList.contains("is-modified")`), false);
    await page(`window.fx.open("docs/notes.txt")`);
    assert.equal(await page(`window.fx.editor(${JSON.stringify(name)}).getValue()`), saved, "the file reopens as saved");
    await click(await page(`window.fx.point(${JSON.stringify(name)}, 1, 1)`));
    await type("kept ");
    await closeWith("code-unsaved-save");
    await until(() => app.read("docs/notes.txt") === `kept ${saved}`, "saving on close");
    await until(() => page(`window.fx.panes().length === 0`), "the panel to close after saving");
    // A modified file replaced by another one waits in memory, marked in the tree.
    await page(`window.fx.open("docs/guide.md")`);
    await click(await page(`window.fx.point("guide.md", 1, 1)`));
    await type("WIP ");
    await page(`window.fx.open("docs/notes.txt")`);
    assert.deepEqual(await page(`[window.fx.panes().length, window.fx.row("docs/guide.md").classList.contains("is-modified"), window.fx.row("docs/guide.md").classList.contains("is-kb-open")]`), [1, true, false]);
    await page(`window.fx.open("docs/guide.md")`);
    assert.equal(await page(`window.fx.editor("guide.md").getValue()`), `WIP ${files["docs/guide.md"]}`);
    await page(`window.fx.editor("guide.md").trigger("test", "undo"); window.fx.editor("guide.md").trigger("test", "undo")`);
    await until(() => page(`window.fx.pane("guide.md").querySelector(".code-pane-dirty").hidden`), "guide.md clean again");
  });

  await test("files and folders can be created, renamed, copied, cut, pasted, moved and deleted", async () => {
    // New file in the selected folder, through the toolbar; it opens at once.
    await page(`window.fx.row("docs").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); document.getElementById("code-new-file").click()`);
    assert.deepEqual(await page(`(async () => { await window.fx.until(() => document.getElementById("code-name-dialog").open, "dialog"); return [document.getElementById("code-name-title").textContent, document.getElementById("code-name-location").textContent, document.getElementById("code-name-confirm").textContent]; })()`), ["New file", "codebase/docs/", "Create"]);
    await page(`window.fx.name("bad:name.js")`);
    await until(() => page(`document.getElementById("code-name-error").textContent === "The name is not a valid file name."`), "the invalid name error");
    await page(`window.fx.name("guide.md")`);
    await until(() => page(`document.getElementById("code-name-error").textContent === "A file with this name already exists."`), "the duplicate error");
    assert.equal(await page(`document.getElementById("code-name-dialog").open`), true, "the dialog stays open to fix the name");
    await page(`window.fx.name("api/client.ts")`);
    await until(() => app.exists("docs/api/client.ts") && page(`Boolean(window.fx.editor("client.ts")) && window.fx.visibleRows().includes("docs/api/client.ts")`), "the new file");
    await page(`window.fx.ready("client.ts")`);
    assert.equal(await page(`window.fx.editor("client.ts").getModel().getLanguageId()`), "typescript");
    // New folder from the context menu of the empty area: it lands in the root.
    await page(`window.fx.context(""); window.fx.menu("code-explorer-menu", "new-folder")`);
    await page(`window.fx.name("assets")`);
    await until(() => app.exists("assets") && page(`window.fx.visibleRows().includes("assets")`), "the new folder");
    assert.equal(fs.statSync(app.at("assets")).isDirectory(), true);
    // Rename an open, modified file: the panel follows and keeps the edits.
    await click(await page(`window.fx.point("client.ts", 1, 1)`));
    await type("export const a = 1;");
    await page(`window.fx.context("docs/api/client.ts"); window.fx.menu("code-explorer-menu", "rename")`);
    assert.deepEqual(await page(`(async () => { await window.fx.until(() => document.getElementById("code-name-dialog").open, "dialog"); const input = document.getElementById("code-name-input"); return [document.getElementById("code-name-title").textContent, input.value, input.selectionStart, input.selectionEnd]; })()`), ["Rename", "client.ts", 0, 6]);
    await page(`window.fx.name("server.py")`);
    await until(() => app.exists("docs/api/server.py") && !app.exists("docs/api/client.ts") && page(`Boolean(window.fx.pane("server.py") && window.fx.row("docs/api/server.py"))`), "the renamed file");
    assert.deepEqual(await page(`[window.fx.editor("server.py").getValue(), window.fx.editor("server.py").getModel().getLanguageId(), window.fx.pane("server.py").querySelector(".code-file-icon").dataset.icon, window.fx.row("docs/api/server.py").classList.contains("is-modified")]`),
      ["export const a = 1;", "python", "python", true]);
    await key("s", [MOD]);
    await until(() => app.read("docs/api/server.py") === "export const a = 1;", "saving under the new name");
    // Rename a folder that contains the open file.
    await page(`window.fx.context("docs/api"); window.fx.menu("code-explorer-menu", "rename")`);
    await page(`window.fx.name("backend")`);
    await until(() => app.exists("docs/backend/server.py") && page(`window.fx.pane("server.py")?.querySelector(".code-pane-folder").textContent === "docs/backend" && Boolean(window.fx.row("docs/backend/server.py"))`), "the renamed folder");
    // Copy and paste: into another folder keeps the name, into the same folder makes a copy.
    await page(`window.fx.context("docs/backend/server.py"); window.fx.menu("code-explorer-menu", "copy")`);
    await page(`window.fx.context("assets"); window.fx.menu("code-explorer-menu", "paste")`);
    await until(() => app.exists("assets/server.py") && page(`Boolean(window.fx.row("assets/server.py"))`), "the pasted copy");
    await page(`window.fx.context("docs/backend"); window.fx.menu("code-explorer-menu", "paste")`);
    await until(() => app.exists("docs/backend/server copy.py") && page(`Boolean(window.fx.row("docs/backend/server copy.py"))`), "the duplicate");
    assert.equal(app.read("docs/backend/server copy.py"), "export const a = 1;");
    // Keyboard: copy a folder, paste it into the root, as in any file manager.
    await page(`window.fx.row("docs/backend").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); window.fx.row("docs/backend").focus()`);
    await key("c", [MOD]);
    await page(`window.fx.row("assets").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); window.fx.row("assets").focus()`);
    await key("v", [MOD]);
    await until(() => app.exists("assets/backend/server.py") && app.exists("assets/backend/server copy.py") && page(`Boolean(window.fx.row("assets/backend"))`), "the pasted folder");
    // Cut and paste moves; the cut row is dimmed meanwhile.
    await page(`window.fx.context("assets/server.py"); window.fx.menu("code-explorer-menu", "cut")`);
    assert.equal(await page(`window.fx.row("assets/server.py").classList.contains("is-cut")`), true);
    await page(`window.fx.context("empty"); window.fx.menu("code-explorer-menu", "paste")`);
    await until(() => app.exists("empty/server.py") && !app.exists("assets/server.py") && page(`Boolean(window.fx.row("empty/server.py")) && !window.fx.row("assets/server.py")`), "the moved file");
    assert.equal(await page(`(() => { window.fx.context("empty"); const hidden = document.querySelector('#code-explorer-menu [data-code-action="paste"]').classList.contains("hidden"); document.getElementById("code-explorer-menu").classList.add("hidden"); return hidden; })()`), true, "nothing is left to paste after a move");
    // Drag and drop moves inside the tree; the open file follows.
    await page(`window.fx.drag(window.fx.row("docs/backend/server.py"), window.fx.row("empty"))`);
    await until(() => native.dialogs.at(-1)?.message === "A file with this name already exists.", "a move that never overwrites");
    assert.equal(app.read("empty/server.py"), "export const a = 1;");
    await page(`window.fx.drag(window.fx.row("docs/backend/server copy.py"), window.fx.row("empty"))`);
    await until(() => app.exists("empty/server copy.py") && !app.exists("docs/backend/server copy.py") && page(`Boolean(window.fx.row("empty/server copy.py"))`), "the dragged file");
    await page(`window.fx.drag(window.fx.row("assets"), window.fx.row("assets/backend"))`);
    await until(() => native.dialogs.at(-1)?.message === "Cannot move a folder into itself.", "the nested move error");
    assert.equal(app.exists("assets/backend"), true);
    // Delete: confirmed, to the trash; a refused confirmation keeps the file.
    native.dialogResponses.push("No");
    await page(`window.fx.context("empty/server copy.py"); window.fx.menu("code-explorer-menu", "delete")`);
    await until(() => native.dialogs.at(-1)?.message === "Delete file server copy.py?", "the delete confirmation");
    assert.equal(app.exists("empty/server copy.py"), true);
    native.dialogResponses.push("Yes");
    await page(`window.fx.row("empty/server copy.py").focus()`);
    await key("Delete");
    await until(() => !app.exists("empty/server copy.py") && page(`!window.fx.visibleRows().includes("empty/server copy.py")`), "the deleted file");
    assert.deepEqual(native.trashed.map(file => path.basename(file)), ["server copy.py"]);
    // No trash on this system: ask again before deleting for good.
    native.failTrash = true;
    native.dialogResponses.push("Yes", "Yes");
    await page(`window.fx.context("assets"); window.fx.menu("code-explorer-menu", "delete")`);
    await until(() => !app.exists("assets"), "the permanently deleted folder");
    assert.deepEqual(native.dialogs.slice(-2).map(item => item.message), ["Delete folder assets and its contents?", "assets could not be moved to the trash. Delete it permanently?"]);
    native.failTrash = false;
    // Path helpers.
    await page(`window.fx.context("docs/backend/server.py"); window.fx.menu("code-explorer-menu", "copy-relative-path")`);
    await page(`window.fx.context("docs/backend/server.py"); window.fx.menu("code-explorer-menu", "copy-path")`);
    await page(`window.fx.context("docs/backend/server.py"); window.fx.menu("code-explorer-menu", "reveal")`);
    await until(() => native.revealed.length === 1 && native.clipboard.length === 2, "the path helpers");
    assert.deepEqual([native.clipboard, native.revealed], [["codebase/docs/backend/server.py", app.at("docs/backend/server.py")], [app.at("docs/backend/server.py")]]);
    // Deleting the open file closes its panel.
    native.dialogResponses.push("Yes");
    await page(`window.fx.context("docs/backend"); window.fx.menu("code-explorer-menu", "delete")`);
    await until(() => !app.exists("docs/backend") && page(`!window.fx.pane("server.py")`), "the deleted open file");
    assert.equal(fs.existsSync(path.join(app.project, "kb")), true, "nothing outside the codebase is touched");
  });

  await test("files changed on disk by others reload when untouched and are protected when edited", async () => {
    const name = await page(`window.fx.open("docs/notes.txt")`);
    await page(`window.fx.editor(${JSON.stringify(name)}).setPosition({ lineNumber: 1, column: 3 })`);
    fs.writeFileSync(app.at("docs/notes.txt"), "rewritten by an agent\nsecond line\n");
    await until(() => page(`window.fx.editor(${JSON.stringify(name)}).getValue() === "rewritten by an agent\\nsecond line\\n"`), "the automatic reload");
    assert.deepEqual(await page(`[window.fx.pane(${JSON.stringify(name)}).querySelector(".code-pane-dirty").hidden, window.fx.editor(${JSON.stringify(name)}).getPosition().column]`), [true, 3]);
    fs.writeFileSync(app.at("docs/created-outside.txt"), "new\n");
    await until(() => page(`window.fx.visibleRows().includes("docs/created-outside.txt")`), "the tree to follow the disk");
    await click(await page(`window.fx.point(${JSON.stringify(name)}, 1, 1)`));
    await type("mine ");
    fs.writeFileSync(app.at("docs/notes.txt"), "theirs\n");
    await wait(700);
    assert.equal(await page(`window.fx.editor(${JSON.stringify(name)}).getValue()`), "mine rewritten by an agent\nsecond line\n", "unsaved text is never replaced");
    native.dialogResponses.push("No");
    await key("s", [MOD]);
    await until(() => native.dialogs.at(-1)?.message === "notes.txt has changed on disk. Overwrite it with your version?", "the overwrite question");
    await wait(150);
    assert.equal(app.read("docs/notes.txt"), "theirs\n");
    assert.equal(await page(`window.fx.pane(${JSON.stringify(name)}).querySelector(".code-pane-dirty").hidden`), false);
    native.dialogResponses.push("Yes");
    await key("s", [MOD]);
    await until(() => app.read("docs/notes.txt") === "mine rewritten by an agent\nsecond line\n", "the confirmed overwrite");
    await until(() => page(`window.fx.pane(${JSON.stringify(name)}).querySelector(".code-pane-dirty").hidden`), "the saved state");
    fs.rmSync(app.at("docs/created-outside.txt"));
    await until(() => page(`!window.fx.visibleRows().includes("docs/created-outside.txt")`), "the tree to drop deleted files");
  });

  await test("binary and oversized files are refused with a clear message", async () => {
    await page(`window.fx.row("image.png").click()`);
    await until(() => native.dialogs.at(-1)?.message === "Binary files cannot be opened in the editor.", "the binary message");
    const huge = fs.openSync(app.at("huge.log"), "w");
    fs.ftruncateSync(huge, 50 * 1024 * 1024 + 1);
    fs.closeSync(huge);
    await until(() => page(`window.fx.visibleRows().includes("huge.log")`), "the huge file row");
    await page(`window.fx.row("huge.log").click()`);
    await until(() => native.dialogs.at(-1)?.message === "The file is too large to open in the editor.", "the size message");
    assert.equal(await page(`Boolean(window.fx.pane("image.png") || window.fx.pane("huge.log"))`), false);
    fs.rmSync(app.at("huge.log"));
  });

  await test("very long files open quickly, stay responsive and do not crash", async () => {
    const lines = 250000;
    const block = Array.from({ length: lines }, (_, i) => (i % 10 === 0 ? `def function_${i}(value):` : `    total_${i} = value * ${i}  # comment ${i}`)).join("\n");
    fs.writeFileSync(app.at("src/huge.py"), `${block}\n`);
    await until(() => page(`window.fx.visibleRows().includes("src/huge.py")`), "the long file row");
    const started = Date.now();
    await page(`window.fx.row("src/huge.py").click()`);
    await until(() => page(`window.fx.editor("huge.py")?.getModel()?.getLineCount() === ${lines + 1} && window.fx.pane("huge.py").querySelectorAll(".view-line").length > 10`), "the long file", 30000);
    const opened = Date.now() - started;
    const timings = await page(`(async () => { const editor = window.fx.editor("huge.py"), frame = () => new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
      let begin = performance.now(); editor.revealLineInCenter(${lines - 5}); await frame(); const reveal = performance.now() - begin;
      begin = performance.now(); editor.setPosition({ lineNumber: ${lines - 5}, column: 1 }); editor.trigger("keyboard", "type", { text: "#typed" }); await frame(); const typing = performance.now() - begin;
      begin = performance.now(); editor.trigger("test", "undo"); editor.revealLine(1); await frame(); const back = performance.now() - begin;
      const last = [...window.fx.pane("huge.py").querySelectorAll(".margin-view-overlays .line-numbers")].map(node => node.textContent).filter(Boolean);
      const digitsLeft = (() => { editor.revealLine(${lines}); return true; })();
      return { reveal, typing, back, rendered: window.fx.pane("huge.py").querySelectorAll(".view-line").length, dirty: !window.fx.pane("huge.py").querySelector(".code-pane-dirty").hidden, minChars: editor.getOption(monaco.editor.EditorOption.lineNumbersMinChars), digitsLeft, last: last.length }; })()`);
    assert.ok(opened < 15000, `opened in ${opened} ms`);
    assert.ok(timings.reveal < 1500 && timings.typing < 1500 && timings.back < 1500, `responsive: ${JSON.stringify(timings)}`);
    assert.ok(timings.rendered < 200, "only the visible lines are rendered");
    assert.equal(timings.minChars, 6 + 5, "the number column grows with the line count, keeping room for the fold arrow");
    assert.equal(timings.dirty, false);
    await page(`window.fx.pane("huge.py").querySelector(".chat-pane-close").click()`);
    await until(() => page(`!window.fx.pane("huge.py")`), "the long file to close");
    fs.rmSync(app.at("src/huge.py"));
  });

  await test("the editor menu offers clipboard, find and save actions in YAAM's style", async () => {
    const name = await page(`window.fx.open("src/main.py")`);
    await page(`(() => { const editor = window.fx.editor(${JSON.stringify(name)}); editor.setSelection(new monaco.Range(1, 1, 1, 7)); editor.focus(); })()`);
    const at = await page(`window.fx.point(${JSON.stringify(name)}, 1, 3)`);
    await page(`window.fx.pane(${JSON.stringify(name)}).querySelector(".view-lines").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: ${at.x}, clientY: ${at.y} }))`);
    const menu = await page(`({ visible: !document.getElementById("code-editor-menu").classList.contains("hidden"), monaco: Boolean(document.querySelector(".monaco-menu")), labels: [...document.querySelectorAll("#code-editor-menu button")].map(button => button.textContent.trim()),
      save: document.querySelector('#code-editor-menu [data-code-action="save"]').disabled, copy: document.querySelector('#code-editor-menu [data-code-action="copy"]').disabled })`);
    assert.deepEqual(menu, { visible: true, monaco: false, labels: ["Cut", "Copy", "Paste", "Select All", "Find", "Replace", "Save"], save: true, copy: false });
    const copied = native.clipboard.length;
    await page(`window.fx.menu("code-editor-menu", "copy")`);
    await until(() => native.clipboard.length === copied + 1, "the copied text");
    assert.equal(native.clipboard.at(-1), "import");
    assert.equal(await page(`document.getElementById("code-editor-menu").classList.contains("hidden")`), true);
  });

  await test("expanded folders, panels and cursor positions are remembered in YAAM-data/editor", async () => {
    win.setContentSize(1500, 900);
    await page(`window.fx.open("src/main.py")`);
    await page(`(() => { const pane = window.fx.pane("main.py"), rect = pane.getBoundingClientRect(); window.fx.drag(window.fx.row("src/long.js"), pane.querySelector(".code-editor-host"), { clientX: rect.right - 30, clientY: rect.top + 200 }); })()`);
    await until(() => page(`Boolean(window.fx.editor("long.js")?.getModel())`), "the second panel");
    await page(`(() => { const editor = window.fx.editor("long.js"); editor.setPosition({ lineNumber: 321, column: 5 }); editor.revealLineInCenter(321); editor.trigger("test", "editor.fold", { selectionLines: [0] }); })()`);
    await page(`window.YAAMCode.flush()`);
    const saved = state();
    assert.deepEqual(saved.layout, { axis: "horizontal", first: { file: "src/main.py" }, second: { file: "src/long.js" } });
    assert.equal(saved.active, "src/long.js");
    assert.ok(["docs", "langs", "src", "src/native"].every(rel => saved.expanded.includes(rel)), JSON.stringify(saved.expanded));
    assert.ok(saved.views["src/long.js"].cursorState[0].position.lineNumber === 321);
    const data = fs.readdirSync(path.join(app.project, "YAAM-data"));
    assert.ok(!data.includes("code-editor.json"), JSON.stringify(data));
    // Leave and reopen the project page, as after restarting the app.
    await Promise.all([new Promise(resolve => win.webContents.once("did-finish-load", resolve)), page(`location.reload(); 0`)]);
    await until(() => page(`Boolean(window.YAAMCode)`), "the project page");
    await page(`(${pageHelpers})()`);
    await page(`document.getElementById("nav-code").click()`);
    await until(() => page(`window.fx.panes().length === 2 && Boolean(window.fx.editor("long.js")?.getModel())`), "the restored panels");
    const restored = await page(`(() => { const editor = window.fx.editor("long.js"), a = window.fx.pane("main.py").getBoundingClientRect(), b = window.fx.pane("long.js").getBoundingClientRect();
      const lines = new Set(); for (const range of editor.getVisibleRanges()) for (let n = range.startLineNumber; n <= range.endLineNumber; n++) lines.add(n);
      return { position: [editor.getPosition().lineNumber, editor.getPosition().column], visible: lines.has(321), sideBySide: a.right <= b.left + 1, active: window.fx.pane("long.js").classList.contains("is-active"),
        rows: ["src/native/main.c", "docs/guide.md", "langs/sample.c"].map(rel => window.fx.visibleRows().includes(rel)), open: window.fx.row("src/long.js").classList.contains("is-kb-open") }; })()`);
    assert.deepEqual(restored, { position: [321, 5], visible: true, sideBySide: true, active: true, rows: [true, true, true], open: true });
    await page(`window.fx.pane("long.js").querySelector(".chat-pane-close").click()`);
    await until(() => page(`window.fx.panes().length === 1`), "one panel");
    win.setContentSize(1280, 800);
  });

  await test("every string follows the app language and the editor follows the theme", async () => {
    const name = await page(`window.fx.open("src/replace.txt")`);
    await page(`(async () => { await window.YAAM.setLanguage("it"); window.dispatchEvent(new Event("YAAM:language-changed")); })()`);
    await click(await page(`window.fx.point(${JSON.stringify(name)}, 1, 1)`));
    await key("f", [MOD]);
    await until(() => page(`!window.fx.pane(${JSON.stringify(name)}).querySelector(".code-find").hidden`), "the find bar");
    await page(`window.fx.context("src/main.py")`);
    const italian = await page(`(() => { const pane = window.fx.pane(${JSON.stringify(name)}), label = selector => pane.querySelector(selector).getAttribute("aria-label");
      return { nav: document.querySelector("#nav-code .sidebar-label").textContent, side: document.querySelector("#code-explorer .chat-history-label").textContent,
        toolbar: ["code-new-file", "code-new-folder", "code-refresh", "code-collapse-all"].map(id => document.getElementById(id).title), find: pane.querySelector(".code-find-input").placeholder,
        options: [...pane.querySelectorAll(".code-find-option")].map(button => button.title), replace: [pane.querySelector(".code-replace-input").placeholder, pane.querySelector(".code-replace-all").textContent, label(".code-find-toggle")],
        close: label(".chat-pane-close"), menu: [...document.querySelectorAll("#code-explorer-menu button:not(.hidden)")].map(button => button.textContent.trim()) }; })()`);
    assert.deepEqual(italian, { nav: "Codice", side: "File", toolbar: ["Nuovo file", "Nuova cartella", "Aggiorna", "Comprimi tutte le cartelle"], find: "Trova",
      options: ["Maiuscole/minuscole", "Parola intera", "Usa espressione regolare"], replace: ["Sostituisci", "Sostituisci tutto", "Mostra o nascondi la sostituzione"], close: "Chiudi pannello",
      menu: ["Apri", "Apri a lato", "Nuovo file", "Nuova cartella", "Taglia", "Copia", "Copia percorso", "Copia percorso relativo", "Mostra nel file manager", "Rinomina", "Elimina"] });
    await key("Escape");
    await page(`window.fx.pane(${JSON.stringify(name)}).querySelector(".code-find-close").click()`);
    const colors = async () => page(`(() => { const pane = window.fx.pane(${JSON.stringify(name)}); return { editor: window.fx.rgb(getComputedStyle(pane.querySelector(".monaco-editor-background")).backgroundColor), page: window.fx.rgb(getComputedStyle(document.body).backgroundColor),
      text: window.fx.rgb(getComputedStyle(pane.querySelector(".view-line span span")).color) }; })()`);
    const light = await colors();
    assert.equal(light.editor, light.page, "the editor uses the app background");
    await page(`document.documentElement.setAttribute("data-theme", "dark")`);
    await until(async () => { const dark = await colors(); return dark.editor === dark.page && dark.editor !== light.editor && dark.text !== light.text; }, "the dark editor");
    await app.screenshot(path.join(artifacts, "YAAM-code-dark-it.png"));
    await page(`document.documentElement.setAttribute("data-theme", "light")`);
    await page(`(async () => { await window.YAAM.setLanguage("en"); window.dispatchEvent(new Event("YAAM:language-changed")); })()`);
    await until(() => page(`document.querySelector("#nav-code .sidebar-label").textContent === "Code"`), "English again");
  });

  await test("other sections are unaffected and unsaved code is offered for saving before the project closes", async () => {
    await page(`document.getElementById("nav-chat").click()`);
    await until(() => page(`!document.getElementById("chat-view").classList.contains("hidden") && document.getElementById("code-view").classList.contains("hidden") && document.getElementById("code-explorer").classList.contains("hidden")`), "the chat section");
    await page(`document.getElementById("nav-code").click()`);
    const name = await page(`window.fx.open("docs/guide.md")`);
    await click(await page(`window.fx.point(${JSON.stringify(name)}, 1, 1)`));
    await type("unsaved ");
    await until(() => page(`!window.fx.pane(${JSON.stringify(name)}).querySelector(".code-pane-dirty").hidden`), "the modified mark", 5000).catch(async error => {
      throw new Error(`${error.message}: ${JSON.stringify(await page(`({ active: document.activeElement?.className || document.activeElement?.tagName, value: window.fx.editor(${JSON.stringify(name)}).getValue(), focus: window.fx.editor(${JSON.stringify(name)}).hasTextFocus(), hasFocus: document.hasFocus() })`))}`);
    });
    const { Menu } = require("electron");
    const closeProject = () => Menu.getApplicationMenu().items.flatMap(item => item.submenu?.items || []).find(item => item.label === "Close project").click();
    native.dialogResponses.push("Cancel");
    closeProject();
    await until(() => native.dialogs.at(-1)?.message === "Some code files have unsaved changes. Save them before closing?", "the unsaved code question");
    await wait(300);
    assert.ok(win.webContents.getURL().endsWith("project.html"), "Cancel keeps the project open");
    assert.equal(app.read("docs/guide.md"), files["docs/guide.md"]);
    native.dialogResponses.push("Yes");
    closeProject();
    await until(() => !win.webContents.isLoading() && win.webContents.getURL().endsWith("index.html"), "the loaded home page");
    assert.equal(app.read("docs/guide.md"), `unsaved ${files["docs/guide.md"]}`, "Yes saves the code before leaving");
  });

  await test("no script errors were reported", async () => {
    assert.deepEqual(native.consoleErrors, []);
  });
}

main().catch(error => { failures.push("harness"); process.stdout.write(`FAIL harness: ${error.stack}\n`); }).finally(() => {
  process.stdout.write(failures.length ? `\n${failures.length} failed\n` : "\nAll Code section tests passed\n");
  app.cleanup();
  app.app.exit(failures.length ? 1 : 0);
});
