const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

// Exercise the actual connector aggregation without accounts, CLIs or network.
function fixture() {
  const filename = path.resolve(__dirname, '../src/shared/connectors.js');
  const localRequire = createRequire(filename);
  const replies = new Map();
  const calls = [];
  const load = async id => {
    calls.push(id);
    const reply = replies.get(id);
    if (reply instanceof Error) throw reply;
    assert.ok(reply, `Unexpected provider: ${id}`);
    return reply;
  };
  const module = { exports: {} };
  const execFile = () => { throw new Error('Unexpected non-promisified CLI'); };
  execFile[require('node:util').promisify.custom] = async () => ({ stdout: '/fixture/codex\n', stderr: '' });
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, process: { platform: process.platform, env: { PATH: '/fixture/bin' } },
    require(name) {
      if (name === './claude-usage') return { readClaudeUsage: () => load('claude') };
      if (name === './codex-usage') return { readCodexUsage: () => load('openai') };
      if (name === '../main/engine') return { providerUsage: load };
      if (name === 'os') return { homedir: () => '/fixture' };
      if (name === 'child_process') return { execFile };
      if (name === 'fs/promises' || name === 'https') return new Proxy({}, {
        get: () => () => { throw new Error('Unexpected account or network access'); },
      });
      return localRequire(name);
    },
  }, { filename });
  return {
    replies, calls,
    // fetchedAt is the time of each report, not part of the provider's answer.
    read: async connected => {
      const result = JSON.parse(JSON.stringify(await module.exports.listProviderUsage(connected)));
      for (const provider of result.providers) {
        assert.equal(typeof provider.fetchedAt, 'number');
        delete provider.fetchedAt;
      }
      return result;
    },
  };
}

test('Usage preserves independent account plans when quotas fail across JS and Python adapters', async () => {
  const f = fixture();
  for (const [id, plan] of [
    ['openai', { label: 'Pro', source: 'Codex account/rateLimits/read' }],
    ['claude', { label: 'Max', cached: true, source: 'Claude auth status' }],
    ['grok', { label: 'SuperGrok', source: 'Grok billing' }],
    ['antigravity', { label: 'Google AI Pro', source: 'Antigravity /credits' }],
  ]) f.replies.set(id, { ok: false, bars: [], plan, errorKey: 'Could not load usage.' });
  f.replies.set('qwen', { ok: false, unavailable: true, bars: [], errorKey: 'Usage data is not available from this CLI.' });
  // Grok goes through the Python adapter as well: its session token needs the CLI's renewal protocol.
  const { providers } = await f.read({ openai: 'connected', claude: 'connected', antigravity: 'connected', grok: 'connected', qwen: 'connected' });
  assert.deepEqual(providers.map(({ id, ...rest }) => [id, rest]), [...f.replies.entries()]);
  assert.deepEqual(f.calls.toSorted(), [...f.replies.keys()].toSorted());
});

test('refresh clears missing or failed plans and excludes disconnected accounts without reusing an earlier value', async () => {
  const f = fixture();
  f.replies.set('openai', { ok: true, bars: [], plan: { label: 'Plus' } });
  f.replies.set('antigravity', { ok: true, bars: [], plan: { label: 'Google AI Pro' } });
  const connected = { openai: 'connected', antigravity: 'connected' };
  assert.equal((await f.read(connected)).providers[0].plan.label, 'Plus');
  f.replies.set('openai', { ok: true, bars: [{ kind: 'weekly', percent: 20 }] });
  f.replies.set('antigravity', new Error('Offline fixture'));
  const { providers } = await f.read(connected);
  assert.ok(providers.every(provider => !Object.hasOwn(provider, 'plan')));
  assert.equal(providers[0].bars[0].percent, 20);
  assert.equal(providers[1].ok, false);
  assert.equal(providers[1].detail, 'Offline fixture');
  f.calls.length = 0;
  assert.deepEqual(await f.read({ openai: 'not connected', antigravity: 'unknown' }), { ok: true, providers: [] });
  assert.deepEqual(f.calls, []);
});
