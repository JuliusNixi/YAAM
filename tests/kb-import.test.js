// Import of user files into the Knowledge Base: only Markdown, PDF and M4A
// audio are copied into the kb folder, from their source, under a free name.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { importKbFiles, chooseKbImportFiles, kbFileNameProblem, kbFileNameWithExtension } = require("../src/main/kb-import");
const { listKbTree } = require("../src/main/kb-tree");
const { KB_FILE_EXTENSIONS, kbFileType, isKbFileName, kbFileTypeLabel } = require("../src/shared/kb-file-types");

async function scratch(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-kb-import-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const sources = path.join(root, "sources");
  await fs.mkdir(sources);
  return { root, sources, kbDir: path.join(root, "project", "kb") };
}

async function source(dir, name, content) {
  const file = path.join(dir, name);
  await fs.writeFile(file, content);
  return file;
}

test("the shared file types know exactly Markdown, PDF and M4A audio", () => {
  assert.deepEqual([...KB_FILE_EXTENSIONS], ["md", "pdf", "m4a"]);
  assert.deepEqual(["notes.md", "Notes.MD", "slides.pdf", "voice.M4A", "x/y/z.pdf", "C:\\dir\\a.m4a"].map(kbFileType),
    ["markdown", "markdown", "pdf", "audio", "pdf", "audio"]);
  assert.deepEqual(["notes.txt", "song.mp3", "photo.png", "archive.pdf.zip", ".pdf", "", "pdf"].map(kbFileType), ["", "", "", "", "", "", ""]);
  assert.equal(isKbFileName("a.pdf"), true); assert.equal(isKbFileName("a.docx"), false);
  assert.deepEqual(["markdown", "pdf", "audio", ""].map(kbFileTypeLabel), ["Markdown", "PDF", "Audio", "Markdown"]);
});

test("names are validated like the rest of the knowledge base", () => {
  assert.equal(kbFileNameProblem("lezione.pdf"), "");
  assert.equal(kbFileNameProblem("report.v2.pdf"), "", "dots inside imported names are fine");
  assert.equal(kbFileNameProblem("notes.txt"), "type");
  assert.equal(kbFileNameProblem("notes"), "type");
  for (const name of [".hidden.pdf", "MCP.md", "mcp.pdf", "con.pdf", "a<b.m4a", "  .pdf", "trailing .pdf"]) assert.equal(kbFileNameProblem(name), "name", name);
  assert.equal(kbFileNameWithExtension("notes", "pdf"), "notes.pdf");
  assert.equal(kbFileNameWithExtension("Notes.PDF", "pdf"), "Notes.pdf");
  assert.equal(kbFileNameWithExtension("  notes  ", "m4a"), "notes.m4a");
  assert.equal(kbFileNameWithExtension("", "pdf"), "");
  assert.equal(kbFileNameWithExtension("report.v2", "pdf"), "report.v2.pdf", "dots inside the stem stay");
  assert.equal(kbFileNameWithExtension("notes.md", "pdf"), "", "another KB extension is refused, never appended to");
  assert.equal(kbFileNameWithExtension("talk.pdf", "m4a"), "");
});

test("supported files are copied into the kb folder with their content, others are refused with a reason", async (t) => {
  const { sources, kbDir } = await scratch(t);
  const md = await source(sources, "Notes.md", "# Notes\n");
  const pdf = await source(sources, "Lecture.PDF", "%PDF-1.4 fake\n");
  const audio = await source(sources, "Voice.m4a", Buffer.from([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70]));
  const text = await source(sources, "data.txt", "no");
  const hidden = await source(sources, ".secret.pdf", "x");
  const folder = path.join(sources, "folder.pdf");
  await fs.mkdir(folder);
  const missing = path.join(sources, "missing.pdf");
  const result = await importKbFiles(kbDir, [md, pdf, audio, text, hidden, folder, missing, md, 42, "", null]);
  assert.deepEqual(result.imported.map(item => [item.name, item.path, item.type]),
    [["Notes.md", "Notes.md", "markdown"], ["Lecture.PDF", "Lecture.PDF", "pdf"], ["Voice.m4a", "Voice.m4a", "audio"]]);
  assert.deepEqual(result.imported.map(item => item.source), [md, pdf, audio]);
  assert.deepEqual(result.rejected.map(item => [item.name, item.reason]),
    [["data.txt", "type"], [".secret.pdf", "name"], ["folder.pdf", "unreadable"], ["missing.pdf", "unreadable"]]);
  assert.equal(await fs.readFile(path.join(kbDir, "Notes.md"), "utf8"), "# Notes\n");
  assert.equal(await fs.readFile(path.join(kbDir, "Lecture.PDF"), "utf8"), "%PDF-1.4 fake\n");
  assert.deepEqual([...await fs.readFile(path.join(kbDir, "Voice.m4a"))], [0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70]);
  assert.equal(await fs.readFile(md, "utf8"), "# Notes\n", "the source stays where it was");
  assert.deepEqual((await fs.readdir(kbDir)).sort(), ["Lecture.PDF", "Notes.md", "Voice.m4a"]);
  // The listing shows the imported files with their type, Markdown without its extension.
  const tree = await listKbTree(kbDir);
  const files = tree.filter(item => item.kind === "file");
  assert.deepEqual(files.map(item => [item.name, item.label, item.fileType, item.docType]),
    [["Lecture.PDF", "Lecture.PDF", "pdf", ""], ["Notes.md", "Notes", "markdown", ""], ["Voice.m4a", "Voice.m4a", "audio", ""]]);
});

test("a name already in the knowledge base gets a numeric suffix, never overwritten", async (t) => {
  const { sources, kbDir } = await scratch(t);
  await fs.mkdir(kbDir, { recursive: true });
  await fs.writeFile(path.join(kbDir, "Lecture.pdf"), "original");
  await fs.writeFile(path.join(kbDir, "Lecture (2).pdf"), "second");
  const pdf = await source(sources, "Lecture.pdf", "new copy");
  const first = await importKbFiles(kbDir, [pdf]);
  assert.deepEqual(first.imported.map(item => item.name), ["Lecture (3).pdf"]);
  const again = await importKbFiles(kbDir, [pdf]);
  assert.deepEqual(again.imported.map(item => item.name), ["Lecture (4).pdf"]);
  assert.equal(await fs.readFile(path.join(kbDir, "Lecture.pdf"), "utf8"), "original");
  assert.equal(await fs.readFile(path.join(kbDir, "Lecture (3).pdf"), "utf8"), "new copy");
  const other = await source(sources, "Notes.md", "# a\n");
  const md = await importKbFiles(kbDir, [other]);
  assert.deepEqual(md.imported.map(item => item.name), ["Notes.md"]);
  assert.deepEqual((await importKbFiles(kbDir, [other])).imported.map(item => item.name), ["Notes (2).md"]);
});

test("a source that is unreadable is reported, the rest is still imported", async (t) => {
  const { sources, kbDir } = await scratch(t);
  const good = await source(sources, "a.pdf", "a");
  const bad = await source(sources, "b.pdf", "b");
  await fs.unlink(bad);
  const result = await importKbFiles(kbDir, [bad, good]);
  assert.deepEqual(result.imported.map(item => item.name), ["a.pdf"]);
  assert.deepEqual(result.rejected.map(item => [item.name, item.reason]), [["b.pdf", "unreadable"]]);
});

test("the native picker asks for files of the three types only and a cancel imports nothing", async () => {
  const calls = [];
  const translate = key => `T:${key}`;
  const dialog = { showOpenDialog: async (window, options) => { calls.push({ window, options }); return { canceled: false, filePaths: ["/a/x.pdf", "", 7, "/b/y.md"] }; } };
  const chosen = await chooseKbImportFiles({ dialog, window: "win", translate });
  assert.deepEqual(chosen, ["/a/x.pdf", "/b/y.md"]);
  assert.equal(calls[0].window, "win");
  assert.deepEqual(calls[0].options, { title: "T:Import files", properties: ["openFile", "multiSelections"], filters: [{ name: "T:Supported files", extensions: ["md", "pdf", "m4a"] }] });
  const cancelled = { showOpenDialog: async () => ({ canceled: true, filePaths: ["/a/x.pdf"] }) };
  assert.deepEqual(await chooseKbImportFiles({ dialog: cancelled, window: null }), []);
  const empty = { showOpenDialog: async () => ({ canceled: false }) };
  assert.deepEqual(await chooseKbImportFiles({ dialog: empty, window: null }), []);
});
