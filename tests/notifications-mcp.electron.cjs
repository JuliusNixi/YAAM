/* Production main/preload, real Python MCP and authenticated host transport.
 * Separate app/project/profile; native deliveries are recorded for assertions.
 */
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {spawn}=require('node:child_process');
const {createInterface}=require('node:readline');
const {launch}=require('./code-editor-app.cjs');
const {replyManageChat}=require('../src/main/chat-manage-dispatch');
const id='chat-notification-mcp-test', title='Titolo della chat MCP';
const harness=launch({beforeMain({project}){
  const dir=path.join(project,'YAAM-data/chats',id);fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,id+'.json'),JSON.stringify({id,title,messages:[],provider:'openai',model:'fixture',effort:'low'}));
}});
let child;
async function main(){
  await harness.start();
  const pending=new Map();
  child=spawn(path.resolve(__dirname,'../engine/.venv/bin/python'),[path.join(__dirname,'fixtures/notification-engine.py')],
    {cwd:path.resolve(__dirname,'..'),env:{...process.env,PYTHONPATH:path.resolve(__dirname,'..')},stdio:['pipe','pipe','pipe']});
  let readyResolve;const ready=new Promise(resolve=>readyResolve=resolve);
  let stderr='';child.stderr.on('data',data=>stderr+=data);
  createInterface({input:child.stdout}).on('line',line=>{
    const event=JSON.parse(line);if(replyManageChat(child,event))return;
    if(event.type==='ready')readyResolve();
    if(event.type==='notification_result')pending.get(event.key)?.(event.result);
  });
  child.stdin.write(JSON.stringify({root:harness.project,chat:id})+'\n');
  async function call(key,body){
    const result=new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error('No MCP result: '+stderr)),15000);
      pending.set(key,value=>{clearTimeout(timer);resolve(value);});
    });
    child.stdin.write(JSON.stringify({type:'notify',key,body})+'\n');
    const value=await result;pending.delete(key);
    assert.equal(value.isError,false,JSON.stringify(value));
    return value.structuredContent;
  }
  await Promise.race([ready,new Promise((_,reject)=>setTimeout(()=>reject(Error('MCP not ready: '+stderr)),10000))]);
  await harness.page('window.YAAM.setNotifications("always")');
  let value=await call('always','Prima notifica MCP');assert.equal(value.shown,true);assert.equal(value.title,title);
  await harness.page('window.YAAM.setNotifications("background")');
  value=await call('background','Seconda notifica MCP');assert.equal(value.shown,true,'hidden app is in background');
  await harness.page('window.YAAM.setNotifications("never")');
  value=await call('never','Non deve comparire');assert.deepEqual(value,{shown:false,reason:'never'});
  assert.equal(harness.native.notifications.length,2,'notifications accumulate; Never suppresses the third');
  await harness.page('window.__mcpOpened=[];window.YAAMChat.openChat=async id=>window.__mcpOpened.push(id);0');
  harness.native.notifications[1].click();harness.native.notifications[1].click();
  await harness.until(()=>harness.page('window.__mcpOpened.length===1'),'one click opens its chat');
  assert.deepEqual(await harness.page('window.__mcpOpened'),[id]);
  await harness.until(()=>harness.native.notifications.every(n=>n.closed),'all notifications of the opened chat are dismissed');
  assert.ok(harness.native.notifications.every(n=>n.options.title===title));
  child.stdin.write(JSON.stringify({type:'finish'})+'\n');
  const exit=await new Promise(resolve=>child.once('close',resolve));assert.equal(exit,0,stderr);
  console.log('PASS: real MCP/HTTP/Python/main/preload; Always, Background, Never, chat title, accumulation and click.');
}
main().catch(error=>{console.error(error.stack);process.exitCode=1;}).finally(()=>{
  child?.kill();harness.app.exit(process.exitCode||0);
});
