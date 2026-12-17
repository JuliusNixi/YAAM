const test = require("node:test");
const assert = require("node:assert/strict");
const {
  connectionFailureText,
  connectorFailureNotice,
  recheckConnectedProviders,
} = require("../src/shared/connectors");

const translate = (key, vars = {}) => key.replaceAll("{name}", vars.name || "").replaceAll("{command}", vars.command || "").replaceAll("{hint}", vars.hint || "");

test("a failed login or a missing CLI disconnects only the providers that were connected", () => {
  const before = {
    openai: "connected",
    claude: "connected",
    grok: "unknown",
    antigravity: "not connected",
    qwen: "connected",
  };
  const applied = recheckConnectedProviders(before, [
    { provider: "openai", ok: true },
    { provider: "claude", ok: false, errorKey: 'The "{command}" command was not found. Install the {name} CLI and try again.', vars: { command: "claude", name: "Claude" } },
    { provider: "grok", ok: false, errorKey: "Could not determine whether {name} is logged in.", vars: { name: "Grok" } },
    { provider: "qwen", ok: false, error: "Qwen authentication failed.", detail: "session expired" },
    { provider: "stranger", ok: false },
  ]);
  assert.equal(before.claude, "connected");
  assert.equal(applied.changed, true);
  assert.deepEqual(applied.connectors, {
    openai: "connected",
    claude: "not connected",
    grok: "unknown",
    antigravity: "not connected",
    qwen: "not connected",
  });
  assert.deepEqual(applied.failures.map((failure) => failure.provider), ["claude", "qwen"]);
  assert.equal(applied.failures[1].detail, "session expired");
});

test("an unchanged check does not report a failure", () => {
  const connectors = { openai: "connected", claude: "not connected" };
  const applied = recheckConnectedProviders(connectors, [
    { provider: "openai", ok: true },
    { provider: "claude", ok: false, errorKey: "Could not determine whether {name} is logged in." },
  ]);
  assert.equal(applied.changed, false);
  assert.deepEqual(applied.failures, []);
  assert.deepEqual(applied.connectors, connectors);
  assert.notEqual(applied.connectors, connectors);
});

test("one disconnected provider is named, and several are listed with their reasons", () => {
  const title = (id) => ({ claude: "Claude", qwen: "Qwen" }[id] || id);
  const single = connectorFailureNotice([
    { provider: "claude", errorKey: "{name} is installed but you are not logged in. Run \"{hint}\" in a terminal and try again.", vars: { name: "Claude", hint: "claude auth login" } },
  ], title, translate);
  assert.equal(single.messageKey, "{name} is no longer connected.");
  assert.deepEqual(single.vars, { name: "Claude" });
  assert.equal(single.detail, "Claude is installed but you are not logged in. Run \"claude auth login\" in a terminal and try again.");

  const many = connectorFailureNotice([
    { provider: "claude", errorKey: 'The "{command}" command was not found. Install the {name} CLI and try again.', vars: { command: "claude", name: "Claude" } },
    { provider: "qwen", error: "not logged in", detail: "retry" },
  ], title, translate);
  assert.equal(many.messageKey, "Some providers are no longer connected.");
  assert.equal(many.detail, "Claude\nThe \"claude\" command was not found. Install the Claude CLI and try again.\n\nQwen\nnot logged in\n\nretry");
  assert.equal(connectionFailureText({ errorKey: "", error: "", detail: "  " }, translate), "");
});
