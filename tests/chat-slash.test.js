const test = require("node:test");
const assert = require("node:assert/strict");
const slash = require("../src/renderer/js/chat-slash.js");

const commands = [
  { name: "/doctor", usage: "/doctor", description: "Check installation health", aliases: [], parameters: [] },
  { name: "/compact", usage: "/compact [instructions]", description: "Summarize conversation", aliases: [], parameters: [{ name: "instructions", optional: true }] },
  { name: "/mcp", usage: "/mcp", description: "Manage MCP servers", aliases: [], parameters: [] },
  { name: "/plugin", usage: "/plugin", description: "Manage plugins", aliases: ["/plugins"], parameters: [] },
  { name: "/attach", usage: "/attach <id>", description: "Open a background session", aliases: [], parameters: [{ name: "id", optional: false }] },
];

test("slash query is only active for a leading /command token", () => {
  assert.deepEqual(slash.activeQuery("/doc", 4), { prefix: "/doc", start: 0, end: 4 });
  assert.deepEqual(slash.activeQuery("  /mcp", 6), { prefix: "/mcp", start: 2, end: 6 });
  assert.equal(slash.activeQuery("/compact now", 12), null);
  assert.equal(slash.activeQuery("please /doc", 11), null);
  assert.equal(slash.activeQuery("@file", 5), null);
});

test("a bare slash still opens the catalog", () => {
  assert.deepEqual(slash.activeQuery("/", 1), { prefix: "/", start: 0, end: 1 });
});

test("completion ranks an exact alias above descriptions and replaces the whole token", () => {
  const items = [{name: "/config", description: "Manage plugins"}, ...commands];
  assert.equal(slash.filterCommands(items, "/plugins")[0].name, "/plugin");
  assert.deepEqual(slash.activeQuery("/plugins list", 4), {prefix: "/plu", start: 0, end: 8});
  assert.deepEqual(slash.activeQuery("/plugin:action", 14), {prefix: "/plugin:action", start: 0, end: 14});
  assert.equal(slash.activeQuery("/folder/path", 4), null);
});

test("autocomplete keeps matching commands, aliases, parameters and descriptions", () => {
  assert.deepEqual(slash.filterCommands(commands, "/").map(item => item.name), ["/doctor", "/compact", "/mcp", "/plugin", "/attach"]);
  assert.deepEqual(slash.filterCommands(commands, "/comp").map(item => item.name), ["/compact"]);
  assert.deepEqual(slash.filterCommands(commands, "mcp").map(item => item.name), ["/mcp"]);
  assert.deepEqual(slash.filterCommands(commands, "summarize").map(item => item.name), ["/compact"]);
  assert.deepEqual(slash.filterCommands(commands, "/plugins").map(item => item.name), ["/plugin"]);
  assert.equal(slash.filterCommands(commands, "/att")[0].usage, "/attach <id>");
  assert.equal(slash.filterCommands(commands, "/att")[0].parameters[0].name, "id");
});
test('local selection commands preserve native flags and model-plus-prompt invocations', () => {
  const { localCommand } = require('../src/renderer/js/chat-slash');
  assert.deepEqual(localCommand('/model qwen3.8-max'), {name:'model',argument:'qwen3.8-max'});
  assert.deepEqual(localCommand('/effort low'), {name:'effort',argument:'low'});
  for (const source of ['/model --help', '/model --fast on', '/model qwen3.8-max explain this', '/effort --help'])
    assert.equal(localCommand(source), null, source);
});
