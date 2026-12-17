/* One isolated YAAM app with production engine + a real provider CLI/model.
 * Provider authentication stays with the installed CLI; no credentials are read
 * or copied by this script. Application settings, project and chats are private.
 * Run with YAAM_NOTIFICATION_PROVIDER=openai|claude|qwen|antigravity.
 * YAAM_NOTIFICATION_REAL_OS=1 also delivers through the actual macOS helper.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const originalCliHome = require('node:os').homedir();
const originalPath = process.env.PATH;
const provider = process.env.YAAM_NOTIFICATION_PROVIDER || 'openai';
const selections = {
  openai: { model: 'gpt-6.1-sol', effort: 'low' },
  claude: { model: 'sonnet', effort: 'low' },
  qwen: { model: 'qwen3.7-plus', effort: 'default' },
  antigravity: { model: 'gemini-3.8-flash-high', effort: 'high' },
};
assert.ok(selections[provider], 'Grok excluded from practical provider checks');
const selection = { ...selections[provider],
  ...(process.env.YAAM_NOTIFICATION_MODEL ? { model: process.env.YAAM_NOTIFICATION_MODEL } : {}),
  ...(process.env.YAAM_NOTIFICATION_EFFORT ? { effort: process.env.YAAM_NOTIFICATION_EFFORT } : {}) };
const id = 'chat-notification-mcp-'+provider;
const title = 'Prova MCP notifiche '+provider;
const marker = 'MCP-NOTIFICATION-'+provider;
const sent = [], processes = [];
let pool;
const { launch } = require('../tests/code-editor-app.cjs');
const harness = launch({ language: 'it', liveNotifications: process.env.YAAM_NOTIFICATION_REAL_OS === '1',
  connectors: { [provider]: 'connected' }, beforeMain({ project }) {
    const dir = path.join(project,'YAAM-data/chats',id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir,id+'.json'),JSON.stringify({id,title,provider,...selection,messages:[],tasks:[],kb:[]}));
    const connectors = require('../src/shared/connectors');
    // Current native catalog discovered before the test; this only avoids
    // account discovery from the isolated app HOME, never replaces an LLM.
    connectors.listProviderModels = async () => ({ok:true,defaultModel:selection.model,
      models:[{id:selection.model,label:selection.model,efforts:[selection.effort]}],efforts:[selection.effort]});
    connectors.listProviderUsage = async () => ({ok:true});
    const notifications = require('../src/main/chat-notifications');
    const create = notifications.createChatNotifier;
    notifications.createChatNotifier = deps => {
      const notifier = create(deps), notify = notifier.notify;
      notifier.notify = async (...args) => {
        const result = await notify(...args);
        sent.push({payload:args[0],result});
        return result;
      };
      return notifier;
    };
    const runner = require('../src/main/chat-run');
    pool = runner.createChatRunPool({ resolvePython: async()=>path.resolve(__dirname,'../engine/.venv/bin/python'),
      spawn: (bin,args,options)=>{
        const child=spawn(bin,args,{...options,env:{...options.env,HOME:originalCliHome,
          PATH:[path.join(originalCliHome,'.local/bin'),'/opt/homebrew/bin',originalPath].join(path.delimiter)}});
        processes.push(child.pid);
        return child;
      }});
    Object.assign(runner,pool);
  }});
const prompt = `Invia subito una notifica di sistema YAAM con il corpo esatto "${marker}" usando send_notification del MCP YAAM_notifications_sys. Poi rispondi con l'esito effettivo restituito dallo strumento. Non creare file, non usare comandi shell, non creare subagenti. Completa gli eventuali task relativi alla richiesta.`;
let result, probe;
let nativeDeliveryVerified = false, clickRoutingVerified = false, dismissalVerified = false;
async function main(){
  await harness.start();
  await harness.page('window.__mcpLiveChunks=[];window.YAAM.onChatChunk(c=>window.__mcpLiveChunks.push(c));0');
  await harness.page('window.YAAM.setNotifications("always")');
  result = await harness.page(`window.YAAM.runChat(${JSON.stringify({provider,...selection,conversationId:id,
    requestId:'notification-mcp-live-'+provider,prompt,input:prompt,sourceText:prompt,cwd:harness.project,
    permissionMode:'ask',timeoutMs:240000,kb:[]})})`);
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(sent.length,1,'one explicit MCP notification, without an automatic duplicate from this direct IPC test');
  assert.equal(sent[0].payload.title,title);
  assert.equal(sent[0].payload.conversationId,id);
  assert.equal(sent[0].payload.body,marker);
  assert.equal(sent[0].result.shown,true,JSON.stringify(sent[0].result));
  if (process.env.YAAM_NOTIFICATION_REAL_OS !== '1') {
    assert.equal(harness.native.notifications.length,1);
    await harness.page('window.__mcpOpened=[];window.YAAMChat.openChat=async id=>window.__mcpOpened.push(id);0');
    harness.native.notifications[0].click();
    await harness.until(()=>harness.page('window.__mcpOpened.length===1'),'notification click');
    assert.deepEqual(await harness.page('window.__mcpOpened'),[id]);
    clickRoutingVerified = true;
  } else if (process.platform === 'darwin' && sent[0].result.via === 'helper') {
    const { createMacNotifierClient, helperBundle, helperSocketPath } = require('../src/main/macos-notifier');
    const projectKey = require('node:crypto').createHash('sha256').update(path.resolve(harness.project)).digest('hex').slice(0,16);
    probe = createMacNotifierClient({ bundle: helperBundle(), socketPath: helperSocketPath(), clientId: `mcp-probe-${process.pid}`, getProject: () => projectKey });
    let delivered;
    await harness.until(async () => {
      delivered = (await probe.delivered())?.find(item => item.conversationId === id && item.title === title && item.body === marker);
      return !!delivered;
    }, 'the real MCP notification in Notification Center', 10000);
    nativeDeliveryVerified = true;
    assert.equal((await probe.testClick(delivered.id)).ok, true);
    await harness.until(() => harness.page(`window.YAAMChat.active()?.chat?.id === ${JSON.stringify(id)}`), 'the real notification opens its chat');
    clickRoutingVerified = true;
    await harness.until(async () => !(await probe.delivered())?.some(item => item.conversationId === id), 'the clicked MCP notification is removed from Notification Center');
    dismissalVerified = true;
  }
  console.log('PASS '+JSON.stringify({provider,...selection,processes,sent,resultOk:result.ok,realOS:process.env.YAAM_NOTIFICATION_REAL_OS==='1',nativeDeliveryVerified,clickRoutingVerified,dismissalVerified}));
}
main().catch(error=>{console.error('FAIL '+provider+' '+error.stack);process.exitCode=1;}).finally(async()=>{
  const evidence={provider,...selection,processes,sent,result,passed:!process.exitCode,realOS:process.env.YAAM_NOTIFICATION_REAL_OS==='1',nativeDeliveryVerified,clickRoutingVerified,dismissalVerified};
  fs.writeFileSync(path.join(harness.scratch,'notifications-mcp-evidence.json'),JSON.stringify(evidence,null,2));
  console.log('EVIDENCE '+path.join(harness.scratch,'notifications-mcp-evidence.json'));
  if (probe) { await probe.removeChat(id); await probe.close(); }
  await pool?.stopChat();
  harness.app.exit(process.exitCode||0);
});
