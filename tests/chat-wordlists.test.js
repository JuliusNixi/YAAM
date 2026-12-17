const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { loadChatWordlists, getBundledEnglishWords, formatChatIdentifier } = require("../src/shared/chat-wordlists");

const bundled = language => path.join(__dirname, "..", "src", "i18n", `chat-words.${language}.txt`);
const normalized = word => word.normalize("NFKD").replace(/\p{M}/gu, "").toUpperCase().toLowerCase().replaceAll("’", "'");
async function fixture(t, lists = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-chat-wordlists-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const dir = path.join(home, ".YAAM", "lang");
  await fs.mkdir(dir, { recursive: true });
  for (const [language, words] of Object.entries(lists)) {
    await fs.writeFile(path.join(dir, `chat-words.${language}.txt`), words.join("\n") + "\n");
  }
  return { home, dir, file: language => path.join(dir, `chat-words.${language}.txt`) };
}

test("the bundled lists extend the original 512 entries with unique aligned English and Italian words", async () => {
  const english = getBundledEnglishWords();
  const italian = (await fs.readFile(bundled("it"), "utf8")).trimEnd().split("\n");
  assert.equal(english.length, 5000);
  assert.equal(italian.length, english.length);
  assert.equal(english[511], "heel");
  assert.equal(italian[511], "tallone");
  for (const list of [english, italian]) assert.equal(new Set(list.map(normalized)).size, list.length);
  assert.ok(english.every(word => /^[a-z]+$/.test(word)));
  assert.ok(italian.every(word => /^\p{L}+(?:-\p{L}+)*$/u.test(word) && word === word.toLowerCase()));
  const translations = Object.fromEntries(english.map((word, index) => [word, italian[index]]));
  for (const [word, translated] of Object.entries({
    dog: "cane", dolphin: "delfino", apple: "mela", pineapple: "ananas", carrot: "carota", bread: "pane",
    coffee: "caffè", tea: "tè", plate: "piatto", tankard: "boccale", shirt: "camicia", table: "tavolo",
    door: "porta", hammer: "martello", rivet: "rivetto", anvil: "incudine", planter: "fioriera",
    level: "livella", trowel: "cazzuola", clementine: "clementina", sun: "sole", tree: "albero",
    car: "automobile", school: "scuola", observatory: "osservatorio", book: "libro", head: "testa", heel: "tallone", badger: "tasso", symphony: "sinfonia",
  })) assert.equal(translations[word], translated, word);
  for (const [index, word] of english.entries()) {
    assert.equal(formatChatIdentifier({ word, suffix: "1" }, "it", { en: english, it: italian }), italian[index]);
  }
  english[0] = "changed";
  assert.equal(getBundledEnglishWords()[0], "dog", "callers must not mutate the storage fallback");
});

test("installation creates missing home word files without changing existing language settings", async t => {
  const { home, dir, file } = await fixture(t);
  const existingSettings = '{"lang_name":"Personal language","translations":{}}\n';
  await fs.writeFile(path.join(dir, "custom.json"), existingSettings);
  const loaded = await loadChatWordlists(home);
  assert.equal(loaded.ok, true, loaded.reason);
  assert.deepEqual(loaded.words, getBundledEnglishWords());
  assert.deepEqual(loaded.words, loaded.lists.en);
  for (const language of ["en", "it"]) {
    assert.equal(await fs.readFile(file(language), "utf8"), await fs.readFile(bundled(language), "utf8"));
  }
  assert.equal(await fs.readFile(path.join(dir, "custom.json"), "utf8"), existingSettings);
  assert.deepEqual(await loadChatWordlists(home), loaded, "repeated startup must be idempotent");
});

test("restoring a missing pack preserves pre-expansion identifiers and customized labels", async t => {
  for (const language of ["it", "en"]) {
    const words = (await fs.readFile(bundled(language), "utf8")).trimEnd().split("\n").slice(0, 512);
    words[0] = language === "it" ? "cagnolino" : "doggy";
    const { home } = await fixture(t, { [language]: words });
    const result = await loadChatWordlists(home);
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.words.length, 512);
    assert.deepEqual(result.lists[language], words);
    assert.equal(result.lists.it.at(-1), "tallone");
  }
});

test("an existing customized word list is never overwritten while its missing counterpart is installed", async t => {
  const { home, file } = await fixture(t);
  const customItalian = (await fs.readFile(bundled("it"), "utf8")).replace(/^cane\n/, "cagnolino\n");
  await fs.writeFile(file("it"), customItalian);
  const result = await loadChatWordlists(home);
  assert.equal(result.ok, true, result.reason);
  assert.equal(await fs.readFile(file("it"), "utf8"), customItalian);
  assert.equal(await fs.readFile(file("en"), "utf8"), await fs.readFile(bundled("en"), "utf8"));
  assert.equal(formatChatIdentifier({ word: "dog", suffix: "2" }, "it", result.lists), "cagnolino2");
});

test("custom English and aligned future language files work without code changes and preserve literal suffixes", async t => {
  const custom = { en: ["dog", "pineapple", "coffee"], it: ["cane", "ananas", "caffè"], fr: ["chien", "ananas", "café"] };
  const { home, file } = await fixture(t, custom);
  const originals = await Promise.all(Object.keys(custom).map(language => fs.readFile(file(language), "utf8")));
  const result = await loadChatWordlists(home);
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(result.words, custom.en);
  assert.deepEqual(result.lists, custom);
  assert.deepEqual(await Promise.all(Object.keys(custom).map(language => fs.readFile(file(language), "utf8"))), originals);
  assert.equal(formatChatIdentifier({ word: "pineapple", suffix: "1" }, "it", result.lists), "ananas");
  assert.equal(formatChatIdentifier({ word: "pineapple", suffix: "2" }, "fr", result.lists), "ananas2");
  assert.equal(formatChatIdentifier({ word: "dog", suffix: "2" }, "fr", result.lists), "chien2");
  assert.equal(formatChatIdentifier({ word: "coffee", suffix: "2" }, "fr", result.lists), "café2");
  assert.equal(formatChatIdentifier({ word: "pineapple", suffix: "2" }, "de", result.lists), "pineapple2");
  const suffix = "9".repeat(400);
  assert.equal(formatChatIdentifier({ word: "coffee", suffix }, "it", result.lists), "caffè" + suffix);
});

test("word-list errors identify the file and preserve malformed user content for correction", async t => {
  const valid = { en: ["dog", "pineapple", "coffee"], it: ["cane", "ananas", "caffè"] };
  const cases = [
    ["en", "", /at least one/],
    ["en", "dog\n\ncoffee\n", /Line 2 is empty/],
    ["en", "dog\npineapple\ncoffee\n\n", /Line 4 is empty/],
    ["en", "dog2\npineapple\ncoffee\n", /Invalid word/],
    ["en", "red fox\npineapple\ncoffee\n", /Invalid word/],
    ["en", "dog\t\npineapple\ncoffee\n", /Invalid word/],
    ["en", "dog\u200b\npineapple\ncoffee\n", /Invalid word/],
    ["en", "Dog\npineapple\ncoffee\n", /Invalid word/],
    ["en", "dög\npineapple\ncoffee\n", /Invalid word/],
    ["it", "caffè\ncaffe\nananas\n", /Duplicate word/],
    ["it", "cane\nCANE\nananas\n", /Duplicate word/],
    ["it", "caffè\ncaffe\u0300\nananas\n", /Duplicate word/],
    ["it", "cane\n-caffè\nananas\n", /Invalid word/],
    ["it", "cane\nananas;\ncaffè\n", /Invalid word/],
    ["it", "cane\nananas\n", /Expected 3 words.*found 2/],
    ["fr", "chien\nananas\n", /Expected 3 words.*found 2/],
  ];
  for (const [index, [language, text, reason]] of cases.entries()) {
    await t.test(`invalid ${language} file ${index + 1}`, async t => {
      const { home, file } = await fixture(t, valid);
      await fs.writeFile(file(language), text);
      const result = await loadChatWordlists(home);
      assert.equal(result.ok, false);
      assert.equal(result.file, file(language));
      assert.match(result.reason, reason);
      assert.equal(await fs.readFile(file(language), "utf8"), text);
    });
  }
});

test("UTF-8 BOM, CRLF and translated compounds are supported without changing the user's files", async t => {
  const { home, file } = await fixture(t);
  const english = "\uFEFFdog\npineapple\ncoffee\n";
  const italian = "cane\r\nbarca-a-vela\r\nfior-d’arancio\r\n";
  await fs.writeFile(file("en"), english);
  await fs.writeFile(file("it"), italian);
  const result = await loadChatWordlists(home);
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(result.lists.it, ["cane", "barca-a-vela", "fior-d’arancio"]);
  assert.equal(await fs.readFile(file("en"), "utf8"), english);
  assert.equal(await fs.readFile(file("it"), "utf8"), italian);
});

test("identifier display keeps unknown historical English words and rejects invalid identifiers", () => {
  const lists = { en: ["dog"], it: ["cane"] };
  assert.equal(formatChatIdentifier({ word: "pineapple", suffix: "1" }, "it", lists), "pineapple");
  assert.equal(formatChatIdentifier({ word: "pineapple", suffix: "2" }, "it", lists), "pineapple2");
  assert.equal(formatChatIdentifier({ word: "dog", suffix: "1" }, "constructor", lists), "dog");
  assert.equal(formatChatIdentifier({ word: "dog", suffix: "2" }, "it", { en: ["dog"], it: [] }), "dog2");
  assert.equal(formatChatIdentifier({ word: "dog", suffix: "1" }, "en"), "dog");
  for (const identifier of [null, {}, { word: "dog" }, { word: "<script>", suffix: "1" }, { word: "dog2", suffix: "1" },
    ...[0, 1, "0", "01", "-1", "1.5", "1e3", "", " 2", "٢"].map(suffix => ({ word: "dog", suffix }))]) {
    assert.equal(formatChatIdentifier(identifier, "it", lists), "");
  }
});

test("custom chat identifiers remain literal in every language and enforce the ASCII length boundary", () => {
  const lists = { en: ["dolphin"], it: ["delfino"], fr: ["dauphin"] };
  for (const language of ["en", "it", "fr", "missing"]) {
    assert.equal(formatChatIdentifier({ custom: "Delfino42" }, language, lists), "Delfino42");
    assert.equal(formatChatIdentifier({ custom: "A".repeat(50) }, language, lists), "A".repeat(50));
  }
  for (const custom of ["", "A".repeat(51), "caffè", "Two words", "two-words", "<svg>", "Ocean\n", 42]) {
    assert.equal(formatChatIdentifier({ custom }, "it", lists), "");
  }
});

test("standard 512/812 packs upgrade to 5000 and interrupted upgrades recover", async t => {
  const full = Object.fromEntries(await Promise.all(["en", "it"].map(async language => [language, (await fs.readFile(bundled(language), "utf8")).trimEnd().split("\n")])));
  for (const lengths of [[512, 512], [812, 812], [5000, 812], [812, 5000], [512, 0], [0, 812]]) {
    const packs = Object.fromEntries(["en", "it"].flatMap((lang, i) => lengths[i] ? [[lang, full[lang].slice(0, lengths[i])]] : []));
    const {home, file} = await fixture(t, packs);
    const result = await loadChatWordlists(home);
    assert.equal(result.ok, true, result.reason);
    assert.deepEqual(result.lists, full);
    const before = await Promise.all(["en", "it"].map(lang => fs.stat(file(lang))));
    assert.deepEqual(await loadChatWordlists(home), result);
    assert.deepEqual((await Promise.all(["en", "it"].map(lang => fs.stat(file(lang))))).map(s => s.mtimeMs), before.map(s => s.mtimeMs));
  }
});

test("additional languages prevent an automatic partial vocabulary upgrade", async t => {
  const en = getBundledEnglishWords().slice(0, 812);
  const it = (await fs.readFile(bundled("it"), "utf8")).trimEnd().split("\n").slice(0, 812);
  const packs = {en, it, custom: en};
  const {home} = await fixture(t, packs);
  assert.deepEqual((await loadChatWordlists(home)).lists, packs);
});
