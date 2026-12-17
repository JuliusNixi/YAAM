/* Real renderer, preload, IPC, storage, run pool and Python engine, with a
 * synthetic Claude stdio peer. No account, network or running YAAM is used.
 * Run: node_modules/.bin/electron tests/chat-queue-live.electron.cjs
 */
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { launch } = require('./code-editor-app.cjs');
const repository = path.resolve(__dirname, '..');
const engines = [];
const nativeInputs = [];
let pool;
let releaseStartup;
const startupGate = new Promise(resolve => { releaseStartup = resolve; });
let releaseFirstReceipt;
const firstReceipt = new Promise(resolve => { releaseFirstReceipt = resolve; });

const peer = String.raw`
import asyncio, json, os, sys
from tests.fixtures.title_summary_peer import call_tool, submit_sources, submit_title
turn = 0
reference_case = ''
sid = 'queue-native-session'
def emit(value):
    print(json.dumps(value), flush=True)
for line in sys.stdin:
    event = json.loads(line)
    if event.get('type') == 'control_request':
        emit({'type':'control_response','response':{'request_id':event['request_id'],'subtype':'success'}})
        if event['request']['subtype'] == 'interrupt':
            emit({'type':'result','is_error':True,'result':'Interrupted by user','session_id':sid})
    elif event.get('type') == 'user':
        turn += 1
        if turn > 1:
            assert event['session_id'] == sid
        emit({'type':'system','subtype':'init','session_id':sid})
        # Hold the opening turn for the manual steer and linked-mail scenarios.
        prompt = json.dumps(event)
        if turn == 1:
            reference_case = next((case for case in ('REFERENCES_RETRY_TEST', 'REFERENCES_MISSING_TEST') if case in prompt), '')
        if '[YAAM first message title]' in prompt and 'TITLE_RETRY_TEST' not in prompt:
            title = ('Boat name request' if 'Wait for the boat name' in prompt else
                     'Scheduled chat' if 'SCHEDULE_NEW_CHAT' in prompt else 'Sintesi della prova della coda')
            asyncio.run(submit_title(sys.argv, title))
        waiting = 'Wait for the boat name' in prompt or 'WAIT_FOR_SEND_NOW' in prompt
        if turn == 1 and 'WAIT_FOR_SEND_NOW_AFTER_EDIT' in prompt:
            emit({'type':'assistant','message':{'id':'draft','content':[{'type':'text','text':'Working on it'}]}})
            asyncio.run(call_tool(sys.argv, 'YAAM_post_message_editing_sys', 'update_message', {'text':'Checked the draft'}))
            continue
        if (turn == 2 and 'FIRST_STEER' in prompt) or (turn == 3 and 'SECOND_STEER' in prompt):
            continue
        if turn > 1 or not waiting or 'PAPER_BOAT_QUESTION' in prompt:
            marker = ''
            if reference_case == 'REFERENCES_RETRY_TEST' and turn > 1:
                declaration = asyncio.run(submit_sources(sys.argv, [{'kind': 'web', 'source': 'https://example.org/studio', 'label': 'Studio'}]))
                marker = declaration['citations'][0]
            elif not reference_case:
                asyncio.run(submit_sources(sys.argv, []))
            if 'PAPER_BOAT_ANSWER' in prompt:
                text = 'Received Gir pagina'
            elif 'PAPER_BOAT_QUESTION' in prompt:
                text = 'PAPER_BOAT_ANSWER: Gir pagina'
            else:
                text = 'REPLY-%d pid=%d' % (turn, os.getpid())
            if marker:
                text += '. ' + marker
            emit({'type':'assistant','message':{'id':'a%d'%turn,'content':[{'type':'text','text':text}]}})
            emit({'type':'result','is_error':False,'result':text,'session_id':sid})
`;
const driver = String.raw`
import json, sys
from unittest.mock import patch
from engine.permission_rpc import JSONLineProcess
from engine.chat import main
class NativePeer(JSONLineProcess):
    def send(self, value):
        if value.get('type') == 'user':
            print(json.dumps({'type':'fixture_native_input','pid':self.proc.pid}), file=sys.__stdout__, flush=True)
        return super().send(value)
def factory(argv, cwd, timeout_ms=0, extra_env=None):
    return NativePeer([sys.executable, '-u', '-c', sys.argv[1], *argv[1:]], cwd, 15000, extra_env)
with patch('engine.providers.resolve_binary', return_value='/synthetic-cli'), \
     patch('engine.permission_clis.JSONLineProcess', side_effect=factory):
    raise SystemExit(main())
`;

const harness = launch({ connectors: { claude: 'connected' }, beforeMain() {
  const connectors = require('../src/shared/connectors');
  connectors.listProviderModels = async () => ({ ok: true, defaultModel: 'queue-model',
    models: [{ id: 'queue-model', label: 'Queue fixture', efforts: ['high'] }], efforts: ['high'] });
  connectors.listProviderUsage = async () => ({ ok: true });
  const runner = require('../src/main/chat-run');
  pool = runner.createChatRunPool({
    resolvePython: async () => {
      await startupGate;
      return path.join(repository, 'engine/.venv/bin/python');
    },
    idleTimeoutMs: 200,
    spawn: (bin, args, options) => {
      const child = spawn(bin, ['-u', '-c', driver, peer], options);
      engines.push(child);
      let buffer='';
      child.stdout.on('data',chunk=>{
        buffer+=chunk;
        let newline;
        while((newline=buffer.indexOf('\n'))>=0){
          const line=buffer.slice(0,newline);buffer=buffer.slice(newline+1);
          try { const event=JSON.parse(line); if(event.type==='fixture_native_input')nativeInputs.push(event); } catch { /* other engine output */ }
        }
      });
      return child;
    },
  });
  Object.assign(runner, pool);
  runner.followupChat = async (payload, scope) => {
    const receipt = await pool.followupChat(payload, scope);
    // Keep the first button busy until the second physical click.
    if (payload.input === 'FIRST_STEER') await firstReceipt;
    return receipt;
  };
} });
const { page, until } = harness;
const input = text => page(`(() => {
  const input=document.getElementById('chat-input');input.value=${JSON.stringify(text)};
  input.dispatchEvent(new Event('input',{bubbles:true}));
})()`);
const send = async text => {
  await input(text);
  await page(`document.getElementById('chat-input').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));0`);
};
const queue = () => page(`Array.from(document.querySelectorAll('#chat-queue-list .chat-queue-text'),node=>node.textContent)`);
const action = (text, name) => page(`(() => {
  const row=Array.from(document.querySelectorAll('#chat-queue-list .chat-queue-item')).find(row=>row.querySelector('.chat-queue-text').textContent===${JSON.stringify(text)});
  if(!row)throw Error('Missing queue row');
  const button=row.querySelector('.chat-queue-icon--'+${JSON.stringify(name)}).parentElement;
  if(button.disabled)throw Error('Disabled queue action');button.click();
})()`);
const idle = () => until(() => page('!YAAMChat.active().isRunning'), 'response completion');

async function main() {
  await harness.start();
  await page(`document.getElementById('nav-chat').click();0`);
  await until(() => page(`Boolean(window.YAAMChat?.active())&&!document.getElementById('chat-model').disabled`), 'ready composer');
  const first = 'Verifica che i messaggi in coda partano in ordine.';
  await input('Verifica la coda');
  await until(async () => (await page('YAAMChat.active().chat.title')) === 'Verifica la coda', 'initial draft title');
  await input(first);
  await until(async () => (await page('YAAMChat.active().chat.title')) === first, 'draft title');
  await send(first);
  await until(() => page('YAAMChat.active().isRunning&&YAAMChat.active().chat.messages.length===2'), 'first response');
  for (const text of ['FIRST', 'EDIT', 'DELETE', 'URGENT']) await send(text);
  assert.deepEqual(await queue(), ['FIRST','EDIT','DELETE','URGENT']);
  assert.equal(await page(`document.getElementById('chat-queue').getBoundingClientRect().bottom<=document.getElementById('chat-input').getBoundingClientRect().top`), true);
  await page(`document.getElementById('chat-queue-pause').click();0`);
  await input('PREVIOUS DRAFT'); await action('EDIT','edit'); await input('EDIT SAVED');
  assert.deepEqual(await queue(), ['FIRST','EDIT','DELETE','URGENT']);
  await page(`(() => {
    const rows=Array.from(document.querySelectorAll('#chat-queue-list .chat-queue-item'));
    const source=rows[1].querySelector('.chat-queue-handle'),target=rows[0],transfer=new DataTransfer();
    source.dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer:transfer}));
    YAAMChat.active().receiveCorrespondence([]);
    const options={bubbles:true,cancelable:true,dataTransfer:transfer,clientY:target.getBoundingClientRect().top+1};
    target.dispatchEvent(new DragEvent('dragover',options));target.dispatchEvent(new DragEvent('drop',options));
  })()`);
  await action('DELETE','delete');
  assert.deepEqual(await queue(), ['EDIT','FIRST','URGENT']);
  assert.equal(engines.length, 0);
  assert.equal(await page("document.querySelector('.chat-queue-icon--send').parentElement.disabled"), false);
  releaseStartup();
  await idle();
  await new Promise(resolve => setTimeout(resolve, 400)); // Twice the fixture's idle grace.
  assert.equal(engines[0].exitCode, null, 'the nonempty paused queue holds the engine');
  assert.deepEqual(await queue(), ['EDIT','FIRST','URGENT']);
  await page("document.getElementById('chat-queue-pause').click();0");
  await send('EDIT SAVED');
  await until(() => page(`YAAMChat.active().chat.messages.filter(m=>m.role==='user').length===4&&!YAAMChat.active().isRunning`), 'FIFO drain');
  await page('YAAMChat.flushPendingState()');
  const result=await page(`(() => {const chat=YAAMChat.active().chat;return {
    users:chat.messages.filter(m=>m.role==='user').map(m=>m.content),
    replies:chat.messages.filter(m=>m.role==='assistant').map(m=>m.content),
    draft:document.getElementById('chat-input').value,
    errors:Array.from(document.querySelectorAll('.chat-error'),node=>node.textContent)
  };})()`);
  assert.deepEqual(result.users,[first,'EDIT SAVED','FIRST','URGENT']);
  assert.equal(await page('YAAMChat.active().chat.title'), 'Sintesi della prova della coda');
  const reopened = await page('YAAM.loadChat(YAAMChat.active().chat.id)');
  assert.equal(reopened.chat.title, 'Sintesi della prova della coda');
  assert.equal(result.draft,'PREVIOUS DRAFT'); assert.deepEqual(await queue(),[]);
  assert.deepEqual(result.errors,[]); assert.deepEqual(harness.native.consoleErrors,[]);
  const pids=result.replies.flatMap(text=>Array.from(text.matchAll(/pid=(\d+)/g),match=>match[1]));
  assert.equal(pids.length,4);
  assert.equal(new Set(pids).size,1);
  assert.equal(nativeInputs.length,4);
  assert.equal(new Set(nativeInputs.map(event=>event.pid)).size,1);
  assert.equal(engines.length,1);
  await until(() => engines[0].exitCode === 0, 'idle engine closes after the queue drains');
  console.log('PASS queue editing, pause and FIFO on one native process, followed by idle expiry');

  await page(`document.getElementById('chat-new').click();0`);
  await until(() => page(`Boolean(YAAMChat.active())&&!document.getElementById('chat-model').disabled&&YAAMChat.active().chat.messages.length===0`), 'new empty chat');
  const scheduleSoon = async text => {
    await input(text);
    await page(`(() => {
      document.getElementById('chat-schedule-button').click();
      document.getElementById('chat-schedule-when').value=YAAMChatSchedule.toLocalValue(new Date(Date.now()+2000),{seconds:true});
      document.getElementById('chat-schedule-confirm').click();
    })()`);
  };
  await scheduleSoon('SCHEDULE_NEW_CHAT');
  await until(() => nativeInputs.length===5, 'first scheduled message reaches the CLI');
  await idle();
  assert.deepEqual(await queue(),[]);
  assert.equal(await page(`document.getElementById('chat-queue-pause').getAttribute('aria-pressed')`),'false');
  console.log('PASS first message scheduled through the clock button starts automatically in a new chat');

  await send('ROOT');
  await until(() => nativeInputs.length===6, 'ordinary turn after the scheduled message');
  await idle();
  await scheduleSoon('SCHEDULE_AFTER_DRAIN');
  await until(() => nativeInputs.length===7, 'scheduled message after queue drain');
  await idle();
  await page('YAAMChat.flushPendingState()');
  const scheduledResult=await page(`({users:YAAMChat.active().chat.messages.filter(m=>m.role==='user').map(m=>m.content),
    queue:YAAMChat.active().chat.composerState.queue})`);
  assert.deepEqual(scheduledResult.users,['SCHEDULE_NEW_CHAT','ROOT','SCHEDULE_AFTER_DRAIN']);
  assert.deepEqual(scheduledResult.queue,{paused:false,pending:[]});
  assert.deepEqual(harness.native.consoleErrors,[]);
  console.log('PASS scheduled messages also start after previous turns, with the empty queue saved as active');

  // A is inside its CLI awaiting B. Insert its outgoing question at the same
  // durable commit / renderer notification boundary as the messaging bridge.
  // B's claim, native response, automatic reply and A's steer are all real.
  await page("document.getElementById('chat-new').click();0");
  await until(() => page("YAAMChat.active()?.chat.messages.length===0&&!document.getElementById('chat-model').disabled"), 'empty A');
  const count = nativeInputs.length;
  await send('Wait for the boat name');
  await until(() => nativeInputs.length === count + 1, 'A waiting in its native turn');
  await page('YAAMChat.flushPendingState()');
  const sender = await page("({id:YAAMChat.active().chat.id,entry:YAAMChat.active().chat.messages.at(-1).queueEntryId})");
  const folder = require('../src/shared/project-layout').chatsDir(harness.project);
  const storage = require('../src/main/chat-storage').createChatStorage({useWorker:false});
  const receiver = await storage.createEmpty(folder, {title:'B',provider:'claude',model:'queue-model',effort:'high'});
  const mailbox = require('../src/main/chat-mailbox').createChatMailbox();
  const outgoing = await mailbox.send(folder, {sourceId:sender.id,targetId:receiver.id,sourceRequestId:'a-asks-b',
    sourceQueueEntryId:sender.entry,content:'PAPER_BOAT_QUESTION'});
  assert.ok(outgoing.ok);
  harness.win.webContents.send('chat:chunk', {stream:'chat-message',transfer:outgoing.transfer});
  await until(() => page("YAAMChat.active().chat.messages.some(m=>m.answerText?.includes('Received Gir pagina')||m.content?.includes('Received Gir pagina'))"), 'A processes B’s linked reply');
  await idle();
  const transfers = (await mailbox.list(folder,sender.id)).transfers;
  assert.deepEqual(transfers.map(t=>[t.status,t.replyTo||null]), [['complete',null],['complete',outgoing.transfer.id]]);
  assert.equal(transfers[1].content,'PAPER_BOAT_ANSWER: Gir pagina');
  assert.equal(nativeInputs.length,count+3);
  assert.equal(nativeInputs[count].pid,nativeInputs[count+2].pid);
  assert.notEqual(nativeInputs[count].pid,nativeInputs[count+1].pid);
  assert.deepEqual(await queue(),[]);
  assert.deepEqual(harness.native.consoleErrors,[]);
  console.log('PASS A receives B’s automatic reply once on its waiting native process and drains its queue');

  await page("document.getElementById('chat-new').click();0");
  await until(() => page("YAAMChat.active()?.chat.messages.length===0&&!document.getElementById('chat-model').disabled"), 'empty chat');
  const beforeRetry = nativeInputs.length;
  await send('TITLE_RETRY_TEST');
  await until(() => nativeInputs.length >= beforeRetry + 2, 'title reminder');
  await idle();
  const retried = await page("({ title: YAAMChat.active().chat.title, answer: YAAMChat.active().chat.messages.at(-1).answerText, context: YAAMChat.active().chat.messages.at(-1).contextAnswer })");
  assert.equal(nativeInputs.length, beforeRetry + 2);
  assert.equal(nativeInputs.at(-1).pid, nativeInputs.at(-2).pid);
  assert.equal(retried.title, 'Sintesi della prova della coda');
  assert.ok(retried.answer.includes('REPLY-1'));
  assert.ok(retried.context.includes('REPLY-1'));
  console.log('PASS the first answer survives an omitted title call and its same-session retry');

  await page("document.getElementById('chat-new').click();0");
  await until(() => page("YAAMChat.active()?.chat.messages.length===0&&!document.getElementById('chat-model').disabled"), 'empty chat for source declaration');
  const beforeReferences = nativeInputs.length;
  await send('REFERENCES_RETRY_TEST');
  await until(() => nativeInputs.length >= beforeReferences + 2, 'source declaration reminder');
  await idle();
  const afterReferences = await page("({ status: YAAMChat.active().chat.messages.at(-1).status, answer: YAAMChat.active().chat.messages.at(-1).answerText })");
  assert.equal(afterReferences.status, 'complete');
  assert.ok(afterReferences.answer.includes('REPLY-1'));
  assert.equal(nativeInputs.length, beforeReferences + 2);
  assert.equal(nativeInputs.at(-1).pid, nativeInputs.at(-2).pid);
  await until(() => page("document.querySelector('.markdown-source-citation')?.getAttribute('href') === 'https://example.org/studio'"), 'returned MCP citation in the rendered answer');
  console.log('PASS a real MCP declaration recovers the answer and renders its source');

  await page("document.getElementById('chat-new').click();0");
  await until(() => page("YAAMChat.active()?.chat.messages.length===0&&!document.getElementById('chat-model').disabled"), 'empty chat for omitted declaration');
  const beforeMissing = nativeInputs.length;
  await send('REFERENCES_MISSING_TEST');
  await until(() => nativeInputs.length >= beforeMissing + 2, 'retry after a missing declaration');
  await idle();
  assert.equal(await page("YAAMChat.active().chat.messages.at(-1).status"), 'error');
  assert.equal(nativeInputs.length, beforeMissing + 2);
  console.log('PASS two replies without a source declaration end in an error');

  await page("document.getElementById('chat-new').click();0");
  await until(() => page("YAAMChat.active()?.chat.messages.length===0&&!document.getElementById('chat-model').disabled"), 'empty chat for manual follow-up');
  const beforeSteer = nativeInputs.length;
  await send('WAIT_FOR_SEND_NOW');
  await until(() => nativeInputs.length === beforeSteer + 1, 'native request waiting for the user');
  await send('Manual follow-up');
  await action('Manual follow-up','send');
  await idle();
  await page('YAAMChat.flushPendingState()');
  const saved = (await page('YAAM.loadChat(YAAMChat.active().chat.id)')).chat;
  const users = saved.messages.filter(item => item.role === 'user');
  assert.deepEqual(users.map(item => item.content), ['WAIT_FOR_SEND_NOW','Manual follow-up']);
  assert.equal(saved.title, 'Sintesi della prova della coda');
  assert.equal(users[1].followupToQueueEntryId, users[0].queueEntryId);
  assert.deepEqual(saved.messages.filter(item => item.role === 'assistant').map(item => item.status), ['complete']);
  assert.deepEqual(saved.composerState.queue.pending, []);
  assert.equal(nativeInputs.length, beforeSteer + 2);
  assert.equal(nativeInputs.at(-1).pid, nativeInputs.at(-2).pid);
  console.log('PASS Send now delivers ordinary user input exactly once on the active CLI');

  await page("document.getElementById('chat-new').click();0");
  await until(() => page("YAAMChat.active()?.chat.messages.length===0&&!document.getElementById('chat-model').disabled"), 'new chat for revised reply');
  const beforeEdit = nativeInputs.length;
  await send('WAIT_FOR_SEND_NOW_AFTER_EDIT');
  await until(() => page("YAAMChat.active().chat.messages.at(-1)?.messageVersions?.at(-1)==='Checked the draft'"), 'public reply revision');
  const steers = ['FIRST_STEER','SECOND_STEER','THIRD_STEER'];
  for (const text of steers) await send(text);
  const mouse = (type, point) => harness.win.webContents.sendInputEvent({ type, ...point, button:'left', clickCount:1 });
  for (const [i,text] of steers.entries()) {
    const point = await page(`(() => {
      const button = document.querySelectorAll('#chat-queue-list .chat-queue-icon--send')[${i}].parentElement;
      if (button.disabled) throw Error('Disabled Send now after public reply revision');
      button.scrollIntoView({block:'nearest'});
      const rect = button.getBoundingClientRect();
      return { x: Math.round(rect.left + rect.width/2), y: Math.round(rect.top + rect.height/2) };
    })()`);
    if (i === 0) {
      // Releasing off the button must not send anything.
      mouse('mouseMove', point);
      mouse('mouseDown', point);
      const outside = { ...point, x:point.x-70 };
      mouse('mouseMove', outside);
      mouse('mouseUp', outside);
      assert.equal(await page("document.querySelector('#chat-queue-list .chat-queue-icon--send').parentElement.disabled"), false);
    }
    mouse('mouseMove', point);
    mouse('mouseDown', point);
    if (i === 2) {
      // The first acknowledgement lands during the third click. The second
      // native input proves the queue processed it before the mouse release.
      await until(() => page("!!document.querySelector('#chat-queue-list button:active .chat-queue-icon--send')"), 'pressed Send now');
      assert.deepEqual(await queue(), steers);
      releaseFirstReceipt();
      await until(() => nativeInputs.length === beforeEdit + 3, 'second follow-up after the first receipt');
      assert.equal(await page("document.querySelector('#chat-queue-list button:active')?.closest('.chat-queue-item')?.querySelector('.chat-queue-text').textContent"), text);
    }
    mouse('mouseUp', point);
    if (i < 2) await until(() => page(`document.querySelectorAll('#chat-queue-list button[aria-busy="true"]:disabled').length === ${i+1}`),
      'busy status for ' + text, 3000);
  }
  await idle();
  assert.equal(nativeInputs.length, beforeEdit + 4);
  await page('YAAMChat.flushPendingState()');
  const revised = (await page('YAAM.loadChat(YAAMChat.active().chat.id)')).chat;
  const inputs = revised.messages.filter(item => item.role === 'user');
  assert.deepEqual(inputs.map(item => item.content), ['WAIT_FOR_SEND_NOW_AFTER_EDIT',...steers]);
  assert.deepEqual(inputs.slice(1).map(item => item.followupToQueueEntryId), steers.map(() => inputs[0].queueEntryId));
  assert.deepEqual(revised.messages.filter(item => item.role === 'assistant').map(item => item.status), ['complete']);
  assert.deepEqual(revised.messages.at(-1).messageVersions.slice(0,2), ['Working on it','Checked the draft']);
  assert.match(revised.messages.at(-1).answerText, /Checked the draft[\s\S]*REPLY-4/);
  assert.deepEqual(revised.composerState.queue.pending, []);
  assert.equal(new Set(nativeInputs.slice(beforeEdit).map(event => event.pid)).size, 1);
  assert.deepEqual(harness.native.consoleErrors, []);
  console.log('PASS rapid Send now clicks after an assistant edit keep one turn, revision history and one native process');
}
let failed=false;
main().catch(error=>{failed=true;console.error(error.stack);}).finally(async()=>{
  releaseFirstReceipt();
  await pool.stopChat();
  harness.cleanup();
  harness.app.exit(failed?1:0);
});
