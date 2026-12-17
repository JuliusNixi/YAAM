const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { ICONS, iconFor, languageFor } = require("../src/shared/code-file-types");

const root = path.join(__dirname, "..");
const css = fs.readFileSync(path.join(root, "src", "renderer", "app.css"), "utf8");

test("the languages requested for the editor have their own explorer icon", () => {
  const expected = { "main.c": "c", "util.h": "c", "app.js": "javascript", "tool.py": "python", "index.html": "html", "style.css": "css",
    "data.json": "json", "feed.xml": "xml", "engine.cpp": "cpp", "engine.hpp": "cpp", "Program.cs": "csharp", "lib.rs": "rust", "main.go": "go",
    "init.lua": "lua", "types.ts": "typescript", "view.tsx": "typescript", "view.jsx": "javascript", "deploy.yaml": "config", "ci.yml": "config",
    "schema.sql": "sql", "notes.txt": "text", "README.md": "markdown" };
  for (const [name, icon] of Object.entries(expected)) assert.equal(iconFor(name), icon, name);
  assert.ok(new Set(Object.values(expected)).size >= 16, "the icons are distinct");
});

test("names, paths, case and unknown types are handled", () => {
  assert.equal(iconFor("src/deep/Main.PY"), "python");
  assert.equal(iconFor("C:\\code\\App.JS"), "javascript");
  assert.equal(iconFor("Dockerfile"), "docker");
  assert.equal(iconFor("Dockerfile.dev"), "docker");
  assert.equal(iconFor(".gitignore"), "git");
  assert.equal(iconFor(".env"), "config");
  assert.equal(iconFor(".env.local"), "config");
  assert.equal(iconFor("package-lock.json"), "lock");
  assert.equal(iconFor("Cargo.lock"), "lock");
  assert.equal(iconFor("Makefile"), "config");
  assert.equal(iconFor("LICENSE"), "text");
  assert.equal(iconFor("README"), "markdown");
  assert.equal(iconFor("photo.JPEG"), "image");
  assert.equal(iconFor("logo.svg"), "image");
  assert.equal(iconFor("run.sh"), "shell");
  assert.equal(iconFor("archive.tar.gz"), "archive");
  assert.equal(iconFor("module.zig"), "code");
  for (const name of ["", "noextension", "strange.xyz", ".hidden", "trailing.", null, undefined]) assert.equal(iconFor(name), "file", String(name));
});

test("every icon has an Icons8 asset and a style rule", () => {
  assert.ok(ICONS.includes("file") && ICONS.length >= 30);
  for (const icon of ICONS) {
    const asset = icon === "shell" ? path.join(root, "src", "assets", "icons", "console.png")
      : path.join(root, "src", "assets", "icons", "filetypes", `${icon}.png`);
    assert.ok(fs.statSync(asset).size > 100, `${icon} asset`);
    assert.deepEqual([...fs.readFileSync(asset).subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], `${icon} is a PNG`);
    assert.ok(css.includes(`.code-file-icon[data-icon="${icon}"]`), `${icon} style rule`);
  }
  // No unused assets are shipped.
  const shipped = fs.readdirSync(path.join(root, "src", "assets", "icons", "filetypes")).map(name => name.replace(/\.png$/, "")).sort();
  assert.deepEqual(shipped, ICONS.filter(icon => icon !== "shell"));
});

test("only gaps of the editor's own language table are filled", () => {
  assert.equal(languageFor("settings.toml"), "ini");
  assert.equal(languageFor(".env"), "ini");
  assert.equal(languageFor(".env.production"), "ini");
  assert.equal(languageFor("tsconfig.jsonc"), "json");
  assert.equal(languageFor(".zshrc"), "shell");
  assert.equal(languageFor("Gemfile"), "ruby");
  // Monaco already knows these from their extension.
  for (const name of ["main.c", "app.js", "tool.py", "README.md", "unknown.xyz"]) assert.equal(languageFor(name), "", name);
});
