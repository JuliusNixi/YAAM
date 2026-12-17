const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createLiveChatRunner } = require('../src/main/live-chat-runner');
const { createChatRunner } = require('../src/main/chat-run');
const resolutionCases = require('./fixtures/subagent-resolution-cases.json');

const payload = (provider, requestId) => ({ provider, requestId, conversationId: 'background-fixture',
  model: 'fixture', effort: '', permissionMode: 'ask', prompt: 'Delegate a delayed greeting',
  followupPrompt: 'Another message', chatTargets: [] });
const resolved = (id, summary, previousStatus = 'completed') => ({ id, summary, previousStatus,
  source: 'llm', resolvedAt: '2026-10-04T16:00:00Z' });

function harness() {
  let ready;
  const launched = new Promise(resolve => { ready = resolve; });
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.exitCode = null;
  let stopped = 0;
  const runner = createLiveChatRunner({ resolvePython: async () => process.execPath, idleTimeoutMs: 20,
    spawn: () => { ready(); return child; },
    terminateTree: async () => { stopped++; child.exitCode = 0; child.emit('close', 0); } });
  return { runner, launched, child, get stopped() { return stopped; },
    emit: event => child.stdout.write(JSON.stringify(event) + '\n') };
}

for (const provider of ['openai', 'claude', 'grok', 'qwen', 'antigravity']) {
  test(`${provider}: failed work cannot release the parent through a false completion event or saved record`, async t => {
    const h = harness(), chunks = [];
    t.after(() => h.runner.stopChat());
    const first = h.runner.runChat(payload(provider, 'pending-parent'), chunk => chunks.push(chunk));
    await h.launched;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    h.emit({ type: 'subagent', requestId: 'pending-parent', subagent: { id: 'failed-child', status: 'failed', nativeStatus: 'failed', title: 'Aspettatore e Salutatore' } });
    h.emit({ type: 'result', requestId: 'pending-parent', result: { ok: true } });
    await first;
    h.emit({ type: 'session', requestId: 'pending-parent', status: 'idle' });
    for (const {summary} of resolutionCases.filter(item => !item.allowed)) {
      h.emit({ type: 'subagent_resolution', requestId: 'pending-parent', resolution: resolved('failed-child', summary, 'failed') });
      h.emit({ type: 'subagent', requestId: 'pending-parent', subagent: { id: 'failed-child', status: 'completed', nativeStatus: 'failed', resolution: resolved('failed-child', summary, 'failed') } });
    }
    t.mock.timers.tick(61000);
    assert.equal(h.runner.hasBackgroundWork(), true);
    assert.equal(h.stopped, 0);
    assert.equal(chunks.filter(chunk => chunk.stream === 'subagent_resolution').length, 0);
    h.emit({ type: 'subagent_resolution', requestId: 'pending-parent', resolution: resolved('failed-child', 'Parent completed and verified the assignment elsewhere.', 'failed') });
    assert.equal(h.runner.hasBackgroundWork(), false);
    assert.equal(chunks.filter(chunk => chunk.stream === 'subagent_resolution').length, 1);
  });

  test(`${provider}: running child records protect against a failed parent and premature idle`, async t => {
    const h = harness(), chunks = [];
    t.after(() => h.runner.stopChat());
    const first = h.runner.runChat(payload(provider, 'failed-parent'), chunk => chunks.push(chunk));
    await h.launched;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    h.emit({ type: 'subagent', requestId: 'failed-parent', subagent: { id: 'working-child', status: 'running', title: 'Verificare il risultato' } });
    h.emit({ type: 'result', requestId: 'failed-parent', result: { ok: false, detail: 'Parent response failed.' } });
    assert.equal((await first).ok, false);
    h.emit({ type: 'session', requestId: 'failed-parent', status: 'idle' });
    t.mock.timers.tick(61000);
    assert.equal(h.stopped, 0, 'a parent failure or idle marker cannot terminate a known running child');
    assert.equal(h.runner.hasBackgroundWork(), true);
    assert.equal(chunks.filter(chunk => chunk.stream === 'session').at(-1).status, 'background');
    const changed = await h.runner.runChat({ ...payload(provider, 'new-config'), model: 'different' });
    assert.equal(changed.followupRejected, true);
    assert.equal(h.stopped, 0);
    h.emit({ type: 'subagent', requestId: 'failed-parent', subagent: { id: 'working-child', status: 'completed', output: 'Verifica completata.' } });
    assert.equal(h.runner.hasBackgroundWork(), true, 'native completion awaits parent verification');
    h.emit({ type: 'subagent_resolution', requestId: 'failed-parent', resolution: resolved('working-child', 'Verified') });
    assert.equal(h.runner.hasBackgroundWork(), false);
    assert.ok(chunks.some(chunk => chunk.subagent?.output === 'Verifica completata.'));
    assert.equal(chunks.filter(chunk => chunk.stream === 'session').at(-1).status, 'idle');
    t.mock.timers.tick(2021);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.stopped, 1);
  });

  test(`${provider}: background commands keep the original reply route until the parent finishes reacting`, async t => {
    const h = harness(), chunks = [];
    t.after(() => h.runner.stopChat());
    const first = h.runner.runChat(payload(provider, 'command-owner'), chunk => chunks.push(chunk));
    await h.launched;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    h.emit({ type: 'chunk', requestId: 'command-owner', text: 'Operazione avviata.' });
    h.emit({ type: 'session', requestId: 'command-owner', status: 'background' });
    h.emit({ type: 'result', requestId: 'command-owner', result: { ok: true } });
    assert.equal((await first).stdout, 'Operazione avviata.');
    for (let index = 0; index < 7; index++) {
      const requestId = 'command-followup-' + index;
      const result = h.runner.runChat(payload(provider, requestId), chunk => chunks.push(chunk));
      h.emit({ type: 'followup_ack', requestId, ok: true, accepted: true });
      h.emit({ type: 'result', requestId, result: { ok: true } });
      h.emit({ type: 'session', requestId, status: 'background' });
      assert.equal((await result).ok, true);
    }
    t.mock.timers.tick(61000);
    assert.equal(h.stopped, 0, 'a silent shell task must not expire with the parent response');
    // Native task completion is followed by provider reasoning/tool calls.
    // The engine keeps background set until the autonomous root result.
    h.emit({ type: 'chunk', requestId: 'command-owner', text: '\nNotifica ricevuta.' });
    t.mock.timers.tick(12000);
    assert.equal(h.stopped, 0, 'the parent reaction must survive more than the idle grace period');
    h.emit({ type: 'chunk', requestId: 'unknown-request', text: 'Must be ignored.' });
    h.emit({ type: 'chunk', requestId: 'command-owner', text: '\nRisultato verificato.' });
    h.emit({ type: 'result', requestId: 'command-owner', result: { ok: true, output: 'Risultato verificato.' } });
    const late = chunks.filter(chunk => chunk.stream === 'stdout' && chunk.late);
    assert.deepEqual(late.map(chunk => [chunk.requestId, chunk.text]), [
      ['command-owner', '\nNotifica ricevuta.'], ['command-owner', '\nRisultato verificato.'],
    ]);
    assert.equal(chunks.filter(chunk => chunk.stream === 'subagent').length, 0);
    h.emit({ type: 'session', requestId: 'command-owner', status: 'idle' });
    h.emit({ type: 'session', requestId: 'command-owner', status: 'closed' });
    h.emit({ type: 'chunk', requestId: 'command-owner', text: 'Must not arrive after closure.' });
    t.mock.timers.tick(2021);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.stopped, 1);
    assert.equal(chunks.filter(chunk => chunk.stream === 'stdout').length, 3);
  });

  test(`${provider}: a silent background child survives 60 seconds and retains its original callback across seven turns`, async t => {
    const h = harness(), chunks = [];
    t.after(() => h.runner.stopChat());
    const first = h.runner.runChat(payload(provider, 'first'), chunk => chunks.push(chunk));
    await h.launched;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    h.emit({ type: 'subagent', requestId: 'first', subagent: { id: 'native-child', aliases: ['/root/greeting'], status: 'running', title: 'Saluto ritardato' } });
    h.emit({ type: 'result', requestId: 'first', result: { ok: true } });
    h.emit({ type: 'session', requestId: 'first', status: 'background' });
    assert.equal((await first).ok, true);
    for (let index = 0; index < 7; index++) {
      const requestId = 'followup-' + index;
      const result = h.runner.runChat(payload(provider, requestId), chunk => chunks.push(chunk));
      h.emit({ type: 'followup_ack', requestId, ok: true, accepted: true });
      h.emit({ type: 'result', requestId, result: { ok: true } });
      h.emit({ type: 'session', requestId, status: 'background' });
      assert.equal((await result).ok, true);
    }
    // An administrative resolution never means that the native process ended.
    h.emit({ type: 'subagent_resolution', requestId: 'followup-6', resolution: resolved('native-child', 'Parent verified the assignment', 'running') });
    t.mock.timers.tick(61000);
    assert.equal(h.stopped, 0);
    const incompatible = await h.runner.runChat({ ...payload(provider, 'changed-provider'), model: 'different' });
    assert.equal(incompatible.followupRejected, true);
    assert.equal(h.stopped, 0);
    h.emit({ type: 'subagent', requestId: 'followup-6', subagent: { id: 'native-child', aliases: ['/root/greeting'], status: 'completed', answerText: 'Ciao dopo 60 secondi!' } });
    const greeting = chunks.find(chunk => chunk.subagent?.answerText);
    assert.equal(greeting?.requestId, 'first');
    assert.equal(greeting.subagent.answerText, 'Ciao dopo 60 secondi!');
    h.emit({ type: 'session', requestId: 'followup-6', status: 'idle' });
    assert.ok(chunks.some(chunk => chunk.requestId === 'first' && chunk.stream === 'session' && chunk.status === 'idle'));
    t.mock.timers.tick(2021);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.stopped, 1);
  });
}

test('Stop discards late autonomous command replies while process termination is pending', async t => {
  const child = new EventEmitter(), chunks = [];
  for (const key of ['stdin', 'stdout', 'stderr']) child[key] = new PassThrough();
  let ready, releaseStop;
  const launched = new Promise(resolve => { ready = resolve; });
  const runner = createLiveChatRunner({ resolvePython: async () => process.execPath,
    spawn: () => { ready(); return child; },
    terminateTree: async () => { await new Promise(resolve => { releaseStop = resolve; }); child.emit('close', 0); } });
  t.after(() => { releaseStop?.(); return runner.stopChat(); });
  const emit = event => child.stdout.write(JSON.stringify(event) + '\n');
  const first = runner.runChat(payload('claude', 'shell-owner'), chunk => chunks.push(chunk));
  await launched;
  emit({ type: 'session', requestId: 'shell-owner', status: 'background' });
  emit({ type: 'result', requestId: 'shell-owner', result: { ok: true } });
  await first;
  const stop = runner.stopChat('shell-owner');
  await new Promise(resolve => setImmediate(resolve));
  emit({ type: 'chunk', requestId: 'shell-owner', text: 'Late answer during Stop.' });
  releaseStop();
  assert.equal((await stop).stopped, true);
  assert.equal(chunks.some(chunk => chunk.stream === 'stdout'), false);
  assert.ok(chunks.some(chunk => chunk.stream === 'session' && chunk.status === 'closed'));
});

test('administrative completion cannot release a running native child before its actual terminal status', async t => {
  const h = harness(), chunks = [];
  t.after(() => h.runner.stopChat());
  const first = h.runner.runChat(payload('claude', 'parent'), chunk => chunks.push(chunk));
  await h.launched;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const child = {id:'resolved-child',status:'completed',resolution:resolved('resolved-child','Reviewed by parent','running')};
  h.emit({type:'subagent',requestId:'parent',subagent:child});
  h.emit({type:'result',requestId:'parent',result:{ok:true}});
  await first;
  h.emit({type:'session',requestId:'parent',status:'idle'});
  t.mock.timers.tick(61000);
  assert.equal(h.runner.hasBackgroundWork(),true,'legacy resolved record still runs natively');
  h.emit({type:'subagent',requestId:'parent',subagent:{...child,nativeStatus:'running'}});
  t.mock.timers.tick(61000);
  assert.equal(h.stopped,0);
  h.emit({type:'subagent',requestId:'parent',subagent:{...child,nativeStatus:'completed',output:'Finished natively.'}});
  assert.equal(h.runner.hasBackgroundWork(),false);
  assert.ok(chunks.some(chunk=>chunk.subagent?.output==='Finished natively.'));
  t.mock.timers.tick(2021);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(h.stopped,1);
});

test('shutdown intentions cannot kill a running child, but native closure still releases the session', async t => {
  const h = harness(), chunks = [];
  t.after(() => h.runner.stopChat());
  const first = h.runner.runChat(payload('claude','parent'), chunk => chunks.push(chunk));
  await h.launched;
  t.mock.timers.enable({apis:['setTimeout']});
  h.emit({type:'subagent',requestId:'parent',subagent:{id:'still-running',status:'running'}});
  h.emit({type:'result',requestId:'parent',result:{ok:true,sessionClosed:true}});
  await first;
  h.emit({type:'session',requestId:'parent',status:'closing'});
  t.mock.timers.tick(61000);
  assert.equal(h.stopped,0);
  assert.equal(h.runner.hasBackgroundWork(),true);
  h.emit({type:'chunk',requestId:'parent',text:'Risposta ancora valida prima della chiusura.'});
  assert.ok(chunks.some(chunk=>chunk.late&&chunk.text==='Risposta ancora valida prima della chiusura.'));
  h.emit({type:'session',requestId:'parent',status:'closed'});
  assert.equal(h.runner.hasBackgroundWork(),false);
  assert.ok(chunks.some(chunk=>chunk.subagent?.status==='failed'));
  t.mock.timers.tick(2021);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(h.stopped,1);
});

test('Stop during background work reports interruption and releases renderer retention', async t => {
  const h = harness(), chunks = [];
  t.after(() => h.runner.stopChat());
  const result = h.runner.runChat(payload('qwen', 'first'), chunk => chunks.push(chunk));
  await h.launched;
  h.emit({ type: 'subagent', requestId: 'first', subagent: { id: 'sleeping-child', status: 'running', title: 'Attesa' } });
  h.emit({ type: 'result', requestId: 'first', result: { ok: true } });
  h.emit({ type: 'session', requestId: 'first', status: 'background' });
  await result;
  assert.equal((await h.runner.stopChat('first')).stopped, true);
  assert.ok(chunks.some(chunk => chunk.subagent?.status === 'waiting' && /stopped/.test(chunk.subagent.failureReason)));
  assert.ok(chunks.some(chunk => chunk.stream === 'session' && chunk.status === 'closed'));
});

test('a reused canonical task path does not route a new native child to an older request', async t => {
  const h = harness(), chunks = [];
  t.after(() => h.runner.stopChat());
  const first = h.runner.runChat(payload('openai', 'first'), chunk => chunks.push(chunk));
  await h.launched;
  h.emit({ type: 'subagent', requestId: 'first', subagent: { id: 'child-old', aliases: ['/root/greeting'], status: 'running' } });
  h.emit({ type: 'result', requestId: 'first', result: { ok: true } });
  h.emit({ type: 'session', requestId: 'first', status: 'background' });
  await first;
  const second = h.runner.runChat(payload('openai', 'second'), chunk => chunks.push(chunk));
  h.emit({ type: 'followup_ack', requestId: 'second', ok: true, accepted: true });
  h.emit({ type: 'subagent', requestId: 'second', subagent: { id: 'child-new', aliases: ['/root/greeting'], status: 'running' } });
  h.emit({ type: 'subagent', requestId: 'second', subagent: { id: 'child-old', aliases: ['/root/greeting'], status: 'completed' } });
  h.emit({ type: 'result', requestId: 'second', result: { ok: true } });
  await second;
  assert.equal(chunks.find(chunk => chunk.subagent?.id === 'child-new')?.requestId, 'second');
  assert.equal(chunks.find(chunk => chunk.subagent?.id === 'child-old' && chunk.subagent.status === 'completed')?.requestId, 'first');
});

test('background permission replies keep the original request and cannot be approved after native completion', async t => {
  const h = harness(), chunks = [], inputs = [];
  h.child.stdin.on('data', data => inputs.push(JSON.parse(String(data))));
  t.after(() => h.runner.stopChat());
  const result = h.runner.runChat(payload('qwen', 'first'), chunk => chunks.push(chunk));
  await h.launched;
  h.emit({ type: 'result', requestId: 'first', result: { ok: true } });
  h.emit({ type: 'session', requestId: 'first', status: 'background' });
  await result;
  const interactionId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  h.emit({ type: 'interaction', requestId: 'first', interaction: { id: interactionId, status: 'pending', kind: 'permission', title: 'Run sleep' } });
  assert.equal(chunks.find(chunk => chunk.stream === 'interaction')?.requestId, 'first');
  assert.equal((await h.runner.respondChatInteraction({ requestId: 'first', interactionId, decision: 'allow' })).ok, true);
  assert.ok(inputs.some(input => input.type === 'interaction_response' && input.requestId === 'first'));
  h.emit({ type: 'interaction', requestId: 'first', interaction: { id: interactionId, status: 'pending', kind: 'permission', title: 'Late request' } });
  h.emit({ type: 'session', requestId: 'first', status: 'idle' });
  assert.equal((await h.runner.respondChatInteraction({ requestId: 'first', interactionId, decision: 'allow' })).ok, false);
});

test('a native parent reply after child completion reaches the finished message without duplicating the initial result', async t => {
  const h = harness(), chunks = [];
  t.after(() => h.runner.stopChat());
  const result = h.runner.runChat(payload('qwen', 'first'), chunk => chunks.push(chunk));
  await h.launched;
  h.emit({ type: 'chunk', requestId: 'first', text: 'Started the child.' });
  h.emit({ type: 'result', requestId: 'first', result: { ok: true } });
  h.emit({ type: 'session', requestId: 'first', status: 'background' });
  assert.equal((await result).stdout, 'Started the child.');
  h.emit({ type: 'session', requestId: 'first', status: 'idle' });
  h.emit({ type: 'chunk', requestId: 'first', text: ' Ciao dopo 60 secondi!' });
  h.emit({ type: 'session', requestId: 'first', status: 'closed' });
  h.emit({ type: 'chunk', requestId: 'first', text: 'Unreachable stale answer.' });
  assert.equal(chunks.filter(chunk => chunk.stream === 'stdout').map(chunk => chunk.text).join(''),
    'Started the child. Ciao dopo 60 secondi!');
  assert.equal(chunks.find(chunk => chunk.text === ' Ciao dopo 60 secondi!').late, true);
});

test('native closure marks unfinished children before releasing callbacks and still has a shutdown watchdog', async t => {
  const h = harness(), chunks = [];
  t.after(() => h.runner.stopChat());
  const result = h.runner.runChat(payload('grok', 'first'), chunk => chunks.push(chunk));
  await h.launched;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  h.emit({ type: 'subagent', requestId: 'first', subagent: { id: 'unfinished-child', title: 'Verificare la chiusura nativa', status: 'running' } });
  h.emit({ type: 'result', requestId: 'first', result: { ok: true } });
  h.emit({ type: 'session', requestId: 'first', status: 'background' });
  await result;
  h.emit({ type: 'session', requestId: 'first', status: 'closed' });
  const failedAt = chunks.findIndex(chunk => chunk.subagent?.status === 'failed');
  assert.ok(failedAt >= 0);
  assert.equal(chunks.findIndex(chunk => chunk.stream === 'session' && chunk.status === 'closed'), -1,
    'the native marker cannot release the renderer before engine cleanup');
  t.mock.timers.tick(2021);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.stopped, 1);
  const closedAt = chunks.findIndex(chunk => chunk.stream === 'session' && chunk.status === 'closed');
  assert.ok(failedAt < closedAt);
  assert.equal(chunks.filter(chunk => chunk.subagent?.status === 'failed').length, 1);
});

for (const mode of ['compact', 'provider_compact']) for (const nativeMarker of [true, false]) {
  test(`${mode} preserves the parent while background subagents remain (${nativeMarker ? 'native marker' : 'running record'})`, async t => {
    const launches = [], stops = [], chunks = [];
    const emit = (child, event) => child.stdout.write(JSON.stringify(event) + '\n');
    const runner = createChatRunner({ resolvePython: async () => process.execPath,
      spawn: () => {
        const child = new EventEmitter();
        for (const name of ['stdout', 'stderr', 'stdin']) child[name] = new PassThrough();
        child.exitCode = null;
        launches.push(child);
        child.stdin.on('data', line => {
          const input = JSON.parse(String(line));
          if (input.mode) {
            emit(child, { type: 'result', requestId: input.requestId, result: { ok: true, output: 'Compacted' } });
            child.exitCode = 0;
            child.emit('close', 0);
          } else {
            emit(child, { type: 'subagent', requestId: input.requestId,
              subagent: { id: 'waiting-child', status: 'running' } });
            emit(child, { type: 'result', requestId: input.requestId, result: { ok: true } });
            emit(child, { type: 'session', requestId: input.requestId, status: nativeMarker ? 'background' : 'idle' });
          }
        });
        return child;
      },
      terminateTree: async child => { stops.push(child); child.exitCode = 0; child.emit('close', 0); },
    });
    t.after(() => runner.stopChat());
    assert.equal((await runner.runChat({ ...payload('qwen', 'parent'), liveSession: true }, event => chunks.push(event))).ok, true);
    const blocked = await runner.runChat({ ...payload('qwen', 'blocked'), mode, liveSession: true });
    assert.equal(blocked.ok, mode === 'compact');
    if (mode === 'provider_compact') assert.equal(blocked.followupRejected, true);
    assert.equal(launches.length, mode === 'compact' ? 2 : 1,
      'manual summarization uses an independent engine; native compaction stays blocked');
    assert.equal(stops.length, 0, 'the background provider must remain alive');
    assert.ok(!chunks.some(event => event.subagent?.status === 'failed'));
    emit(launches[0], { type: 'subagent', requestId: 'parent', subagent: { id: 'waiting-child', status: 'completed', answerText: 'Ciao!' } });
    emit(launches[0], { type: 'subagent_resolution', requestId: 'parent', resolution: resolved('waiting-child', 'Verified result') });
    emit(launches[0], { type: 'session', requestId: 'parent', status: 'idle' });
    const allowed = await runner.runChat({ ...payload('qwen', 'allowed'), mode, liveSession: true });
    assert.equal(allowed.ok, true);
    assert.equal(allowed.output, 'Compacted');
    assert.equal(launches.length, mode === 'compact' ? 3 : 2);
    assert.deepEqual(stops, mode === 'compact' ? [] : [launches[0]]);
  });
}
