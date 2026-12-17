/* End-to-end test of importing files into the Knowledge Base: real main
 * process, preload and IPC inside an isolated HOME (see code-editor-app.cjs).
 * The native file picker is recorded and answered by the harness; opening a
 * file with the system application is recorded, never performed.
 * Run: node_modules/.bin/electron tests/kb-import.electron.cjs
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { launch } = require("./code-editor-app.cjs");

const app = launch({ language: "en" });
const { page, until, wait, native } = app;
const failures = [];
const artifactDir = process.env.YAAM_KB_IMPORT_ARTIFACT_DIR || "";
let win;

async function test(name, run) {
  try { await run(); process.stdout.write(`PASS ${name}\n`); }
  catch (error) { failures.push(name); process.stdout.write(`FAIL ${name}: ${error.stack}\n`); }
}

const sources = path.join(app.scratch, "sources");
fs.mkdirSync(sources, { recursive: true });
const AUDIO = Buffer.from([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20]);
const files = {
  notes: path.join(sources, "Notes.md"), lecture: path.join(sources, "Lecture.pdf"),
  voice: path.join(sources, "Voice.m4a"), text: path.join(sources, "data.txt"),
};
fs.writeFileSync(files.notes, "---\ntype: Incidents\n---\n\n# Notes\n");
fs.writeFileSync(files.lecture, "%PDF-1.4\n% imported by the test\n");
fs.writeFileSync(files.voice, AUDIO);
fs.writeFileSync(files.text, "not importable\n");

const inKb = (...parts) => path.join(app.kb, ...parts);
const rows = () => page(`[...document.querySelectorAll("#kb-list .kb-explorer-row.is-disk-file")].map(row => ({
  path: row.dataset.kbPath, label: row.querySelector(".kb-explorer-label").textContent, type: row.querySelector(".kb-explorer-type").textContent.trim(),
  icon: row.querySelector(".kb-row-icon").className, mask: getComputedStyle(row.querySelector(".kb-row-icon")).webkitMaskImage }))`);
const notice = () => page(`(() => { const el = document.getElementById("kb-notice"); return { hidden: el.classList.contains("hidden"), text: el.textContent }; })()`);
const typeDialogOpen = () => page(`document.getElementById("kb-type-dialog").open`);
async function openKb() {
  await page(`document.getElementById("nav-kb").click(); 0`);
  await until(() => page(`!document.getElementById("kb-view").classList.contains("hidden") && document.querySelector("#kb-list .kb-explorer-add") !== null`), "the Knowledge Base view");
}
async function clickAdd() {
  await page(`document.querySelector("#kb-list .kb-explorer-add").click(); 0`);
  await until(typeDialogOpen, "the type dialog");
}
async function importFiles(chosen) {
  const dialogs = native.openDialogs.length;
  if (chosen) native.openResponses.push(chosen);
  await clickAdd();
  await page(`document.getElementById("kb-type-import").click(); 0`);
  await until(() => native.openDialogs.length > dialogs, "the native picker");
  return native.openDialogs.at(-1);
}
async function screenshot(name, { bottom = false } = {}) {
  if (!artifactDir) return;
  if (bottom) await page(`document.getElementById("kb-view").scrollTop = 1e6; 0`);
  await wait(400);
  fs.writeFileSync(path.join(artifactDir, name), (await win.webContents.capturePage()).toPNG());
}

async function main() {
  win = await app.start();
  await openKb();

  await test("the + dialog offers Folder, Markdown and Import files, the last with the Icons8 import glyph", async () => {
    await clickAdd();
    const tiles = await page(`[...document.querySelectorAll("#kb-type-dialog .kb-type-tile")].map(tile => ({ id: tile.id, label: tile.textContent.trim(),
      mask: getComputedStyle(tile.querySelector(".kb-type-icon")).webkitMaskImage, size: tile.querySelector(".kb-type-icon").getBoundingClientRect().width }))`);
    assert.deepEqual(tiles.map(tile => [tile.id, tile.label]), [["kb-type-folder", "Folder"], ["kb-type-markdown", "Markdown"], ["kb-type-import", "Import files"]]);
    assert.match(tiles[2].mask, /icons\/import\.png/);
    assert.ok(tiles[2].size > 20, "the import glyph is drawn at tile size");
    await screenshot("kb-import-type-dialog.png");
    await page(`document.getElementById("kb-type-dialog").close(); 0`);
    assert.equal(await typeDialogOpen(), false);
  });

  await test("Import files opens the native picker filtered to md, pdf and m4a and copies the chosen files into kb", async () => {
    const options = await importFiles([files.notes, files.lecture, files.voice]);
    assert.equal(options.title, "Import files");
    assert.deepEqual(options.properties, ["openFile", "multiSelections"]);
    assert.deepEqual(options.filters, [{ name: "Supported files", extensions: ["md", "pdf", "m4a"] }]);
    await until(() => fs.existsSync(inKb("Voice.m4a")) && fs.existsSync(inKb("Lecture.pdf")) && fs.existsSync(inKb("Notes.md")), "the copies in kb");
    assert.equal(fs.readFileSync(inKb("Lecture.pdf"), "utf8"), "%PDF-1.4\n% imported by the test\n");
    assert.deepEqual([...fs.readFileSync(inKb("Voice.m4a"))], [...AUDIO]);
    assert.equal(fs.readFileSync(inKb("Notes.md"), "utf8"), fs.readFileSync(files.notes, "utf8"));
    assert.ok(fs.existsSync(files.lecture), "the source is copied, not moved");
    await until(async () => (await rows()).length === 3, "the three rows");
    const shown = await rows();
    assert.deepEqual(shown.map(row => [row.path, row.label, row.type, row.icon]), [
      ["Lecture.pdf", "Lecture.pdf", "PDF", "kb-row-icon kb-row-icon-file kb-row-icon-pdf"],
      ["Notes.md", "Notes", "Incidents", "kb-row-icon kb-row-icon-file"],
      ["Voice.m4a", "Voice.m4a", "Audio", "kb-row-icon kb-row-icon-file kb-row-icon-audio"],
    ]);
    assert.match(shown[0].mask, /filetypes\/pdf\.png/); assert.match(shown[2].mask, /filetypes\/audio\.png/); assert.match(shown[1].mask, /icons\/text\.png/);
    assert.equal(await typeDialogOpen(), false, "the type dialog closed");
    assert.deepEqual(await notice(), { hidden: true, text: "" });
    await screenshot("kb-import-rows.png", { bottom: true });
  });

  await test("an unsupported file is refused by name and a duplicate name gets a numeric suffix", async () => {
    await importFiles([files.text, files.lecture]);
    await until(() => fs.existsSync(inKb("Lecture (2).pdf")), "the suffixed copy");
    assert.equal(fs.existsSync(inKb("data.txt")), false, "the text file is not copied");
    await until(async () => !(await notice()).hidden, "the notice");
    assert.deepEqual(await notice(), { hidden: false, text: "Some files were not imported: data.txt Only Markdown (.md), PDF (.pdf) and M4A audio (.m4a) files can be imported." });
    await until(async () => (await rows()).some(row => row.path === "Lecture (2).pdf"), "the new row");
    await screenshot("kb-import-notice.png", { bottom: true });
  });

  await test("cancelling the picker changes nothing and clears the previous notice", async () => {
    const before = fs.readdirSync(app.kb).sort();
    await importFiles(null);
    await wait(300);
    assert.deepEqual(fs.readdirSync(app.kb).sort(), before);
    assert.deepEqual(await notice(), { hidden: true, text: "" });
    assert.equal(await typeDialogOpen(), false);
  });

  await test("a click on a PDF row opens it with the system application; its menu offers Open, not View or Edit", async () => {
    await page(`document.querySelector('#kb-list .kb-explorer-row[data-kb-path="Lecture.pdf"]').click(); 0`);
    await until(() => native.opened.length === 1, "the system application");
    assert.equal(native.opened[0], inKb("Lecture.pdf"));
    assert.equal(await page(`document.getElementById("kb-editor").classList.contains("hidden")`), true, "no Markdown editor for a PDF");
    const menu = async (rel) => page(`(() => { const row = document.querySelector('#kb-list .kb-explorer-row[data-kb-path="${rel}"]'); const box = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: box.left + 8, clientY: box.top + 8 }));
      const visible = id => !document.getElementById(id).classList.contains("hidden");
      return { menu: visible("kb-folder-menu"), open: visible("kb-file-open"), view: visible("kb-file-view"), edit: visible("kb-file-edit") }; })()`);
    assert.deepEqual(await menu("Voice.m4a"), { menu: true, open: true, view: false, edit: false });
    await page(`document.getElementById("kb-file-open").click(); 0`);
    await until(() => native.opened.length === 2, "Open from the menu");
    assert.equal(native.opened[1], inKb("Voice.m4a"));
    assert.deepEqual(await menu("Notes.md"), { menu: true, open: false, view: true, edit: true });
    await page(`document.getElementById("kb-file-view").click(); 0`);
    await until(() => page(`!document.getElementById("kb-editor").classList.contains("hidden")`), "the Markdown editor");
    await page(`document.getElementById("kb-editor-close").click(); 0`);
  });

  await test("rename and move keep the imported file's extension and validate the name", async () => {
    assert.deepEqual(await page(`window.YAAM.renameKbFile("Voice.m4a", "Interview")`), { ok: true, name: "Interview.m4a", path: "Interview.m4a" });
    assert.deepEqual(await page(`window.YAAM.renameKbFile("Interview.m4a", "Talk.M4A")`), { ok: true, name: "Talk.m4a", path: "Talk.m4a" });
    assert.equal((await page(`window.YAAM.renameKbFile("Talk.m4a", "bad<name")`)).errorKey, "The name is not a valid file name.");
    assert.equal((await page(`window.YAAM.renameKbFile("Talk.m4a", "Lecture.pdf")`)).errorKey, "The name is not a valid file name.", "another KB extension is refused");
    assert.equal((await page(`window.YAAM.renameKbFile("Lecture (2).pdf", "Lecture")`)).errorKey, "A file with this name already exists.");
    assert.equal((await page(`window.YAAM.createKbFolder("Audio")`)).ok, true);
    assert.deepEqual(await page(`window.YAAM.moveKbFile("Talk.m4a", "Audio")`), { ok: true, path: "Audio/Talk.m4a" });
    assert.ok(fs.existsSync(inKb("Audio", "Talk.m4a")));
    assert.equal(fs.existsSync(inKb("Talk.m4a")), false);
    const listing = await page(`window.YAAM.listKnowledgeBase()`);
    const audio = listing.resources.find(item => item.name === "Audio");
    assert.deepEqual(audio.children.map(item => [item.path, item.fileType, item.label]), [["Audio/Talk.m4a", "audio", "Talk.m4a"]]);
    assert.equal((await page(`window.YAAM.openKbFile("../outside.pdf")`)).ok, false, "opening is confined to kb");
    assert.equal((await page(`window.YAAM.openKbFile("Notes.txt")`)).ok, false);
    await until(async () => (await rows()).some(row => row.path === "Audio/Talk.m4a"), "the moved row");
  });

  await test("the chat's Knowledge Base picker lists the imported files with their icons", async () => {
    await page(`document.getElementById("nav-chat").click(); 0`);
    await until(() => page(`!document.getElementById("chat-view").classList.contains("hidden")`), "the chat view");
    await page(`document.getElementById("chat-kb-add").click(); 0`);
    await until(() => page(`document.getElementById("kb-pick-dialog").open`), "the picker");
    const picked = await page(`[...document.querySelectorAll("#kb-pick-list .kb-explorer-row.is-disk-file")].map(row => [row.dataset.kbPath, row.querySelector(".kb-row-icon").className, row.querySelector(".kb-explorer-type").textContent.trim()])`);
    assert.deepEqual(picked, [
      ["Audio/Talk.m4a", "kb-row-icon kb-row-icon-file kb-row-icon-audio", "Audio"],
      ["Lecture (2).pdf", "kb-row-icon kb-row-icon-file kb-row-icon-pdf", "PDF"],
      ["Lecture.pdf", "kb-row-icon kb-row-icon-file kb-row-icon-pdf", "PDF"],
      ["Notes.md", "kb-row-icon kb-row-icon-file", "Incidents"],
    ]);
    await page(`document.getElementById("kb-pick-cancel").click(); 0`);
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
