const assert = require("node:assert/strict");
const { test } = require("node:test");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const http = require('node:http');
const {ENV_URL,ENV_TOKEN,ENV_CHILD_TOKEN} = require('../src/main/chat-message-bridge');
const { createChatRunner, createChatRunPool } = require("../src/main/chat-run");

const fixture = String.raw`
const readline = require('node:readline');
let current, idle, held = false;
const emit = value => process.stdout.write(JSON.stringify(value)+'\n');
function armIdle() {
  clearTimeout(idle);
  if(held) return;
  idle = setTimeout(()=>{emit({type:'session',status:'closed'});process.exit(0)},current.idleTimeoutMs || 150);
}
function finish(payload) {
  if(payload.input==='tasks') {
    emit({type:'tasks',requestId:payload.requestId,tasks:[{id:'task-live',text:'Task dal motore per '+payload.requestId,done:false}]});
    emit({type:'tasks',requestId:payload.requestId,tasks:'malformed'});
  }
  emit({type:'chunk',requestId:payload.requestId,text:'answer:'+payload.input+'\n'});
  emit({type:'result',requestId:payload.requestId,result:{ok:true,pid:process.pid,input:payload.input,
    ...(payload.fixtureTerminal?{sessionClosed:true}:{})}});
  if(payload.fixtureTerminal) {
    if(payload.stallOnExit) return;
    setTimeout(()=>{emit({type:'session',status:'closed',requestId:payload.requestId});process.exit(0)},100);
    return;
  }
  emit({type:'session',status:'idle',requestId:payload.requestId,idleTimeoutMs:held?0:(payload.idleTimeoutMs || 150)});
  armIdle();
}
readline.createInterface({input:process.stdin}).on('line',line=>{
  const message=JSON.parse(line);
  if(message.type==='context_control' && message.operation==='native_compact') {
    emit({type:'context_control_result',controlId:message.controlId,result:{ok:true,nativeCompaction:true,
      compactionCompleted:true,focus:message.compactInstructions,pid:process.pid}});
    return;
  }
  if(message.type==='hold_session') { held=message.hold===true; if(current) { emit({type:'session',status:'idle',requestId:current.requestId,idleTimeoutMs:held?0:(current.idleTimeoutMs||150)}); armIdle(); } return; }
  if(message.type==='crash-background') { process.exit(2);return; }
  if(message.type==='release-background') {
    emit({type:'chunk',requestId:current.requestId,text:'Late answer.'});
    emit({type:'result',requestId:current.requestId,result:{ok:true,completedAt:'2026-10-04T15:59:59Z'}});
    emit({type:'subagent',requestId:current.requestId,subagent:{id:'fixture-child',status:'completed',output:'CHILD_DONE'}});
    emit({type:'subagent_resolution',requestId:current.requestId,resolution:{id:'fixture-child',source:'llm',summary:'Parent verified CHILD_DONE.',resolvedAt:'2026-10-04T16:00:00Z',previousStatus:'completed'}});
    emit({type:'session',status:'idle',requestId:current.requestId});
    return;
  }
  if(message.type==='followup') {
    clearTimeout(idle);
    if(message.payload.input==='expire-race' && current.input==='expiry') {
      emit({type:'session',status:'closing',requestId:current.requestId});
      setTimeout(()=>process.exit(0),20);
      return;
    }
    if(message.payload.input==='wait-activation') {
      setTimeout(()=>{
        current=message.payload;
        emit({type:'followup_ack', requestId:current.requestId, activeRequestId:current.requestId, ok:true, accepted:true});
      },30);
      return;
    }
    if(message.payload.input==='reject') {
      emit({type:'followup_ack',requestId:message.payload.requestId,ok:false,errorKey:'Not accepted'});
      return;
    }
    if(message.payload.input==='crash') process.exit(2);
    emit({type:'followup_ack',requestId:message.payload.requestId,activeRequestId:current.requestId,ok:true,accepted:true});
    if(message.immediate) {
      emit({type:'chunk',requestId:current.requestId,text:'steered:'+message.payload.followupPrompt+'\n'});
      setTimeout(()=>finish(current),20);
    } else { current=message.payload; finish(current); }
  } else {
    current=message;
    held=message.holdSession===true;
    emit({type:'chunk',requestId:current.requestId,text:'pid:'+process.pid+'\n'});
    if(current.input==='background') {
      emit({type:'subagent',requestId:current.requestId,subagent:{id:'fixture-child',status:'running',title:'Synthetic child'}});
      emit({type:'session',status:'background',requestId:current.requestId});
      emit({type:'result',requestId:current.requestId,result:{ok:true,pid:process.pid,input:current.input}});
    } else if(current.input!=='hold') finish(current);
  }
});`;

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
function harness(pool = false, overrides = {}) {
  const launches = [], stops = [], environments = [], writes = [];
  const deps = { resolvePython: async () => process.execPath, idleTimeoutMs: 100,
    spawn: (bin, _args, options) => {
      const child = spawn(bin, ["-e", fixture], options);
      const write = child.stdin.write.bind(child.stdin);
      child.stdin.write = (value, ...args) => { writes.push({pid:child.pid,message:JSON.parse(String(value))}); return write(value,...args); };
      launches.push(child); environments.push(options.env); return child;
    }, terminateTree: async child => {
      stops.push(child.pid);
      if (child.exitCode != null || child.signalCode) return;
      const closed = once(child, "close"); child.kill("SIGTERM"); await closed;
    }, ...overrides };
  return { runner: pool ? createChatRunPool(deps) : createChatRunner(deps), launches, stops, environments, writes };
}
const payload = (id, input = id, provider = "openai") => ({ requestId: id, conversationId: "chat-live", provider,
  permissionMode: "ask", model: "model", effort: "high", prompt: "Full reconstructed context: " + input,
  followupPrompt: "Only new message: " + input, input, liveSession: true, kb: [], chatTargets: [] });

test('native compact operates on the same live Claude process without restarting the chat', async t => {
  const h = harness();
  t.after(() => h.runner.stopChat());
  const first = await h.runner.runChat({...payload('original', 'hi', 'claude'), holdSession:true});
  const result = await h.runner.runChat({...payload('compact', '/compact', 'claude'),
    mode:'provider_compact', compactInstructions:"retain l'architettura"});
  assert.equal(first.pid, result.pid);
  assert.equal(result.focus, "retain l'architettura");
  assert.equal(result.compactionCompleted, true);
  assert.equal(h.launches.length, 1);
});

test("native compact cannot reopen history edited since the live turn", async t => {
  const h = harness();
  t.after(() => h.runner.stopChat());
  const turn = {...payload("before", "removed", "claude"), historyVersion: 3, holdSession: true};
  await h.runner.runChat(turn);
  const compact = {...turn, requestId: "compact", mode: "provider_compact", historyVersion: 4};
  assert.equal((await h.runner.runChat(compact)).ok, false);
  assert.ok(!h.writes.some(({message}) => message.operation === "native_compact"));
  const next = await h.runner.runChat({...payload("after", "surviving history", "claude"), historyVersion: 4});
  assert.equal(next.ok, true);
  assert.equal(h.launches.length, 2);
  assert.equal((await h.runner.runChat(compact)).compactionCompleted, true);
});

for (const [axis, value] of Object.entries({provider:'claude',model:'changed-model',effort:'low',
  permissionMode:'openai:never:read-only:user'})) {
  test(`settings ${axis}: locked during idle, reconstructed input after exit`, async t => {
    const h=harness(true,{idleTimeoutMs:250});t.after(()=>h.runner.stopChat());
    const scope={conversationId:'chat-live'},events=[];
    const first=await h.runner.runChat(payload('original'),event=>events.push(event));
    assert.equal(h.runner.hasConversationSession(scope),true);
    assert.equal(h.runner.hasConversationRun(scope),false);
    const next={...payload('changed'),[axis]:value};
    const refused=await h.runner.runChat(next);
    assert.equal(refused.ok,false);
    assert.match(refused.detail,/session to close/);
    assert.equal(h.launches.length,1);
    await once(h.launches[0],'close');
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(h.runner.hasConversationSession(scope),false);
    assert.ok(events.some(event=>event.status==='open'));
    assert.ok(events.some(event=>event.status==='closed'));
    const after=await h.runner.runChat(next);
    assert.equal(after.ok,true);
    assert.notEqual(after.pid,first.pid);
    const request=h.writes.at(-1).message;
    assert.equal(request.type,undefined);
    assert.equal(request[axis],value);
    assert.equal(request.prompt,next.prompt);
  });
}

test('permission changes cannot replace an idle process or change a native control request', async t => {
  const h = harness(true, { idleTimeoutMs: 5000 });
  t.after(() => h.runner.stopChat());
  const first = await h.runner.runChat(payload('first'));
  const next = { ...payload('next'), permissionMode:'openai:never:read-only:user' };
  const result = await h.runner.runChat(next);
  assert.equal(result.ok, false);
  assert.equal(result.followupRejected, true);
  assert.deepEqual(h.stops, []);
  assert.equal(h.launches.length, 1);
  const compact = await h.runner.runChat({...next, mode:'provider_compact'});
  assert.equal(compact.ok, false);
  assert.equal(h.launches.length, 1);
  assert.ok(!h.writes.some(write => write.message.operation === 'native_compact'));
  const followup = await h.runner.runChat(payload('compatible'));
  assert.equal(followup.pid, first.pid);
});

for (const input of ['hold','background']) {
  test('a permission change cannot interrupt ' + input, async t => {
    const h = harness(false, { idleTimeoutMs: 5000 });
    t.after(() => h.runner.stopChat());
    const ready = deferred();
    const first = h.runner.runChat(payload('first', input), event => {
      if (event.stream === 'stdout' && input === 'hold') ready.resolve();
    });
    if (input === 'hold') await ready.promise;
    else await first;
    const result = await h.runner.runChat({ ...payload('other'), permissionMode:'openai:never:read-only:user' });
    assert.equal(result.followupRejected, true);
    assert.deepEqual(h.stops, []);
    assert.equal(h.launches.length, 1);
    await h.runner.stopChat();
    await first;
  });
}

test('an engine already closing finishes cleanup before its successor gets the rebuilt prompt', async t => {
  const h = harness();
  t.after(() => h.runner.stopChat());
  const first = await h.runner.runChat({ ...payload('first'), fixtureTerminal: true });
  const next = { ...payload('second'), prompt: 'Previous user and final answer from the YAAM transcript. Current user.' };
  const second = await h.runner.runChat(next);
  assert.equal(second.ok, true);
  assert.notEqual(second.pid, first.pid);
  assert.equal(h.stops.length, 0);
  assert.equal(h.launches[0].exitCode, 0);
  assert.deepEqual(h.writes.filter(item => item.pid === second.pid).map(item => item.message.prompt), [next.prompt]);
  assert.equal(h.writes.some(item => item.message.type === 'followup'), false);
});

test('Stop cancels a queued fresh request during cleanup without starting another process', async t => {
  const h = harness();
  t.after(() => h.runner.stopChat());
  await h.runner.runChat({ ...payload('first'), fixtureTerminal: true });
  const queued = h.runner.runChat(payload('second'));
  const stopped = await h.runner.stopChat('second');
  assert.equal(stopped.stopped, true);
  assert.equal((await queued).cancelled, true);
  assert.equal(h.launches.length, 1);
});

test('the shutdown watchdog targets only the expired process when a successor is waiting', async t => {
  const h = harness();
  t.after(() => h.runner.stopChat());
  const first = await h.runner.runChat({ ...payload('first'), fixtureTerminal: true, stallOnExit: true });
  const second = await h.runner.runChat(payload('second'));
  assert.equal(second.ok, true);
  assert.notEqual(second.pid, first.pid);
  assert.deepEqual(h.stops, [first.pid]);
});

test('closed protocol message keeps settings locked until the process actually exits',async t=>{
  let child;
  const h=harness(true,{spawn:(bin,_args,options)=>child=spawn(bin,['-e',`
    process.stdin.once('data',()=>{
      console.log(JSON.stringify({type:'result',requestId:'closing',result:{ok:true}}));
      console.log(JSON.stringify({type:'session',status:'closed'}));
      setTimeout(()=>process.exit(0),200);
    });`],options)});
  t.after(()=>h.runner.stopChat());
  const events=[];
  await h.runner.runChat(payload('closing'),event=>events.push(event));
  await new Promise(resolve=>setTimeout(resolve,30));
  assert.equal(h.runner.hasConversationSession({conversationId:'chat-live'}),true);
  assert.equal(events.some(event=>event.status==='closed'),false);
  await once(child,'close');await new Promise(resolve=>setImmediate(resolve));
  assert.equal(h.runner.hasConversationSession({conversationId:'chat-live'}),false);
  assert.equal(events.filter(event=>event.status==='closed').length,1);
});

test('failed startup releases the settings lock',async()=>{
  const events=[];
  const h=harness(true,{resolvePython:async()=>null});
  const result=await h.runner.runChat(payload('failed'),event=>events.push(event));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(result.ok,false);
  assert.equal(h.runner.hasConversationSession({conversationId:'chat-live'}),false);
  assert.deepEqual(events.filter(event=>event.stream==='session').map(event=>event.status),['open','closed']);
});

for (const provider of ["openai", "claude", "grok", "antigravity", "qwen"]) {
  test(`${provider}: queued slash after idle is dispatched as a fresh engine request`, async t => {
    const h=harness();t.after(()=>h.runner.stopChat());
    const first=await h.runner.runChat(payload('before-slash','one',provider));
    const command=payload('slash','/help',provider);
    const result=await h.runner.runChat(command);
    assert.equal(result.ok,true);
    assert.notEqual(result.pid,first.pid);
    assert.equal(h.launches.length,2);
    const sent=h.writes.filter(item=>item.message.requestId==='slash'||item.message.payload?.requestId==='slash');
    assert.equal(sent.length,1);
    assert.equal(sent[0].message.type,undefined);
    assert.equal(sent[0].message.input,'/help');
    assert.equal(sent[0].message.prompt,command.prompt);
    assert.equal(sent[0].message.provider,provider);
  });
  test(`${provider}: immediate slash is rejected without writing to the active CLI`, async t => {
    const h=harness();t.after(()=>h.runner.stopChat());const ready=deferred();
    const active=h.runner.runChat(payload('active','hold',provider),chunk=>{if(chunk.stream==='stdout')ready.resolve();});
    await ready.promise;
    const before=h.writes.length;
    const immediate=await h.runner.followupChat(payload('slash','/help',provider));
    const queuedWhileBusy=await h.runner.runChat(payload('slash-queued','/help',provider));
    assert.equal(immediate.followupRejected,true);
    assert.equal(queuedWhileBusy.followupRejected,true);
    assert.equal(h.writes.length,before);
    assert.equal(h.stops.length,0);
    await h.runner.followupChat(payload('finish','finish',provider));
    assert.equal((await active).ok,true);
  });
  test(`${provider}: slash waits for background child output before starting a fresh engine`, async t => {
    const h=harness();t.after(()=>h.runner.stopChat());const chunks=[];
    const first=await h.runner.runChat(payload('parent','background',provider),chunk=>chunks.push(chunk));
    assert.ok(chunks.some(chunk=>chunk.stream==='session'&&chunk.status==='background'));
    const pending=h.runner.runChat(payload('slash','/help',provider));
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(h.launches.length,1);assert.equal(h.stops.length,0);
    assert.equal(h.writes.some(item=>item.message.payload?.requestId==='slash'),false);
    h.launches[0].stdin.write(JSON.stringify({type:'release-background'})+'\n');
    const result=await pending;
    assert.equal(result.ok,true);assert.notEqual(result.pid,first.pid);
    assert.ok(chunks.some(chunk=>chunk.requestId==='parent'&&chunk.stream==='completion'&&chunk.completedAt==='2026-10-04T15:59:59Z'));
    assert.ok(chunks.some(chunk=>chunk.requestId==='parent'&&chunk.stream==='subagent'&&chunk.subagent.output==='CHILD_DONE'));
    assert.equal(chunks.some(chunk=>chunk.subagent?.status==='failed'),false);
    assert.equal(h.launches.length,2);
  });
}

test('Stop cancels a pending slash promptly while preserving its background child', async t => {
  const h=harness();t.after(()=>h.runner.stopChat());const chunks=[];
  await h.runner.runChat(payload('parent','background'),chunk=>chunks.push(chunk));
  let settled=false;
  const pending=h.runner.runChat(payload('pending-slash','/help')).then(result=>{settled=true;return result;});
  const stopped=await h.runner.stopChat('pending-slash');
  await new Promise(resolve=>setImmediate(resolve));
  const stoppedBeforeChild=settled;
  const childStillRunning=h.launches[0].exitCode===null&&!chunks.some(chunk=>chunk.subagent?.status==='failed');
  h.launches[0].stdin.write(JSON.stringify({type:'release-background'})+'\n');
  const result=await pending;
  // Check after release so a regression does not leak the synthetic child.
  assert.equal(stopped.stopped,true);
  assert.equal(stoppedBeforeChild,true,'Stop must not wait for delegated work to finish');
  assert.equal(result.cancelled,true);
  assert.equal(childStillRunning,true);
  assert.equal(h.stops.length,0);
  assert.equal(h.launches.length,1);
  const next=await h.runner.runChat(payload('after-cancel','next'));
  assert.equal(next.ok,true);
  assert.ok(chunks.some(chunk=>chunk.subagent?.output==='CHILD_DONE'));
});

for (const afterTerminalSlash of [false,true]) test(`Stop during ${afterTerminalSlash?'slash-to-normal':'slash'} fresh-session cleanup cannot resurrect the command`, async t => {
  const h=harness(),accepted=deferred(),commit=deferred();
  t.after(async()=>{commit.resolve();await h.runner.stopChat();});
  const options={sendMessage:async()=>{accepted.resolve();await commit.promise;return {ok:true,transfer:{id:'committed'}};}};
  const targets=[{id:'destination',identifierLabel:'Target'}];
  await h.runner.runChat({...payload('parent',afterTerminalSlash?'/help':'parent'),fixtureTerminal:afterTerminalSlash,chatTargets:targets},null,options);
  const env=h.environments[0];
  const delivery=new Promise((resolve,reject)=>{
    const request=http.request(env[ENV_URL],{method:'POST',headers:{Authorization:'Bearer '+env[ENV_TOKEN], 'X-YAAM-User-Tag':require('node:crypto').createHmac('sha256',env[ENV_CHILD_TOKEN]).update(JSON.stringify(['destination','Synthetic message',{attachments:[],chatPermissions:[],replyTo:null}])).digest('hex')}},response=>{
      response.resume();response.on('end',resolve);
    });
    request.on('error',reject);request.end(JSON.stringify({targetId:'destination',content:'Synthetic message'}));
  });
  await accepted.promise;
  const closed=once(h.launches[0],'close');
  const pending=h.runner.runChat({...payload('pending-slash',afterTerminalSlash?'continue':'/help'),chatTargets:targets},null,options);
  await closed;
  const stopped=h.runner.stopChat('pending-slash');
  commit.resolve();
  assert.equal((await stopped).stopped,true);
  assert.equal((await pending).cancelled,true);
  await delivery;
  assert.equal(h.launches.length,1);
  assert.equal(h.runner.hasActiveRun(),false);
});

test('Stop of the whole conversation cancels the queued slash and terminates background work', async t => {
  const h=harness();t.after(()=>h.runner.stopChat());const chunks=[];
  await h.runner.runChat(payload('parent','background'),chunk=>chunks.push(chunk));
  const pending=h.runner.runChat(payload('pending-slash','/help'));
  const stopped=await h.runner.stopChat();
  assert.equal(stopped.ok,true);assert.equal(stopped.stopped,true);
  assert.equal((await pending).cancelled,true);
  assert.equal(h.launches.length,1);
  assert.equal(h.stops.length,1);
  assert.equal(h.runner.hasActiveRun(),false);
  assert.ok(chunks.some(chunk=>chunk.subagent?.status==='waiting'&&/stopped/.test(chunk.subagent.failureReason)));
});

test('a terminal slash result dispatches the next normal message fresh before process close arrives', async t => {
  const h=harness();t.after(()=>h.runner.stopChat());
  const slash=await h.runner.runChat({...payload('slash','/help'),fixtureTerminal:true});
  assert.equal(slash.sessionClosed,true);
  assert.equal(h.launches[0].exitCode,null);
  const next=await h.runner.runChat(payload('normal','continue'));
  assert.equal(next.ok,true);
  assert.notEqual(next.pid,slash.pid);
  const sent=h.writes.filter(item=>item.message.requestId==='normal'||item.message.payload?.requestId==='normal');
  assert.equal(sent.length,1);
  assert.equal(sent[0].message.type,undefined);
  assert.equal(sent[0].message.prompt,payload('normal','continue').prompt);
});

test('a background process crash settles its child and releases a queued slash without an orphan wait', async t => {
  const h=harness();t.after(()=>h.runner.stopChat());const chunks=[];
  const first=await h.runner.runChat(payload('parent','background'),chunk=>chunks.push(chunk));
  const pending=h.runner.runChat(payload('slash','/help'));
  h.launches[0].stdin.write(JSON.stringify({type:'crash-background'})+'\n');
  const next=await pending;
  assert.equal(next.ok,true);
  assert.notEqual(next.pid,first.pid);
  assert.equal(h.launches.length,2);
  assert.ok(chunks.some(chunk=>chunk.subagent?.status==='failed'&&/exited/.test(chunk.subagent.failureReason)));
  assert.equal((await h.runner.runChat(payload('normal','continue'))).ok,true);
});

for (const provider of ["openai", "claude", "grok", "antigravity", "qwen"]) {
  test(`${provider}: a completed turn returns before process exit, next queued turn reuses PID, idle expiration creates new PID`, async t => {
    const h = harness(); t.after(() => h.runner.stopChat());
    const first = await h.runner.runChat(payload("one", "one", provider));
    assert.equal(first.ok, true);
    assert.equal(h.launches[0].exitCode, null);
    const chunks = [];
    const second = await h.runner.runChat(payload("two", "two", provider), chunk => chunks.push(chunk));
    assert.equal(second.ok, true);
    assert.equal(second.pid, first.pid);
    assert.equal(h.launches.length, 1);
    assert.ok(chunks.every(chunk => chunk.requestId === "two"));
    await once(h.launches[0], "close");
    const third = await h.runner.runChat(payload("three", "three", provider));
    assert.notEqual(third.pid, first.pid);
    assert.equal(h.launches.length, 2);
    assert.deepEqual(h.stops, []);
  });
  test(`${provider}: immediate follow-up awaits native ACK and preserves the current callback and PID`, async t => {
    const h = harness(); t.after(() => h.runner.stopChat());
    const ready = deferred(), chunks = [];
    const running = h.runner.runChat(payload("active", "hold", provider), chunk => { chunks.push(chunk); if (chunk.stream === 'stdout') ready.resolve(); });
    await ready.promise;
    const ack = await h.runner.followupChat(payload("steer", "new direction", provider));
    assert.equal(ack.accepted, true);
    assert.equal(ack.activeRequestId, "active");
    const result = await running;
    assert.equal(result.ok, true);
    assert.match(result.stdout, /steered:Only new message: new direction/);
    assert.ok(chunks.every(chunk => chunk.requestId === "active"));
    assert.equal(h.launches.length, 1);
    assert.deepEqual(h.stops, []);
  });
}

test("task list snapshots are routed to their own turn across a reused live session and malformed ones are dropped", async t => {
  const h = harness(); t.after(() => h.runner.stopChat());
  const chunks = [];
  const first = await h.runner.runChat(payload("tasks-one", "tasks"), chunk => chunks.push(chunk));
  const second = await h.runner.runChat(payload("tasks-two", "tasks"), chunk => chunks.push(chunk));
  assert.equal(first.ok, true); assert.equal(second.ok, true);
  assert.equal(second.pid, first.pid, "the idle live session is reused");
  const tasks = chunks.filter(chunk => chunk.stream === "tasks");
  assert.deepEqual(tasks, [
    { requestId: "tasks-one", stream: "tasks", tasks: [{ id: "task-live", text: "Task dal motore per tasks-one", done: false }] },
    { requestId: "tasks-two", stream: "tasks", tasks: [{ id: "task-live", text: "Task dal motore per tasks-two", done: false }] },
  ]);
  assert.equal(chunks.some(chunk => chunk.tasks === "malformed"), false);
});

test("a rejected active follow-up leaves the active run alive; incompatible settings never kill it", async t => {
  const h = harness(); t.after(() => h.runner.stopChat());
  const ready = deferred();
  const running = h.runner.runChat(payload("active", "hold"), chunk => { if (chunk.stream === 'stdout') ready.resolve(); });
  await ready.promise;
  assert.equal((await h.runner.followupChat(payload("rejected", "reject"))).followupRejected, true);
  assert.equal((await h.runner.followupChat({ ...payload("different"), model: "different" })).followupRejected, true);
  assert.equal((await h.runner.followupChat({ ...payload("stale"), activeRequestId: "old" })).followupRejected, true);
  assert.equal((await h.runner.followupChat({ ...payload("mcp"), kb: [{kind:"folder",name:"MCP"}] })).followupRejected, true);
  assert.equal((await h.runner.runChat({ ...payload("different-run"), provider: "claude" })).followupRejected, true);
  assert.equal(h.launches.length, 1); assert.deepEqual(h.stops, []);
  await h.runner.followupChat(payload("accepted", "finish"));
  assert.equal((await running).ok, true);
});

test("a follow-up whose process dies is rejected without replaying it in another process", async t => {
  const h = harness(); t.after(() => h.runner.stopChat());
  const ready = deferred();
  const running = h.runner.runChat(payload("active", "hold"), chunk => { if (chunk.stream === 'stdout') ready.resolve(); });
  await ready.promise;
  const lost = await h.runner.followupChat(payload("lost", "crash"));
  assert.equal(lost.ok, false);
  assert.equal(lost.deliveryUncertain, true);
  assert.equal((await running).ok, false);
  assert.equal(h.launches.length, 1);
});

test("an explicit old-turn idle closing marker safely retries an undelivered follow-up with full context", async t => {
  const h=harness();t.after(()=>h.runner.stopChat());
  const first=await h.runner.runChat(payload('first-expiry','expiry'));
  const next=await h.runner.runChat(payload('safe-retry','expire-race'));
  assert.equal(next.ok,true,JSON.stringify(next));
  assert.notEqual(next.pid,first.pid);
  assert.equal(h.launches.length,2);
  assert.equal(next.requestId,'safe-retry');
});

test("an idle follow-up without ACK fails with uncertain delivery and is never automatically replayed", async t => {
  const h=harness();t.after(()=>h.runner.stopChat());
  await h.runner.runChat(payload('first-crash'));
  const next=await h.runner.runChat(payload('uncertain','crash'));
  assert.equal(next.ok,false);
  assert.equal(next.deliveryUncertain,true);
  assert.equal(h.launches.length,1);
});

test("Stop during idle-expiry cleanup cannot resurrect the safe fresh retry", async t => {
  const h=harness(),accepted=deferred(),commit=deferred();
  t.after(async()=>{commit.resolve();await h.runner.stopChat();});
  const options={sendMessage:async()=>{accepted.resolve();await commit.promise;return {ok:true,transfer:{id:'committed'}};}};
  const targets=[{id:'destination',identifierLabel:'Target'}];
  await h.runner.runChat({...payload('first-expiry','expiry'),chatTargets:targets},null,options);
  const env=h.environments[0];
  const delivery=new Promise((resolve,reject)=>{
    const request=http.request(env[ENV_URL],{method:'POST',headers:{Authorization:'Bearer '+env[ENV_TOKEN], 'X-YAAM-User-Tag':require('node:crypto').createHmac('sha256',env[ENV_CHILD_TOKEN]).update(JSON.stringify(['destination','Synthetic message',{attachments:[],chatPermissions:[],replyTo:null}])).digest('hex')}},response=>{
      response.resume();response.on('end',resolve);
    });
    request.on('error',reject);request.end(JSON.stringify({targetId:'destination',content:'Synthetic message'}));
  });
  await accepted.promise;
  const closed=once(h.launches[0],'close');
  const pending=h.runner.runChat({...payload('safe-retry','expire-race'),chatTargets:targets},null,options);
  await closed;
  const stopped=h.runner.stopChat('safe-retry');
  commit.resolve();
  assert.equal((await stopped).ok,true);
  assert.equal((await pending).cancelled,true);
  await delivery;
  assert.equal(h.launches.length,1);
  assert.equal(h.runner.hasActiveRun(),false);
});

test("scope isolation includes project/window and Stop closes idle sessions", async t => {
  // This checks ownership, not expiry. Keep both sessions alive while the
  // second process starts, including under the full suite's parallel load.
  const h = harness(true, { idleTimeoutMs: 5000 }); t.after(() => h.runner.stopChat());
  const a = { senderId: 1 }, b = { senderId: 2 };
  const first = await h.runner.runChat({ ...payload("first"), idleTimeoutMs: 5000 }, null, a);
  assert.equal((await h.runner.followupChat(payload("foreign", "attack"), b)).ok, false);
  const second = await h.runner.runChat({ ...payload("second"), idleTimeoutMs: 5000 }, null, b);
  assert.notEqual(first.pid, second.pid);
  assert.equal((await h.runner.stopChat("first", a)).stopped, true);
  assert.equal(h.launches[1].exitCode, null);
  await h.runner.stopChat(undefined, b);
  assert.equal(h.stops.length, 2);
});

test("deleting one idle conversation leaves the other live conversation in the same window available", async t => {
  // Keep both idle sessions alive through process startup under parallel load.
  const h = harness(true, { idleTimeoutMs: 5000 }); t.after(() => h.runner.stopChat());
  const scope = {senderId:7};
  await h.runner.runChat({...payload('a'),conversationId:'chat-a',idleTimeoutMs:5000},null,scope);
  await h.runner.runChat({...payload('b'),conversationId:'chat-b',idleTimeoutMs:5000},null,scope);
  assert.equal((await h.runner.stopChat(undefined,{...scope,conversationId:'chat-a'})).stopped,true);
  assert.equal(h.stops.length,1);
  const next = await h.runner.runChat({...payload('b2'),conversationId:'chat-b',idleTimeoutMs:5000},null,scope);
  assert.equal(next.pid,h.launches[1].pid);
  assert.equal(h.launches.length,2);
});

test("history edits invalidate an idle session instead of retaining removed native context", async t => {
  const h = harness(); t.after(()=>h.runner.stopChat());
  const first = await h.runner.runChat({...payload('before'),historyVersion:0});
  const next = await h.runner.runChat({...payload('after'),historyVersion:1});
  assert.notEqual(next.pid,first.pid);
  assert.equal(h.stops.length,1);
});

test("clearing a completed task during Python discovery changes the first engine request", async t => {
  const found = deferred(), started = deferred();
  const h = harness(false, { resolvePython: () => { started.resolve(); return found.promise; } });
  t.after(() => h.runner.stopChat());
  const open = { id: "open", text: "Open", done: false };
  const running = h.runner.runChat({ ...payload("preparing"), tasks: [open, { id: "done", text: "Done", done: true }] });
  await started.promise;
  const cleared = h.runner.clearChatTasks("chat-live", ["done", "open"]);
  found.resolve(process.execPath);
  assert.equal((await running).ok, true);
  assert.equal(cleared.applied, true);
  assert.deepEqual(h.writes[0].message.tasks, [open]);
});

test("Send now waits for a reused queued turn to reach its native request", async t => {
  const h = harness(false, {idleTimeoutMs:500});
  t.after(() => h.runner.stopChat());
  assert.equal((await h.runner.runChat(payload("first"))).ok, true);
  const running = h.runner.runChat(payload("second","wait-activation"));
  const ack = await h.runner.followupChat({...payload("urgent"), activeRequestId:"second"});
  assert.equal(ack.accepted, true);
  assert.equal(ack.activeRequestId, "second");
  assert.equal((await running).ok, true);
  assert.equal(h.launches.length, 1);
});

test("Send now during startup reaches the original process immediately after the initial request", async t => {
  const found = deferred();
  const h = harness(false, { resolvePython: () => found.promise });
  t.after(() => h.runner.stopChat());
  const first = h.runner.runChat(payload("first", "hold"));
  const urgent = h.runner.followupChat({ ...payload("urgent"), activeRequestId: "first" });
  found.resolve(process.execPath);
  const ack = await urgent;
  assert.equal(ack.accepted, true, JSON.stringify(ack));
  assert.equal(ack.activeRequestId, "first");
  const result = await first;
  assert.equal(result.ok, true);
  assert.deepEqual(h.writes.map(({pid, message}) => [pid, message.payload?.requestId || message.requestId]),
    [[result.pid, "first"], [result.pid, "urgent"]]);
});

test("Stop while Python discovery is pending prevents a late launch", async () => {
  const found = deferred();
  const h = harness(false, { resolvePython: () => found.promise });
  const running = h.runner.runChat(payload("preparing"));
  const urgent = h.runner.followupChat({ ...payload("urgent"), activeRequestId: "preparing" });
  const stopped = await h.runner.stopChat("preparing");
  found.resolve(process.execPath);
  assert.equal(stopped.ok, true);
  assert.equal((await running).cancelled, true);
  assert.equal((await urgent).followupRejected, true);
  assert.equal(h.launches.length, 0);
});

test("Stop on an active live process retains cancellation even if close arrives before termination resolves", async () => {
  const h = harness();
  const ready = deferred();
  const running = h.runner.runChat(payload('stopped','hold'),chunk=>{if(chunk.stream==='stdout')ready.resolve();});
  await ready.promise;
  assert.equal((await h.runner.stopChat('stopped')).ok,true);
  assert.equal((await running).cancelled,true);
});

test('a paused queue holds the live session past its idle deadline and the next message continues it as a follow-up', async t => {
  const h=harness(false,{idleTimeoutMs:20});t.after(()=>h.runner.stopChat());
  const first=await h.runner.runChat(payload('first','one'));
  assert.equal(first.ok,true);
  assert.deepEqual(h.runner.holdChatSession('other-chat',true),{ok:true,held:true,applied:false},'another conversation does not hold this session');
  assert.deepEqual(h.runner.holdChatSession('chat-live',true),{ok:true,held:true,applied:true});
  // Beyond the 20 ms engine deadline and the 2 s host watchdog.
  await new Promise(resolve=>setTimeout(resolve,2400));
  assert.equal(h.launches.length,1);
  assert.equal(h.launches[0].exitCode,null,'the engine is still alive');
  assert.equal(h.stops.length,0,'the host watchdog left it alone');
  assert.deepEqual(h.writes.filter(item=>item.message.type==='hold_session').map(item=>item.message.hold),[true]);
  const second=await h.runner.runChat(payload('second','two'));
  assert.equal(second.ok,true);
  assert.equal(second.pid,first.pid,'the same CLI process answered');
  assert.equal(h.writes.find(item=>item.message.payload?.requestId==='second').message.type,'followup');
  assert.equal(h.launches.length,1);
  const closed=once(h.launches[0],'close');
  assert.deepEqual(h.runner.holdChatSession('chat-live',false),{ok:true,held:false,applied:true});
  await closed;
  assert.equal(h.stops.length,0,'after play the engine ended on its own grace period');
  // A pause set before the session exists reaches the initial request.
  h.runner.holdChatSession('chat-live',true);
  const third=await h.runner.runChat(payload('third','three'));
  assert.equal(third.ok,true);
  assert.notEqual(third.pid,first.pid);
  assert.equal(h.writes.find(item=>item.message.requestId==='third'&&!item.message.type).message.holdSession,true);
  await new Promise(resolve=>setTimeout(resolve,300));
  assert.equal(h.launches[1].exitCode,null);
  const closedAgain=once(h.launches[1],'close');
  h.runner.holdChatSession('chat-live',false);
  await closedAgain;
  assert.equal(h.runner.hasActiveRun(),false);
});

test('the pool applies a pause registered before the conversation has a runner and forgets it when its window stops', async t => {
  const h=harness(true,{idleTimeoutMs:20});t.after(()=>h.runner.stopChat());
  const scope={senderId:3,projectRoot:'/project'};
  assert.deepEqual(h.runner.holdChatSession('chat-live',true,scope),{ok:true,held:true,applied:false});
  assert.deepEqual(h.runner.holdChatSession('',true,scope),{ok:false,held:false});
  const first=await h.runner.runChat(payload('first','one'),null,scope);
  assert.equal(first.ok,true);
  assert.equal(h.writes.find(item=>item.message.requestId==='first'&&!item.message.type).message.holdSession,true);
  await new Promise(resolve=>setTimeout(resolve,300));
  assert.equal(h.launches[0].exitCode,null,'held from the first request');
  assert.equal(h.runner.holdChatSession('chat-live',true,{senderId:4,projectRoot:'/project'}).applied,false,'another window has its own pause');
  assert.equal(h.runner.holdChatSession('chat-live',true,scope).applied,true);
  await h.runner.stopChat(undefined,{senderId:3});
  assert.equal(h.stops.length,1);
  const second=await h.runner.runChat(payload('second','two'),null,scope);
  assert.equal(second.ok,true);
  assert.equal(h.writes.find(item=>item.message.requestId==='second'&&!item.message.type).message.holdSession,undefined,'the pause left with the window');
  await once(h.launches[1],'close');
});
