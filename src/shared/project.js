const path = require("node:path");
const service = require("../main/engine-service");
const { dataDir } = require("./project-layout");
const AGENT_NAME = /^[A-Za-z0-9]{1,50}$/;
const DEFAULT_AGENT_ROLE = "Unassigned";
const AGENT_ROLES = new Set([
  "Unassigned",
  "Elucidate",
  "Document",
  "Implement or fix",
  "Review",
  "Deploy",
  "Test",
  "Custom",
  "Dynamic",
]);
const PIN_IN = "top";
const PIN_OUT = "bottom";
const START_NODE_NAME = "__start__";
const STOP_NODE_NAME = "__stop__";
const AGENT_PINS = new Set([PIN_IN, PIN_OUT]);
const KB_FOLDER_FORBIDDEN = /[<>:"/\\|?*\u0000-\u001f]/;
const KB_FOLDER_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const KB_DOC_TYPES = [
  "Incidents",
  "UI Design Principles",
  "Infrastructure Topology",
  "Architecture Design Principles",
];
const DEFAULT_KB_DOC_TYPE = KB_DOC_TYPES[0];

// A single path segment that Windows, macOS and Linux all accept. Shared by the
// knowledge base and the codebase explorer so projects stay portable.
function isPortableEntryName(name) {
  return (
    typeof name === "string" &&
    name !== "" &&
    name !== "." &&
    name !== ".." &&
    name.length <= 255 &&
    !KB_FOLDER_FORBIDDEN.test(name) &&
    !/[. ]$/.test(name) &&
    !KB_FOLDER_RESERVED.test(name)
  );
}


const WORKFLOW_FILE_NAME = "workflow.json";
function workflowSettingsPath(root) { return path.join(dataDir(root), "workflow", WORKFLOW_FILE_NAME); }
function ensureWorkflowFile(root) { return service.call("project.ensureWorkflow", {root}); }
function loadProjectSettings(root) { return service.call("project.load", {root}); }
function saveProjectSettings(root, workflow = {}, expectedRevision) {
  return service.call("project.saveSettings", {root, workflow, expectedRevision});
}
function parseProjectSettings(text) { return service.callSync("project.parse", {text}); }
function validateProjectFolder(root) { return service.call("project.folderErrors", {root}); }
function ensureChatsFolder(root) { return service.call("project.ensureChats", {root}); }
function defaultProjectSettings() { return service.callSync("project.empty"); }
function kbFolderNameError(name) { return service.callSync("kb.folderNameError", {name: name ?? null}); }
function kbMarkdownFileName(name) { return service.callSync("kb.markdownName", {name: name ?? null}); }
function kbMarkdownFileNameError(name) { return service.callSync("kb.markdownNameError", {name: name ?? null}); }
function isValidKbDocType(value) { return KB_DOC_TYPES.includes(value); }

module.exports = {
  AGENT_NAME,
  AGENT_PINS,
  PIN_IN,
  PIN_OUT,
  START_NODE_NAME,
  STOP_NODE_NAME,
  AGENT_ROLES,
  DEFAULT_AGENT_ROLE,
  WORKFLOW_FILE_NAME,
  workflowSettingsPath,
  ensureWorkflowFile,
  defaultProjectSettings,
  loadProjectSettings,
  parseProjectSettings,
  saveProjectSettings,
  validateProjectFolder,
  ensureChatsFolder,
  isPortableEntryName,
  kbFolderNameError,
  kbMarkdownFileName,
  kbMarkdownFileNameError,
  isValidKbDocType,
  KB_DOC_TYPES,
  DEFAULT_KB_DOC_TYPE,
};
