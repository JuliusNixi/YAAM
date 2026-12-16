const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { files, main } = require("../package.json");

const root = path.join(__dirname, "..");
const portable = file => file.split(path.sep).join("/");
const include = files.filter(pattern => !pattern.startsWith("!"));
const exclude = files.filter(pattern => pattern.startsWith("!")).map(pattern => pattern.slice(1));

test("the source archive includes the runtime and clean-install entry points", () => {
  const selected = new Set();
  for (const pattern of include) {
    const matches = fs.globSync(pattern, { cwd: root, exclude });
    assert.ok(matches.length, "Empty release pattern " + pattern);
    for (const file of matches) {
      assert.ok(fs.lstatSync(path.join(root, file)).isFile(), file);
      selected.add(portable(file));
    }
  }
  for (const file of [main, "scripts/macos-app-name.js", "scripts/css-optimize.js",
    "scripts/tests.js", "scripts/python-tests.js", "tests/first-start.test.js", "tests/test_i18n.py"]) {
    assert.ok(selected.has(file), file);
  }
  // Inspect application sources only. Never descend into installed environments.
  function check(dir) {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name === "__pycache__" || entry.name === "node_modules") continue;
      const name = dir + "/" + entry.name;
      if (exclude.some(pattern => path.matchesGlob(name, pattern))) continue;
      if (entry.isDirectory()) check(name);
      else if (name !== "src/renderer/styles.css" && /\.(?:[cm]?js|py|json|txt|css|html|png|svg|ico|icns|woff2?|ttf)$/.test(name)) {
        assert.ok(selected.has(name), "Missing release input " + name);
      }
    }
  }
  check("src");
  check("engine");
});

test("local installations, projects, caches and evidence stay outside the release", t => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "YAAM-distribution-"));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
  for (const name of ["node_modules/pkg/index.js", "engine/.venv/lib/private.py",
    "engine/.test-python/runtime.py", "engine/nodes/__pycache__/node.pyc", "src/renderer/styles.css",
    "testdev2/YAAM-data/local.json", "Tests Files YAAM/sample.pdf", "Test Files YAAM/sample.pdf", "Test Files di YAAM/sample.pdf",
    ".qa-old/src/main/main.js", ".cache/report.json", "docs/evidence/session.json",
    "src/main/extra.tmp.js", "engine/local.bak.py", "src/assets/icons/old.old.png",
    "src/assets/icons/.private/secret.png", "engine/.experiments.py",
    "package.json.old", "package-lock.json.bak", ".DS_Store", "scripts/probe_local.py"]) {
    const file = path.join(sandbox, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "");
  }
  assert.deepEqual(fs.globSync(include, { cwd: sandbox, exclude }), []);
});
