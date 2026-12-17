const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const codebase = require("../src/main/codebase");

async function project(t, files = {}) {
  const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-codebase-")));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const root = path.join(folder, codebase.CODEBASE_FOLDER);
  await fs.mkdir(root);
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, ...rel.split("/"));
    await fs.mkdir(path.dirname(file), { recursive: true });
    if (content === null) await fs.mkdir(file, { recursive: true });
    else await fs.writeFile(file, content);
  }
  return { folder, root, at: (rel) => path.join(root, ...rel.split("/")) };
}

const names = (result) => result.entries.map((entry) => `${entry.kind}:${entry.path}`);
const exists = (file) => fs.lstat(file).then(() => true, () => false);

test("one level is listed at a time with folders first, natural order and IDE-style hidden entries", async (t) => {
  const { root } = await project(t, {
    "zeta.js": "", "Alpha.py": "", "file10.c": "", "file2.c": "", ".gitignore": "", ".DS_Store": "",
    "src/main.rs": "", "src/deep/lib.go": "", ".git/config": "", "Build": null,
  });
  const top = await codebase.listDir(root, "");
  assert.equal(top.ok, true);
  assert.deepEqual(names(top), [
    "folder:Build", "folder:src", "file:.gitignore", "file:Alpha.py", "file:file2.c", "file:file10.c", "file:zeta.js",
  ]);
  assert.deepEqual(names(await codebase.listDir(root, "src")), ["folder:src/deep", "file:src/main.rs"]);
  assert.deepEqual(names(await codebase.listDir(root, "src/deep")), ["file:src/deep/lib.go"]);
  assert.equal((await codebase.listDir(root, "missing")).ok, false);
});

test("paths can never leave the codebase folder", async (t) => {
  const { folder, root } = await project(t, { "inside.txt": "in" });
  await fs.writeFile(path.join(folder, "secret.txt"), "out");
  for (const rel of ["..", "../secret.txt", "a/../../secret.txt", "./inside.txt", "src/./x", "a\0b", path.join(folder, "secret.txt")]) {
    assert.equal((await codebase.listDir(root, rel)).ok, false, `list ${rel}`);
    assert.equal((await codebase.readFile(root, rel)).ok, false, `read ${rel}`);
    assert.equal((await codebase.writeFile(root, rel, "x")).ok, false, `write ${rel}`);
    assert.equal((await codebase.deleteEntry(root, rel, { permanent: true })).ok, false, `delete ${rel}`);
    assert.equal((await codebase.renameEntry(root, rel, "renamed.txt")).ok, false, `rename ${rel}`);
    assert.equal((await codebase.moveEntry(root, "inside.txt", rel)).ok, false, `move into ${rel}`);
    assert.equal((await codebase.copyEntry(root, "inside.txt", rel)).ok, false, `copy into ${rel}`);
    assert.equal((await codebase.createFile(root, rel, "new.txt")).ok, false, `create in ${rel}`);
  }
  assert.equal((await codebase.createFile(root, "", "../escape.txt")).ok, false);
  assert.equal(await fs.readFile(path.join(folder, "secret.txt"), "utf8"), "out");
  assert.equal(await exists(path.join(folder, "escape.txt")), false);
  // The root itself can be listed but never renamed, moved or deleted.
  assert.equal((await codebase.deleteEntry(root, "", { permanent: true })).ok, false);
  assert.equal((await codebase.renameEntry(root, "", "other")).ok, false);
  assert.equal(await exists(root), true);
});

test("symbolic links that point outside the codebase are neither shown nor followed", async (t) => {
  const { folder, root, at } = await project(t, { "real/file.txt": "inside" });
  const outside = path.join(folder, "outside");
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, "secret.txt"), "secret");
  try {
    await fs.symlink(outside, at("escape"), "dir");
    await fs.symlink(path.join(outside, "secret.txt"), at("leak.txt"), "file");
    await fs.symlink(at("real"), at("alias"), "dir");
  } catch (error) {
    if (error.code === "EPERM") return t.skip("symbolic links are not permitted on this system");
    throw error;
  }
  assert.deepEqual(names(await codebase.listDir(root, "")), ["folder:alias", "folder:real"]);
  assert.equal((await codebase.listDir(root, "escape")).ok, false);
  assert.equal((await codebase.readFile(root, "leak.txt")).ok, false);
  assert.equal((await codebase.readFile(root, "escape/secret.txt")).ok, false);
  assert.equal((await codebase.writeFile(root, "leak.txt", "overwritten")).ok, false);
  assert.equal((await codebase.createFile(root, "escape", "planted.txt")).ok, false);
  assert.equal((await codebase.moveEntry(root, "real/file.txt", "escape")).ok, false);
  assert.equal(await fs.readFile(path.join(outside, "secret.txt"), "utf8"), "secret");
  assert.deepEqual(await fs.readdir(outside), ["secret.txt"]);
  // A link that stays inside works, and deleting a link never deletes its target.
  assert.equal((await codebase.readFile(root, "alias/file.txt")).content, "inside");
  assert.equal((await codebase.deleteEntry(root, "escape", { permanent: true })).ok, true);
  assert.equal(await exists(path.join(outside, "secret.txt")), true);
});

test("files and folders are created with portable names, also through nested paths", async (t) => {
  const { root, at } = await project(t, { "src/a.js": "" });
  assert.deepEqual(await codebase.createFile(root, "src", "  b.ts  "), { ok: true, kind: "file", name: "b.ts", path: "src/b.ts" });
  assert.deepEqual(await codebase.createFile(root, "", ".env"), { ok: true, kind: "file", name: ".env", path: ".env" });
  assert.deepEqual(await codebase.createFolder(root, "", "docs"), { ok: true, kind: "folder", name: "docs", path: "docs" });
  assert.deepEqual(await codebase.createFile(root, "", "lib/util/text.py"), { ok: true, kind: "file", name: "text.py", path: "lib/util/text.py" });
  assert.equal(await fs.readFile(at("lib/util/text.py"), "utf8"), "");
  assert.equal((await fs.stat(at("docs"))).isDirectory(), true);
  assert.deepEqual(await codebase.createFile(root, "src", "a.js"), { ok: false, errorKey: "A file with this name already exists." });
  assert.deepEqual(await codebase.createFile(root, "", "src"), { ok: false, errorKey: "A folder with this name already exists." });
  assert.deepEqual(await codebase.createFolder(root, "", "docs"), { ok: false, errorKey: "A folder with this name already exists." });
  for (const bad of ["", "  ", ".", "..", "a:b", "what?.js", "trailing.", "aux", "con.txt", ".git", "x".repeat(256), "a//b", "a/../b", null]) {
    assert.deepEqual(await codebase.createFile(root, "", bad), { ok: false, errorKey: "The name is not a valid file name." }, String(bad));
    assert.deepEqual(await codebase.createFolder(root, "", bad), { ok: false, errorKey: "The name is not a valid folder name." }, String(bad));
  }
  assert.equal((await codebase.createFile(root, "src/a.js", "child.txt")).ok, false);
});

test("renaming keeps contents, refuses collisions and supports case-only changes", async (t) => {
  const { root, at } = await project(t, { "src/old.c": "int main;", "src/taken.c": "", "pkg/mod.go": "package pkg" });
  assert.deepEqual(await codebase.renameEntry(root, "src/old.c", "new.c"), { ok: true, kind: "file", name: "new.c", path: "src/new.c" });
  assert.equal(await fs.readFile(at("src/new.c"), "utf8"), "int main;");
  assert.equal(await exists(at("src/old.c")), false);
  assert.deepEqual(await codebase.renameEntry(root, "src/new.c", "taken.c"), { ok: false, errorKey: "A file with this name already exists." });
  assert.deepEqual(await codebase.renameEntry(root, "src/new.c", "NEW.c"), { ok: true, kind: "file", name: "NEW.c", path: "src/NEW.c" });
  assert.deepEqual((await fs.readdir(at("src"))).sort(), ["NEW.c", "taken.c"]);
  assert.deepEqual(await codebase.renameEntry(root, "pkg", "package"), { ok: true, kind: "folder", name: "package", path: "package" });
  assert.equal(await fs.readFile(at("package/mod.go"), "utf8"), "package pkg");
  assert.deepEqual(await codebase.renameEntry(root, "package", "src"), { ok: false, errorKey: "A folder with this name already exists." });
  assert.deepEqual(await codebase.renameEntry(root, "package", "a/b"), { ok: false, errorKey: "The name is not a valid folder name." });
  assert.deepEqual(await codebase.renameEntry(root, "src/taken.c", "bad|name"), { ok: false, errorKey: "The name is not a valid file name." });
  assert.deepEqual(await codebase.renameEntry(root, "src/missing.c", "x.c"), { ok: false, errorKey: "Could not rename the file." });
  assert.deepEqual(await codebase.renameEntry(root, "src/taken.c", "taken.c"), { ok: true, kind: "file", name: "taken.c", path: "src/taken.c" });
});

test("moving relocates files and folders but never into themselves or over existing entries", async (t) => {
  const { root, at } = await project(t, { "a/one.js": "1", "a/inner/two.js": "2", "b/one.js": "other", "top.md": "# top" });
  assert.deepEqual(await codebase.moveEntry(root, "top.md", "a/inner"), { ok: true, kind: "file", name: "top.md", path: "a/inner/top.md" });
  assert.equal(await fs.readFile(at("a/inner/top.md"), "utf8"), "# top");
  assert.deepEqual(await codebase.moveEntry(root, "a/inner/top.md", ""), { ok: true, kind: "file", name: "top.md", path: "top.md" });
  assert.deepEqual(await codebase.moveEntry(root, "a/one.js", "b"), { ok: false, errorKey: "A file with this name already exists." });
  assert.deepEqual(await codebase.moveEntry(root, "a", "a"), { ok: false, errorKey: "Cannot move a folder into itself." });
  assert.deepEqual(await codebase.moveEntry(root, "a", "a/inner"), { ok: false, errorKey: "Cannot move a folder into itself." });
  assert.deepEqual(await codebase.moveEntry(root, "a", ""), { ok: true, kind: "folder", name: "a", path: "a" });
  assert.deepEqual(await codebase.moveEntry(root, "a/inner", "b"), { ok: true, kind: "folder", name: "inner", path: "b/inner" });
  assert.equal(await fs.readFile(at("b/inner/two.js"), "utf8"), "2");
  assert.deepEqual(await codebase.moveEntry(root, "top.md", "a/one.js"), { ok: false, errorKey: "Could not move the file." });
  assert.deepEqual(await codebase.moveEntry(root, "nope", "b"), { ok: false, errorKey: "Could not move the file." });
  // A prefix-named sibling is not "inside" the moved folder.
  await fs.mkdir(at("a-copy"));
  assert.equal((await codebase.moveEntry(root, "a", "a-copy")).ok, true);
});

test("copying duplicates recursively and picks a free name only when needed", async (t) => {
  const { root, at } = await project(t, { "lib/util.py": "pass", "lib/data/x.json": "{}", "other": null, ".env": "A=1" });
  assert.deepEqual(await codebase.copyEntry(root, "lib/util.py", "other"), { ok: true, kind: "file", name: "util.py", path: "other/util.py" });
  assert.deepEqual(await codebase.copyEntry(root, "lib/util.py", "lib"), { ok: true, kind: "file", name: "util copy.py", path: "lib/util copy.py" });
  assert.deepEqual(await codebase.copyEntry(root, "lib/util.py", "lib"), { ok: true, kind: "file", name: "util copy 2.py", path: "lib/util copy 2.py" });
  assert.deepEqual(await codebase.copyEntry(root, ".env", ""), { ok: true, kind: "file", name: ".env copy", path: ".env copy" });
  assert.deepEqual(await codebase.copyEntry(root, "lib", ""), { ok: true, kind: "folder", name: "lib copy", path: "lib copy" });
  assert.equal(await fs.readFile(at("lib copy/data/x.json"), "utf8"), "{}");
  assert.equal(await fs.readFile(at("lib/util.py"), "utf8"), "pass");
  assert.deepEqual(await codebase.copyEntry(root, "lib", "lib/data"), { ok: false, errorKey: "Cannot copy a folder into itself." });
  assert.deepEqual(await codebase.copyEntry(root, "lib", "lib"), { ok: false, errorKey: "Cannot copy a folder into itself." });
  assert.deepEqual(await codebase.copyEntry(root, "ghost.txt", ""), { ok: false, errorKey: "Could not copy the file." });
});

test("operating-system drops are copied into the codebase without touching the originals", async (t) => {
  const { folder, root, at } = await project(t, { "main.c": "old" });
  const external = path.join(folder, "external");
  await fs.mkdir(path.join(external, "pkg"), { recursive: true });
  await fs.writeFile(path.join(external, "main.c"), "new");
  await fs.writeFile(path.join(external, "pkg", "mod.rs"), "fn main() {}");
  const result = await codebase.importEntries(root, [path.join(external, "main.c"), path.join(external, "pkg"), path.join(external, "missing"), "relative.txt", 7], "");
  assert.deepEqual(result, { ok: true, skipped: 3, imported: [
    { kind: "file", name: "main copy.c", path: "main copy.c" }, { kind: "folder", name: "pkg", path: "pkg" }] });
  assert.equal(await fs.readFile(at("main.c"), "utf8"), "old");
  assert.equal(await fs.readFile(at("pkg/mod.rs"), "utf8"), "fn main() {}");
  assert.equal(await fs.readFile(path.join(external, "main.c"), "utf8"), "new");
  assert.deepEqual(await codebase.importEntries(root, [], ""), { ok: false, errorKey: "Could not import the files." });
  assert.deepEqual(await codebase.importEntries(root, [path.join(external, "main.c")], "../external"), { ok: false, errorKey: "Could not import the files." });
  // A parent of the codebase cannot be imported into it.
  assert.deepEqual(await codebase.importEntries(root, [folder], ""), { ok: false, errorKey: "Could not import the files." });
});

test("deleting prefers the trash, reports trash failures and can delete permanently", async (t) => {
  const { root, at } = await project(t, { "a.txt": "a", "dir/b.txt": "b", "keep.txt": "k" });
  const trashed = [];
  assert.deepEqual(await codebase.deleteEntry(root, "a.txt", { trash: async (file) => { trashed.push(file); await fs.rm(file); } }), { ok: true, trashed: true });
  assert.deepEqual(trashed, [at("a.txt")]);
  const refuse = async () => { throw new Error("No trash on this system"); };
  assert.deepEqual(await codebase.deleteEntry(root, "dir", { trash: refuse }), { ok: false, errorKey: "Could not delete the folder.", trashFailed: true });
  assert.equal(await exists(at("dir/b.txt")), true);
  assert.deepEqual(await codebase.deleteEntry(root, "dir", { trash: refuse, permanent: true }), { ok: true, trashed: false });
  assert.equal(await exists(at("dir")), false);
  assert.deepEqual(await codebase.deleteEntry(root, "gone.txt", { permanent: true }), { ok: false, errorKey: "Could not delete the file." });
  assert.equal(await exists(at("keep.txt")), true);
});

test("text is read and written back in its original encoding", async (t) => {
  const { root, at } = await project(t);
  const samples = {
    "utf8.txt": [Buffer.from("città → 日本\n", "utf8"), "utf8", "città → 日本\n"],
    "bom.cs": [Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("class È {}\r\n", "utf8")]), "utf8bom", "class È {}\r\n"],
    "le.txt": [Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("perché", "utf16le")]), "utf16le", "perché"],
    "be.txt": [Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from("perché", "utf16le").swap16()]), "utf16be", "perché"],
    "legacy.c": [Buffer.from([0x2f, 0x2f, 0x20, 0xe8, 0x0a]), "latin1", "// è\n"],
    "empty.md": [Buffer.alloc(0), "utf8", ""],
  };
  for (const [name, [bytes, encoding, content]] of Object.entries(samples)) {
    await fs.writeFile(at(name), bytes);
    const read = await codebase.readFile(root, name);
    assert.equal(read.ok, true, name);
    assert.deepEqual([read.path, read.encoding, read.content, read.size], [name, encoding, content, bytes.length], name);
    const written = await codebase.writeFile(root, name, content, { encoding, expectedVersion: read.version });
    assert.deepEqual([written.ok, written.encoding, written.version], [true, encoding, read.version], name);
    assert.deepEqual(await fs.readFile(at(name)), bytes, `${name} round-trips byte for byte`);
  }
  // Latin-1 cannot hold every character: the file is then saved as UTF-8.
  const widened = await codebase.writeFile(root, "legacy.c", "// è → ok\n", { encoding: "latin1" });
  assert.equal(widened.encoding, "utf8");
  assert.equal(await fs.readFile(at("legacy.c"), "utf8"), "// è → ok\n");
});

test("binary, oversized, missing and non-file targets are refused without damage", async (t) => {
  const { root, at } = await project(t, { "dir/x.txt": "x" });
  await fs.writeFile(at("image.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
  assert.deepEqual(await codebase.readFile(root, "image.png"), { ok: false, errorKey: "Binary files cannot be opened in the editor." });
  const huge = await fs.open(at("huge.log"), "w");
  await huge.truncate(codebase.MAX_FILE_BYTES + 1);
  await huge.close();
  assert.deepEqual(await codebase.readFile(root, "huge.log"), { ok: false, errorKey: "The file is too large to open in the editor." });
  assert.deepEqual(await codebase.readFile(root, "dir"), { ok: false, errorKey: "Could not open the file." });
  assert.deepEqual(await codebase.readFile(root, "nope.txt"), { ok: false, errorKey: "Could not open the file.", missing: true });
  assert.deepEqual(await codebase.writeFile(root, "dir", "text"), { ok: false, errorKey: "Could not write the file." });
  assert.deepEqual(await codebase.writeFile(root, "dir/x.txt", 42), { ok: false, errorKey: "Could not write the file." });
  assert.deepEqual(await codebase.writeFile(root, "dir/x.txt", "y", { encoding: "klingon" }), { ok: false, errorKey: "Could not write the file." });
  assert.deepEqual(await codebase.writeFile(root, "", "text"), { ok: false, errorKey: "Could not write the file." });
  assert.equal(await fs.readFile(at("dir/x.txt"), "utf8"), "x");
});

test("saving detects files changed on disk and preserves permissions", async (t) => {
  const { root, at } = await project(t, { "run.sh": "#!/bin/sh\necho one\n" });
  if (process.platform !== "win32") await fs.chmod(at("run.sh"), 0o755);
  const read = await codebase.readFile(root, "run.sh");
  const saved = await codebase.writeFile(root, "run.sh", "#!/bin/sh\necho two\n", { encoding: read.encoding, expectedVersion: read.version });
  assert.equal(saved.ok, true);
  assert.notEqual(saved.version, read.version);
  if (process.platform !== "win32") assert.equal((await fs.stat(at("run.sh"))).mode & 0o777, 0o755);
  // An agent rewrites the file behind the editor's back.
  await fs.writeFile(at("run.sh"), "#!/bin/sh\necho agent\n");
  const conflict = await codebase.writeFile(root, "run.sh", "#!/bin/sh\necho three\n", { encoding: "utf8", expectedVersion: saved.version });
  assert.deepEqual(conflict, { ok: false, errorKey: "The file has changed on disk.", conflict: true });
  assert.equal(await fs.readFile(at("run.sh"), "utf8"), "#!/bin/sh\necho agent\n");
  const forced = await codebase.writeFile(root, "run.sh", "#!/bin/sh\necho three\n", { encoding: "utf8", expectedVersion: saved.version, overwrite: true });
  assert.equal(forced.ok, true);
  assert.equal(await fs.readFile(at("run.sh"), "utf8"), "#!/bin/sh\necho three\n");
  // A file deleted meanwhile is simply written again.
  await fs.rm(at("run.sh"));
  assert.equal((await codebase.writeFile(root, "run.sh", "back\n", { expectedVersion: forced.version })).ok, true);
  assert.equal(await fs.readFile(at("run.sh"), "utf8"), "back\n");
});

test("stat reports kind, size and absence; absolute paths resolve only for existing entries", async (t) => {
  const { root, at } = await project(t, { "src/app.ts": "let x = 1;" });
  const file = await codebase.statEntry(root, "src/app.ts");
  assert.deepEqual([file.ok, file.kind, file.path, file.size], [true, "file", "src/app.ts", 10]);
  assert.equal(typeof file.mtimeMs, "number");
  assert.equal((await codebase.statEntry(root, "src")).kind, "folder");
  assert.deepEqual(await codebase.statEntry(root, "src/none.ts"), { ok: false, errorKey: "Could not open the file.", missing: true });
  assert.equal(await codebase.absolutePath(root, "src/app.ts"), at("src/app.ts"));
  assert.equal(await codebase.absolutePath(root, ""), root);
  assert.equal(await codebase.absolutePath(root, "src/none.ts"), null);
  assert.equal(await codebase.absolutePath(root, "../x"), null);
});

test("very large folders are truncated instead of flooding the explorer", async (t) => {
  const { root, at } = await project(t, { "many": null });
  const total = codebase.MAX_DIR_ENTRIES + 25;
  await Promise.all(Array.from({ length: total }, (_, index) => fs.writeFile(at(`many/f${index}.txt`), "")));
  const listed = await codebase.listDir(root, "many");
  assert.deepEqual([listed.ok, listed.entries.length, listed.truncated, listed.total], [true, codebase.MAX_DIR_ENTRIES, true, total]);
  assert.equal(listed.entries[0].name, "f0.txt");
});
