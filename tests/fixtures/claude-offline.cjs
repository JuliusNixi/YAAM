// Use the local stream-json peer even on machines without a network adapter.
// The engine, provider flags, hooks, MCP transport and permissions stay real.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");

module.exports = function offlineClaude(model, fixture, capture) {
  const internet = require("../../src/main/internet");
  const monitor = internet.createInternetMonitor;
  internet.createInternetMonitor = options => monitor({ ...options,
    net: { isOnline: () => true, fetch: async () => ({ status: 204 }) } });
  const connectors = require("../../src/shared/connectors");
  connectors.listProviderModels = async () => ({ ok: true, defaultModel: model, efforts: ["high"],
    models: [{ id: model, label: "Claude di prova", efforts: ["high"] }] });
  connectors.listProviderUsage = async () => ({ ok: true });
  const runner = require("../../src/main/chat-run");
  const pool = runner.createChatRunPool({
    spawn(python, args, options) {
      assert.deepEqual(args, ["-m", "engine.chat"]);
      return spawn(python, [fixture, "engine", capture], options);
    },
  });
  Object.assign(runner, pool);
  return pool;
};
