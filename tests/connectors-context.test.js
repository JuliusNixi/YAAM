const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { withGrokContextWindows } = require("../src/shared/connectors");

test("Codex catalog distinguishes the usable default from the model maximum", async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-catalog-cli-"));
  t.after(() => fs.rm(folder, {recursive: true, force: true}));
  const binDir = path.join(folder, ".local", "bin");
  await fs.mkdir(binDir, {recursive: true});
  const program = process.platform === "win32" ? "codex.cmd" : "codex";
  const source = path.join(binDir, "catalog.cjs");
  await fs.writeFile(source, 'console.log(JSON.stringify({models:[{slug:"gpt-test",context_window:272000,max_context_window:872000,effective_context_window_percent:95},{slug:"gpt-other",context_window:128000}]}));');
  const command = process.platform === "win32" ? '@"' + process.execPath + '" "%~dp0catalog.cjs"'
    : '#!/bin/sh\nexec "' + process.execPath + '" "' + source + '"';
  await fs.writeFile(path.join(binDir, program), command, {mode: 0o755});
  const {execFile} = require("node:child_process");
  const run = require("node:util").promisify(execFile);
  const entry = require.resolve("../src/shared/connectors");
  const {stdout} = await run(process.execPath, ["-e",
    'require(process.argv[1]).listProviderModels("openai").then(x=>console.log(JSON.stringify(x)))',entry],
    {env: {...process.env, HOME: folder, USERPROFILE: folder, PATH: binDir + path.delimiter + process.env.PATH}});
  const catalog = JSON.parse(stdout);
  assert.equal(catalog.ok, true, JSON.stringify(catalog));
  assert.equal(catalog.models[0].contextWindow,258400);
  assert.equal(catalog.models[0].nominalContextWindow,272000);
  assert.equal(catalog.models[0].maxContextWindow,872000);
  assert.equal(catalog.models[1].contextWindow,128000);
});

async function fixture(content, run) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-grok-catalog-"));
  const cachePath = path.join(folder, "models_cache.json");
  try {
    if (content !== null) await fs.writeFile(cachePath, typeof content === "string" ? content : JSON.stringify(content));
    await run(cachePath);
  } finally { await fs.rm(folder, { recursive: true, force: true }); }
}

test("Grok model windows come from exact CLI cache IDs and expose no credential fields", async () => {
  const cache = { fetched_at: "2026-09-14T20:04:55Z", grok_version: "1.0.25", identity: "private-identity", models: {
    "grok-4.6": { info: { id: "grok-4.6", model: "grok-4.6", context_window: 500000 }, api_key: "private-key" },
    "grok-4.5": { info: { id: "grok-4.5", context_window: 500000 } },
  } };
  await fixture(cache, async (file) => {
    const before = await fs.readFile(file, "utf8");
    const models = [{ id: "grok-4.6", label: "Grok 4.6", efforts: ["high"] }, { id: "grok-4.6-build" }, { id: "grok-4.5" }];
    assert.deepEqual(await withGrokContextWindows(models, file), [
      { id: "grok-4.6", label: "Grok 4.6", efforts: ["high"], contextWindow: 500000 },
      { id: "grok-4.6-build" }, { id: "grok-4.5", contextWindow: 500000 },
    ]);
    assert.equal(models[0].contextWindow, undefined);
    assert.equal(await fs.readFile(file, "utf8"), before, "the CLI cache remains unchanged");
  });
});

test("a context window already provided by CLI output takes precedence over cache", async () => {
  await fixture({ models: { "grok-4.6": { info: { id: "grok-4.6", context_window: 500000 } } } }, async (file) => {
    assert.deepEqual(await withGrokContextWindows([{ id: "grok-4.6", contextWindow: 750000 }, { id: "unknown" }], file),
      [{ id: "grok-4.6", contextWindow: 750000 }, { id: "unknown" }]);
  });
});

test("missing, malformed, mismatched and invalid cached windows retain unknown values", async () => {
  const models = [{ id: "grok-4.6" }];
  for (const content of [null, "not JSON", {}, { models: [] },
    { models: { "grok-4.6": { info: { id: "grok-4.5", context_window: 500000 } } } },
    ...[0, -1, 3.5, "500000", null, Number.MAX_SAFE_INTEGER + 1].map(context_window => ({ models: { "grok-4.6": { info: { id: "grok-4.6", context_window } } } })),
  ]) {
    await fixture(content, async (file) => assert.deepEqual(await withGrokContextWindows(models, file), models));
  }
});

test("oversized cache files are ignored rather than parsed", async () => {
  await fixture(" ".repeat(4 * 1024 * 1024 + 1), async (file) => {
    assert.deepEqual(await withGrokContextWindows([{ id: "grok-4.6" }], file), [{ id: "grok-4.6" }]);
  });
});
