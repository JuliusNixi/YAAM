const engine = require("../src/main/engine-service");

module.exports = function registerWorkflowEdits(ipcMain) {
  for (const action of ["copy", "paste"]) {
    ipcMain.handle("fixture:" + action, (_event, data) => engine.call("workflow." + action, data));
  }
  return `contextBridge.exposeInMainWorld("fixtureEdits", {
    copy: data => ipcRenderer.invoke("fixture:copy", data),
    paste: data => ipcRenderer.invoke("fixture:paste", data),
  });`;
};
