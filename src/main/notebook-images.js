const service = require("./engine-service");

module.exports = {
  MAX_IMAGE_BYTES: 10 * 1024 * 1024,
  readNotebookImage: (project, notebook, source) => service.call("notebook.image", {project, notebook, source}),
};
