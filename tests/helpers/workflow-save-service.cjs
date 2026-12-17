const engineService = require("../../src/main/engine-service");

module.exports = function recordProjectSaves(saved) {
  return {
    async call(method, params) {
      const result = await engineService.call(method, params);
      if (method === "project.save" && result.ok) saved.push(params.workflow);
      return result;
    },
  };
};
