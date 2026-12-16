const service = require("./engine-service");

async function validateNativeSource(projectRoot, parentId, source, targetId) {
  try { return await service.call("native.messageSource", {projectRoot, parentId, source, targetId}); }
  catch { return false; }
}

module.exports = {validateNativeSource};
