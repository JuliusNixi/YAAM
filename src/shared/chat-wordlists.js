const fs = require("node:fs");
const path = require("node:path");
const {interpolate} = require("./i18n");
const {call} = require("../main/engine-service");

const canonicalWord = /^[a-z]+$/;
const suffixPattern = /^[1-9]\d*$/;
let bundledLists;

// Read-only display assets. The engine validates and installs editable packs.
function getBundledIdentifierLists() {
  if (!bundledLists) {
    bundledLists = Object.fromEntries(["en", "it"].map(language => {
      const file = path.join(__dirname, "..", "i18n", "chat-words." + language + ".txt");
      return [language, fs.readFileSync(file, "utf8").trimEnd().split(/\r?\n/)];
    }));
  }
  return {en: bundledLists.en.slice(), it: bundledLists.it.slice()};
}

function getBundledEnglishWords() {
  return getBundledIdentifierLists().en;
}

async function loadChatWordlists(home, t = interpolate) {
  let result;
  try { result = await call("identifiers.loadWords", {home}); }
  catch (error) {
    const file = path.join(home || require("node:os").homedir(), ".YAAM", "lang");
    return {ok: false, file, reason: error.message || t("Could not read the chat word lists.")};
  }
  if (result.ok) return result;
  const {variables, ...failure} = result;
  return {...failure, reason: t(failure.reason, variables || {})};
}

function formatChatIdentifier(identifier, language, lists = {}) {
  if (identifier && Object.hasOwn(identifier, "custom")) {
    return typeof identifier.custom === "string" && /^[A-Za-z0-9]{1,50}$/.test(identifier.custom) ? identifier.custom : "";
  }
  if (!identifier || typeof identifier.word !== "string" || !canonicalWord.test(identifier.word)
      || typeof identifier.suffix !== "string" || !suffixPattern.test(identifier.suffix)) return "";
  const english = Array.isArray(lists?.en) ? lists.en : getBundledEnglishWords();
  const index = english.indexOf(identifier.word);
  const translated = index >= 0 && lists && Object.hasOwn(lists, language) && Array.isArray(lists[language])
    ? lists[language][index] : null;
  const word = typeof translated === "string" && translated ? translated : identifier.word;
  return word + (identifier.suffix === "1" ? "" : identifier.suffix);
}

module.exports = { loadChatWordlists, getBundledEnglishWords, getBundledIdentifierLists, formatChatIdentifier };
