const service = require("./engine-service");
module.exports = {
  ...require("./toolchain")("c"),
  async cleanup(build) {
    if (build?.directory) await service.call("toolchain.release", {directory: build.directory, ticket: build.ticket}).catch(() => {});
  },
};
