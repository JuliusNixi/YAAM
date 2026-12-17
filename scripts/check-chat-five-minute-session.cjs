// Real main runner -> Python engine -> synthetic native CLI, isolated from the
// running application and all provider accounts. Uses the production timeout.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {createChatRunPool} = require('../src/main/chat-run');
const root = path.resolve(__dirname, '..');
const python = path.join(root, 'engine/.venv/bin/python');
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-five-minute-'));
const driver = String.raw`
import contextlib,sys
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(sys.argv[1])/'tests'))
from test_live_provider import PEER
from tests.mcp_inject_util import OfflinePeer
from engine.chat import main
def factory(argv,cwd,timeout_ms=0,extra_env=None):
 return OfflinePeer([sys.executable,'-u','-c',PEER,'openai','idle'],cwd,0,extra_env)
with patch('engine.providers.resolve_binary',return_value=str(Path(sys.argv[1])/'tests/fixtures/fake_llm.py')), \
 patch('engine.mcp_inject.llm_mcp',return_value=contextlib.nullcontext(([],{}))), \
 patch('engine.permission_rpc.JSONLineProcess',side_effect=factory):
 raise SystemExit(main())
`;
const children = [];
const runner = createChatRunPool({resolvePython: async()=>python,
  spawn:(bin,args,options)=>{ const child=spawn(bin,['-u','-c',driver,root],options); children.push(child); return child; },
  terminateTree:async child=>{if(child.exitCode!=null||child.signalCode)return;const ended=once(child,'close');child.kill('SIGTERM');await ended;}});
const payload = {provider:'openai',model:'synthetic-model',effort:'high',permissionMode:'ask',conversationId:'current',
  cwd:folder,prompt:'RECONSTRUCTED HISTORY',sourceText:'initial',liveSession:true};
async function main() {
  const scope={projectRoot:folder,conversationId:'current'};
  const events=[];
  const receive=chunk=>events.push(chunk);
  const first=await runner.runChat({...payload,requestId:'first'},receive);
  assert.equal(first.ok,true,JSON.stringify(first));
  const nativePid=first.output.match(/pid=(\d+)/)[1];
  await new Promise(resolve=>setTimeout(resolve,6100));
  const second=await runner.runChat({...payload,requestId:'second',followupPrompt:'follow-up only'},receive);
  assert.equal(second.ok,true,JSON.stringify(second));
  assert.match(second.output,new RegExp('pid='+nativePid));
  assert.equal(children.length,1);
  process.stdout.write('PASS same engine and native PID after more than five seconds\n');
  const started=Date.now();
  assert.equal(runner.hasConversationSession(scope),true);
  const refused=await runner.runChat({...payload,requestId:'locked',effort:'low'},receive);
  assert.equal(refused.ok,false);
  assert.equal(children.length,1);
  process.stdout.write('PASS settings remain locked after the final response\n');
  await new Promise(resolve=>setTimeout(resolve,294000));
  assert.equal(children[0].exitCode,null);
  assert.equal(runner.hasConversationSession(scope),true);
  assert.equal(events.some(event=>event.status==='closed'),false);
  process.stdout.write('PASS process still alive after 294 seconds\n');
  await Promise.race([once(children[0],'close'),new Promise((_,reject)=>setTimeout(()=>reject(new Error('CLI failed to close')),15000))]);
  const elapsed=Date.now()-started;
  assert.ok(elapsed>=299000 && elapsed<310000,`idle lifetime: ${elapsed}ms`);
  process.stdout.write(`PASS CLI exited after ${elapsed}ms of idle time\n`);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(runner.hasConversationSession(scope),false);
  assert.ok(events.some(event=>event.status==='closed'));
  const third=await runner.runChat({...payload,requestId:'third',model:'synthetic',effort:'low',
    permissionMode:'openai:never:read-only:user'},receive);
  assert.equal(third.ok,true,JSON.stringify(third));
  assert.equal(children.length,2);
  assert.notEqual(third.output.match(/pid=(\d+)/)[1],nativePid);
  process.stdout.write('PASS fresh engine and native process after expiration\n');
}
main().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{
  await runner.stopChat();fs.rmSync(folder,{recursive:true,force:true});
});
