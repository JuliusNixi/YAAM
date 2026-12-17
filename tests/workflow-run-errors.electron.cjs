/* Offline integration test of workflow execution error details.
 * Run: node_modules/.bin/electron tests/workflow-run-errors.electron.cjs
 * Real project.html/workflow.js, memory-only runs, hidden isolated Electron.
 */
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const screenshotRoot = process.env.YAAM_TEST_SCREENSHOTS || (process.platform === 'darwin' ? '/tmp' : os.tmpdir());
const { pathToFileURL } = require('node:url');
const defaults = require('./flat-translations.cjs');
const renderer = path.resolve(__dirname, '../src/renderer');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-run-errors-ui-'));
app.setPath('userData', path.join(scratch, 'data'));
app.setPath('sessionData', path.join(scratch, 'sessions'));
app.commandLine.appendSwitch('disable-background-networking');
const base = fs.readFileSync(path.join(__dirname, 'chat-ui.electron.cjs'), 'utf8');
const begin=base.indexOf('function mocks() {'), end=base.indexOf('\nfunction page(script)',begin);
assert.ok(begin>=0&&end>begin);
let win,total=0;
const failures=[],networkRequests=[];
const page=script=>win.webContents.executeJavaScript(script,true);
function setup(translations) {
  document.addEventListener("DOMContentLoaded", () => document.getElementById("nav-workflow").click());
  fixture.language='it';fixture.errorDetails=[];fixture.listCalls=0;fixture.stops=[];fixture.clears=0;
  fixture.literal='  First failure\n\n<script>window.__runErrorExecuted=true</script>\n<img src="bad" onerror="window.__runErrorExecuted=true">\n& <b>failure</b>\n';
  fixture.structured={message:'Unable to load input',code:'ENOENT',details:{path:'/offline/input.csv',attempts:[{index:1,error:'<svg onload="window.__runErrorExecuted=true"></svg>'}],retry:false}};
  fixture.runs=[
    {id:'FailText',status:'error',color:'#ef4444',error:fixture.literal},
    {id:'FailJSON',status:'error',color:'#f97316',error:fixture.structured},
    {id:'NoError',status:'error',color:'#a855f7'},
    {id:'Active',status:'running',color:'#22c55e',node:'Text',agents:{Text:{used:125,total:200000}}},
    {id:'Done',status:'ok',color:'#06b6d4',error:'Stale failure from an earlier attempt'},
    {id:'Stopped',status:'stopped',color:'#6b7280',error:'User stopped'},
    {id:'Unknown',status:'unknown',color:'#6b7280'},
  ];
  fixture.seed={agents:[{type:'text',name:'Text',x:240,y:180,text:'Offline fixture',textIndex:1}],edges:[],startPoint:null,stopPoint:null,view:{x:0,y:0,zoom:1}};
  window.addEventListener('error',event=>fixture.errorDetails.push(event.message));
  window.addEventListener('unhandledrejection',event=>fixture.errorDetails.push(event.reason?.stack||String(event.reason)));
  YAAM.getI18nSync=()=>({language:fixture.language,translations:{...(fixture.language==='it'?{Close:'Chiudi',Executions:'Esecuzioni',Settings:'Impostazioni',Clean:'Pulisci','Execution ID':'ID esecuzione','Execution failed.':'Esecuzione non riuscita.','Running...':'In esecuzione...'}:{}),...(translations[fixture.language]||{})},languages:[]});
  YAAM.getProject=async()=>({ok:true,root:'/offline/run-error-project',workflow:fixture.seed});
  YAAM.saveProject=async()=>({ok:true});
  YAAM.setProjectDirty=()=>{};
  YAAM.listRuns=async()=>{fixture.listCalls++;return{ok:true,runs:JSON.parse(JSON.stringify(fixture.runs))};};
  YAAM.stopRun=async id=>{fixture.stops.push(id);return{ok:true};};
  YAAM.clearRuns=async()=>{fixture.clears++;return{ok:true};};
  YAAM.listKnowledgeBase=async()=>({ok:true,resources:[]});
  YAAM.listShells=async()=>({ok:true,default:'fixture',shells:[{id:'fixture',name:'Offline shell'}]});
  YAAM.getUsage=async()=>({ok:true,providers:[]});
  YAAM.showWarning=async()=>{};
  fixture.row=id=>document.querySelector('[data-run-id="'+CSS.escape(id)+'"]');
  fixture.info=id=>fixture.row(id)?.querySelector('.run-error-info');
  fixture.openError=async id=>{fixture.info(id).click();await fixture.until(()=>document.getElementById('run-error-dialog').open);};
  fixture.closeError=async()=>{document.getElementById('run-error-close').click();await fixture.until(()=>!document.getElementById('run-error-dialog').open);};
}
async function test(name,run){total++;try{await run();process.stdout.write(`PASS ${name}\n`);}catch(error){failures.push({name,message:error.message});process.stdout.write(`FAIL ${name}: ${error.stack}\n`);}}
async function key(keyCode){win.webContents.focus();win.webContents.sendInputEvent({type:'keyDown',keyCode});if(keyCode==='Enter')win.webContents.sendInputEvent({type:'char',keyCode:'\r'});win.webContents.sendInputEvent({type:'keyUp',keyCode});await page('fixture.settle()');}
async function main(){
  await app.whenReady();
  win=new BrowserWindow({width:1120,height:820,useContentSize:true,show:false,webPreferences:{contextIsolation:true,sandbox:true,backgroundThrottling:false,partition:'run-errors-'+Date.now()}});
  win.webContents.session.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*','ws://*/*','wss://*/*']},(request,done)=>{networkRequests.push(request.url);done({cancel:true});});
  const source=fs.readFileSync(path.join(renderer,'js/workflow.js'),'utf8');const hook=source.lastIndexOf('\n}');assert.ok(hook>source.indexOf('function renderRunsList'));
  const instrumented=source.slice(0,hook)+`\n  fixture.workflow={poll:pollWorkflowRuns,open:openRunsDialog,render:renderRunsList,collect:collectWorkflow,select:()=>{clearSelection();findNodeByName('Text')?.classList.add('is-selected');},stopPolling:()=>{clearInterval(runPollTimer);runPollTimer=null;}};\n`+source.slice(hook);
  let html=fs.readFileSync(path.join(renderer,'project.html'),'utf8');html=html.replace('<script src="js/workflow.js"></script>',()=>'<script>'+instrumented+'</script>');
  html=html.replace('<head>',()=>`<head><base href="${pathToFileURL(renderer+path.sep).href}"><script>${base.slice(begin,end)};mocks();(${String(setup).replaceAll('</script', '<\\/script')})(${JSON.stringify(defaults).replaceAll('<','\\u003c')});</script>`);
  const filename=path.join(scratch,'fixture.html');fs.writeFileSync(filename,html);await win.loadFile(filename);
  await page(`fixture.until(()=>fixture.workflow&&document.querySelector('.workflow-node[data-name="Text"]'))`);
  await page('fixture.workflow.stopPolling();document.getElementById("canvas-runs").click();fixture.until(()=>document.getElementById("runs-dialog").open)');
  assert.deepEqual(await page('fixture.errorDetails'),[],'initialization');

  await test('only error executions show a labeled, keyboard-focusable information button',async()=>{
    const result=await page(`fixture.runs.map(run=>{const button=fixture.info(run.id);return{id:run.id,status:run.status,button:!!button,tag:button?.tagName,type:button?.type,disabled:button?.disabled,label:button?.getAttribute('aria-label'),tabIndex:button?.tabIndex}})`);
    for(const row of result){assert.equal(row.button,row.status==='error',row.id);if(row.button){assert.equal(row.tag,'BUTTON');assert.equal(row.type,'button');assert.equal(row.disabled,false);assert.ok(row.label);assert.equal(row.tabIndex,0);}}
  });
  await test('click opens the exact saved error as inert selectable text above the executions list',async()=>{
    const result=await page(`(async()=>{await fixture.openError('FailText');const content=document.getElementById('run-error-content');return{text:content.textContent,expected:fixture.literal,id:document.getElementById('run-error-id').textContent,details:document.getElementById('run-error-dialog').open,list:document.getElementById('runs-dialog').open,injected:content.querySelectorAll('script,img,svg,b').length,executed:window.__runErrorExecuted===true,selectable:getComputedStyle(content).userSelect,stops:fixture.stops.length,clears:fixture.clears}})()`);
    assert.equal(result.text,result.expected);assert.match(result.id,/FailText/);assert.equal(result.details,true);assert.equal(result.list,true);assert.equal(result.injected,0);assert.equal(result.executed,false);assert.notEqual(result.selectable,'none');assert.equal(result.stops,0);assert.equal(result.clears,0);
  });
  await test('close returns to the existing executions list and another run never inherits the previous log',async()=>{
    const result=await page(`(async()=>{await fixture.closeError();const list=document.getElementById('runs-dialog').open;await fixture.openError('FailJSON');return{list,text:document.getElementById('run-error-content').textContent,expected:JSON.stringify(fixture.structured,null,2),id:document.getElementById('run-error-id').textContent,injected:document.getElementById('run-error-content').querySelectorAll('svg').length}})()`);
    assert.equal(result.list,true);assert.equal(result.text,result.expected);assert.match(result.id,/FailJSON/);assert.equal(result.injected,0);
  });
  await test('polling refreshes the runs list without replacing an already opened error snapshot',async()=>{
    const result=await page(`(async()=>{const before=document.getElementById('run-error-content').textContent;fixture.runs.find(run=>run.id==='FailJSON').error={message:'New attempt failed',code:9};fixture.runs.find(run=>run.id==='Active').agents.Text.used=888;const calls=fixture.listCalls;await fixture.workflow.poll();const during={text:document.getElementById('run-error-content').textContent,open:document.getElementById('run-error-dialog').open,calls:fixture.listCalls-calls,context:fixture.row('Active').textContent};await fixture.closeError();await fixture.openError('FailJSON');return{before,during,after:document.getElementById('run-error-content').textContent,expected:JSON.stringify(fixture.runs.find(run=>run.id==='FailJSON').error,null,2)}})()`);
    assert.equal(result.during.text,result.before);assert.equal(result.during.open,true);assert.equal(result.during.calls,1);assert.match(result.during.context,/888/);assert.equal(result.after,result.expected);
  });
  await test('missing or empty error data uses a localized fallback with no previous run content',async()=>{
    const result=await page(`(async()=>{await fixture.closeError();const cases=[];for(const value of [undefined,'',null]){const item=fixture.runs.find(run=>run.id==='NoError');if(value===undefined)delete item.error;else item.error=value;await fixture.workflow.poll();await fixture.openError('NoError');cases.push(document.getElementById('run-error-content').textContent);await fixture.closeError();}return{cases}})()`);
    assert.ok(result.cases[0].trim());assert.equal(new Set(result.cases).size,1);assert.ok(!result.cases[0].includes('New attempt failed'));assert.match(result.cases[0],/errore|dettagl|disponib|registrat/i);
  });
  await test('Enter activates the information button and Escape closes only the error dialog',async()=>{
    await page(`fixture.info('FailText').focus()`);await key('Enter');
    const opened=await page(`({details:document.getElementById('run-error-dialog').open,list:document.getElementById('runs-dialog').open})`);assert.deepEqual(opened,{details:true,list:true});
    await key('Escape');
    const closed=await page(`({details:document.getElementById('run-error-dialog').open,list:document.getElementById('runs-dialog').open})`);assert.deepEqual(closed,{details:false,list:true});
  });
  await test('information-button focus survives polling before and after the error dialog',async()=>{
    const result=await page(`(async()=>{const original=fixture.info('FailText');original.focus();await fixture.workflow.poll();const before={replaced:fixture.info('FailText')!==original,focused:document.activeElement===fixture.info('FailText')};await fixture.openError('FailText');await fixture.workflow.poll();const during=document.activeElement===document.getElementById('run-error-close');await fixture.closeError();await fixture.settle();const returned=document.activeElement===fixture.info('FailText');await fixture.workflow.poll();const after=document.activeElement===fixture.info('FailText');return{before,during,returned,after}})()`);
    assert.deepEqual(result.before,{replaced:true,focused:true});assert.equal(result.during,true);assert.equal(result.returned,true);assert.equal(result.after,true);
  });
  await test('language changes update labels and the fallback while literal logs remain unchanged',async()=>{
    const result=await page(`(async()=>{await fixture.openError('NoError');const italian={fallback:document.getElementById('run-error-content').textContent,label:fixture.info('NoError').getAttribute('aria-label')};fixture.language='en';window.dispatchEvent(new Event('YAAM:language-changed'));await fixture.settle();const english={fallback:document.getElementById('run-error-content').textContent,label:fixture.info('NoError').getAttribute('aria-label'),dialog:document.getElementById('run-error-dialog').textContent};await fixture.closeError();await fixture.openError('FailText');fixture.language='it';window.dispatchEvent(new Event('YAAM:language-changed'));await fixture.settle();return{italian,english,literal:document.getElementById('run-error-content').textContent,expected:fixture.literal}})()`);
    assert.notEqual(result.italian.label,result.english.label);assert.notEqual(result.italian.fallback,result.english.fallback);assert.match(result.english.fallback,/error|detail|available|recorded/i);assert.equal(result.literal,result.expected);
  });
  await test('an open error dialog blocks the workflow deletion shortcut',async()=>{
    const result=await page(`(async()=>{fixture.workflow.select();const before=fixture.workflow.collect();const event=new KeyboardEvent('keydown',{key:'Backspace',ctrlKey:true,bubbles:true,cancelable:true});document.getElementById('workflow-canvas').dispatchEvent(event);await fixture.settle();return{before,after:fixture.workflow.collect(),confirms:fixture.data.confirms.length,details:document.getElementById('run-error-dialog').open}})()`);
    assert.deepEqual(result.after,result.before);assert.equal(result.confirms,0);assert.equal(result.details,true);
  });
  await test('long IDs and logs remain within narrow dialogs in light and dark themes',async()=>{
    win.setContentSize(560,640);
    await page(String.raw`(async()=>{await fixture.closeError();fixture.longId='Execution-'+('long-id-'.repeat(30));fixture.longLog='Traceback:\n'+('x'.repeat(1800))+'\n'+Array.from({length:90},(_,i)=>'  at workflow step '+i+' (/offline/script.py:'+i+')').join('\n');fixture.runs.unshift({id:fixture.longId,status:'error',color:'#ef4444',error:fixture.longLog});await fixture.workflow.poll();await fixture.settle();})()`);
    const list=await page(`(()=>{const panel=document.querySelector('#runs-dialog .modal-box'),r=panel.getBoundingClientRect(),row=fixture.row(fixture.longId),icon=fixture.info(fixture.longId).getBoundingClientRect();return{left:r.left,right:r.right,overflow:panel.scrollWidth>panel.clientWidth+1,iconLeft:icon.left,iconRight:icon.right,rowRight:row.getBoundingClientRect().right}})()`);
    assert.equal(list.overflow,false);assert.ok(list.left>=0&&list.right<=560);assert.ok(list.iconLeft>=list.left&&list.iconRight<=list.right);
    for(const theme of ['light','dark']){await page(`(async()=>{document.documentElement.dataset.theme='${theme}';await fixture.settle();await new Promise(resolve=>setTimeout(resolve,350));})()`);fs.writeFileSync(path.join(screenshotRoot,'YAAM-workflow-run-errors-list-'+theme+'.png'),(await win.webContents.capturePage()).toPNG());}
    await page(`fixture.openError(fixture.longId)`);
    const result=await page(`(()=>{const panel=document.querySelector('#run-error-dialog .modal-box'),r=panel.getBoundingClientRect(),content=document.getElementById('run-error-content'),id=document.getElementById('run-error-id'),close=document.getElementById('run-error-close').getBoundingClientRect();return{left:r.left,right:r.right,top:r.top,bottom:r.bottom,overflow:panel.scrollWidth>panel.clientWidth+1,text:content.textContent,expected:fixture.longLog,scrollable:content.scrollHeight>content.clientHeight,idRight:id.getBoundingClientRect().right,closeBottom:close.bottom,closeVisible:document.elementFromPoint(close.x+close.width/2,close.y+close.height/2)===document.getElementById('run-error-close')}})()`);
    assert.equal(result.text,result.expected);assert.equal(result.overflow,false);assert.ok(result.left>=0&&result.right<=560&&result.top>=0&&result.bottom<=640);assert.ok(result.idRight<=result.right);assert.ok(result.closeBottom<=result.bottom);assert.equal(result.scrollable,true);assert.equal(result.closeVisible,true);
    for(const theme of ['light','dark']){await page(`(async()=>{document.documentElement.dataset.theme='${theme}';await fixture.settle();await new Promise(resolve=>setTimeout(resolve,350));})()`);fs.writeFileSync(path.join(screenshotRoot,'YAAM-workflow-run-errors-'+theme+'.png'),(await win.webContents.capturePage()).toPNG());}
  });
  await test('no scripts, provider processes, external resources or renderer errors were triggered',async()=>{
    assert.deepEqual(await page('fixture.errorDetails'),[]);assert.deepEqual(await page('fixture.data.calls'),[]);assert.equal(await page('window.__runErrorExecuted===true'),false);assert.deepEqual(networkRequests,[]);
  });
  process.stdout.write(JSON.stringify({total,passed:total-failures.length,failures},null,2)+'\n');win.destroy();app.exit(failures.length?1:0);
}
main().catch(error=>{process.stderr.write(error.stack+'\n');app.exit(1);});
