// Real main runner -> engine.chat -> Antigravity transport -> synthetic peers
// that fail the way agy does in the field: the eligibility 503 on the first
// send, and a model API failure in mid-turn after which the CLI exits 3. No
// provider account, network or running application is touched.
// The TUI constructor and argv are real routing contracts; NDJSON only carries
// this fixture's simulated events and does not validate terminal rendering.
const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {createChatRunner} = require('../src/main/chat-run');
const root = path.resolve(__dirname, '..');
const python = path.join(root, 'engine', '.venv', 'bin', 'python');
const RETRIES_EXHAUSTED = 'Google Antigravity reported a temporary failure. YAAM retried {count} times without success.';
const driver = String.raw`
import contextlib,json,sys
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(sys.argv[1])/'tests'))
from test_antigravity_retry import PEER
from tests.mcp_inject_util import OfflinePeer
from engine import antigravity_tui  # Import before mocking its JSONLineProcess base.
from engine.chat import main
scenario,folder=sys.argv[2:]
peer=Path(folder)/'peer.py'
peer.write_text(PEER)
launches=[]
def factory(argv,cwd,timeout_ms=0,extra_env=None,*,on_interaction=None,transport='json'):
    if transport=='json':
        assert '--input-format' in argv and argv[argv.index('--input-format')+1]=='stream-json', 'JSON transport missing stream-json input: '+repr(argv)
        assert '--output-format' in argv and argv[argv.index('--output-format')+1]=='stream-json', 'JSON transport missing stream-json output: '+repr(argv)
        raise AssertionError('A scoped live TUI session must retain its transport when resumed: '+repr(argv))
    assert '--input-format' not in argv and '--output-format' not in argv, argv
    assert argv[argv.index('--model')+1]=='fixture-low', argv
    assert argv[argv.index('--effort')+1]=='low', argv
    assert callable(on_interaction), 'TUI must receive the host interaction callback on every launch'
    resumed=[argv[argv.index('--conversation')+1]] if '--conversation' in argv else []
    assert not resumed or resumed==['agy-session'], argv
    assert launches or not resumed, 'The first launch must start a new native conversation'
    if launches and scenario.startswith('midturn-'):
        assert resumed==['agy-session'], 'A partial response must resume its native conversation: '+repr(argv)
    else:
        assert not resumed, 'An unanswered initial request must retry in a fresh conversation: '+repr(argv)
    launches.append({'transport':transport,'argv':argv,'resume':resumed[0] if resumed else ''})
    with (Path(folder)/'launches.jsonl').open('a') as trace:
        trace.write(json.dumps(launches[-1])+'\n')
    process=OfflinePeer([sys.executable,'-u',str(peer),scenario,str(Path(folder)/'attempts'),str(Path(folder)/'inputs.jsonl'),*resumed],cwd,8000,extra_env)
    process.transport='tui'
    return process
def tui_factory(argv,cwd,timeout_ms=0,extra_env=None,*,on_interaction=None):
    return factory(argv,cwd,timeout_ms,extra_env,on_interaction=on_interaction,transport='tui')
with patch('engine.providers.resolve_binary',return_value='/synthetic-agy'), \
     patch('engine.mcp_inject.llm_mcp',return_value=contextlib.nullcontext(([],{}))), \
     patch('engine.antigravity.isolated_environment',side_effect=lambda *a,**k:contextlib.nullcontext({'HOME':folder})), \
     patch('engine.antigravity.TRANSIENT_RETRY_DELAYS',(0.1,0.1,0.1)), \
     patch('engine.antigravity_tui.AGYTUIProcess',side_effect=tui_factory), \
     patch('engine.permission_rpc.JSONLineProcess',side_effect=factory):
    raise SystemExit(main())
`;

function harness(t, scenario) {
  const folder = fs.mkdtempSync(path.join(process.env.YAAM_TEST_TMP || os.tmpdir(), 'YAAM-agy-retry-'));
  fs.mkdirSync(path.join(folder, 'chats'));
  fs.writeFileSync(path.join(folder, 'chats', 'current.json'), JSON.stringify({id: 'current', messages: []}));
  const processes = [], engineErrors = [];
  const runner = createChatRunner({resolvePython: async () => python, idleTimeoutMs: 200,
    spawn: (bin, args, options) => {
      const child = spawn(bin, ['-u', '-c', driver, root, scenario, folder], options);
      child.stderr.on('data', text => engineErrors.push(String(text)));
      processes.push(child);
      return child;
    },
    terminateTree: async child => { if (child.exitCode != null || child.signalCode) return; const closed = once(child, 'close'); child.kill('SIGTERM'); await closed; }});
  t.after(async () => {
    await runner.stopChat();
    try {
      for (const child of processes) {
        if (child.exitCode == null && child.signalCode == null) await once(child, 'close');
      }
      if (engineErrors.length) t.diagnostic(engineErrors.join(''));
      const launches = fs.readFileSync(path.join(folder, 'launches.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
      const expected = scenario === 'followup-fail-once' ? 1 : (scenario === 'always-fail' || scenario === 'midturn-exhausted' ? 4 : 2);
      assert.equal(launches.length, expected, 'Every initial launch and retry must use the checked constructor');
      assert.ok(launches.every(item => item.transport === 'tui'));
    } finally {
      fs.rmSync(folder, {recursive: true, force: true});
    }
  });
  const payload = {provider: 'antigravity', model: 'fixture-low', effort: 'low', permissionMode: 'ask', requestId: 'first', conversationId: 'current',
    cwd: folder, prompt: 'FULL HISTORY', sourceText: 'initial message', liveSession: true};
  const log = path.join(folder, 'inputs.jsonl');
  const inputs = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  return {runner, payload, processes, inputs};
}

const skip = !fs.existsSync(python);

test('antigravity: a 503 on the first send is retried in a fresh CLI process and never shown', {timeout: 20000, skip}, async t => {
  const {runner, payload, processes, inputs} = harness(t, 'first-fail-exit');
  const chunks = [];
  const result = await runner.runChat(payload, chunk => chunks.push(chunk));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.match(result.output, /answer-1 attempt=2/);
  assert.equal(result.errorKey, undefined); assert.equal(result.detail, undefined);
  assert.ok(!chunks.some(chunk => chunk.stream === 'stdout' && /503|Eligibility/.test(chunk.text || '')), 'the failed attempt streams nothing');
  assert.deepEqual(inputs().map(item => item.attempt), [1, 2]);
  assert.equal(processes.length, 1, 'one engine process serves the whole turn');
});

test('antigravity: exhausted retries reach the host as a named temporary failure', {timeout: 20000, skip}, async t => {
  const {runner, payload, inputs} = harness(t, 'always-fail');
  const result = await runner.runChat(payload);
  assert.equal(result.ok, false);
  assert.equal(result.errorKey, RETRIES_EXHAUSTED);
  assert.deepEqual(result.vars, {count: 3});
  assert.match(result.detail, /UNAVAILABLE \(code 503\)/);
  assert.equal(inputs().length, 4);
});

test('antigravity: a follow-up that fails transiently is repeated in the same native process', {timeout: 20000, skip}, async t => {
  const {runner, payload, processes, inputs} = harness(t, 'followup-fail-once');
  const initial = await runner.runChat(payload);
  assert.equal(initial.ok, true, JSON.stringify(initial));
  const followup = {...payload, requestId: 'second', sourceText: 'follow-up only', followupPrompt: 'follow-up only', activeRequestId: 'first'};
  const continued = await runner.runChat(followup);
  assert.equal(continued.ok, true, JSON.stringify(continued));
  assert.match(initial.output, /answer-1/); assert.match(continued.output, /answer-3/);
  assert.equal(/pid=(\d+)/.exec(initial.output)[1], /pid=(\d+)/.exec(continued.output)[1]);
  assert.deepEqual(inputs().map(item => item.turn), [1, 2, 3]);
  assert.equal(processes.length, 1);
});

test('antigravity: a mid-turn API failure after output resumes the conversation in a fresh CLI, unseen by the host', {timeout: 20000, skip}, async t => {
  const {runner, payload, processes, inputs} = harness(t, 'midturn-exit');
  const chunks = [];
  const result = await runner.runChat(payload, chunk => chunks.push(chunk));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.errorKey, undefined); assert.equal(result.detail, undefined);
  const streamed = chunks.filter(chunk => chunk.stream === 'stdout').map(chunk => chunk.text).join('');
  for (const text of [streamed, result.stdout]) {
    assert.ok(text.indexOf('partial answer') < text.indexOf('continued answer'), text);
    assert.equal(text.split('partial answer').length - 1, 1, 'the partial output is shown once');
    assert.match(text, /<<<YAAM_TOOL:view_file>>>/);
    assert.doesNotMatch(text, /code 500|AGY_ERROR/);
  }
  assert.match(result.output, /partial answer[\s\S]*continued answer/);
  assert.deepEqual(inputs().map(item => [item.attempt, item.resume]), [[1, ''], [2, 'agy-session']]);
  assert.match(inputs()[1].content, /^\[YAAM host notice/);
  assert.equal(processes.length, 1, 'one engine process serves the whole turn');
});

test('antigravity: exhausted resumes keep the partial output and report the temporary failure cleanly', {timeout: 20000, skip}, async t => {
  const {runner, payload, inputs} = harness(t, 'midturn-exhausted');
  const result = await runner.runChat(payload);
  assert.equal(result.ok, false);
  assert.equal(result.errorKey, RETRIES_EXHAUSTED);
  assert.deepEqual(result.vars, {count: 3});
  assert.match(result.detail, /INTERNAL \(code 500\)/);
  assert.match(result.output, /partial answer/); assert.match(result.stdout, /<<<YAAM_TOOL:view_file>>>/);
  for (const field of ['detail', 'stderr']) {
    assert.doesNotMatch(String(result[field] || ''), /<<<YAAM_TOOL|<<<END_YAAM|partial answer/, `${field} must not carry transcript text: ${result[field]}`);
  }
  assert.equal(inputs().length, 4);
});

test('antigravity: the stale verdict of a resumed conversation is a completed turn, also on later follow-ups', {timeout: 20000, skip}, async t => {
  const {runner, payload, inputs} = harness(t, 'midturn-stale-followup');
  const initial = await runner.runChat(payload);
  assert.equal(initial.ok, true, JSON.stringify(initial));
  assert.match(initial.output, /partial answer[\s\S]*continued answer/);
  assert.doesNotMatch(initial.stdout, /network issue/);
  const followup = {...payload, requestId: 'second', sourceText: 'follow-up only', followupPrompt: 'follow-up only', activeRequestId: 'first'};
  const continued = await runner.runChat(followup);
  assert.equal(continued.ok, true, JSON.stringify(continued));
  assert.match(continued.output, /PONG turn=2/); assert.equal(continued.errorKey, undefined);
  assert.deepEqual(inputs().map(item => item.attempt), [1, 2, 2]);
});
