const {call} = require("./engine-service");

module.exports = function toolchain(language) {
  return {
    FILE: language + "-settings.json",
    load: project => call("toolchain.load", {project, language}),
    save: (project, config) => call("toolchain.save", {project, language, value: config?.executable}),
    prepare: (project, relative) => call("toolchain.prepare", {project, language, relative}),
    validate: value => call("toolchain.validate", {value}),
  };
};
