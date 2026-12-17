// Match the label lookup returned by the engine to renderer and IPC tests.
const catalogs = require('../src/i18n/default-translations.json');
module.exports = Object.fromEntries(Object.entries(catalogs).map(([language, groups]) =>
  [language, Object.assign({}, ...Object.values(groups))]));
