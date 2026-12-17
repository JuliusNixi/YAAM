// Offline CLI boundary tests: no real providers, credentials or network.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const filename = path.resolve(__dirname, "../src/shared/connectors.js");
const actualRequire = createRequire(filename);
const source = fs.readFileSync(filename, "utf8");

function fixture({ missing = false, versionFails = false, text = "", authFails = false, fallback } = {}) {
  const calls = [];
  const context = { module: { exports: {} }, process: { platform: "linux", env: { PATH: "/fixture" } },
    require(name) {
      if (name === "os") return { homedir: () => "/fixture/home" };
      if (name === "fs/promises") return {
        constants: fs.constants,
        access: async (_file, mode) => {
          assert.equal(mode, fs.constants.X_OK);
          if (!fallback?.executable) throw new Error("not executable");
        },
        stat: async () => ({ isFile: () => fallback?.file === true }),
      };
      if (name === "util") return { ...require("node:util"), promisify: () => async (bin, args, options) => {
        calls.push([bin, [...args]]);
        assert.ok(options.timeout > 0, "every CLI query has a deadline");
        if (bin === "/usr/bin/which") {
          if (missing) throw new Error("missing CLI");
          return { stdout: `/fixture/${args[0]}`, stderr: "" };
        }
        if (["--version", "version"].includes(args[0])) {
          if (versionFails) throw new Error("cannot execute CLI");
          return { stdout: "1.0", stderr: "" };
        }
        if (authFails) throw Object.assign(new Error("CLI failed or timed out"), { stdout: text, stderr: "" });
        return { stdout: "", stderr: text };
      } };
      if (name === "../main/engine") return { providerStatus: async provider => {
        calls.push(["renew", [provider]]); return { ok: true };
      } };
      return actualRequire(name);
    } };
  vm.runInNewContext(source, context, { filename });
  return { api: context.module.exports, calls };
}

const providers = [
  ["connectOpenAI", "codex", "Logged in using ChatGPT", "Not logged in", ["login", "status"]],
  ["connectClaude", "claude", '{"loggedIn":true}', '{"loggedIn":false}', ["auth", "status"]],
  ["connectGrok", "grok", "You are logged in", "You are not authenticated", ["models"]],
];
for (const [method, command, success, logout, authArgs] of providers) {
  test(`${command}: a missing CLI stops before checking or renewing login`, async () => {
    const { api, calls } = fixture({ missing: true });
    const result = await api[method]();
    assert.equal(result.ok, false);
    assert.equal(result.vars.command, command);
    assert.match(result.errorKey, /command was not found/);
    assert.deepEqual(calls, [["/usr/bin/which", [command]]]);
  });
  test(`${command}: an installed but broken CLI cannot connect`, async () => {
    const { api, calls } = fixture({ versionFails: true });
    assert.equal((await api[method]()).ok, false);
    assert.equal(calls.length, 2);
  });
  test(`${command}: a successful native login status connects`, async () => {
    const { api, calls } = fixture({ text: success });
    assert.equal((await api[method]()).ok, true);
    assert.deepEqual(calls.at(-1), [`/fixture/${command}`, authArgs]);
  });
  test(`${command}: explicit logout gives the terminal login instruction`, async () => {
    const { api } = fixture({ text: logout, authFails: true });
    const result = await api[method]();
    assert.equal(result.ok, false);
    assert.match(result.errorKey, /not logged in/);
    assert.match(result.vars.hint, new RegExp(command));
  });
  test(`${command}: partial success from a failed process cannot connect`, async () => {
    const { api } = fixture({ text: success, authFails: true });
    const result = await api[method]();
    assert.equal(result.ok, false);
    assert.match(result.errorKey, /Could not determine/);
  });
  test(`${command}: empty or ambiguous output cannot connect`, async () => {
    for (const text of ["", "Unknown response"]) {
      const { api } = fixture({ text });
      assert.equal((await api[method]()).ok, false);
    }
  });
}

test("auth parsers require positive evidence and handle terminal colors", () => {
  const { api } = fixture();
  assert.equal(api.parseClaudeAuthOutput('{"loggedIn":true'), null);
  assert.equal(api.parseClaudeAuthOutput('{"error":{"loggedIn":true}}'), null);
  assert.equal(api.parseClaudeAuthOutput('\x1b[32m{"loggedIn":true}\x1b[0m'), true);
  assert.equal(api.parseCodexAuthOutput("Check whether you are logged in"), null);
  assert.equal(api.parseCodexAuthOutput("\x1b[32mLogged in\x1b[0m using ChatGPT"), true);
  assert.equal(api.parseGrokAuthOutput("You are logged in\nYou are not authenticated"), false);
});

test("binary fallbacks must be executable files", async () => {
  for (const fallback of [{ file: true }, { executable: true, file: false }]) {
    assert.equal(await fixture({ missing: true, fallback }).api.resolveBinary("codex"), null);
  }
  assert.equal(await fixture({ missing: true, fallback: { executable: true, file: true } }).api.resolveBinary("codex"),
    "/fixture/home/.local/bin/codex");
});
