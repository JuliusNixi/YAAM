const engine = require("./engine-service");

function loadHistorySearchSource(folder, parentId, target) {
  return engine.call("history.source", {folder, parentId, target});
}
module.exports = {loadHistorySearchSource};
