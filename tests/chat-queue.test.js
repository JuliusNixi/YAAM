const test = require('node:test');
const assert = require('node:assert/strict');
const { createQueue } = require('../src/renderer/js/chat-queue');
const { buildPrompt, buildFollowupPrompt } = require('../src/renderer/js/chat-context');
const fs = require('node:fs');
const vm = require('node:vm');
const tick = () => new Promise(resolve => setImmediate(resolve));
function setup() {
  const started = [], finished = [], aborted = [], followed = [], pending = new Map();
  let completionGate;
  const queue = createQueue({
    run(entry, id) { started.push(entry); return new Promise(resolve => pending.set(id, resolve)); },
    abort(id) { aborted.push(id); pending.get(id)({ ok: false, cancelled: true }); },
    async followup(entry, id, activeRequestId) { followed.push({entry,id,activeRequestId}); return {ok:true,accepted:true}; },
    async complete(entry, result) { finished.push([entry, result]); if (completionGate) await completionGate; },
  });
  return {queue, started, finished, aborted, followed,
    end: result => pending.get(queue.state().active.requestId)(result || {ok:true}),
    holdComplete: promise => completionGate = promise,
  };
}
const entry = (id, conversation = 'A') => ({id, conversation, text:id});

test('offline queues retain entries, reject forced and scheduled sends, and preserve explicit holds', async () => {
  let available = false;
  const calls = [];
  const queue = createQueue({ canDispatch: () => available,
    run: async item => { calls.push(item.id); return { ok: true }; } });
  queue.enqueue(entry('first'));
  queue.enqueue(entry('second'));
  await tick();
  assert.equal(await queue.force('second'), false);
  assert.equal(queue.startScheduled(entry('third')), false);
  assert.deepEqual(calls, []);
  assert.equal(queue.state().paused, false);
  assert.deepEqual(queue.state().pending.map(row => row.id), ['first', 'second']);
  queue.hold();
  available = true;
  queue.schedule();
  await tick();
  assert.deepEqual(calls, []);
  queue.release();
  await tick();
  assert.deepEqual(calls, ['first', 'second']);
});

test('linked replies respect pause, bypass unrelated mail, and retry a rejected steer only as a separate turn', async () => {
  const started = [], attempted = [], errors = [];
  let finish;
  const queue = createQueue({
    run(entry) { started.push(entry.id); return new Promise(resolve => { finish = resolve; }); },
    isLinkedReply: (entry, task) => entry.transfer?.replyTo === task.entry.id,
    followup: async entry => { attempted.push(entry.id); return { ok: false, detail: 'turn ended' }; },
    error: error => errors.push(error.message),
  });
  queue.enqueue(entry('active')); await tick();
  queue.enqueue({ ...entry('unrelated'), transfer: { replyTo: 'older' } });
  queue.hold();
  queue.enqueue({ ...entry('answer'), transfer: { replyTo: 'active' } });
  await tick(); assert.deepEqual(attempted, []);
  queue.release(); await tick(); queue.schedule(); await tick();
  assert.deepEqual(attempted, ['answer']); assert.deepEqual(errors, ['turn ended']);
  finish({ ok: true }); await tick(); finish({ ok: true }); await tick();
  assert.deepEqual(started, ['active', 'unrelated', 'answer']);
  finish({ ok: true }); await tick(); assert.equal(queue.state().active, null);
});

test('FIFO waits for completion/persistence and never overlaps requests', async () => {
  const h = setup();
  let release;
  h.holdComplete(new Promise(resolve => release = resolve));
  h.queue.enqueue(entry('one')); h.queue.enqueue(entry('two')); h.queue.enqueue(entry('three'));
  await tick(); assert.deepEqual(h.started.map(e => e.id), ['one']);
  h.end(); await tick(); assert.equal(h.started.length, 1);
  release(); await tick(); assert.deepEqual(h.started.map(e => e.id), ['one','two']);
  h.end(); await tick(); h.end(); await tick();
  assert.equal(h.queue.state().active, null);
  assert.deepEqual(h.finished.map(([e]) => e.id), ['one','two','three']);
});

test('Stop interrupts only the current message and pauses the waiting ones like the pause button', async () => {
  const h = setup();
  h.queue.enqueue(entry('one')); h.queue.enqueue(entry('two')); await tick();
  await h.queue.stop(); await tick();
  assert.equal(h.aborted.length, 1);
  assert.equal(h.finished[0][1].cancelled, true);
  assert.equal(h.queue.state().paused, true);
  assert.equal(h.queue.state().held, true, 'waiting messages are paused explicitly');
  assert.equal(h.queue.state().active, null);
  assert.deepEqual(h.queue.state().pending.map(e => e.id), ['two']);
  h.queue.resume(); await tick();
  assert.equal(h.started.length, 1, 'a new message would only join the paused queue');
  h.queue.release(); await tick(); assert.equal(h.started[1].id, 'two');
  h.end(); await tick();
  // With nothing waiting, Stop leaves the queue ready for the next message.
  h.queue.enqueue(entry('three')); await tick();
  await h.queue.stop(); await tick();
  assert.deepEqual([h.queue.state().paused, h.queue.state().held], [false, false]);
  h.queue.enqueue(entry('four')); await tick();
  assert.deepEqual(h.started.map(e => e.id), ['one', 'two', 'three', 'four']);
  h.end(); await tick();
  // Deleting a conversation stops without pausing what it is about to discard.
  h.queue.enqueue(entry('five')); h.queue.enqueue(entry('six')); await tick();
  await h.queue.stop({ hold: false }); await tick();
  assert.deepEqual([h.queue.state().paused, h.queue.state().held], [true, false]);
  assert.equal(h.aborted.length, 3);
});

test('a force-send that misses the turn boundary drains once through FIFO', async () => {
  const started = [];
  let finish, acknowledge;
  const queue = createQueue({
    run: item => { started.push(item.id); return new Promise(resolve => { finish = resolve; }); },
    followup: () => new Promise(resolve => { acknowledge = resolve; }),
  });
  queue.enqueue(entry('first')); queue.enqueue(entry('second')); await tick();
  const sending = queue.force('second');
  await tick();
  finish({ok:true});
  await tick();
  assert.deepEqual(started, ['first']);
  acknowledge({ok:false, turnEnded:true});
  assert.equal(await sending, false);
  await tick();
  assert.deepEqual(started, ['first', 'second']);
  assert.deepEqual(queue.state().pending, []);
  finish({ok:true});
  await tick();
});

test('force-send steers the active request without aborting it and preserves the rest', async () => {
  const h = setup();
  for (const id of ['one','two','three','four']) h.queue.enqueue(entry(id));
  await tick(); await h.queue.force('three'); await tick();
  assert.deepEqual(h.started.map(e => e.id), ['one']);
  assert.deepEqual(h.followed.map(item => item.entry.id), ['three']);
  assert.equal(h.followed[0].activeRequestId, h.queue.state().active.requestId);
  assert.equal(h.aborted.length, 0);
  assert.equal(h.finished.length, 0);
  assert.deepEqual(h.queue.state().pending.map(e => e.id), ['two','four']);
  h.end(); await tick(); h.end(); await tick(); h.end(); await tick();
  assert.deepEqual(h.started.map(e => e.id), ['one','two','four']);
});

test('rapid Send now clicks steer the same turn in click order, once per selected row', async () => {
  const calls = [];
  const queue = createQueue({
    run: () => new Promise(() => {}),
    followup: (item, id, target) => new Promise(resolve => calls.push({item, id, target, resolve})),
  });
  for (const id of ['root','ordinary','a','b','c','/command']) queue.enqueue(entry(id));
  await tick();
  const target = queue.state().active.requestId;
  queue.hold();
  const sends = ['b','c','a'].map(id => queue.force(id));
  await tick();
  assert.deepEqual(calls.map(call => call.item.id), ['b']);
  assert.equal(queue.state().delivering, 'b');
  assert.deepEqual(queue.state().waiting, ['c','a']);
  for (const id of ['b','c','a']) {
    assert.equal(await queue.force(id), false);
    assert.equal(queue.beginEdit(id), null);
    assert.equal(queue.remove(id), false);
    assert.equal(queue.move(id, 0), false);
  }
  assert.equal(await queue.force('/command'), false);
  assert.equal(queue.move('ordinary', 2), true);
  for (const [i,id] of ['b','c','a'].entries()) {
    assert.equal(calls.length, i + 1);
    assert.equal(calls[i].item.id, id);
    assert.equal(calls[i].target, target);
    assert.equal(queue.state().delivering, id);
    calls[i].resolve({ok:true, accepted:true});
    assert.equal(await sends[i], true);
    await tick();
  }
  assert.equal(new Set(calls.map(call => call.id)).size, 3);
  assert.deepEqual(queue.state().pending.map(item => item.id), ['ordinary','/command']);
  assert.equal(queue.state().held, true);
  assert.equal(queue.state().delivering, null);
  assert.deepEqual(queue.state().waiting, []);
});

for (const outcome of ['finished','uncertain','hold','stop','removed']) {
  test('rapid Send now clicks do not replay outstanding follow-ups after ' + outcome, async () => {
    const calls = [], started = [];
    let finish, acknowledge;
    const queue = createQueue({
      run: item => new Promise(resolve => { started.push(item.id); finish = resolve; }),
      abort: () => { acknowledge({ok:false, cancelled:true}); finish({ok:false, cancelled:true}); },
      followup: item => new Promise(resolve => { calls.push(item.id); acknowledge = resolve; }),
    });
    for (const id of ['root','fifo','first','second']) queue.enqueue(entry(id));
    await tick();
    const first = queue.force('first'), second = queue.force('second');
    await tick();
    assert.deepEqual(queue.state().waiting, ['second']);
    if (outcome === 'finished') {
      finish({ok:true});
      await tick();
      assert.deepEqual(started, ['root']);
      acknowledge({ok:true, accepted:true});
    } else if (outcome === 'uncertain') {
      acknowledge({ok:false, deliveryUncertain:true, detail:'lost confirmation'});
      await assert.rejects(first, /lost confirmation/);
      finish({ok:false});
    } else if (outcome === 'stop') {
      await queue.stop();
    } else {
      if (outcome === 'hold') queue.hold();
      else queue.removeConversation('A');
      assert.equal(await second, false);
      acknowledge({ok:true, accepted:true});
      finish({ok:true});
    }
    if (outcome !== 'uncertain') assert.equal(await first, outcome !== 'stop');
    assert.equal(await second, false);
    await tick();
    assert.deepEqual(calls, ['first']);
    assert.deepEqual(queue.state().waiting, []);
    assert.equal(queue.state().delivering, null);
    assert.deepEqual(started, outcome === 'finished' ? ['root','fifo'] : ['root']);
    const intact = outcome === 'uncertain' || outcome === 'stop';
    assert.equal(queue.state().paused, intact);
    assert.deepEqual(queue.state().pending.map(item => item.id), intact ? ['fifo','first','second'] :
      outcome === 'finished' ? ['second'] : outcome === 'hold' ? ['fifo','second'] : []);
  });
}

test('the explicit pause holds the queue: a new message only joins it, Send now sends one entry, play releases everything', async () => {
  const h = setup();
  h.queue.enqueue(entry('one')); await tick();
  h.queue.enqueue(entry('two'));
  h.queue.hold(); h.queue.hold();
  assert.equal(h.queue.state().held, true);
  assert.equal(h.queue.state().paused, false, 'the safety pause is separate');
  h.end(); await tick();
  assert.equal(h.queue.state().active, null);
  h.queue.resume(); await tick();
  assert.deepEqual(h.started.map(e => e.id), ['one'], 'sending a message keeps the queue paused');
  assert.equal(h.queue.state().held, true);
  h.queue.enqueue(entry('three')); await tick();
  assert.equal(await h.queue.force('three'), true); await tick();
  assert.deepEqual(h.started.map(e => e.id), ['one', 'three'], 'Send now starts the chosen entry');
  assert.equal(h.queue.state().active.entry.id, 'three');
  assert.deepEqual(h.queue.state().pending.map(e => e.id), ['two']);
  h.end(); await tick();
  assert.deepEqual(h.started.map(e => e.id), ['one', 'three'], 'the rest keeps waiting');
  assert.equal(h.queue.state().held, true);
  await h.queue.stop(); await tick();
  assert.equal(h.queue.state().paused, true);
  h.queue.release(); await tick();
  assert.deepEqual([h.queue.state().held, h.queue.state().paused], [false, false], 'play clears both pauses');
  assert.deepEqual(h.started.map(e => e.id), ['one', 'three', 'two']);
  h.end(); await tick();
  assert.equal(h.queue.state().active, null);
  assert.deepEqual(h.finished.map(([e]) => e.id), ['one', 'three', 'two']);
});

test('forcing the last frozen entry keeps the CLI retained through dispatch', async () => {
  const retained = [];
  let finish;
  const queue = createQueue({
    run: () => new Promise(resolve => { finish = resolve; }),
    change: state => retained.push(Boolean(state.active || state.pending.length)),
  });
  queue.enqueue(entry('last'));
  queue.hold();
  await tick();
  await queue.force('last');
  assert.ok(retained.every(Boolean), 'the host must never see an idle, empty queue before dispatch');
  finish({ok:true});
  await tick();
  assert.equal(retained.at(-1), false);
});

test('waiting entries can be moved to another position; the active and delivering ones cannot', async () => {
  const h = setup();
  let changes = 0;
  const queue = createQueue({ run: (entry, id) => new Promise(() => {}), abort() {}, async followup() { return { ok: true, accepted: true }; }, change: () => { changes += 1; } });
  for (const id of ['one', 'two', 'three', 'four']) queue.enqueue(entry(id));
  await tick();
  const ids = () => queue.state().pending.map(e => e.id);
  assert.deepEqual(ids(), ['two', 'three', 'four']);
  const before = changes;
  assert.equal(queue.move('four', 0), true);
  assert.deepEqual(ids(), ['four', 'two', 'three']);
  assert.equal(queue.move('four', 99), true);
  assert.deepEqual(ids(), ['two', 'three', 'four'], 'a large index means last');
  assert.equal(queue.move('two', 1), true);
  assert.deepEqual(ids(), ['three', 'two', 'four']);
  assert.equal(changes, before + 3);
  assert.equal(queue.move('two', 1), true);
  assert.equal(changes, before + 3, 'the same position changes nothing');
  assert.equal(queue.move('one', 0), false, 'the active entry is not in the queue');
  assert.equal(queue.move('missing', 0), false);
  assert.deepEqual(ids(), ['three', 'two', 'four']);
  // Send now on 'three' is being delivered: it keeps its place until acknowledged.
  let acknowledge;
  const holding = createQueue({ run: () => new Promise(() => {}), abort() {}, followup: () => new Promise(resolve => { acknowledge = resolve; }) });
  holding.enqueue(entry('a')); holding.enqueue(entry('b')); holding.enqueue(entry('c')); await tick();
  const delivery = holding.force('b'); await tick();
  assert.equal(holding.move('b', 1), false);
  assert.equal(holding.move('c', 0), true);
  assert.deepEqual(holding.state().pending.map(e => e.id), ['c', 'b']);
  acknowledge({ ok: true, accepted: true }); await delivery; await tick();
  assert.deepEqual(holding.state().pending.map(e => e.id), ['c']);
  void h;
});

test('queue edits reserve their FIFO slot while earlier replies finish and keep ownership', async () => {
  const h = setup();
  const a = {}, b = {};
  for (const id of ['running', 'before', 'edit']) h.queue.enqueue(entry(id,a));
  h.queue.enqueue(entry('keep',b));
  await tick(); const edit = h.queue.beginEdit('edit');
  assert.equal(edit.index,1);
  assert.deepEqual(h.queue.state().pending.map(e => e.id), ['before','edit','keep']);
  h.end(); await tick(); assert.equal(h.started[1].id,'before');
  h.end(); await tick(); assert.equal(h.started.length,2, 'later entries cannot overtake the edit');
  assert.equal(await h.queue.force('edit'),false, 'unfinished changes must be saved first');
  assert.equal(h.queue.beginEdit('keep'),null, 'only one composer edit at a time');
  assert.equal(h.queue.finishEdit({...edit.entry,text:'updated'}),true);
  h.queue.enqueue(entry('delete',a)); assert.ok(h.queue.remove('delete'));
  await tick(); assert.equal(h.started[2].text,'updated');
  assert.equal(h.started[2].conversation,a);
  h.end(); await tick(); assert.equal(h.started[3].conversation,b);
  h.end(); await tick();
});

test('cancel, delete, reorder and explicit Send now release only the intended edited slot', async () => {
  const h = setup();
  for (const id of ['edit','second','third']) h.queue.enqueue(entry(id));
  h.queue.pause();
  const edit = h.queue.beginEdit('edit');
  h.queue.resume(); await tick(); assert.equal(h.started.length,0);
  assert.equal(await h.queue.force('third'),true); await tick();
  assert.equal(h.started[0].id,'third');
  h.end(); await tick(); assert.equal(h.started.length,1);
  assert.equal(h.queue.move('second',0),true); await tick();
  assert.equal(h.started[1].id,'second');
  h.end(); await tick(); assert.equal(h.started.length,2);
  assert.equal(h.queue.finishEdit(edit.entry),true); await tick();
  assert.equal(h.started[2].text,'edit', 'cancel restores the original content');
  h.queue.enqueue(entry('delete')); h.queue.enqueue(entry('last'));
  h.queue.beginEdit('delete'); h.end(); await tick();
  assert.equal(h.started.length,3);
  assert.equal(h.queue.remove('delete'),true); await tick();
  assert.equal(h.started[3].id,'last');
  assert.equal(h.queue.state().editing,null);
  h.end(); await tick();
});

test('saving a reordered edit keeps its current position and a forced delivery cannot be edited or deleted', async () => {
  const h = setup();
  for (const id of ['running','edit','middle','last']) h.queue.enqueue(entry(id));
  await tick(); const edit = h.queue.beginEdit('edit');
  h.queue.move('edit',2);
  assert.equal(h.queue.finishEdit({...edit.entry,text:'saved'}),true);
  assert.deepEqual(h.queue.state().pending.map(e=>e.id),['middle','last','edit']);
  for (let i=0;i<4;i++) { h.end(); await tick(); }
  assert.deepEqual(h.started.map(e=>e.text),['running','middle','last','saved']);
  let acknowledge, finish;
  const q = createQueue({run:()=>new Promise(resolve=>{finish=resolve;}),abort:()=>{},
    followup:()=>new Promise(resolve=>{acknowledge=resolve;})});
  q.enqueue(entry('active')); q.enqueue(entry('delivery')); await tick();
  const forced=q.force('delivery'); await tick();
  assert.equal(q.beginEdit('delivery'),null); assert.equal(q.remove('delivery'),false);
  acknowledge({ok:true,accepted:true}); assert.equal(await forced,true);
  finish({ok:true}); await tick();
});

test('failed run still settles and drains the next message', async () => {
  const seen=[];
  const queue=createQueue({run:async e=>{seen.push(e.id);if(e.id==='bad')throw Error('CLI failed');return {ok:true};},abort:()=>{}});
  queue.enqueue(entry('bad'));queue.enqueue(entry('good')); await tick();
  assert.deepEqual(seen,['bad','good']); assert.equal(queue.state().active,null);
});

test('deleting one conversation removes its queued entries only', async () => {
  const h=setup();
  h.queue.enqueue(entry('a1','A'));h.queue.enqueue(entry('b1','B'));h.queue.enqueue(entry('a2','A'));
  h.queue.pause();
  h.queue.removeConversation('A'); await tick();
  assert.deepEqual(h.queue.state().pending.map(e=>e.id),['b1']);
});

test('an empty queue cannot retain a pause that blocks a later scheduled enqueue', async () => {
  const h = setup();
  h.queue.pause(); h.queue.hold();
  assert.deepEqual([h.queue.state().paused, h.queue.state().held], [false, false]);
  h.queue.enqueue(entry('scheduled'));
  await tick();
  assert.deepEqual(h.started.map(e => e.id), ['scheduled']);
  h.end(); await tick();
});

for (const remove of ['remove', 'take', 'removeConversation', 'force-idle', 'force-active']) {
  test(`emptying a paused queue via ${remove} resets the next batch to active`, async () => {
    const h = setup();
    h.queue.enqueue(entry('running')); await tick();
    h.queue.enqueue(entry('last'));
    h.queue.hold(); h.queue.pause();
    if (remove !== 'force-active') { h.end(); await tick(); }
    if (remove.startsWith('force')) assert.equal(await h.queue.force('last'), true);
    else if (remove === 'removeConversation') h.queue.removeConversation('A');
    else h.queue[remove]('last');
    await tick();
    assert.deepEqual(h.queue.state().pending, []);
    assert.deepEqual([h.queue.state().held, h.queue.state().paused], [false, false]);
    h.queue.enqueue(entry('next')); h.queue.enqueue(entry('after'));
    if (h.queue.state().active) h.end();
    await tick();
    assert.equal(h.started.at(-1).id, 'next');
    h.end(); await tick();
    assert.equal(h.started.at(-1).id, 'after');
    h.end(); await tick();
  });
}

test('context preserves prior turns, files and KB and excludes reasoning/tools/errors', () => {
  const context = { window: {YAAM:{renderContentSync:require('../src/main/content-renderer').renderContentSync}}, console }; vm.createContext(context);
  vm.runInContext(fs.readFileSync(require.resolve('../src/renderer/js/markdown.js'),'utf8'),context);
  vm.runInContext(fs.readFileSync(require.resolve('../src/renderer/js/llm-output.js'),'utf8'),context);
  const old = [
    {role:'user',content:'Mi chiamo Luca',attachments:[{name:'notes.txt',path:'/tmp/notes.txt'}],kb:[{kind:'file',path:'docs/info.md'}]},
    {role:'assistant',content:'<<<YAAM_THINK>>>private thought<<<END_YAAM_THINK>>>\n<<<YAAM_TOOL:mcp>>>secret tool log<<<END_YAAM_TOOL>>>\nCiao Luca!'},
    {role:'assistant',content:'partial answer',status:'cancelled'},
    {role:'assistant',content:'CLI ERROR',status:'error'},
  ];
  const prompt=buildPrompt(old,{text:'Come mi chiamo?',attachments:[{name:'new.txt',path:'/tmp/new.txt'}],kb:[{kind:'file',path:'new.md'}]},context.window.YAAMLlmOutput.answerText);
  assert.match(prompt,/Mi chiamo Luca/); assert.match(prompt,/Ciao Luca!/);
  assert.match(prompt,/partial answer/); assert.match(prompt,/"interrupted": true/);
  assert.doesNotMatch(prompt,/private thought|secret tool log|CLI ERROR|YAAM_TOOL/);
  assert.match(prompt,/\/tmp\/notes.txt/);assert.match(prompt,/\/tmp\/new.txt/);
  assert.match(prompt,/File access follows \[YAAM file access\] above/);
  assert.doesNotMatch(prompt,/Never copy|Each YAAM conversation is private/);
  assert.match(prompt,/docs\/info.md/);assert.match(prompt,/new.md/);
  assert.equal(prompt.match(/Come mi chiamo\?/g).length,1);
  assert.equal(old.length,4);
});

test('long full history is retained without turn truncation',()=>{
  const messages=Array.from({length:80},(_,i)=>({role:i%2?'assistant':'user',content:`turn ${i} `+'x'.repeat(3000)}));
  const prompt=buildPrompt(messages,{text:'last'});
  assert.ok(prompt.length>240000); assert.match(prompt,/turn 0/);assert.match(prompt,/turn 79/);
});

test('original answer text is preferred over parsing a saved transcript',()=>{
  const prompt=buildPrompt([{role:'assistant',content:'a display transcript',answerText:'literal <<<YAAM_TOOL:demo>>> answer'}],{text:'continue'},()=>{throw Error('fallback should not run');});
  assert.match(prompt,/literal <<<YAAM_TOOL:demo>>> answer/);
  assert.doesNotMatch(prompt,/a display transcript/);
});

test('follow-up prompt lists prior turns before the current user message',()=>{
  const context={window:{YAAM:{renderContentSync:require('../src/main/content-renderer').renderContentSync}},console};vm.createContext(context);
  vm.runInContext(fs.readFileSync(require.resolve('../src/renderer/js/markdown.js'),'utf8'),context);
  vm.runInContext(fs.readFileSync(require.resolve('../src/renderer/js/llm-output.js'),'utf8'),context);
  const messages=[
    {role:'user',content:'Mi chiamo Luca'},
    {role:'assistant',content:'<<<YAAM_THINK>>>private thought<<<END_YAAM_THINK>>>\nCiao Luca!',answerText:'',status:'complete'},
    {role:'user',content:'E tu?'},
    {role:'assistant',content:'Sono YAAM.',answerText:'Sono YAAM.',status:'complete'},
    {role:'assistant',content:'still streaming',status:'running'},
  ];
  const prompt=buildPrompt(messages,{text:'Come mi chiamo?'},context.window.YAAMLlmOutput.answerText);
  const history=JSON.parse(prompt.split('Conversation history (JSON):')[1].split('Current user message (JSON):')[0].trim());
  const current=JSON.parse(prompt.split('Current user message (JSON):')[1].trim());
  assert.deepEqual(history.map(item=>[item.role,item.content]),[
    ['user','Mi chiamo Luca'],['assistant','Ciao Luca!'],['user','E tu?'],['assistant','Sono YAAM.'],
  ]);
  assert.equal(current.role,'user');
  assert.equal(current.content,'Come mi chiamo?');
  assert.ok(prompt.indexOf('Conversation history (JSON):')<prompt.indexOf('Current user message (JSON):'));
  assert.equal(prompt.match(/Come mi chiamo\?/g).length,1);
  assert.doesNotMatch(prompt,/private thought|still streaming/);
});

test('empty stored answerText still contributes a cancelled partial reply',()=>{
  const context={window:{YAAM:{renderContentSync:require('../src/main/content-renderer').renderContentSync}},console};vm.createContext(context);
  vm.runInContext(fs.readFileSync(require.resolve('../src/renderer/js/markdown.js'),'utf8'),context);
  vm.runInContext(fs.readFileSync(require.resolve('../src/renderer/js/llm-output.js'),'utf8'),context);
  const prompt=buildPrompt(
    [{role:'assistant',content:'partial answer',answerText:'',status:'cancelled'}],
    {text:'continue'},context.window.YAAMLlmOutput.answerText);
  assert.match(prompt,/partial answer/);
  assert.match(prompt,/"interrupted": true/);
});

test('failed Stop pauses pending requests and exposes the failure',async()=>{
  let finish;
  const queue=createQueue({run:()=>new Promise(resolve=>finish=resolve),abort:async()=>{throw Error('termination failed');}});
  queue.enqueue(entry('one'));queue.enqueue(entry('two'));await tick();
  await assert.rejects(queue.stop(),/termination failed/);
  assert.equal(queue.state().paused,true);
  finish({ok:false});await tick();
  assert.equal(queue.state().active,null);
  assert.equal(queue.state().pending[0].id,'two');
});

test('follow-up payload contains only the new text and its references', () => {
  const prompt = buildFollowupPrompt({text:'> Selected quote\n\nContinue here',
    attachments:[{name:'folder',path:'/original/folder',kind:'folder'}],kb:[{path:'selected/doc.md',kind:'file'}]});
  assert.doesNotMatch(prompt,/Conversation history|Earlier conversation summary/);
  const current = JSON.parse(prompt.split('Current user message (JSON):')[1]);
  assert.equal(current.content,'> Selected quote\n\nContinue here');
  assert.equal(current.attachments[0].path,'/original/folder');
  assert.equal(current.attachments[0].kind,'folder');
  assert.equal(current.knowledgeBase[0].path,'selected/doc.md');
});

test('rejected follow-up remains queued and the running request is untouched', async () => {
  let finish;
  const started = [], aborted = [];
  const queue=createQueue({run:e=>{started.push(e.id);return new Promise(resolve=>finish=resolve);},
    abort:id=>aborted.push(id),followup:async()=>({ok:false,detail:'Provider configuration changed'})});
  queue.enqueue(entry('one'));queue.enqueue(entry('two'));await tick();
  const id=queue.state().active.requestId;
  await assert.rejects(queue.force('two'),/Provider configuration changed/);
  assert.equal(queue.state().active.requestId,id);
  assert.deepEqual(queue.state().pending.map(item=>item.id),['two']);
  assert.deepEqual(aborted,[]);
  finish({ok:true});await tick();
  assert.deepEqual(started,['one','two']);
  finish({ok:true});await tick();
});

test('a crash with uncertain delivery pauses the queue instead of replaying the follow-up',async()=>{
  let finish,ack;const started=[];
  const queue=createQueue({run:e=>{started.push(e.id);return new Promise(resolve=>finish=resolve);},abort:()=>{},
    followup:()=>new Promise(resolve=>ack=resolve)});
  queue.enqueue(entry('original'));queue.enqueue(entry('possibly-delivered'));await tick();
  const force=queue.force('possibly-delivered');await tick();
  ack({ok:false,deliveryUncertain:true,detail:'CLI exited before delivery confirmation'});finish({ok:false});
  await assert.rejects(force,/before delivery confirmation/);await tick();
  assert.deepEqual(started,['original']);assert.equal(queue.state().active,null);assert.equal(queue.state().paused,true);
  assert.deepEqual(queue.state().pending.map(item=>item.id),['possibly-delivered']);
});

test('an ordinary reused turn with uncertain delivery pauses remaining work',async()=>{
  const seen=[];const queue=createQueue({run:async e=>{seen.push(e.id);return {ok:false,deliveryUncertain:true};},abort:()=>{}});
  queue.enqueue(entry('idle-followup'));queue.enqueue(entry('next'));await tick();
  assert.deepEqual(seen,['idle-followup']);assert.equal(queue.state().paused,true);assert.deepEqual(queue.state().pending.map(item=>item.id),['next']);
});

test('delivery locks queue edits and survives completion while the ACK is pending',async()=>{
  let finish,ack;
  const started=[],delivered=[];
  const queue=createQueue({run:e=>{started.push(e.id);return new Promise(resolve=>finish=resolve);},abort:()=>{},
    followup:e=>{delivered.push(e.id);return new Promise(resolve=>ack=resolve);}});
  queue.enqueue(entry('one'));queue.enqueue(entry('two'));queue.enqueue(entry('three'));await tick();
  const force=queue.force('three');await tick();
  assert.equal(queue.state().delivering,'three');
  assert.equal(queue.take('three'),null);assert.equal(await queue.force('three'),false);
  finish({ok:true});await tick();assert.deepEqual(started,['one']);
  ack({ok:true,accepted:true});await force;await tick();
  assert.deepEqual(started,['one','two']);assert.deepEqual(delivered,['three']);
  finish({ok:true});await tick();
});

test('Stop aborts a never-acknowledged delivery immediately and preserves undelivered entries',async()=>{
  let finish,ack;
  const aborted=[];
  const queue=createQueue({run:()=>new Promise(resolve=>finish=resolve),
    abort:id=>{aborted.push(id);ack({ok:false,cancelled:true});finish({ok:false,cancelled:true});},
    followup:()=>new Promise(resolve=>ack=resolve)});
  queue.enqueue(entry('one'));queue.enqueue(entry('two'));queue.enqueue(entry('three'));await tick();
  const force=queue.force('two');await tick();const stop=queue.stop();await tick();
  assert.equal(aborted.length,1);assert.equal(queue.state().paused,true);
  assert.equal(await force,false);await stop;await tick();
  assert.equal(aborted.length,1);assert.equal(queue.state().paused,true);
  assert.deepEqual(queue.state().pending.map(item=>item.id),['two','three']);
});

test('force does not steer compaction and starts an idle queue normally',async()=>{
  const h=setup();h.queue.enqueue({...entry('summary'),kind:'compact'});h.queue.enqueue(entry('two'));await tick();
  assert.equal(await h.queue.force('two'),false);assert.equal(h.aborted.length,0);assert.equal(h.followed.length,0);
  h.queue.pause();h.end();await tick();
  assert.equal(await h.queue.force('two'),true);await tick();assert.equal(h.started.at(-1).id,'two');
  h.end();await tick();
});
