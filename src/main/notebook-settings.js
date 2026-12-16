const service = require("./engine-service");
const DEFAULT = Object.freeze({mode: "jupyter", executable: "", args: [], extension: ".py", language: "python"});

const notebookPath = (project, relative) => service.call("notebook.path", {project, relative});
const validate = value => service.call("notebook.validate", {value, check: true});

async function load(project, relative) {
  const config = await service.call("notebook.load", {project, relative});
  if (config.encryptedToken) {
    try {
      config.token = require("electron").safeStorage.decryptString(Buffer.from(config.encryptedToken, "base64"));
    } catch { throw new Error("Could not read the saved Jupyter token. Enter it again in notebook settings."); }
    delete config.encryptedToken;
  }
  return config;
}
async function save(project, relative, value) {
  const config = await validate(value);
  const stored = {...config};
  let encryptedToken;
  if (config.mode === "remote" && config.token) {
    const storage = require("electron").safeStorage;
    if (!storage?.isEncryptionAvailable() || storage.getSelectedStorageBackend?.() === "basic_text") {
      throw new Error("Secure token storage is unavailable on this computer.");
    }
    encryptedToken = storage.encryptString(config.token).toString("base64");
    delete stored.token;
  }
  const result = await service.call("notebook.save", {project, relative, value: stored, encryptedToken});
  return result.ok ? {ok: true, config} : result;
}
module.exports = {load, save, validate, notebookPath, DEFAULT};
