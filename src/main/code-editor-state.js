const service = require("./engine-service");
const {settingsFile} = require("./settings-file");

const STATE_FILE = "code-editor.json";
module.exports = {
  STATE_FILE, stateFile: project => settingsFile(project, STATE_FILE),
  defaultState: () => ({version: 1, expanded: [], layout: null, active: "", activeTerminal: "", terminalShell: "",
    views: {}, git: {open: true, height: 0, collapsed: []}}),
  normalizeState: data => service.callSync("editor.normalize", {data}),
  loadCodeEditorState: project => service.call("editor.load", {project}),
  saveCodeEditorState: (project, data) => service.call("editor.save", {project, data}),
};
