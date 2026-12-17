const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { createOutputPreviews, guardOutputPreviewNavigation, localSource, MAX_HTML_BYTES } = require("../src/main/output-preview");

async function fixture(t) {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-output-preview-"));
  t.after(() => fs.rm(scratch, { recursive: true, force: true }));
  const project = path.join(scratch, "project"), output = path.join(project, "output");
  await fs.mkdir(output, { recursive: true });
  const d3Path = path.join(scratch, "trusted-d3.js");
  await fs.writeFile(d3Path, "window.d3 = {version: 'fixture'};");
  const target = path.join(output, "grafico è 1.html");
  const html = '<h1>Grafico 🐬</h1><script>drawChart()</script>';
  await fs.writeFile(target, html);
  return { scratch, project, output, target, html, load: createOutputPreviews({ getProjectRoot: () => project, d3Path }), d3Path };
}

test("HTML previews read exact UTF-8 from project files and keep trusted chart library separate", async t => {
  const f = await fixture(t);
  for (const source of [f.target, `sandbox:${f.target}`, pathToFileURL(f.target).href, "output/grafico è 1.html"]) {
    const result = await f.load(source);
    assert.equal(result.ok, true); assert.equal(result.html, f.html);
    assert.equal(result.name, "grafico è 1.html"); assert.match(result.d3, /fixture/);
  }
  assert.equal(await fs.readFile(f.target, "utf8"), f.html);
});

test("HTML local paths normalize Windows drive URLs and sandbox markers without network or alternate streams", () => {
  const root = "C:\\Users\\Ada\\project", expected = "C:\\Users\\Ada\\project\\output\\grafico è.html";
  for (const source of ["output/grafico è.html", "C:/Users/Ada/project/output/grafico è.html", expected,
    "/C:/Users/Ada/project/output/grafico è.html", "sandbox:/C:/Users/Ada/project/output/grafico è.html",
    "file:///C:/Users/Ada/project/output/grafico%20%C3%A8.html"]) {
    assert.equal(localSource(source, root, "win32"), expected, source);
  }
  for (const source of ["C:output.html", "https://example.test/a.html", "sandbox://server/share/a.html",
    "\\\\server\\share\\a.html", "file://server/share/a.html", "file:///C:/a.html?query", "C:/file:stream.html",
    "/C:/file:stream.html", "\\\\?\\C:\\file.html", "file:///C:/x%00.html"]) {
    assert.throws(() => localSource(source, root, "win32"), undefined, source);
  }
  assert.equal(localSource("sandbox:/project/output/a.html", "/project", "darwin"), "/project/output/a.html");
  assert.throws(() => localSource("C:/Users/Ada/a.html", "/project", "darwin"));
});

test("HTML preview paths cannot escape the project by traversal, symlink or URL", async t => {
  const f = await fixture(t), secret = path.join(f.scratch, "secret.html");
  await fs.writeFile(secret, "secret");
  await fs.symlink(secret, path.join(f.output, "link.html"));
  await fs.symlink(f.scratch, path.join(f.output, "escape"));
  for (const source of [secret, "../secret.html", "output/link.html", "output/escape/secret.html", "https://example.com/chart.html", "file://remote-host/chart.html", `${pathToFileURL(f.target)}?extra=1`, `${f.target}\u0000`, pathToFileURL(f.target).href.replace(".html", "%0a.html")]) {
    const result = await f.load(source);
    if (result.kind === 'reference') {
      assert.equal(result.html, '', source);
      assert.equal(result.noticeKey, 'Preview is only available for project files or this chat’s authorized attachments.');
    } else { assert.equal(result.ok, false, source); assert.equal(result.html, undefined); }
  }
});

test("missing, empty and invalid UTF-8 files remain unavailable; oversized HTML is paged source", async t => {
  const f = await fixture(t);
  const cases = [["empty.html", ""], ["binary.html", Buffer.from([255, 254, 128])]];
  for (const [name, bytes] of cases) await fs.writeFile(path.join(f.output, name), bytes);
  await fs.mkdir(path.join(f.output, "folder.html"));
  for (const name of [...cases.map(([name]) => name), "absent.html", "folder.html"]) assert.equal((await f.load(`output/${name}`)).ok, false, name);
  assert.equal((await createOutputPreviews({ getProjectRoot: () => null })(f.target)).ok, false);
  await fs.writeFile(path.join(f.output, 'large.html'), Buffer.alloc(MAX_HTML_BYTES + 1, 32));
  const large = await f.load('output/large.html');
  assert.equal(large.kind, 'text-page');
  assert.equal(large.textPage.text.length, 65536);
  assert.equal(large.textPage.hasMore, true);
});

test('normal self-contained HTML over 64 KiB remains executable HTML', async t => {
  const f = await fixture(t);
  const html = '<script>window.ready=true;</script><!--' + 'x'.repeat(100000) + '--><p>Ready</p>';
  await fs.writeFile(f.target, html);
  const result = await f.load(f.target);
  assert.equal(result.kind, 'html'); assert.equal(result.html, html);
});

test("preview failure does not get cached when the model creates the file later", async t => {
  const f = await fixture(t), target = path.join(f.output, "later.html");
  assert.equal((await f.load(target)).ok, false);
  await fs.writeFile(target, "<p>Ready</p>");
  assert.equal((await f.load(target)).html, "<p>Ready</p>");
  await fs.writeFile(target, "<p>Updated</p>");
  assert.equal((await f.load(target)).html, "<p>Updated</p>");
});

test("preview navigation guard blocks frame escapes while preserving app and srcdoc navigation", () => {
  let guard; guardOutputPreviewNavigation({ on: (event, handler) => { assert.equal(event, "will-frame-navigate"); guard = handler; } });
  for (const url of ["https://example.com", "file:///etc/passwd", "data:text/html,test", "javascript:alert(1)"]) {
    let prevented = false; guard({ isMainFrame: false, url, preventDefault: () => { prevented = true; } }); assert.equal(prevented, true);
  }
  for (const [isMainFrame, url] of [[true, "file:///project.html"], [false, "about:blank"], [false, "about:srcdoc"]]) {
    guard({ isMainFrame, url, preventDefault: () => assert.fail("Valid navigation blocked") });
  }
});
