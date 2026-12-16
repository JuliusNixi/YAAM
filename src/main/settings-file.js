const service = require("./engine-service");
const path = require("path");
const { dataDir } = require("../shared/project-layout");

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function settingsFile(projectRoot, name) {
  return path.join(dataDir(projectRoot), "editor", name);
}

function saveSettingsJson(project, name, data) {
  return service.call("settings.write", {project, name, data});
}

function loadSettingsJson(project, name) {
  return service.call("settings.read", {project, name});
}

module.exports = { isPlainObject, settingsFile, saveSettingsJson, loadSettingsJson };
