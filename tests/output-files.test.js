const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { pathToFileURL } = require("node:url");
const { openHtmlInBrowser } = require("../src/main/open-html-in-browser");
const { archives, contents, tarMember } = require("./fixtures/archive-samples.cjs");
const { createOutputFiles, OPEN_EXTENSIONS, PREVIEW_EXTENSIONS, MAX_DOCUMENT_BYTES, localSource } = require("../src/main/output-files");

async function fixture(t) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-output-file-"));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const project = path.join(folder, "project");
  const elsewhere = path.join(folder, "outside");
  await fs.mkdir(path.join(project, "output"), { recursive: true });
  await fs.mkdir(elsewhere);
  const file = path.join(project, "output", "report é.xlsx");
  const bytes = Buffer.from("PK\u0003\u0004\u0000Generated Excel fixture ☕");
  await fs.writeFile(file, bytes);
  const opened = [];
  const browserFiles = [];
  const dialogs = [];
  const deps = {
    getProjectRoot: () => project,
    openPath: async (filename) => { opened.push(filename); return ""; },
    openHtmlInBrowser: async filename => { browserFiles.push(filename); },
    dialog: { showSaveDialog: async (owner, options) => { dialogs.push({ owner, options }); return { canceled: true }; } },
    defaultDirectory: () => elsewhere,
    translate: (key) => ({ "Save file": "Salva file", Save: "Salva" }[key] || key),
  };
  return { folder, project, elsewhere, file, bytes, opened, browserFiles, dialogs, deps };
}

test("Open accepts project absolute paths, relative paths and local file URLs without changing bytes", async (t) => {
  const f = await fixture(t);
  const files = createOutputFiles(f.deps);
  for (const source of [f.file, path.relative(f.project, f.file), pathToFileURL(f.file).href]) {
    assert.deepEqual(await files.openFile(source), { ok: true });
  }
  assert.deepEqual(f.opened, Array(3).fill(await fs.realpath(f.file)));
  assert.deepEqual(await fs.readFile(f.file), f.bytes);
  assert.equal(f.dialogs.length, 0);
});

test("Open allows the documented file types and rejects scripts and macro formats", async (t) => {
  const f = await fixture(t);
  const files = createOutputFiles(f.deps);
  for (const extension of OPEN_EXTENSIONS) {
    const filename = path.join(f.project, `file.${extension.toUpperCase()}`);
    await fs.writeFile(filename, archives[extension] || "fixture");
    assert.deepEqual(await files.openFile(filename), { ok: true }, extension);
  }
  const count = f.opened.length;
  for (const extension of ["xlsm", "docm", "pptm", "exe", "app", "lnk", "webloc", "url", "js", "py", "sh", "command", "bat", "hta", "svg"]) {
    const filename = path.join(f.project, `file.${extension}`);
    await fs.writeFile(filename, "fixture");
    assert.deepEqual(await files.openFile(filename), { ok: false, errorKey: "Could not open the file." }, extension);
  }
  assert.equal(f.opened.length, count);
});

test("Open sends authorized HTML and HTM originals to the browser on each click", async t => {
  const f = await fixture(t);
  const context = {conversationId:"chat-test", attachment:true};
  let allowed = true;
  const files = createOutputFiles({...f.deps, authorize:async ({source}) =>
    allowed ? {ok:true, path:await fs.realpath(source)} : {ok:false}});
  for (const name of ["simulatore_orbitale.html", "caffè #1 50%.HTM"]) {
    const file = path.join(f.elsewhere, name);
    await fs.writeFile(file, "<!doctype html><title>Simulatore</title>");
    for (const source of [file, pathToFileURL(file).href]) {
      assert.deepEqual(await files.openFile(source, context), {ok:true});
    }
    assert.deepEqual(f.browserFiles.splice(0), Array(2).fill(await fs.realpath(file)));
    allowed = false;
    assert.equal((await files.openFile(file, context)).ok, false);
    allowed = true;
    assert.deepEqual(f.browserFiles, []);
  }
  assert.deepEqual(f.opened, []);
});

test("local browser launch preserves filenames and selects the configured web browser", async () => {
  const file = "/project/report #1 50%.html";
  const url = "file:///project/report%20%231%2050%25.html";
  const calls = [];
  const run = async (command, args) => {
    calls.push([command, ...args]);
    return {stdout:"browser.desktop\n"};
  };
  await openHtmlInBrowser(file, {platform:"darwin", lookup:async () => ({path:"/Applications/Browser.app"}), run});
  assert.deepEqual(calls.splice(0), [["/usr/bin/open", "-a", "/Applications/Browser.app", url]]);
  await openHtmlInBrowser(file, {platform:"linux", run});
  assert.deepEqual(calls.splice(0), [["xdg-settings", "get", "default-web-browser"], ["gtk-launch", "--", "browser.desktop", url]]);
  const launch = async (...args) => { calls.push(args); };
  const exe = "C:\\Programs\\Browser.exe";
  await openHtmlInBrowser("C:\\project\\report #1 50%.html", {platform:"win32", lookup:async () => ({path:exe}), launch});
  assert.deepEqual(calls.splice(0), [[exe, "file:///C:/project/report%20%231%2050%25.html"]]);
  await openHtmlInBrowser(file, {platform:"linux", run:async () => { throw Object.assign(new Error(), {code:"ENOENT"}); },
    lookup:async () => ({path:"/opt/browser"}), launch});
  assert.deepEqual(calls, [["/opt/browser", url]]);
});

test("ZIP Open extracts independently on repeated clicks and only opens the completed directory", async t => {
  const f = await fixture(t);
  const JSZip = require(require.resolve("jszip", {paths:[require.resolve("mammoth")]}));
  const zip = new JSZip();
  zip.file("Report/caffè.txt", "documento");
  zip.folder("Empty");
  const bytes = await zip.generateAsync({type:"nodebuffer", compression:"DEFLATE"});
  const source = path.join(f.project, "output", "Meeting Notes.ZIP");
  await fs.writeFile(source, bytes);
  const files = createOutputFiles(f.deps);
  const results = await Promise.all([files.openFile(source), files.openFile(source)]);
  assert.ok(results.every(result => result.ok));
  assert.equal(new Set(f.opened).size, 2);
  for (const folder of f.opened) {
    assert.equal(path.dirname(folder), f.elsewhere);
    assert.equal(await fs.readFile(path.join(folder, "Report", "caffè.txt"), "utf8"), "documento");
    assert.deepEqual(await fs.readdir(path.join(folder, "Empty")), []);
  }
  assert.deepEqual(await fs.readFile(source), bytes);
  const saved = path.join(f.elsewhere, "saved.zip");
  const saver = createOutputFiles({...f.deps, dialog:{showSaveDialog:async () => ({filePath:saved})}});
  assert.deepEqual(await saver.saveFile(null, source), {ok:true});
  assert.deepEqual(await fs.readFile(saved), bytes);
  assert.equal(f.opened.length, 2);
  const before = await fs.readdir(f.elsewhere);
  const failing = createOutputFiles({...f.deps, openPath:async () => "File manager unavailable"});
  assert.equal((await failing.openFile(source)).ok, false);
  const damaged = await zip.generateAsync({type:"nodebuffer", compression:"STORE"});
  const offset = damaged.indexOf(Buffer.from("documento"));
  assert.ok(offset >= 0);
  damaged[offset] ^= 1;
  await fs.writeFile(source, damaged);
  assert.equal((await files.openFile(source)).ok, false);
  assert.equal(f.opened.length, 2);
  await fs.writeFile(source, "incomplete ZIP");
  assert.equal((await files.openFile(source)).ok, false);
  assert.deepEqual(await fs.readdir(f.elsewhere), before);
});

test("archive cards preview, save the original and open independent extracted folders", async t => {
  const f = await fixture(t);
  const owner = {};
  const saved = path.join(f.folder, "saved");
  const files = createOutputFiles({...f.deps, dialog:{showSaveDialog: async () => ({filePath:saved})}});
  const cases = [
    ["sample.RAR", archives.rar, "report.txt"],
    ["sample.7Z", archives["7z"], "report.txt"],
    ["sample.TAR", archives.tar, "Report/report.txt"],
    ["report.txt.GZ", archives.gz, "report.txt"],
    ["sample.TAR.GZ", archives.tgz, "Report/report.txt"],
    ["sample.TGZ", archives.tgz, "Report/report.txt"],
  ];
  for (const [name, bytes, member] of cases) {
    const source = path.join(f.project, name);
    await fs.writeFile(source, bytes);
    const before = f.opened.length;
    const card = await files.previewFile(owner, source);
    assert.equal(card.kind, "fallback", name);
    assert.equal(card.name, name);
    assert.deepEqual(await files.saveFile(owner, source), {ok:true});
    assert.deepEqual(await fs.readFile(saved), bytes);
    assert.equal(f.opened.length, before);
    const opened = await Promise.all([files.openFile(source), files.openFile(source)]);
    assert.ok(opened.every(result => result.ok), name);
    const folders = f.opened.slice(before);
    assert.equal(new Set(folders).size, 2);
    for (const folder of folders) {
      assert.equal(path.dirname(folder), f.elsewhere);
      assert.deepEqual(await fs.readFile(path.join(folder, member)), contents, name);
    }
    assert.deepEqual(await fs.readFile(source), bytes);
  }
});

test("invalid archives fail without publishing partial output", async t => {
  const f = await fixture(t);
  const files = createOutputFiles(f.deps);
  const badTar = member => Buffer.concat([tarMember("first.txt"), member, Buffer.alloc(1024)]);
  const badGz = Buffer.from(archives.tgz);
  badGz[badGz.length - 8] ^= 1;
  const badRar = Buffer.from(archives.rar);
  badRar[badRar.indexOf(contents)] ^= 1;
  const flaggedRar = flag => {
    const data = Buffer.from(archives.rar);
    data.writeUInt16LE(flag, 10); // main header flags
    data.writeUInt16LE(require("node:zlib").crc32(data.subarray(9, 20)) & 0xffff, 7);
    return data;
  };
  const rows = [
    ["a.tar", badTar(tarMember("../outside.txt"))],
    ["b.tar", badTar(tarMember("alias", {type:"2", link:"first.txt", size:0}))],
    ["c.tar", badTar(tarMember("alias", {type:"1", link:"first.txt", size:0}))],
    ["d.tar", badTar(tarMember("first.txt"))],
    ["e.tar", badTar(tarMember("large", {size:2 * 1024 ** 3 + 1}))],
    ["a.rar", archives.tar], ["a.7z", archives.rar], ["b.7z", archives["7z"].subarray(0, 40)],
    ["a.gz", Buffer.alloc(0)], ["b.rar", badRar], ["bad.tar.gz", badGz],
    ["volume.part1.rar", flaggedRar(1)], ["encrypted.rar", flaggedRar(0x80)],
    ["volume.7z.001", archives["7z"]],
  ];
  for (const [name, data] of rows) {
    const source = path.join(f.project, name);
    await fs.writeFile(source, data);
    assert.equal((await files.openFile(source)).ok, false, name);
    assert.deepEqual(await fs.readdir(f.elsewhere), []);
  }
  assert.deepEqual(f.opened, []);
});

test("archive Open rechecks conversation access before publishing its completed folder", async t => {
  const f = await fixture(t);
  const source = path.join(f.project, "selected.tar");
  await fs.writeFile(source, archives.tar);
  const files = createOutputFiles({...f.deps, authorize: async () => {
    const extracting = (await fs.readdir(f.elsewhere)).length > 0;
    return extracting ? {ok:false} : {ok:true, path:await fs.realpath(source)};
  }});
  assert.equal((await files.openFile(source, {conversationId:"chat-test"})).ok, false);
  assert.deepEqual(f.opened, []);
  assert.deepEqual(await fs.readdir(f.elsewhere), []);
});

test("invalid, remote, outside-project, missing and directory sources cannot trigger native actions", async (t) => {
  const f = await fixture(t);
  const outside = path.join(f.elsewhere, "secret.xlsx");
  await fs.writeFile(outside, "private");
  const files = createOutputFiles(f.deps);
  const sources = [null, {}, "", "x\u0000.xlsx", "https://example.test/report.xlsx", "javascript:alert(1)",
    "file://server/report.xlsx", pathToFileURL(f.file).href + "?download=1", pathToFileURL(f.file).href + "#part",
    outside, path.relative(f.project, outside), f.project, "output", "missing.xlsx"];
  for (const source of sources) {
    assert.deepEqual(await files.openFile(source), { ok: false, errorKey: "Could not open the file." });
    assert.deepEqual(await files.saveFile("owner", source), { ok: false, errorKey: "Could not save the file." });
  }
  assert.deepEqual(f.opened, []);
  assert.deepEqual(f.dialogs, []);
});

test("symlinks cannot escape the project or disguise an executable as an openable document", async (t) => {
  const f = await fixture(t);
  const outside = path.join(f.elsewhere, "secret.xlsx");
  await fs.writeFile(outside, "private");
  await fs.symlink(outside, path.join(f.project, "outside.xlsx"));
  await fs.symlink(f.elsewhere, path.join(f.project, "escape"));
  await fs.writeFile(path.join(f.project, "payload.bin"), "alert(1)");
  await fs.symlink("payload.bin", path.join(f.project, "alias.xlsx"));
  const files = createOutputFiles(f.deps);
  for (const source of ["outside.xlsx", "escape/secret.xlsx", "alias.xlsx"]) {
    assert.deepEqual(await files.openFile(source), { ok: false, errorKey: "Could not open the file." });
  }
  for (const source of ["outside.xlsx", "escape/secret.xlsx"]) {
    assert.deepEqual(await files.saveFile(null, source), { ok: false, errorKey: "Could not save the file." });
  }
  assert.deepEqual(f.opened, []);
  assert.deepEqual(f.dialogs, []);
});

test("Save uses the native chosen destination and localized parented dialog, preserving original bytes", async (t) => {
  const f = await fixture(t);
  const destination = path.join(f.elsewhere, "saved.xlsx");
  const files = createOutputFiles({ ...f.deps, dialog: { showSaveDialog: async (owner, options) => {
    f.dialogs.push({ owner, options });
    return { canceled: false, filePath: destination };
  } } });
  assert.deepEqual(await files.saveFile("window", f.file), { ok: true });
  assert.deepEqual(await fs.readFile(destination), f.bytes);
  assert.deepEqual(await fs.readFile(f.file), f.bytes);
  assert.equal(f.opened.length, 0);
  assert.equal(f.dialogs[0].owner, "window");
  assert.equal(f.dialogs[0].options.title, "Salva file");
  assert.equal(f.dialogs[0].options.buttonLabel, "Salva");
  assert.equal(f.dialogs[0].options.defaultPath, path.join(f.elsewhere, "report é.xlsx"));
  assert.deepEqual(f.dialogs[0].options.filters, [{ name: "XLSX", extensions: ["xlsx"] }]);
  assert.ok(f.dialogs[0].options.properties.includes("showOverwriteConfirmation"));
});

test("cancelling Save never writes a destination or opens an application", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await createOutputFiles(f.deps).saveFile(null, f.file), { ok: true, canceled: true });
  assert.deepEqual(await fs.readdir(f.elsewhere), []);
  assert.deepEqual(f.opened, []);
});

test("Save copies the original HTML without launching the browser", async (t) => {
  const f = await fixture(t);
  const source = path.join(f.project, "output", "interactive.html");
  const destination = path.join(f.elsewhere, "interactive.html");
  await fs.writeFile(source, "<script>example()</script>");
  const files = createOutputFiles({ ...f.deps, dialog: { showSaveDialog: async () => ({ filePath: destination }) } });
  assert.deepEqual(await files.saveFile(null, source), { ok: true });
  assert.equal(await fs.readFile(destination, "utf8"), "<script>example()</script>");
  assert.deepEqual(f.browserFiles, []);
  assert.deepEqual(f.opened, []);
});

test("project changes while the dialog is open cancel the copy before overwriting the chosen file", async (t) => {
  const f = await fixture(t);
  const destination = path.join(f.elsewhere, "saved.xlsx");
  await fs.writeFile(destination, "keep this");
  let current = f.project;
  const files = createOutputFiles({ ...f.deps, getProjectRoot: () => current, dialog: { showSaveDialog: async () => {
    current = f.elsewhere;
    return { filePath: destination };
  } } });
  assert.deepEqual(await files.saveFile(null, f.file), { ok: false, errorKey: "Could not save the file." });
  assert.equal(await fs.readFile(destination, "utf8"), "keep this");
});

test("source replacement with an escaping symlink during Save cannot read or copy the outside file", async (t) => {
  const f = await fixture(t);
  const destination = path.join(f.elsewhere, "saved.xlsx");
  const outside = path.join(f.elsewhere, "secret.xlsx");
  await fs.writeFile(outside, "private");
  const files = createOutputFiles({ ...f.deps, dialog: { showSaveDialog: async () => {
    await fs.unlink(f.file);
    await fs.symlink(outside, f.file);
    return { filePath: destination };
  } } });
  assert.deepEqual(await files.saveFile(null, f.file), { ok: false, errorKey: "Could not save the file." });
  await assert.rejects(fs.stat(destination), { code: "ENOENT" });
});

test("saving over the source or another hard link preserves the original instead of truncating it", async (t) => {
  const f = await fixture(t);
  const linked = path.join(f.elsewhere, "linked.xlsx");
  await fs.link(f.file, linked);
  for (const destination of [f.file, linked]) {
    const files = createOutputFiles({ ...f.deps, dialog: { showSaveDialog: async () => ({ filePath: destination }) } });
    assert.deepEqual(await files.saveFile(null, f.file), { ok: true });
    assert.deepEqual(await fs.readFile(f.file), f.bytes);
  }
});

test("native open and dialog errors become localized error keys", async (t) => {
  const f = await fixture(t);
  const files = createOutputFiles({ ...f.deps, openPath: async () => "No application available", dialog: { showSaveDialog: async () => { throw new Error("dialog failed"); } } });
  assert.deepEqual(await files.openFile(f.file), { ok: false, errorKey: "Could not open the file." });
  assert.deepEqual(await files.saveFile(null, f.file), { ok: false, errorKey: "Could not save the file." });
  const closed = createOutputFiles({ ...f.deps, getProjectRoot: () => null });
  assert.deepEqual(await closed.openFile(f.file), { ok: false, errorKey: "Could not open the file." });
});

test("Save copies large outputs across chunk boundaries and accepts empty regular files", async (t) => {
  const f = await fixture(t);
  const source = path.join(f.project, "output", "data.bin");
  const destination = path.join(f.elsewhere, "data.bin");
  const files = createOutputFiles({ ...f.deps, dialog: { showSaveDialog: async () => ({ filePath: destination }) } });
  for (const bytes of [Buffer.from(Array.from({ length: 150123 }, (_, i) => i % 251)), Buffer.alloc(0)]) {
    await fs.writeFile(source, bytes);
    assert.deepEqual(await files.saveFile(null, source), { ok: true });
    assert.deepEqual(await fs.readFile(destination), bytes);
  }
  assert.deepEqual(f.opened, []);
});

test("document previews return content on every platform without native preview or application launch", async (t) => {
  const f = await fixture(t);
  const seen = [];
  const owner = { isDestroyed: () => false };
  const files = createOutputFiles({ ...f.deps, parseDocument: async ({ extension, bytes }) => {
    seen.push({ extension, bytes: bytes.toString() });
    return { kind: "text", text: "Preview content" };
  } });
  assert.ok(PREVIEW_EXTENSIONS.includes("pdf"));
  assert.ok(PREVIEW_EXTENSIONS.includes("js"));
  assert.ok(PREVIEW_EXTENSIONS.includes("svg"));
  assert.ok(PREVIEW_EXTENSIONS.includes("mp4"));
  assert.ok(PREVIEW_EXTENSIONS.includes("pptx"));
  assert.ok(PREVIEW_EXTENSIONS.includes("rtf"));
  assert.ok(PREVIEW_EXTENSIONS.includes("odt"));
  assert.ok(PREVIEW_EXTENSIONS.includes("ppt"));
  assert.ok(!PREVIEW_EXTENSIONS.includes("ods"));
  for (const extension of ["pdf", "doc", "docx", "xls", "xlsx", "rtf", "odt", "ppt", "pptx"]) {
    const target = path.join(f.project, `report é.${extension.toUpperCase()}`);
    const sourceBytes = extension === "pdf" ? "%PDF-1.7\nfixture" : "fixture bytes";
    await fs.writeFile(target, sourceBytes);
    for (const source of [target, path.relative(f.project, target), pathToFileURL(target).href, `sandbox:${target}`]) {
      const result = await files.previewFile(owner, source);
      assert.equal(result.ok, true, source);
      assert.equal(result.name, path.basename(target));
      assert.equal(result.extension, extension);
      assert.equal(result.kind, extension === "pdf" ? "pdf" : "text");
      if (extension === "pdf") assert.equal(Buffer.from(result.bytes).toString(), sourceBytes);
      else assert.equal(result.text, "Preview content");
    }
    assert.equal(await fs.readFile(target, "utf8"), sourceBytes);
  }
  assert.equal(seen.length, 32);
  assert.deepEqual(f.opened, []);
  assert.deepEqual(f.dialogs, []);
});

test("chat file cards preview text, svg and media without launching an application", async (t) => {
  const f = await fixture(t);
  const owner = { isDestroyed: () => false };
  const files = createOutputFiles({ ...f.deps, parseDocument: async () => assert.fail("text preview must not parse as Office") });
  const notes = path.join(f.project, "notes.py");
  await fs.writeFile(notes, "print('hello')\n");
  const python = await files.previewFile(owner, notes);
  assert.equal(python.ok, true);
  assert.equal(python.kind, "text");
  assert.equal(python.language, "python");
  assert.match(python.text, /print\('hello'\)/);
  const svg = path.join(f.project, "icon.svg");
  await fs.writeFile(svg, '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>');
  const picture = await files.previewFile(owner, svg);
  assert.equal(picture.ok, true);
  assert.equal(picture.kind, "svg");
  const song = path.join(f.project, "clip.mp3");
  await fs.writeFile(song, Buffer.from("ID3fake"));
  const audio = await files.previewFile(owner, song);
  assert.equal(audio.ok, true);
  assert.equal(audio.kind, "media");
  assert.equal(audio.mime, "audio/mpeg");
  assert.deepEqual(f.opened, []);
});

test("document previews reject invalid paths, symlink escapes and invalid PDF bytes, and show a file card for unsupported types", async (t) => {
  const f = await fixture(t);
  const outside = path.join(f.elsewhere, "private.pdf");
  await fs.writeFile(outside, "%PDF-1.7");
  await fs.symlink(outside, path.join(f.project, "outside.pdf"));
  await fs.writeFile(path.join(f.project, "payload.bin"), "alert(1)");
  await fs.symlink("payload.bin", path.join(f.project, "disguised.pdf"));
  const seen = [];
  const files = createOutputFiles({ ...f.deps, parseDocument: async (...args) => { seen.push(args); return {}; } });
  const sources = [null, {}, "", "x\u0000.pdf", "https://example.test/report.pdf", "file://server/report.pdf", pathToFileURL(f.file).href + "?x=1",
    outside, path.relative(f.project, outside), f.project, "output", "missing.pdf", "outside.pdf"];
  for (const extension of ["pdf"]) {
    const filename = path.join(f.project, `file.${extension}`);
    await fs.writeFile(filename, "fixture");
    sources.push(filename);
  }
  for (const source of sources) assert.deepEqual(await files.previewFile({}, source), { ok: false, errorKey: source === "missing.pdf" ? "File not found. It may have been deleted, renamed or moved." : "Could not preview the file." });
  const disguised = await files.previewFile({}, "disguised.pdf");
  assert.equal(disguised.kind, "fallback");
  assert.equal(disguised.extension, "bin");
  assert.equal(disguised.name, "payload.bin");
  assert.equal(disguised.path, await fs.realpath(path.join(f.project, "payload.bin")));
  for (const extension of ["app", "xlsm", "docm", "ods", "zip"]) {
    const filename = path.join(f.project, `file.${extension}`);
    await fs.writeFile(filename, extension === "zip" ? Buffer.alloc(0) : "fixture");
    const card = await files.previewFile({}, filename);
    assert.equal(card.ok, true, extension);
    assert.equal(card.kind, "fallback", extension);
    assert.equal(card.extension, extension);
    assert.equal(card.name, `file.${extension}`);
    assert.equal(card.path, await fs.realpath(filename));
  }
  assert.deepEqual(seen, []);
});

test("empty documents fail and oversized documents show a bounded fallback before parsing", async (t) => {
  const f = await fixture(t);
  let parses = 0;
  const files = createOutputFiles({ ...f.deps, parseDocument: async () => { parses++; return {}; } });
  const handle = await fs.open(f.file, "w");
  await handle.close();
  assert.equal((await files.previewFile({}, f.file)).ok, false);
  const large = await fs.open(f.file, "w");
  await large.truncate(MAX_DOCUMENT_BYTES + 1);
  await large.close();
  const result = await files.previewFile({}, f.file);
  assert.equal(result.ok, true);
  assert.equal(result.kind, 'limited');
  assert.equal(parses, 0);
});

test("closing a preview aborts its parser, invalidates pending results and permits reopening", async (t) => {
  const f = await fixture(t);
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  let count = 0;
  const files = createOutputFiles({ ...f.deps, parseDocument: (_input, { signal }) => {
    if (++count > 1) return { kind: "text", text: "Again" };
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("Cancelled")), { once: true });
      started();
    });
  } });
  const owner = {};
  const pending = files.previewFile(owner, f.file);
  await ready;
  files.closePreviews();
  assert.deepEqual(await pending, { ok: false, canceled: true });
  assert.equal((await files.previewFile(owner, f.file)).text, "Again");
});

test("concurrent requests display only the latest source and never call a native preview", async (t) => {
  const f = await fixture(t);
  const owner = { previewFile() { throw new Error("Do not call Quick Look"); } };
  const files = createOutputFiles({ ...f.deps, parseDocument: async () => ({ kind: "text", text: "Preview" }) });
  const first = files.previewFile(owner, f.file);
  const second = files.previewFile(owner, f.file);
  assert.deepEqual(await first, { ok: false, canceled: true });
  assert.equal((await second).ok, true);
});

test("project changes, replaced files and destroyed windows invalidate a parsed document", async (t) => {
  const f = await fixture(t);
  for (const change of ["project", "file", "window"]) {
    let project = f.project, destroyed = false;
    const owner = { isDestroyed: () => destroyed };
    const files = createOutputFiles({ ...f.deps, getProjectRoot: () => project, parseDocument: async () => {
      if (change === "project") project = f.elsewhere;
      if (change === "window") destroyed = true;
      if (change === "file") await fs.writeFile(f.file, "Changed during preview");
      return { kind: "text", text: "Obsolete" };
    } });
    assert.equal((await files.previewFile(owner, f.file)).ok, false, change);
  }
  const errors = createOutputFiles({ ...f.deps, parseDocument: async () => { throw new Error("corrupt private path"); } });
  assert.deepEqual(await errors.previewFile({}, f.file), { ok: false, errorKey: "Could not preview the file." });
  assert.equal((await errors.previewFile(null, f.file)).ok, false);
});

test("document path contracts normalize Windows and POSIX references without OS-specific viewers", () => {
  for (const value of ['C:\\project\\output\\report.pdf', 'C:/project/output/report.pdf', '/C:/project/output/report.pdf', 'sandbox:/C:/project/output/report.pdf', 'file:///C:/project/output/report.pdf', 'output/report.pdf']) {
    assert.equal(localSource(value, 'C:\\project', 'win32'), 'C:\\project\\output\\report.pdf', value);
  }
  for (const value of ['file://server/share/report.pdf', '\\\\server\\share\\report.pdf', 'C:\\project\\report.pdf:secret']) assert.throws(() => localSource(value, 'C:\\project', 'win32'));
  for (const platform of ['darwin', 'linux']) for (const value of ['/project/output/report.pdf', 'sandbox:/project/output/report.pdf', 'file:///project/output/report.pdf', 'output/report.pdf']) {
    assert.equal(localSource(value, '/project', platform), '/project/output/report.pdf');
  }
});
