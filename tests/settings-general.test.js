const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const html = fs.readFileSync(path.join(__dirname, "../src/renderer/settings.html"), "utf8");
const settings = fs.readFileSync(path.join(__dirname, "../src/renderer/js/settings.js"), "utf8");

test("the general settings folder control is a button beside a non-clickable label", () => {
  const language = html.indexOf('id="language-select"');
  const label = html.indexOf('id="general-settings-folder-label"');
  const button = html.match(/<button\b[^>]*\bid="open-general-settings-folder"[^>]*>[\s\S]*?<\/button>/);
  assert.ok(language !== -1);
  assert.ok(label !== -1);
  assert.ok(button);
  assert.ok(language < label);
  assert.ok(label < html.indexOf(button[0]));
  assert.match(html, /<p\b[^>]*\bid="general-settings-folder-label"[^>]*data-i18n="Open general settings data folder"/);
  assert.doesNotMatch(html, /<button\b[^>]*data-i18n="Open general settings data folder"/);
  assert.match(button[0], /data-i18n="Open"/);
  assert.match(button[0], /aria-labelledby="general-settings-folder-label"/);
  assert.match(settings, /getElementById\("open-general-settings-folder"\)[\s\S]*openGeneralSettingsFolder/);
});
