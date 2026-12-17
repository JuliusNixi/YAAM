/* Offline coverage for the real Usage page. No account, CLI, network or user files.
 * Run: node_modules/.bin/electron tests/provider-usage.electron.cjs
 */
const {app,BrowserWindow}=require('electron');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {pathToFileURL}=require('node:url');
const defaults=require('./flat-translations.cjs');
const renderer=path.resolve(__dirname,'../src/renderer');
const scratch=fs.mkdtempSync(path.join(process.env.YAAM_TEST_TMPDIR || os.tmpdir(),'YAAM-provider-usage-ui-'));
app.setPath('userData',path.join(scratch,'data'));app.setPath('sessionData',path.join(scratch,'sessions'));
app.commandLine.appendSwitch('disable-background-networking');
const base=fs.readFileSync(path.join(__dirname,'chat-ui.electron.cjs'),'utf8');
const begin=base.indexOf('function mocks() {'),end=base.indexOf('\nfunction page(script)',begin);assert.ok(begin>=0&&end>begin);
let win,total=0;const failures=[];
const page=script=>win.webContents.executeJavaScript(script,true);

// Runs in the page. The main process is simulated with its real protocol:
// { snapshot: true } answers at once, { provider, force } answers per provider.
function setup(translations){
  const clone=value=>JSON.parse(JSON.stringify(value));
  Object.assign(fixture,{usageLanguage:'it',requests:[],errorDetails:[],usageIntervals:[],hold:new Set(),pending:[],cache:{},
    mainMode:'new',throwUsage:false,connected:['openai','claude','antigravity','qwen']});
  fixture.reports={
    openai:{ok:true,plan:{label:'Plus',source:'Codex account/rateLimits/read'},bars:[{kind:'weekly',percent:2,resetsAt:'2026-10-12T21:25:13.000Z'}],
      stats:[{kind:'credits',value:62500},{kind:'resets',value:2}]},
    claude:{ok:true,plan:{label:'Pro',cached:true},bars:[{kind:'session',percent:31,resetsAt:'2026-10-06T12:40:00.000Z'},{kind:'weekly',percent:11,resetsAt:'2026-10-12T02:00:00.000Z'},{kind:'weekly',scope:'Sonnet only',percent:93}]},
    antigravity:{ok:true,bars:[
      {kind:'weekly',percent:1.589,resetsAt:'2026-10-11T18:21:46Z',group:'Gemini Models'},{kind:'session',percent:0,resetsAt:'2026-10-06T15:06:55Z',group:'Gemini Models'},
      {kind:'weekly',percent:75,group:'Claude and GPT models'},{kind:'window',label:'Daily Limit',percent:50,group:'Claude and GPT models'}],stats:[{kind:'credits',value:0}]},
    qwen:{ok:true,bars:[],plan:{label:'ModelStudio Token Plan (Global/Intl)',configured:true},
      stats:[{kind:'tokens-today',tokens:1234567,requests:85},{kind:'tokens-month',tokens:12345678,requests:850}]},
  };
  const realInterval=window.setInterval;
  window.setInterval=(callback,delay,...args)=>{if(delay===15000){fixture.usageIntervals.push(()=>callback(...args));return 900000+fixture.usageIntervals.length;}return realInterval(callback,delay,...args);};
  window.addEventListener('error',event=>fixture.errorDetails.push(event.message));
  window.addEventListener('unhandledrejection',event=>fixture.errorDetails.push(event.reason?.stack||String(event.reason)));
  YAAM.getI18nSync=()=>({language:fixture.usageLanguage,translations:translations[fixture.usageLanguage]||{},languages:[]});
  YAAM.getProject=async()=>({ok:true,root:'/offline/usage-project',workflow:{agents:[],edges:[],startPoint:null,stopPoint:null,view:{x:0,y:0,zoom:1}}});
  YAAM.saveProject=async()=>({ok:true});YAAM.setProjectDirty=()=>{};
  YAAM.listRuns=async()=>({ok:true,runs:[]});YAAM.listKnowledgeBase=async()=>({ok:true,resources:[]});
  YAAM.listShells=async()=>({ok:true,default:'fixture',shells:[{id:'fixture',name:'Offline shell'}]});
  YAAM.getUsage=async options=>{
    fixture.requests.push(options===undefined?null:clone(options));
    if(fixture.throwUsage)throw new Error('Offline transport failure');
    if(fixture.mainMode==='old')return clone({ok:true,providers:fixture.connected.map(id=>({id,...fixture.reports[id]}))});
    if(options?.snapshot)return clone({ok:true,snapshot:true,maxAgeMs:60000,providers:fixture.connected.map(id=>fixture.cache[id]||{id,pending:true})});
    const id=options?.provider;
    if(!fixture.connected.includes(id))return{ok:true,providers:[]};
    const answer=()=>{const entry={...clone(fixture.reports[id]),id,fetchedAt:Date.now()};fixture.cache[id]=entry;return clone({ok:true,providers:[entry]});};
    if(fixture.hold.has(id))return new Promise(resolve=>fixture.pending.push({id,resolve:()=>resolve(answer())}));
    return answer();
  };
  fixture.release=id=>{const index=fixture.pending.findIndex(item=>item.id===id);fixture.pending.splice(index,1)[0].resolve();};
  fixture.block=id=>document.querySelector(`#usage-list [data-usage-provider="${id}"]`);
  fixture.summary=()=>[...document.getElementById('usage-list').children].map(block=>({id:block.dataset.usageProvider,
    title:block.querySelector('.usage-provider-head p')?.textContent,plan:block.querySelector('.usage-plan')?.textContent,
    busy:block.getAttribute('aria-busy'),spinner:block.querySelector('.usage-provider-spinner')?.checkVisibility()??false,
    groups:[...block.querySelectorAll('.usage-group')].map(group=>group.textContent),stats:[...block.querySelectorAll('.usage-stat')].map(stat=>stat.textContent),
    limits:[...block.querySelectorAll('.usage-limit')].map(limit=>({label:limit.querySelector('p')?.textContent,meta:limit.querySelector('.usage-meta').textContent,
      width:limit.querySelector('.usage-bar-fill').style.width,warn:limit.querySelector('.usage-bar-fill').classList.contains('is-warn'),
      full:limit.querySelector('.usage-bar-fill').classList.contains('is-full'),value:limit.querySelector('[role=progressbar]').getAttribute('aria-valuenow')})),
    errors:[...block.querySelectorAll('.text-error')].map(error=>error.textContent),text:block.textContent}));
  fixture.refreshState=()=>{const button=document.getElementById('usage-refresh');return{busy:button.getAttribute('aria-busy'),spinner:button.querySelector('.usage-refresh-spinner').checkVisibility(),disabled:button.disabled};};
  fixture.idle=()=>fixture.until(()=>document.getElementById('usage-refresh').getAttribute('aria-busy')==='false'&&!fixture.pending.length);
  fixture.tick=async()=>{fixture.usageIntervals.forEach(tick=>tick());await fixture.settle();};
}
async function test(name,run){total++;try{await run();process.stdout.write(`PASS ${name}\n`);}catch(error){failures.push({name,message:error.message});process.stdout.write(`FAIL ${name}: ${error.stack}\n`);}}
async function main(){
  await app.whenReady();
  win=new BrowserWindow({width:1120,height:800,useContentSize:true,show:false,webPreferences:{contextIsolation:true,sandbox:true,backgroundThrottling:false,partition:'usage-'+Date.now()}});
  win.webContents.session.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*','ws://*/*','wss://*/*']},(_request,done)=>done({cancel:true}));
  const source=fs.readFileSync(path.join(renderer,'js/workflow.js'),'utf8'),hook=source.lastIndexOf('\n}');assert.ok(hook>source.indexOf('function refreshUsage'));
  const instrumented=source.slice(0,hook)+`\n  fixture.usage={refresh:refreshUsage,section:name=>document.getElementById("nav-"+name).click(),stopRunPolling:()=>{clearInterval(runPollTimer);runPollTimer=null;}};\n`+source.slice(hook);
  let html=fs.readFileSync(path.join(renderer,'project.html'),'utf8');html=html.replace('<script src="js/workflow.js"></script>',()=>'<script>'+instrumented+'</script>');
  html=html.replace('<head>',()=>`<head><base href="${pathToFileURL(renderer+path.sep).href}"><script>${base.slice(begin,end)};mocks();(${setup})(${JSON.stringify(defaults).replaceAll('<','\\u003c')});</script>`);
  const filename=path.join(scratch,'fixture.html');fs.writeFileSync(filename,html);await win.loadFile(filename);await page('fixture.until(()=>fixture.usage)');await page('fixture.usage.stopRunPolling()');
  assert.deepEqual(await page('fixture.errorDetails'),[],'initialization');

  await test('opening Usage shows every provider as soon as its own CLI answers',async()=>{
    const result=await page(`(async()=>{
      fixture.hold.add('antigravity');document.getElementById('nav-usage').click();
      await fixture.until(()=>fixture.block('qwen')?.querySelector('.usage-stat')&&fixture.block('claude')?.querySelector('.usage-limit')&&fixture.block('openai')?.querySelector('.usage-limit'));
      const during={summary:fixture.summary(),refresh:fixture.refreshState(),requests:fixture.requests.slice()};
      fixture.hold.delete('antigravity');fixture.release('antigravity');await fixture.idle();
      return{during,after:fixture.summary(),refresh:fixture.refreshState()};
    })()`);
    assert.deepEqual(result.during.requests,[{snapshot:true},{provider:'openai',force:false},{provider:'claude',force:false},{provider:'antigravity',force:false},{provider:'qwen',force:false}]);
    const slow=result.during.summary.find(item=>item.id==='antigravity');
    assert.equal(slow.busy,'true');assert.equal(slow.spinner,true);assert.match(slow.text,/Caricamento/);
    assert.deepEqual(result.during.refresh,{busy:'true',spinner:true,disabled:false},'the button shows progress and stays usable');
    assert.deepEqual(result.after.map(item=>item.title),['OpenAI','Claude','Google Antigravity','Qwen']);
    assert.ok(result.after.every(item=>item.busy==='false'&&!item.spinner&&!item.errors.length&&/Aggiornato alle/.test(item.text)));
    assert.deepEqual(result.refresh,{busy:'false',spinner:false,disabled:false});
    const [openai,claude,antigravity,qwen]=result.after;
    assert.equal(openai.plan,'Piano: Plus');
    assert.deepEqual(openai.limits.map(limit=>[limit.label,limit.width,limit.value]),[['Limite settimanale','2%','2']]);
    assert.match(openai.limits[0].meta,/^2% usato · 98% rimanente · Si resetta /);
    assert.deepEqual(openai.stats,['Crediti: 62.500','Reset dei limiti disponibili: 2']);
    assert.equal(claude.plan,'Ultimo piano rilevato: Pro');
    assert.deepEqual(claude.limits.map(limit=>[limit.label,limit.width,limit.warn,limit.full]),[
      ['Limite di 5 ore','31%',false,false],['Limite settimanale','11%',false,false],['Limite settimanale (Sonnet only)','93%',false,true]]);
    assert.match(claude.limits[0].meta,/^31% usato · 69% rimanente · Si resetta /);
    assert.equal(claude.limits[2].meta,'93% usato · 7% rimanente');
    assert.deepEqual(antigravity.groups,['Gemini Models','Claude and GPT models']);
    assert.deepEqual(antigravity.limits.map(limit=>[limit.label,limit.meta.split(' · ').slice(0,2).join(' · ')]),[
      ['Limite di 5 ore','0% usato · 100% rimanente'],['Limite settimanale','2% usato · 98% rimanente'],
      ['Daily Limit','50% usato · 50% rimanente'],['Limite settimanale','75% usato · 25% rimanente']],'5-hour first in each group, used and left both shown');
    assert.equal(antigravity.plan,'Piano non disponibile');assert.deepEqual(antigravity.stats,['Crediti: 0']);
    assert.equal(qwen.plan,'Piano configurato: ModelStudio Token Plan (Global/Intl)');
    assert.deepEqual(qwen.stats,['Oggi: 1.234.567 token · 85 richieste','Questo mese: 12.345.678 token · 850 richieste']);
    assert.deepEqual(qwen.limits,[]);assert.ok(!/non sono disponibili/.test(qwen.text));
  });
  await test('returning within a minute shows the reports at once without starting any CLI',async()=>{
    const result=await page(`(async()=>{fixture.requests.length=0;fixture.usage.section('workflow');fixture.usage.section('usage');await fixture.idle();return{requests:fixture.requests,summary:fixture.summary()}})()`);
    assert.deepEqual(result.requests,[{snapshot:true}]);assert.equal(result.summary.length,4);assert.ok(result.summary.every(item=>item.limits.length||item.stats.length));
  });
  await test('Refresh forces every idle provider and never duplicates a query still running',async()=>{
    const result=await page(`(async()=>{
      fixture.requests.length=0;fixture.hold.add('claude');fixture.reports.openai.bars[0].percent=84;
      document.getElementById('usage-refresh').click();
      await fixture.until(()=>fixture.pending.length===1&&fixture.requests.length===5);
      document.getElementById('usage-refresh').click();
      await fixture.until(()=>fixture.requests.length===9);await fixture.settle();
      const during={requests:fixture.requests.slice(),claude:fixture.summary().find(item=>item.id==='claude'),refresh:fixture.refreshState()};
      fixture.reports.claude.bars[0].percent=44;fixture.hold.delete('claude');fixture.release('claude');await fixture.idle();
      return{during,after:fixture.summary(),refresh:fixture.refreshState()};
    })()`);
    const forced=id=>({provider:id,force:true});
    assert.deepEqual(result.during.requests,[{snapshot:true},forced('openai'),forced('claude'),forced('antigravity'),forced('qwen'),
      {snapshot:true},forced('openai'),forced('antigravity'),forced('qwen')]);
    assert.equal(result.during.claude.spinner,true);assert.equal(result.during.claude.limits[0].width,'31%','the last report stays visible while refreshing');
    assert.deepEqual(result.during.refresh,{busy:'true',spinner:true,disabled:false});
    assert.equal(result.after[0].limits[0].width,'84%');assert.equal(result.after[1].limits[0].width,'44%');
    assert.deepEqual(result.refresh,{busy:'false',spinner:false,disabled:false});
  });
  await test('only a visible Usage page refreshes stale reports; a hidden page starts no CLI',async()=>{
    const result=await page(`(async()=>{
      const realNow=Date.now;Date.now=()=>realNow()+120000;
      try{
        fixture.usage.section('workflow');fixture.requests.length=0;await fixture.tick();const hidden=fixture.requests.slice();
        fixture.usage.section('usage');await fixture.idle();const shown=fixture.requests.slice();
        fixture.requests.length=0;await fixture.tick();await fixture.idle();const fresh=fixture.requests.slice();
        return{hidden,shown,fresh,timers:fixture.usageIntervals.length};
      }finally{Date.now=realNow;}
    })()`);
    assert.equal(result.timers,1);
    assert.deepEqual(result.hidden,[],'no query while another section is open');
    assert.deepEqual(result.shown,[{snapshot:true},...['openai','claude','antigravity','qwen'].map(provider=>({provider,force:false}))]);
    assert.deepEqual(result.fresh,[],'fresh reports are not queried again by the timer');
  });
  await test('the timer refreshes a visible page once its reports are older than a minute',async()=>{
    const result=await page(`(async()=>{
      fixture.requests.length=0;
      fixture.usage.section('usage');await fixture.idle();fixture.requests.length=0;
      const latest=Math.max(...fixture.connected.map(id=>fixture.cache[id].fetchedAt));
      const realNow=Date.now;Date.now=()=>latest+61000;
      try{await fixture.tick();await fixture.idle();}finally{Date.now=realNow;}
      return fixture.requests;
    })()`);
    assert.deepEqual(result,[{snapshot:true},...['openai','claude','antigravity','qwen'].map(provider=>({provider,force:false}))]);
  });
  await test('a provider failure stays in its block and replaces its old report; a disconnected provider disappears',async()=>{
    const result=await page(`(async()=>{
      fixture.reports.openai={ok:false,errorKey:'Could not load usage.',detail:'The CLI did not answer in time.',plan:{label:'Plus'}};
      fixture.reports.qwen={ok:false,bars:[],errorKey:'The "{command}" command was not found. Install the {name} CLI and try again.',vars:{command:'qwen',name:'Qwen'}};
      fixture.connected=fixture.connected.filter(id=>id!=='antigravity');
      document.getElementById('usage-refresh').click();await fixture.idle();return fixture.summary();
    })()`);
    assert.deepEqual(result.map(item=>item.id),['openai','claude','qwen']);
    assert.deepEqual(result[0].limits,[]);assert.equal(result[0].plan,'Piano: Plus');
    assert.deepEqual(result[0].errors,['Impossibile caricare l\'utilizzo.']);assert.match(result[0].text,/La CLI non ha risposto in tempo\./);
    assert.ok(!result[0].text.includes('84%'));
    assert.equal(result[1].limits.length,3,'other providers are unaffected');
    assert.match(result[2].errors[0],/"qwen".*Qwen/,'error variables are filled in');
  });
  await test('a failed snapshot shows an error, and the page recovers on the next refresh',async()=>{
    const result=await page(`(async()=>{
      fixture.throwUsage=true;document.getElementById('usage-refresh').click();await fixture.idle();
      const failed={text:document.getElementById('usage-list').textContent,bars:document.querySelectorAll('#usage-list .usage-bar').length,refresh:fixture.refreshState()};
      fixture.throwUsage=false;document.getElementById('usage-refresh').click();await fixture.idle();
      return{failed,summary:fixture.summary()};
    })()`);
    assert.equal(result.failed.bars,0);assert.match(result.failed.text,/Impossibile/);assert.equal(result.failed.refresh.busy,'false');
    assert.deepEqual(result.summary.map(item=>item.id),['openai','claude','qwen']);
  });
  await test('an older main process that answers with every provider still fills the page',async()=>{
    const result=await page(`(async()=>{
      fixture.mainMode='old';fixture.reports.openai={ok:true,bars:[{kind:'weekly',percent:12}]};fixture.requests.length=0;
      document.getElementById('usage-refresh').click();await fixture.idle();
      const summary=fixture.summary();fixture.mainMode='new';return{summary,requests:fixture.requests};
    })()`);
    assert.deepEqual(result.requests,[{snapshot:true}],'one request per refresh, as before');
    assert.equal(result.summary[0].limits[0].width,'12%');assert.equal(result.summary.length,3);
  });
  await test('with no connected provider the page explains how to connect one',async()=>{
    const result=await page(`(async()=>{fixture.connected=[];document.getElementById('usage-refresh').click();await fixture.idle();
      const empty=document.getElementById('usage-empty');return{blocks:fixture.summary().length,visible:empty.checkVisibility(),text:empty.textContent.trim()};})()`);
    assert.equal(result.blocks,0);assert.equal(result.visible,true);assert.match(result.text,/Nessun provider è connesso/);
  });
  for(const language of ['it','en'])for(const theme of ['light','dark']) {
    await test(`${language}/${theme}: long labels fit a narrow Usage panel`,async()=>{
      const result=await page(`(async()=>{
        document.documentElement.dataset.theme=${JSON.stringify(theme)};fixture.usageLanguage=${JSON.stringify(language)};
        fixture.connected=['claude','antigravity','qwen'];fixture.reports.antigravity.bars[0].group='G'.repeat(70);
        fixture.reports.qwen={ok:true,bars:[],stats:[{kind:'tokens-today',tokens:1234567,requests:85}]};
        const view=document.getElementById('usage-view');view.style.width='360px';
        document.getElementById('usage-refresh').click();await fixture.idle();
        const blocks=[...view.querySelectorAll('[data-usage-provider]')];
        const result={width:view.getBoundingClientRect().width,overflow:blocks.filter(block=>block.scrollWidth>block.clientWidth+1).map(block=>block.dataset.usageProvider),
          text:document.getElementById('usage-list').textContent};
        view.style.width='';return result;
      })()`);
      assert.equal(result.width,360);assert.deepEqual(result.overflow,[]);
      if(language==='en'){assert.match(result.text,/5-hour limit/);assert.match(result.text,/44% used · 56% left/);assert.match(result.text,/Today: 1,234,567 tokens · 85 requests/);}
    });
  }
  await test('no renderer errors, provider conversations or account actions occur',async()=>{assert.deepEqual(await page('fixture.errorDetails'),[]);assert.deepEqual(await page('fixture.data.calls'),[]);});
  process.stdout.write(JSON.stringify({total,passed:total-failures.length,failures},null,2)+'\n');win.destroy();app.exit(failures.length?1:0);
}
main().catch(error=>{process.stderr.write(error.stack+'\n');app.exit(1);});
