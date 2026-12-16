const engine = () => require("../main/engine-service");
const DEFAULT_EFFORT = "default";
const DEFAULT_TIMEOUT_MINUTES = 120;
const fields = (value, connectors, catalog) => ({value, connectors, catalog});

module.exports = {
  DEFAULT_EFFORT, DEFAULT_TIMEOUT_MINUTES,
  validTimeout: value => Number.isFinite(value) && value > 0,
  defaultTypingHints: () => engine().callSync("hints.normalize", {}),
  normalizeTypingHints: value => engine().callSync("hints.normalize", {value}),
  isValidTypingHints: value => engine().callSync("hints.valid", {value}),
  typingHintsProviderEffort: value => value?.effort === DEFAULT_EFFORT ? "" : value?.effort || "",
  validateTypingHintsSelection: (...args) => engine().callSync("hints.selection", fields(...args)),
  checkTypingHintsSelection: (...args) => engine().call("hints.selection", fields(...args)),
};
