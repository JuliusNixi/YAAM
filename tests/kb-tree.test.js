const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { BUILTIN_MCPS, SYSTEM_MCPS, isSkillsRel } = require("../src/shared/kb");
const { kbFolderNameError } = require("../src/shared/project");
const { listKbTree, ensureKbRoot, codebaseKnowledgeFolder, SKILLS_FOLDER } = require("../src/main/kb-tree");

async function tempKb() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-kb-tree-"));
  return { root, kbDir: path.join(root, "kb") };
}

test("opening a project creates kb/SKILLS and lists it under MCP", async (t) => {
  const { root, kbDir } = await tempKb();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const resources = await listKbTree(kbDir);
  const skillsDir = path.join(kbDir, SKILLS_FOLDER);
  const stat = await fs.stat(skillsDir);
  assert.equal(stat.isDirectory(), true);
  assert.equal(resources[0].name, "MCP");
  assert.deepEqual(resources[1], { kind: "folder", name: "SKILLS", path: "SKILLS", children: [] });
  assert.equal(resources[0].children.some((item) => item.name === "SKILLS"), false);
  assert.equal(resources[0].children.length, BUILTIN_MCPS.length + SYSTEM_MCPS.length);
});

test("codebase files are selectable from the knowledge base and skip hidden trees", async (t) => {
  const { root } = await tempKb();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const codebase = path.join(root, "codebase");
  await fs.mkdir(path.join(codebase, "src"), { recursive: true });
  await fs.mkdir(path.join(codebase, "node_modules", "pkg"), { recursive: true });
  await fs.writeFile(path.join(codebase, "src", "app.py"), "print(1)\n");
  await fs.writeFile(path.join(codebase, "node_modules", "pkg", "index.js"), "module.exports = {}\n");
  await fs.symlink(path.join(codebase, "src", "app.py"), path.join(codebase, "alias.py"));
  const folder = await codebaseKnowledgeFolder(root);
  assert.equal(folder.path, "codebase");
  assert.equal(folder.source, "codebase");
  assert.deepEqual(folder.children.map((item) => item.name), ["src"]);
  assert.equal(folder.children[0].children[0].path, "codebase/src/app.py");
  assert.equal(folder.children[0].children[0].fileType, "py");
  await fs.rm(codebase, { recursive: true, force: true });
  await fs.symlink(root, path.join(root, "codebase"));
  assert.equal(await codebaseKnowledgeFolder(root), null);
});

test("existing SKILLS files stay on the SKILLS sibling and are not duplicated elsewhere", async (t) => {
  const { root, kbDir } = await tempKb();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(kbDir, "SKILLS"), { recursive: true });
  await fs.mkdir(path.join(kbDir, "Notes"), { recursive: true });
  await fs.writeFile(path.join(kbDir, "SKILLS", "alpha.md"), "---\ntype: Incidents\n---\n");
  await fs.writeFile(path.join(kbDir, "Notes", "beta.md"), "# beta\n");
  const resources = await listKbTree(kbDir);
  assert.equal(resources[0].name, "MCP");
  assert.equal(resources[1].name, "SKILLS");
  assert.equal(resources[1].children[0].path, "SKILLS/alpha.md");
  assert.deepEqual(resources.slice(2).map((item) => item.name), ["Notes"]);
});

test("ensureKbRoot is idempotent when SKILLS already exists", async (t) => {
  const { root, kbDir } = await tempKb();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await ensureKbRoot(kbDir);
  await ensureKbRoot(kbDir);
  const stat = await fs.stat(path.join(kbDir, "SKILLS"));
  assert.equal(stat.isDirectory(), true);
});

test("SKILLS is a reserved root folder name and a protected relative path", () => {
  assert.equal(kbFolderNameError("SKILLS"), "SKILLS cannot be used as a folder name.");
  assert.equal(kbFolderNameError("skills"), "SKILLS cannot be used as a folder name.");
  assert.equal(kbFolderNameError("Notes"), "");
  assert.equal(isSkillsRel("SKILLS"), true);
  assert.equal(isSkillsRel("SKILLS/note.md"), false);
  assert.equal(isSkillsRel("Notes"), false);
});

test("the tree lists imported PDF and M4A audio files next to Markdown, and nothing else", async (t) => {
  const { root, kbDir } = await tempKb();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(kbDir, "Docs"), { recursive: true });
  await fs.writeFile(path.join(kbDir, "Notes.md"), "---\ntype: Incidents\n---\n");
  await fs.writeFile(path.join(kbDir, "Lecture.PDF"), "%PDF");
  await fs.writeFile(path.join(kbDir, "Voice.m4a"), "m4a");
  await fs.writeFile(path.join(kbDir, "ignore.txt"), "no");
  await fs.writeFile(path.join(kbDir, "song.mp3"), "no");
  await fs.writeFile(path.join(kbDir, ".hidden.pdf"), "no");
  await fs.writeFile(path.join(kbDir, "Docs", "inner.pdf"), "%PDF");
  const resources = await listKbTree(kbDir);
  const files = resources.slice(2).flatMap((item) => (item.kind === "folder" ? item.children : [item]));
  assert.deepEqual(files.map((item) => [item.path, item.label, item.fileType, item.docType]), [
    ["Docs/inner.pdf", "inner.pdf", "pdf", ""],
    ["Lecture.PDF", "Lecture.PDF", "pdf", ""],
    ["Notes.md", "Notes", "markdown", "Incidents"],
    ["Voice.m4a", "Voice.m4a", "audio", ""],
  ]);
  assert.ok(files.every((item) => item.kind === "file"));
});
