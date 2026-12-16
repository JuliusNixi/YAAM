const { builtin: BUILTIN_MCPS, system: SYSTEM_MCPS } = require("../../engine/mcp_catalog.json");

const SKILLS_FOLDER = "SKILLS";

function isSkillsFolderName(name) {
  return String(name || "").trim().toLowerCase() === "skills";
}

function isSkillsRel(rel) {
  const text = String(rel || "")
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "");
  return text.toLowerCase() === "skills";
}

function mcpFolder() {
  return {
    kind: "folder",
    name: "MCP",
    children: [...BUILTIN_MCPS, ...SYSTEM_MCPS].map((item) => ({ ...item })),
  };
}

module.exports = {
  BUILTIN_MCPS,
  SYSTEM_MCPS,
  SKILLS_FOLDER,
  isSkillsFolderName,
  isSkillsRel,
  mcpFolder,
};
