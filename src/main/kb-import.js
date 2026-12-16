const service = require("./engine-service");
const { KB_FILE_EXTENSIONS } = require("../shared/kb-file-types");

function importKbFiles(dir, sources) {
  return service.call("kb.import", {directory: dir, sources});
}
function kbFileNameProblem(name) { return service.callSync("kb.importNameProblem", {name}); }
function kbFileNameWithExtension(name, extension) { return service.callSync("kb.withExtension", {name, extension}); }

// The native picker; the choice comes back as source paths, nothing is copied.
async function chooseKbImportFiles({ dialog, window, translate = (key) => key }) {
  const result = await dialog.showOpenDialog(window, {
    title: translate("Import files"),
    properties: ["openFile", "multiSelections"],
    filters: [{ name: translate("Supported files"), extensions: [...KB_FILE_EXTENSIONS] }],
  });
  if (!result || result.canceled || !Array.isArray(result.filePaths)) return [];
  return result.filePaths.filter((item) => typeof item === "string" && item.trim());
}

module.exports = { importKbFiles, chooseKbImportFiles, kbFileNameProblem, kbFileNameWithExtension };
