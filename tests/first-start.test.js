const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { loadLanguages } = require("../src/shared/i18n");
const { loadChatWordlists } = require("../src/shared/chat-wordlists");
const { defaultSettings, loadGeneralSettings, saveGeneralSettings, settingsPaths } = require("../src/shared/general-settings");
const scheme = require("../src/i18n/scheme.json");
const defaults = require("../src/i18n/default-translations.json");

async function temporaryHome(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-first-start-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  return home;
}

async function start(home) {
  const languages = await loadLanguages(home);
  assert.equal(languages.ok, true, languages.reason);
  const wordlists = await loadChatWordlists(home);
  assert.equal(wordlists.ok, true, wordlists.reason);
  const settings = await loadGeneralSettings(home, new Set(languages.languages.map(pack => pack.id)));
  assert.equal(settings.ok, true, settings.reason);
  return { languages, wordlists, settings };
}

test("startup without .YAAM creates all required files and can run again", async t => {
  const home = await temporaryHome(t);
  await assert.rejects(fs.stat(settingsPaths(home).dir), { code: "ENOENT" });
  const first = await start(home);
  assert.equal(first.settings.created, true);
  const dir = path.join(home, ".YAAM", "lang");
  assert.deepEqual((await fs.readdir(dir)).sort(), ["chat-words.en.txt", "chat-words.it.txt", "en.json", "it.json", "scheme.json"]);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, "scheme.json"), "utf8")), scheme);
  for (const id of ["en", "it"]) {
    const pack = JSON.parse(await fs.readFile(path.join(dir, `${id}.json`), "utf8"));
    assert.equal(pack.lang_name, id === "en" ? "English" : "Italiano");
    assert.deepEqual(pack.translations, defaults[id]);
    assert.equal(Object.keys(pack.translations).at(-1), "chat_inspiration");
    assert.deepEqual(Object.values(pack.translations).flatMap(Object.keys), scheme);
    assert.equal(await fs.readFile(path.join(dir, `chat-words.${id}.txt`), "utf8"),
      await fs.readFile(path.join(__dirname, "..", "src", "i18n", `chat-words.${id}.txt`), "utf8"));
  }
  assert.deepEqual(JSON.parse(await fs.readFile(first.settings.file, "utf8")), first.settings.data);
  const second = await start(home);
  assert.equal(second.settings.created, false);
  assert.deepEqual(second.settings.data, first.settings.data);
  assert.deepEqual(second.languages, first.languages);
  assert.deepEqual(second.wordlists, first.wordlists);
});

test("startup completes an empty language directory left by an earlier failure", async t => {
  const home = await temporaryHome(t);
  const dir = path.join(home, ".YAAM", "lang");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "scheme.json"), "[]");
  const result = await start(home);
  assert.deepEqual(result.languages.languages.map(pack => pack.id).sort(), ["en", "it"]);
  assert.equal(result.settings.created, true);
});

test("startup restores missing files while preserving saved preferences and custom translations", async t => {
  const home = await temporaryHome(t);
  const original = await start(home);
  const dir = path.join(home, ".YAAM", "lang");
  const italianFile = path.join(dir, "it.json");
  const italian = JSON.parse(await fs.readFile(italianFile, "utf8"));
  italian.lang_name = "Italiano personale";
  italian.translations.chat_composer.Send = "Manda";
  const custom = `${JSON.stringify(italian, null, 2)}\n`;
  await fs.writeFile(italianFile, custom);
  const settings = { ...original.settings.data, theme: "light", uiScale: 1.25, language: "it" };
  await saveGeneralSettings(settings, home);
  await fs.rm(path.join(dir, "en.json"));
  await fs.rm(path.join(dir, "chat-words.en.txt"));
  const loaded = await start(home);
  assert.equal(loaded.settings.created, false);
  assert.deepEqual(loaded.settings.data, settings);
  assert.equal(await fs.readFile(italianFile, "utf8"), custom);
  assert.equal(loaded.languages.languages.find(pack => pack.id === "it").translations.Send, "Manda");
});

test("startup keeps a corrupt installed catalog available for diagnosis", async t => {
  const home = await temporaryHome(t);
  await saveGeneralSettings(defaultSettings("it"), home);
  const dir = path.join(home, ".YAAM", "lang");
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, "it.json");
  await fs.writeFile(file, "{broken");
  const result = await loadLanguages(home);
  assert.equal(result.ok, false);
  assert.equal(result.file, file);
  assert.equal(await fs.readFile(file, "utf8"), "{broken");
});
