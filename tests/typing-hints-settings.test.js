const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { defaultSettings, loadGeneralSettings, saveGeneralSettings, settingsPaths } = require("../src/shared/general-settings");
const { defaultTypingHints, isValidTypingHints, normalizeTypingHints, typingHintsProviderEffort, validateTypingHintsSelection } = require("../src/shared/typing-hints-settings");
const { loadLanguages } = require("../src/shared/i18n");

test('timeout accepts positive finite minutes and preserves legacy selections at 120 minutes', () => {
  const old = { enabled: true, provider: 'qwen', model: 'deepseek-v4-pro', effort: 'max' };
  assert.deepEqual(normalizeTypingHints(old), { ...old, timeoutMinutes: 120 });
  for (const timeoutMinutes of [0, -1, NaN, Infinity, '120', null]) {
    assert.equal(isValidTypingHints({ ...old, timeoutMinutes }), false);
    assert.equal(validateTypingHintsSelection({ ...old, timeoutMinutes }, {}, null).errorKey,
      'Enter a timeout greater than zero minutes.');
  }
  for (const timeoutMinutes of [0.25, 1, 120, 2880])
    assert.equal(normalizeTypingHints({ ...old, timeoutMinutes }).timeoutMinutes, timeoutMinutes);
});

test("typing hints are disabled by default and incomplete enabled configurations cannot be accepted", () => {
  assert.deepEqual(defaultSettings("en").typingHints, { enabled: false, provider: "", model: "", effort: "", timeoutMinutes: 120 });
  for (const key of ["provider", "model", "effort"]) {
    assert.equal(isValidTypingHints({ enabled: true, provider: "openai", model: "small", effort: "low", [key]: "" }), false);
  }
  assert.deepEqual(normalizeTypingHints({ enabled: true, provider: "openai" }), defaultTypingHints());
  assert.equal(isValidTypingHints({ enabled: true, provider: "other", model: "small", effort: "low" }), false);
});

for (const provider of ["openai", "claude", "grok", "antigravity", "qwen"]) {
  test(`${provider}: connected catalog selection is required, with model-specific effort constraints`, () => {
    const config = { enabled: true, provider, model: "small", effort: "low" };
    const catalog = { ok: true, models: [{ id: "small", efforts: ["low", "high"] }, { id: "automatic", efforts: [] }], efforts: ["medium"] };
    assert.deepEqual(validateTypingHintsSelection(config, { [provider]: "connected" }, catalog), { ok: true, config: { ...config, timeoutMinutes: 120 } });
    assert.equal(validateTypingHintsSelection(config, { [provider]: "unknown" }, catalog).ok, false);
    assert.equal(validateTypingHintsSelection(config, { [provider]: "not connected" }, catalog).ok, false);
    assert.equal(validateTypingHintsSelection(config, { [provider]: "connected" }, { ok: false }).ok, false);
    assert.equal(validateTypingHintsSelection({ ...config, model: "removed" }, { [provider]: "connected" }, catalog).ok, false);
    assert.equal(validateTypingHintsSelection({ ...config, effort: "medium" }, { [provider]: "connected" }, catalog).ok, false);
    assert.equal(validateTypingHintsSelection({ ...config, model: "automatic" }, { [provider]: "connected" }, catalog).ok, false);
    const automatic = { ...config, model: "automatic", effort: "default" };
    assert.equal(validateTypingHintsSelection(automatic, { [provider]: "connected" }, catalog).ok, true);
    assert.equal(typingHintsProviderEffort(automatic), "");
    assert.equal(typingHintsProviderEffort(config), "low");
    assert.equal(validateTypingHintsSelection({ ...config, enabled: false }, {}, null).ok, true);
  });
}

test("reading preferences supplies defaults, preserves valid selections and leaves damaged values on disk", async () => {
  const home = await fs.mkdtemp(path.join(process.env.YAAM_TEST_TMPDIR || os.tmpdir(), "typing-hints-settings-"));
  try {
    const original = defaultSettings("en");
    delete original.typingHints;
    await saveGeneralSettings(original, home);
    const migrated = await loadGeneralSettings(home, new Set(["en"]));
    assert.equal(migrated.ok, true);
    assert.deepEqual(migrated.data.typingHints, defaultTypingHints());
    const config = { enabled: true, provider: "claude", model: "economical", effort: "low" };
    await saveGeneralSettings({ ...migrated.data, typingHints: config }, home);
    assert.deepEqual((await loadGeneralSettings(home, new Set(["en"]))).data.typingHints, { ...config, timeoutMinutes: 120 });
    await saveGeneralSettings({ ...migrated.data, typingHints: { enabled: true, provider: "claude" } }, home);
    const repaired = await loadGeneralSettings(home, new Set(["en"]));
    assert.equal(repaired.ok, true);
    assert.equal(repaired.data.theme, original.theme);
    assert.deepEqual(repaired.data.typingHints, defaultTypingHints());
    assert.deepEqual(JSON.parse(await fs.readFile(settingsPaths(home).file, "utf8")).typingHints, { enabled: true, provider: "claude" });
  } finally { await fs.rm(home, { recursive: true, force: true }); }
});

test("new typing labels are supplied from the bundled catalog without replacing custom translations", async () => {
  const home = await fs.mkdtemp(path.join(process.env.YAAM_TEST_TMPDIR || os.tmpdir(), "typing-hints-languages-"));
  try {
    const dir = path.join(home, ".YAAM", "lang");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "it.json"), JSON.stringify({ lang_name: "Italiano", translations: { Apply: "Conferma" } }));
    await fs.writeFile(path.join(dir, "en.json"), JSON.stringify({ lang_name: "English", translations: {} }));
    const result = await loadLanguages(home);
    assert.equal(result.ok, true);
    const it = result.languages.find(item => item.id === "it").translations;
    const en = result.languages.find(item => item.id === "en").translations;
    assert.equal(it["Writing assistance"], "Assistenza alla scrittura");
    assert.equal(it["Typing hints"], "Suggerimenti di scrittura");
    assert.equal(it.Apply, "Conferma");
    assert.equal(en["Typing hints"], "Typing hints");
    assert.equal(en["Choose a model that is both inexpensive and fast: suggestions run frequently while you write."], "Choose a model that is both inexpensive and fast: suggestions run frequently while you write.");
  } finally { await fs.rm(home, { recursive: true, force: true }); }
});

test("concurrent general-settings saves are ordered and snapshot each invocation", async () => {
  const home = await fs.mkdtemp(path.join(process.env.YAAM_TEST_TMPDIR || os.tmpdir(), "typing-hints-concurrent-settings-"));
  try {
    const settings = defaultSettings("en");
    const saves = [];
    for (let index = 0; index < 8; index += 1) {
      settings.uiScale = 1 + index / 100;
      settings.typingHints = { enabled: true, provider: "grok", model: `model-${index}`, effort: "low" };
      saves.push(saveGeneralSettings(settings, home));
    }
    // Mutating the shared object after submission cannot change queued bytes.
    settings.uiScale = 1.5;
    settings.typingHints.model = "not-submitted";
    await Promise.all(saves);
    const saved = JSON.parse(await fs.readFile(settingsPaths(home).file, "utf8"));
    assert.equal(saved.uiScale, 1.07);
    assert.equal(saved.typingHints.model, "model-7");
    assert.deepEqual(await fs.readdir(settingsPaths(home).dir), ["YAAM-general-settings.json"]);
  } finally { await fs.rm(home, { recursive: true, force: true }); }
});

test("a failed general-settings save does not poison later saves", async () => {
  const home = await fs.mkdtemp(path.join(process.env.YAAM_TEST_TMPDIR || os.tmpdir(), "typing-hints-settings-recovery-"));
  try {
    const { file } = settingsPaths(home);
    await fs.mkdir(file, { recursive: true });
    await assert.rejects(saveGeneralSettings(defaultSettings("en"), home));
    await fs.rmdir(file);
    const settings = defaultSettings("en");
    settings.typingHints = { enabled: true, provider: "claude", model: "small", effort: "low" };
    await saveGeneralSettings(settings, home);
    assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")).typingHints, settings.typingHints);
  } finally { await fs.rm(home, { recursive: true, force: true }); }
});
