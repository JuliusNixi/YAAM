const service = require("./engine-service");

module.exports = {
  SKILLS_FOLDER: "SKILLS",
  ensureKbRoot: dir => service.call("kb.ensure", {directory: dir}),
  scanKbTree: (directory, prefix = "") => service.call("kb.scan", {directory, prefix}),
  listKbTree: dir => service.call("kb.tree", {directory: dir}),
  codebaseKnowledgeFolder: root => service.call("kb.codeTree", {root}),
};
