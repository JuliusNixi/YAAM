const engine = require("./engine-service");

const checkpoint = chat => engine.repeatedSync("native.context", {chat});
const checkpointAsync = chat => engine.call("native.context", {chat});

module.exports = {checkpoint, checkpointAsync};
