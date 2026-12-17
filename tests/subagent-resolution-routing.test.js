const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { createChatRunner } = require("../src/main/chat-run");

const engine = String.raw`
const readline = require('node:readline');
const emit = event => process.stdout.write(JSON.stringify(event)+'\n');
readline.createInterface({input:process.stdin}).once('line',line=>{
  const payload=JSON.parse(line);
  const resolution={id:'native-child',summary:'Parent verified the completed fix.',resolvedAt:'2026-09-20T20:00:00.000Z',previousStatus:'running',source:'llm'};
  emit({type:'subagent_resolution',requestId:payload.requestId,resolution:{...resolution,id:'false-completed-child',summary:'Subagente fallito. Nessun passo completato. Necessario riavviare.'}});
  emit({type:'subagent_resolution',requestId:payload.requestId,resolution:{...resolution,id:'malformed-child',resolvedAt:'invalid'}});
  emit({type:'subagent_resolution',requestId:payload.requestId,resolution});
  emit({type:'result',requestId:payload.requestId,result:{ok:true}});
  if(payload.liveSession) {
    emit({type:'session',requestId:payload.requestId,status:'idle'});
    setTimeout(()=>{emit({type:'subagent_resolution',requestId:payload.requestId,resolution:{...resolution,id:'idle-child'}});process.exit(0);},20);
  } else process.exit(0);
});`;

for (const provider of ["openai", "claude", "grok", "qwen", "antigravity"]) for (const liveSession of [false, true]) {
  test(`${provider}: ${liveSession ? "live and idle" : "one-shot"} engine resolution reaches its renderer callback`, async t => {
    const children = [];
    const runner = createChatRunner({ resolvePython: async () => process.execPath,
      spawn: (bin, _args, options) => { const child = spawn(bin, ["-e", engine], options); children.push(child); return child; },
      terminateTree: async child => { if (child.exitCode !== null) return; const closed = once(child, "close"); child.kill(); await closed; } });
    t.after(() => runner.stopChat());
    const chunks=[];
    const result = await runner.runChat({requestId:"resolve-test",conversationId:"resolution-chat",provider,permissionMode:"ask",
      model:"fixture",effort:"medium",prompt:"Review pending work",liveSession},chunk=>chunks.push(chunk));
    assert.equal(result.ok,true);
    if (liveSession && children[0].exitCode === null) await once(children[0], "close");
    const resolutions = chunks.filter(chunk => chunk.stream === 'subagent_resolution');
    assert.deepEqual(resolutions.map(chunk=>[chunk.requestId,chunk.stream,chunk.resolution.id]), liveSession
      ? [["resolve-test","subagent_resolution","native-child"],["resolve-test","subagent_resolution","idle-child"]]
      : [["resolve-test","subagent_resolution","native-child"]]);
    assert.ok(resolutions.every(chunk=>chunk.resolution.source==="llm"));
  });
}
