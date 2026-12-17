const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const providers = require('../src/shared/provider-catalog');
const { defaultSettings, saveGeneralSettings, loadGeneralSettings } = require('../src/shared/general-settings');
const { saveProjectSettings, loadProjectSettings } = require('../src/shared/project');
const { configuration } = require('../src/renderer/js/chat-typing-hints');

async function scratch(t) {
  const dir = await fs.mkdtemp(path.join(process.env.YAAM_TEST_TMPDIR || os.tmpdir(), 'YAAM-new-providers-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('provider identity registry agrees with Python without duplicating capability catalogs', () => {
  const result = spawnSync('python3', ['-c', 'import json\nfrom engine.provider_registry import SUPPORTED_PROVIDERS\nprint(json.dumps(sorted(SUPPORTED_PROVIDERS)))'], {
    cwd: path.resolve(__dirname, '..'), encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(providers.ids.toSorted(), JSON.parse(result.stdout));
  assert.deepEqual(providers.connected({ qwen: 'connected', antigravity: 'unknown', openai: 'not connected' }), ['qwen']);
  for (const id of ['qwen', 'antigravity']) {
    assert.ok(providers.get(id).label && providers.get(id).icon);
    assert.equal(providers.get(id).models, undefined);
  }
});

test('old preferences gain unknown connectors while preserving configured providers and typing hints', async t => {
  const home = await scratch(t);
  const old = defaultSettings('it');
  old.theme = 'light'; old.uiScale = 1.2; old.connectors.openai = 'connected';
  old.typingHints = { enabled: true, provider: 'openai', model: 'existing-model', effort: 'high' };
  delete old.connectors.qwen; delete old.connectors.antigravity;
  await saveGeneralSettings(old, home);
  const loaded = await loadGeneralSettings(home, new Set(['it']));
  assert.equal(loaded.ok, true);
  assert.deepEqual(loaded.data, { ...old, typingHints: { ...old.typingHints, timeoutMinutes: 120 },
    connectors: { ...old.connectors, antigravity: 'unknown', qwen: 'unknown' } });
  assert.deepEqual((await loadGeneralSettings(home, new Set(['it']))).data, loaded.data);
});

for (const provider of ['qwen', 'antigravity']) {
  test(`${provider}: workflow and independent typing-hints preferences survive disk round-trips`, async t => {
    const folder = await scratch(t);
    await fs.mkdir(path.join(folder, 'YAAM-data'));
    const agent = { type: 'llm', name: 'Native', x: 1, y: 2, provider, model: 'native-model', effort: 'default', role: 'Unassigned', preamble: '', kb: [] };
    await saveProjectSettings(folder, { agents: [agent], edges: [], startPoint: null, stopPoint: null });
    const restored = (await loadProjectSettings(folder)).data.workflow.agents[0];
    assert.equal(restored.provider, provider); assert.equal(restored.effort, 'default');
    const settings = defaultSettings('en');
    settings.connectors[provider] = 'connected';
    settings.typingHints = { enabled: true, provider, model: 'independent-hints-model', effort: 'default' };
    await saveGeneralSettings(settings, folder);
    const loaded = (await loadGeneralSettings(folder, new Set(['en']))).data;
    assert.deepEqual(configuration(loaded), { provider, model: 'independent-hints-model', effort: 'default', timeoutMinutes: 120 });
    loaded.connectors[provider] = 'not connected';
    assert.equal(configuration(loaded), null);
  });
}

test('catalog and authentication probes delegate to Python and preserve native failures', async t => {
  const engine = require('../src/main/engine');
  const connectors = require('../src/shared/connectors');
  const originalCatalog = engine.providerCatalog, originalStatus = engine.providerStatus;
  t.after(() => { engine.providerCatalog = originalCatalog; engine.providerStatus = originalStatus; });
  const requests = [];
  engine.providerCatalog = async provider => { requests.push(['catalog', provider]); return { ok: true, models: [{ id: provider, efforts: ['default'] }] }; };
  engine.providerStatus = async provider => { requests.push(['status', provider]); return { ok: false, errorKey: 'Native probe failed.', detail: provider }; };
  for (const provider of ['qwen', 'antigravity']) {
    assert.equal((await connectors.listProviderModels(provider)).models[0].id, provider);
    const result = await connectors[provider === 'qwen' ? 'connectQwen' : 'connectAntigravity']();
    assert.deepEqual(result, { ok: false, errorKey: 'Native probe failed.', detail: provider });
  }
  assert.deepEqual(requests, [['catalog', 'qwen'], ['status', 'qwen'], ['catalog', 'antigravity'], ['status', 'antigravity']]);
});

test('a stalled model listing times out once and retries independently of its late reply', async t => {
  const {providerCatalog} = require('../src/main/engine');
  const service = require('../src/main/engine-service');
  let release;
  const late = new Promise(resolve => { release = resolve; });
  const shared = t.mock.method(service, 'call', () => late);
  const retryResult = {ok: true, models: [{id: 'ready'}]};
  const launcher = t.mock.method(service, 'streamLauncher', async () => (options, args) => {
    assert.deepEqual(args, ['provider-catalog']);
    return require('node:child_process').spawn(process.execPath, ['-e',
      'process.stdin.resume(); process.stdin.on("end", () => console.log(process.argv[1]))', JSON.stringify(retryResult)], options);
  });
  t.mock.timers.enable({apis: ['setTimeout']});
  const pending = providerCatalog('antigravity');
  assert.equal(pending, providerCatalog('antigravity'));
  t.mock.timers.tick(45000);
  assert.equal((await pending).errorKey, 'Execution timed out.');
  const retry = providerCatalog('antigravity');
  release({ok: true, models: [{id: 'old'}]});
  assert.deepEqual(await retry, retryResult);
  assert.equal(shared.mock.callCount(), 1);
  assert.equal(launcher.mock.callCount(), 1);
  await providerCatalog('antigravity');
  assert.equal(shared.mock.callCount(), 2);
});

test('catalog replies from a previous connection never replace or evict the new query', async t => {
  const {providerCatalog, invalidateProviderCatalog} = require('../src/main/engine');
  const service = require('../src/main/engine-service');
  const replies = [];
  t.mock.method(service, 'call', () => new Promise(resolve => replies.push(resolve)));
  const stale = providerCatalog('antigravity');
  invalidateProviderCatalog('antigravity');
  const current = providerCatalog('antigravity');
  assert.notEqual(current, stale);
  replies[0]({ok:false});
  await stale;
  assert.equal(providerCatalog('antigravity'), current);
  replies[1]({ok:true, models:[{id:'fresh'}]});
  assert.equal((await current).models[0].id, 'fresh');
});

test('connected new providers remain visible when native usage has no numeric quota', async t => {
  const engine = require('../src/main/engine');
  const { listProviderUsage } = require('../src/shared/connectors');
  const original = engine.providerUsage;
  t.after(() => { engine.providerUsage = original; });
  engine.providerUsage = async provider => provider === 'qwen'
    ? { ok: false, unavailable: true, errorKey: 'Usage data is not available from this CLI.' }
    : { ok: true, bars: [], detail: 'Native credit details' };
  const result = await listProviderUsage({ qwen: 'connected', antigravity: 'connected' });
  assert.deepEqual(result.providers.map(({ fetchedAt, ...provider }) => (assert.equal(typeof fetchedAt, 'number'), provider)), [
    { id: 'antigravity', ok: true, bars: [], detail: 'Native credit details' },
    { id: 'qwen', ok: false, bars: [], unavailable: true, errorKey: 'Usage data is not available from this CLI.' },
  ]);
  assert.deepEqual((await listProviderUsage({ qwen: 'not connected', antigravity: 'unknown' })).providers, []);
});
