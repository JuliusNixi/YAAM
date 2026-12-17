const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { importDroppedChatFiles } = require("../src/main/chat-import-files");

test("importDroppedChatFiles keeps files and folder paths without copying contents, skips missing paths", async t => {
  const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-import-files-")));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, "notes.txt");
  const nested = path.join(folder, "nested");
  await fs.writeFile(file, "ciao");
  await fs.mkdir(nested);
  const files = await importDroppedChatFiles([
    file,
    nested,
    path.join(folder, "missing.txt"),
    file,
    "",
    12,
  ]);
  assert.deepEqual(files, [{ path: file, name: "notes.txt" }, { path: nested, name: "nested", kind: "folder" }]);
});

test("folder import only reads metadata and preserves folder names that resemble previewable files", async () => {
  const selected = path.resolve("Report finale.mov");
  const calls = [];
  const files = await importDroppedChatFiles([selected, selected], { fileSystem: {
    stat: async source => { calls.push(source); return { isFile: () => false, isDirectory: () => true }; },
    realpath: async source => source,
  } });
  assert.deepEqual(files, [{ path: selected, name: "Report finale.mov", kind: "folder" }]);
  assert.deepEqual(calls, [selected]);
});

test('selected file and folder aliases retain both the user path and canonical authorization snapshot', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'YAAM-import-aliases-'));
  t.after(() => fs.rm(folder, {recursive:true, force:true}));
  const source = path.join(folder, 'original.txt'), child = path.join(folder, 'originals');
  await fs.writeFile(source, 'Original'); await fs.mkdir(child);
  const alias = path.join(folder, 'alias.txt'), directoryAlias = path.join(folder, 'alias-folder');
  await fs.symlink(source, alias); await fs.symlink(child, directoryAlias);
  assert.deepEqual(await importDroppedChatFiles([alias, directoryAlias]), [
    {path:alias, name:'alias.txt', realPath:await fs.realpath(source)},
    {path:directoryAlias, name:'alias-folder', realPath:await fs.realpath(child), kind:'folder'},
  ]);
});

test("paperclip supports mixed selection on macOS and separate native selectors elsewhere", async t => {
  const { chooseChatFiles } = require("../src/main/chat-import-files");
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-picker-"));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, "notes.txt");
  await fs.writeFile(file, "notes");
  for (const platform of ["darwin", "linux", "win32"]) {
    for (const choice of [0, 1, 2]) {
      const calls = [], owner = {};
      const selected = platform === "darwin" ? [file, folder] : choice === 0 ? [file] : [folder];
      const result = await chooseChatFiles({ platform, window: owner, dialog: {
        showMessageBox: async win => { assert.equal(win, owner); return { response: choice }; },
        showOpenDialog: async (win, options) => { assert.equal(win, owner); calls.push(options); return { filePaths: selected }; },
      } });
      if (platform !== "darwin" && choice === 2) {
        assert.deepEqual(result, []); assert.equal(calls.length, 0); continue;
      }
      assert.deepEqual(calls[0].properties, platform === "darwin"
        ? ["openFile", "openDirectory", "multiSelections"] : [choice ? "openDirectory" : "openFile", "multiSelections"]);
      assert.deepEqual(result.map(item => item.path), selected);
      assert.equal(result.find(item => item.path === folder)?.kind, selected.includes(folder) ? "folder" : undefined);
    }
  }
  assert.deepEqual(await chooseChatFiles({ platform: "darwin", dialog: {
    showOpenDialog: async () => ({ canceled: true, filePaths: [folder] }),
  } }), []);
});
