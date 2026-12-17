const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { pathToFileURL } = require("node:url");
const vm = require("node:vm");
const { createOutputLinks, validateOutputLink } = require("../src/main/output-links");

test("output links open valid web and mail URLs through the injected native handler", async () => {
  const opened = [];
  const open = createOutputLinks({ openExternal: async (url) => opened.push(url) });
  for (const source of ["https://example.com/report?q=mare&lang=it#result", "http://localhost:3000/preview",
    "HTTPS://EXAMPLE.COM/caffè", "mailto:reader@example.com?subject=Ciao%20mare&body=Hello"]) {
    assert.deepEqual(await open(source), { ok: true });
    assert.equal(opened.at(-1), new URL(source).href);
  }
  assert.equal(opened.length, 4);
});

test("invalid schemes, malformed links and control characters never reach the operating system", async () => {
  let opened = 0;
  const open = createOutputLinks({ openExternal: async () => { opened += 1; } });
  for (const source of [null, {}, 42, "", "relative/file.pdf", "#footnote", "file:///tmp/report.pdf",
    "sandbox:/mnt/data/report.pdf", "javascript:alert(1)", "data:text/html,test", "tel:1234",
    "https:example.com", "https:///example.com", "https://", "https://[invalid", "https://example.com:99999",
    "https://user:secret@example.com/", "https://example.com\\other", " https://example.com",
    "https://example.com/a b", "https://example.com/\n", "https://example.com/\u0000", "https://example.com/\u007f",
    "https://example.com/\u0085", "https://example.com/%0a", "https://example.com/%00", "https://example.com/%7F",
    "https://example.com/%invalid", "mailto:", "mailto://reader@example.com", "mailto:reader@example.com?attach=/tmp/private",
    "mailto:reader@example.com?subject=Hi%0D%0ABcc:other@example.com", "https://example.com/" + "x".repeat(16384)]) {
    assert.deepEqual(await open(source), { ok: false, errorKey: "Could not open the link." }, String(source).slice(0, 100));
  }
  assert.equal(opened, 0);
});

test("native opening failures become a localized error without another navigation attempt", async () => {
  let opened = 0;
  const open = createOutputLinks({ openExternal: async () => { opened += 1; throw Error("No browser configured"); } });
  assert.deepEqual(await open("https://example.com/"), { ok: false, errorKey: "Could not open the link." });
  assert.equal(opened, 1);
  assert.equal(validateOutputLink("mailto:reader@example.com?cc=other@example.com"), "mailto:reader@example.com?cc=other@example.com");
});

test("explicit file and folder links resolve against the current project, including files outside it", async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "YAAM-output-links-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const root = path.join(scratch, "project");
  const home = path.join(scratch, "home");
  fs.mkdirSync(root);
  fs.mkdirSync(home);
  fs.mkdirSync(path.join(root, "folder"));
  for (const filename of [path.join(root, "report.txt"), path.join(root, "mare è bello.svg"),
    path.join(root, "page.html"), path.join(root, "Example.java"), path.join(scratch, "outside.pdf"), path.join(home, "notes.md")]) {
    fs.writeFileSync(filename, "content");
  }
  const opened = [];
  let project = root;
  const open = createOutputLinks({ getProjectRoot: () => project, getHomeDirectory: () => home,
    openExternal: () => assert.fail("files never use URL handlers"),
    openPath: async (filename) => { opened.push(filename); return ""; },
    showItemInFolder: () => assert.fail("these document types can open normally") });
  for (const [source, filename] of [
    ["report.txt", path.join(root, "report.txt")], ["./report.txt", path.join(root, "report.txt")],
    ["report.txt:12", path.join(root, "report.txt")], ["./report.txt:12:3", path.join(root, "report.txt")],
    ["./report.txt#L12", path.join(root, "report.txt")], ["./report.txt#L12-L14", path.join(root, "report.txt")],
    ["./mare%20%C3%A8%20bello.svg", path.join(root, "mare è bello.svg")],
    [pathToFileURL(path.join(root, "mare è bello.svg")).href, path.join(root, "mare è bello.svg")],
    [pathToFileURL(path.join(root, "report.txt")).href + "#L12", path.join(root, "report.txt")],
    [pathToFileURL(path.join(root, "report.txt")).href + ":12:3", path.join(root, "report.txt")],
    ["page.html", path.join(root, "page.html")], ["Example.java", path.join(root, "Example.java")],
    ["folder", path.join(root, "folder")], ["../outside.pdf", path.join(scratch, "outside.pdf")],
    [path.join(scratch, "outside.pdf"), path.join(scratch, "outside.pdf")],
    [`sandbox:${path.join(scratch, "outside.pdf")}`, path.join(scratch, "outside.pdf")],
    ["~/notes.md", path.join(home, "notes.md")],
  ]) {
    assert.deepEqual(await open(source), { ok: true }, source);
    assert.equal(opened.at(-1), fs.realpathSync(filename), source);
  }
  project = home;
  assert.deepEqual(await open("notes.md"), { ok: true }, "relative paths follow the current project");
  assert.equal(opened.at(-1), fs.realpathSync(path.join(home, "notes.md")));
  project = "";
  assert.deepEqual(await open("notes.md"), { ok: false, errorKey: "Could not open the link." });
  assert.deepEqual(await open(path.join(scratch, "outside.pdf")), { ok: true }, "an explicit absolute path needs no project");
});

test("literal filenames take precedence over encoded and source-line fallbacks", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "YAAM-output-link-names-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const names = ["encoded%20name.txt", "encoded name.txt", "report.txt", "report.txt#L12"];
  if (process.platform !== "win32") names.push("report.txt:12");
  for (const name of names) fs.writeFileSync(path.join(root, name), "content");
  const opened = [];
  const open = createOutputLinks({ getProjectRoot: () => root,
    openPath: async filename => { opened.push(filename); }, showItemInFolder: filename => opened.push(filename) });
  for (const name of names) {
    assert.deepEqual(await open(`./${name}`), { ok: true });
    assert.equal(opened.at(-1), fs.realpathSync(path.join(root, name)));
  }
});

test("runnable and unknown files are revealed without executing them, including disguised symlinks", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "YAAM-output-link-reveal-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const names = ["script.sh", "script.js", "script.py", "script.bat", "script.cmd", "script.ps1", "program.exe",
    "program.desktop", "program.lnk", "program.url", "archive.zip", "unknown"];
  for (const name of names) fs.writeFileSync(path.join(root, name), "content");
  fs.mkdirSync(path.join(root, "Program.app"));
  names.push("Program.app");
  const revealed = [];
  const open = createOutputLinks({ getProjectRoot: () => root,
    openPath: () => assert.fail("runnable files must not launch"), showItemInFolder: filename => revealed.push(filename) });
  for (const name of names) {
    assert.deepEqual(await open(name), { ok: true }, name);
    assert.equal(revealed.at(-1), fs.realpathSync(path.join(root, name)));
  }
  if (process.platform !== "win32") {
    fs.symlinkSync(path.join(root, "script.sh"), path.join(root, "report.txt"));
    assert.deepEqual(await open("report.txt"), { ok: true });
    assert.equal(revealed.at(-1), fs.realpathSync(path.join(root, "script.sh")));
  }
});

test("Windows paths, file URLs, home paths and source citations resolve on Windows", async () => {
  const opened = [];
  const existing = new Set(["C:\\Project\\report.pdf", "C:\\Project\\folder\\note.txt", "C:\\Project\\file with spaces.svg",
    "C:\\Users\\Reader\\notes.md", "D:\\Elsewhere\\report.docx"]);
  const open = createOutputLinks({ platform: "win32", getProjectRoot: () => "C:\\Project", getHomeDirectory: () => "C:\\Users\\Reader",
    fileSystem: {
      async realpath(filename) {
        if (!existing.has(filename)) throw Object.assign(Error("Not found"), { code: "ENOENT" });
        return filename;
      },
      async stat() { return { isFile: () => true, isDirectory: () => false }; },
    },
    openPath: async filename => { opened.push(filename); return ""; }, showItemInFolder: () => assert.fail("document files can open") });
  for (const [source, expected] of [
    ["report.pdf", "C:\\Project\\report.pdf"], [".\\report.pdf", "C:\\Project\\report.pdf"],
    ["C:\\Project\\report.pdf", "C:\\Project\\report.pdf"], ["C:/Project/report.pdf", "C:\\Project\\report.pdf"],
    ["C:\\Project\\report.pdf:12:3", "C:\\Project\\report.pdf"], ["report.pdf:12", "C:\\Project\\report.pdf"],
    ["file:///C:/Project/report.pdf#L12", "C:\\Project\\report.pdf"],
    ["file:///C:/Project/report.pdf:12:3", "C:\\Project\\report.pdf"],
    ["file:///C:/Project/file%20with%20spaces.svg", "C:\\Project\\file with spaces.svg"],
    ["file://localhost/C:/Project/report.pdf", "C:\\Project\\report.pdf"],
    ["sandbox:/C:/Project/report.pdf:12", "C:\\Project\\report.pdf"],
    ["folder\\note.txt", "C:\\Project\\folder\\note.txt"], ["~/notes.md", "C:\\Users\\Reader\\notes.md"],
    ["D:\\Elsewhere\\report.docx", "D:\\Elsewhere\\report.docx"],
  ]) {
    assert.deepEqual(await open(source), { ok: true }, source);
    assert.equal(opened.at(-1), expected, source);
  }
});

test("local opening rejects unsupported URLs, remote Windows paths and alternate data streams", async () => {
  for (const platform of ["darwin", "linux", "win32"]) {
    let touched = 0;
    const open = createOutputLinks({ platform, getProjectRoot: () => platform === "win32" ? "C:\\Project" : "/project",
      fileSystem: { async realpath() { touched += 1; throw Error("Should not touch files"); } },
      openExternal: () => assert.fail("no external opening"), openPath: () => assert.fail("no native opening"),
      showItemInFolder: () => assert.fail("no reveal") });
    const sources = ["javascript:alert(1)", "data:text/html,test", "tel:1234", "ftp://example.com/report.pdf",
      "file://server/share/report.pdf", "file://user:password@localhost/report.pdf", "file:///tmp/a.pdf?command=run",
      "file:///tmp/a.pdf#unknown-fragment", "file:///tmp/a%00.pdf", "file:///tmp/a%0A.pdf", "file:///tmp/a%2Fb.pdf",
      "sandbox://server/report.pdf", "//server/share/report.pdf", "\\\\server\\share\\report.pdf", "#footnote", "./bad\u0085name.txt"];
    if (platform === "win32") sources.push("C:\\report.pdf:stream", "C:\\report.pdf::$DATA", "\\\\?\\C:\\report.pdf", "\\\\.\\program", "C:report.pdf");
    else sources.push("C:\\report.pdf", "C:/report.pdf");
    for (const source of sources) assert.deepEqual(await open(source), { ok: false, errorKey: "Could not open the link." }, `${platform}: ${source}`);
    assert.equal(touched, 0, `${platform}: invalid paths are rejected before filesystem access`);
  }
});

test("missing files, special files and native file-manager errors report a localized opening error", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "YAAM-output-link-errors-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "report.pdf"), "pdf");
  fs.writeFileSync(path.join(root, "unknown"), "file");
  let touched = 0;
  const open = createOutputLinks({ getProjectRoot: () => root,
    openPath: async () => { touched += 1; return "No application is associated with this file"; },
    showItemInFolder: () => { touched += 1; throw Error("File manager unavailable"); } });
  for (const source of ["missing.pdf", "report.pdf", "unknown"]) {
    assert.deepEqual(await open(source), { ok: false, errorKey: "Could not open the link." });
  }
  assert.equal(touched, 2, "missing files never reach the OS");
  const special = createOutputLinks({ getProjectRoot: () => root, fileSystem: {
    realpath: async filename => filename, stat: async () => ({ isFile: () => false, isDirectory: () => false }),
  }, openPath: () => assert.fail("no opening special files"), showItemInFolder: () => assert.fail("no special file reveal") });
  assert.deepEqual(await special("pipe"), { ok: false, errorKey: "Could not open the link." });
});

function rendererFixture(openOutputLink, { chatFacade } = {}) {
  const listeners = [];
  const errors = [];
  const context = vm.createContext({
    document: { addEventListener: (type, listener, capture) => listeners.push({ type, listener, capture }), getElementById: () => null },
    t: (key) => ({ Open: "Apri", "Could not open the link.": "Impossibile aprire il collegamento." }[key] || key),
    YAAM: { openOutputLink, showError: async (...args) => errors.push(args) },
    YAAMChat: chatFacade || { showError: (key) => errors.push([key]) },
  });
  context.window = context;
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../src/renderer/js/markdown.js"), "utf8"), context);
  return {
    errors,
    async click({ scope = "chat", markdown = true, user = false, footnote = false, href = "https://example.com/", local = "", button = 0, threadId = "chat-thread", metaKey = false, ctrlKey = false, type = "click", key = "", repeat = false } = {}) {
      let prevented = false;
      // Model ancestor IDs/classes so comma-separated closest selectors behave
      // like the DOM, independently of the renderer's selector spelling/order.
      const ancestors = [
        { id: "", classes: new Set(user ? ["chat-bubble"] : markdown ? ["markdown-body"] : []) },
        { id: scope === "chat" ? threadId : scope === "workflow" ? "execution-output" : "other-output",
          classes: new Set(scope === "chat" ? ["chat-thread"] : []) },
      ];
      const link = {
        closest(selector) {
          const selectors = selector.split(",").map(value => value.trim());
          return ancestors.find(node => selectors.some(value => value.startsWith("#") ? node.id === value.slice(1)
            : value.startsWith(".") ? node.classes.has(value.slice(1)) : false)) || null;
        },
        hasAttribute: (name) => name === "data-markdown-footnote" && footnote,
        getAttribute: (name) => name === "href" ? href : name === "data-output-link" ? local : null,
      };
      const event = { button, metaKey, ctrlKey, type, key, repeat, target: { closest: (selector) => ["a", "a, [data-output-link]"].includes(selector) || (selector === "a[data-markdown-footnote]" && footnote) ? link : null },
        preventDefault: () => { prevented = true; } };
      for (const { listener } of listeners.filter((item) => item.type === type && item.capture === true)) await listener(event);
      return prevented;
    },
  };
}

test("only clicked Chat and workflow output anchors use IPC; rendering and footnotes do not", async () => {
  const opened = [];
  const fixture = rendererFixture(async (href) => { opened.push(href); return { ok: true }; });
  assert.equal(opened.length, 0, "loading the renderer never opens links");
  assert.equal(await fixture.click(), true);
  assert.equal(await fixture.click({ scope: "workflow", href: "mailto:reader@example.com" }), true);
  for (const options of [{ scope: "other" }, { markdown: false }, { footnote: true, href: "#YAAM-footnote-1-note-1" }, { button: 1 }]) {
    assert.equal(await fixture.click(options), false);
  }
  assert.deepEqual(opened, ["https://example.com/", "mailto:reader@example.com"]);
  assert.deepEqual(fixture.errors, []);
});

test("opening errors use the Chat error box or translated workflow dialog", async () => {
  for (const implementation of [async () => ({ ok: false }), async () => { throw Error("IPC unavailable"); }]) {
    const fixture = rendererFixture(implementation);
    assert.equal(await fixture.click(), true);
    assert.equal(await fixture.click({ scope: "workflow" }), true);
    assert.deepEqual(fixture.errors, [["Could not open the link."], ["Apri", "Impossibile aprire il collegamento."]]);
  }
});

test("Cmd and Ctrl clicks follow web and file references in either chat role and workflow output", async () => {
  const opened = [];
  const fixture = rendererFixture(async source => { opened.push(source); return { ok: true }; });
  for (const modifiers of [{ metaKey: true }, { ctrlKey: true }]) {
    for (const surface of [{}, { user: true, markdown: false }, { scope: "workflow" }]) {
      assert.equal(await fixture.click({ ...surface, ...modifiers }), true);
      assert.equal(await fixture.click({ ...surface, ...modifiers, local: "output/report caffè.html" }), true);
    }
  }
  assert.equal(opened.length, 12);
  assert.equal(opened.filter(source => source === "output/report caffè.html").length, 6);
  assert.deepEqual(fixture.errors, []);
});

test("file references wait for a modified click or Enter and never open on selection or key repeat", async () => {
  const opened = [];
  const fixture = rendererFixture(async source => { opened.push(source); return { ok: true }; });
  const file = { local: "file:///tmp/report.pdf" };
  assert.equal(await fixture.click(file), true);
  for (const input of [{ button: 2, ctrlKey: true }, { type: "keydown", key: "a" }, { type: "keydown", key: "Enter", repeat: true }]) {
    assert.equal(await fixture.click({ ...file, ...input }), false);
  }
  assert.deepEqual(opened, []);
  assert.equal(await fixture.click({ ...file, type: "keydown", key: "Enter" }), true);
  assert.deepEqual(opened, [file.local]);
});

test("an asynchronous opening failure stays in its originating pane after focus changes", async () => {
  let finishOpening;
  const pending = new Promise(resolve => { finishOpening = resolve; });
  const errors = { first: [], second: [] };
  const controllers = Object.fromEntries(Object.keys(errors).map(id => [id, { showError: key => errors[id].push(key) }]));
  let active = controllers.first;
  let resolutions = 0;
  const fixture = rendererFixture(() => pending, {
    chatFacade: {
      forElement(element) {
        resolutions += 1;
        assert.equal(element.closest(".chat-thread").id, "pane-first-thread");
        return controllers.first;
      },
      showError: key => active.showError(key),
    },
  });
  const clicked = fixture.click({ threadId: "pane-first-thread" });
  assert.equal(resolutions, 1, "resolve the origin before awaiting native opening");
  active = controllers.second;
  finishOpening({ ok: false });
  assert.equal(await clicked, true);
  assert.deepEqual(errors, { first: ["Could not open the link."], second: [] });
  assert.deepEqual(fixture.errors, [], "the pane error does not fall back to a global dialog");
});
