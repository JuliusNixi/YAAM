const os = require("node:os");
const path = require("node:path");
const {interpolate, translateMessage} = require("./i18n-message");
const service = () => require("../main/engine-service");
const localize = (issue, t) => issue ? t(issue.key, issue.variables) : null;
const langDir = (home = os.homedir()) => path.join(home, ".YAAM", "lang");

async function bootstrapTranslations(home = os.homedir(), locale = "en") {
  const result = await service().call("languages.bootstrap", {home, locale});
  return result.translations;
}
async function loadLanguages(home = os.homedir(), t = interpolate) {
  const result = await service().call("languages.load", {home});
  if (result.ok) return result;
  return {ok: false, file: result.file, reason: localize(result.issue, t)};
}
function validateScheme(data, t = interpolate) {
  return localize(service().callSync("languages.validateScheme", {data}), t);
}
function validateTranslationFile(data, scheme, file, t = interpolate) {
  return localize(service().callSync("languages.validateFile", {data, scheme, file}), t);
}
module.exports = {bootstrapTranslations, interpolate, translateMessage, langDir, loadLanguages, validateScheme, validateTranslationFile};
