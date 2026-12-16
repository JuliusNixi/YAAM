const service = require("./engine-service");

const CUSTOM_IDENTIFIER = /^[A-Za-z0-9]{1,50}$/;
const IDENTIFIERS_EXHAUSTED = "All chat identifiers are in use. Delete some chats before creating a new one.";
const identifierFailure = (error, fallback) => error?.message === IDENTIFIERS_EXHAUSTED
  ? {ok: false, errorKey: IDENTIFIERS_EXHAUSTED, identifierExhausted: true} : fallback;
const foldIdentifierLabel = value => String(value).normalize("NFKD").replace(/\p{M}/gu, "").toUpperCase().toLowerCase();

function normalizeIdentifier(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (Object.hasOwn(value, "custom")) {
    return typeof value.custom === "string" && CUSTOM_IDENTIFIER.test(value.custom) ? { custom: value.custom } : null;
  }
  if (typeof value.word !== "string" || !/^[a-z]+$/.test(value.word)
      || typeof value.suffix !== "string" || !/^[1-9][0-9]*$/.test(value.suffix)) return null;
  return { word: value.word, suffix: value.suffix };
}

function identifierKey(value) {
  const identifier = normalizeIdentifier(value);
  return identifier ? (identifier.custom !== undefined ? `custom:${foldIdentifierLabel(identifier.custom)}` : `${identifier.suffix}:${identifier.word}`) : "";
}

function identifierLabels(value, lists = {}) {
  const identifier = normalizeIdentifier(value);
  if (!identifier) return [];
  if (identifier.custom !== undefined) return [identifier.custom];
  const labels = new Set([identifier.word]);
  const index = Array.isArray(lists?.en) ? lists.en.indexOf(identifier.word) : -1;
  if (index >= 0) {
    for (const translated of Object.values(lists || {})) {
      if (Array.isArray(translated) && typeof translated[index] === "string" && translated[index]) labels.add(translated[index]);
    }
  }
  const suffix = identifier.suffix === "1" ? "" : identifier.suffix;
  return [...labels].map(label => label + suffix);
}

function identifiersConflict(left, right, lists = {}) {
  return service.callSync("identifiers.conflict", {identifier: left, identifiers: [right], lists});
}

function select(result, randomInt) {
  if (!randomInt) return result;
  const index = randomInt(result.words.length);
  if (!Number.isSafeInteger(index) || index < 0 || index >= result.words.length) throw new Error("Invalid identifier random index");
  return {word: result.words[index], suffix: result.suffix};
}

// The synchronous entry point is kept for existing Node integrations.
// Interactive storage always uses the resident engine.
function allocateIdentifier(words, identifiers, randomInt, lists = {}) {
  return select(service.callSync("identifiers.allocate", {words, identifiers, choices: !!randomInt, lists}), randomInt);
}

async function allocateIdentifierAsync(words, identifiers, randomInt, lists = {}) {
  return select(await service.call("identifiers.allocate", {words, identifiers, choices: !!randomInt, lists}), randomInt);
}

const conflictsWithAny = (identifier, identifiers, lists) => service.call("identifiers.conflict", {identifier, identifiers, lists});
function normalizeIdentifierWords(words) {
  if (!Array.isArray(words) || !words.length || words.some(word => typeof word !== "string" || !/^[a-z]+$/.test(word))) {
    throw new Error("Invalid chat identifier word list");
  }
  return [...new Set(words)];
}
module.exports = {IDENTIFIERS_EXHAUSTED, identifierFailure, normalizeIdentifier, identifierKey, normalizeIdentifierWords, allocateIdentifier, allocateIdentifierAsync,
  foldIdentifierLabel, identifierLabels, identifiersConflict, conflictsWithAny};
