const engine = require("./engine-service");

module.exports = {
  STATE_FILE: "terminal-sessions.json", SESSION_ID: /^t[a-z0-9]{6,40}$/, SHELL_ID: /^[a-z0-9-]{1,32}$/,
  MAX_HISTORY: 200 * 1024, MAX_SESSIONS: 32,
  defaultState: () => ({version: 1, sessions: []}),
  normalizeState: data => engine.callSync("terminal.normalize", {data}),
  loadTerminalState: project => engine.call("terminal.load", {project}),
  saveTerminalState: (project, data, directories) => engine.call("terminal.save", {project, data, directories}),
};
