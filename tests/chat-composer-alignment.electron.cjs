/* Offline geometry regression using project.html, ChatPane and the real CSS.
 * YAAM_CHAT_UI_TMPDIR selects the private scratch root. No provider runs.
 * YAAM_COMPOSER_STYLES optionally selects a saved pre-fix stylesheet.
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { renderContent, stopContentRenderer } = require('../src/main/content-renderer');
const rendererRoot = path.resolve(__dirname, '../src/renderer');
const scratchRoot = process.env.YAAM_CHAT_UI_TMPDIR || os.tmpdir();
fs.mkdirSync(scratchRoot, { recursive: true });
const scratch = fs.mkdtempSync(path.join(scratchRoot, 'YAAM-composer-alignment-'));
app.setPath('userData', path.join(scratch, 'profile'));
app.setPath('sessionData', path.join(scratch, 'session'));
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
const source = fs.readFileSync(path.join(__dirname, 'chat-ui.electron.cjs'), 'utf8');
const mocks = source.slice(source.indexOf('function mocks() {'), source.indexOf('\nfunction page(script)'));
const helperStart = source.indexOf('    fixture.panes = () =>');
const helpers = source.slice(helperStart, source.indexOf('\n  })()`);', helperStart));
const failures = [], samples = [];
let win;
const page = code => win.webContents.executeJavaScript(`(async()=>{try{return await (${code});}catch(error){return {fixtureError:error.stack};}})()`, true).then(result=>{if(result?.fixtureError)throw Error(result.fixtureError);return result;});
async function test(name, run) {
  try { await run(); process.stdout.write(`PASS ${name}\n`); }
  catch (error) { failures.push(name); process.stdout.write(`FAIL ${name}: ${error.message}\n`); }
}
function aligned(sample) {
  const { controls, pane, bar } = sample;
  for (const item of Object.values(controls)) {
    assert.ok(item.visible, `${sample.label}: ${item.name} hidden`);
    assert.ok(item.left >= bar.left - 1 && item.right <= bar.right + 1,
      `${sample.label}: ${item.name} escapes toolbar ${JSON.stringify(item)}`);
    assert.ok(item.top >= bar.top - 1 && item.bottom <= bar.bottom + 1,
      `${sample.label}: ${item.name} escapes toolbar vertically`);
  }
  assert.ok(sample.scrollWidth <= sample.clientWidth + 1, `${sample.label}: composer horizontal overflow`);
  assert.ok(bar.left >= pane.left - 1 && bar.right <= pane.right + 1, `${sample.label}: toolbar escapes pane`);
  const action = controls['chat-send'];
  for (const name of ['chat-attach', 'chat-provider-button', ...(controls['chat-enqueue']?['chat-enqueue']:[])]) {
    assert.ok(Math.abs(controls[name].cy - action.cy) <= 1,
      `${sample.label}: ${name} center ${controls[name].cy} differs from Send ${action.cy}`);
  }
  const contextNames = ['chat-kb-add', 'chat-context-usage', 'chat-YAAM-compact', 'chat-subagent-archive', 'chat-permission-button', 'chat-mic'];
  const context = contextNames.map(name => controls[name]);
  // Controls occupying one visual row must share its center; wrapping must
  // produce complete rows, never an isolated permission/microphone stair.
  const groups = [];
  for (const item of context) {
    let row = groups.find(row => row.some(other => Math.min(other.bottom, item.bottom) - Math.max(other.top, item.top) > Math.min(other.height, item.height) / 2));
    if (!row) groups.push(row = []);
    row.push(item);
  }
  for (const row of groups) {
    assert.ok(Math.max(...row.map(item => item.cy)) - Math.min(...row.map(item => item.cy)) <= 1,
      `${sample.label}: context controls have different centers: ${JSON.stringify(row.map(item => [item.name, item.cy]))}`);
  }
  if (context.every(item => item.left >= controls['chat-provider-button'].right - 1 && item.right <= action.left + 1)) {
    assert.equal(groups.length, 1, `${sample.label}: middle controls wrap while Send/Attach remain on another baseline`);
    assert.ok(Math.abs(context[0].cy - action.cy) <= 1, `${sample.label}: context row differs from Send`);
  }
  assert.ok(controls['chat-schedule-button'].bottom <= action.top + 1, `${sample.label}: Schedule overlaps Send`);
  assert.ok(Math.abs(controls['chat-schedule-button'].cx - action.cx) <= 1, `${sample.label}: Schedule is not above Send`);
  const all = Object.values(controls);
  for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) {
    const a = all[i], b = all[j];
    assert.ok(Math.min(a.right, b.right) - Math.max(a.left, b.left) <= 1
      || Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) <= 1,
    `${sample.label}: ${a.name} overlaps ${b.name}`);
  }
}
// Several selected chats hide the per-chat controls. The remaining toggles
// must close ranks on the Send row, the target count must sit beside Send,
// and the toolbar must keep the single-chat height and Send position.
function broadcastAligned(sample, single) {
  const { controls, bar } = sample, send = controls['chat-send'], count = controls['chat-broadcast-count'];
  for (const name of ['chat-provider-button', 'chat-context-usage', 'chat-YAAM-compact', 'chat-subagent-archive', 'chat-permission-button']) {
    assert.equal(controls[name].visible, false, `${sample.label}: ${name} belongs to one chat and must leave the toolbar`);
  }
  assert.equal(controls['chat-enqueue'], undefined, `${sample.label}: Enqueue is not offered to several chats`);
  const shown = ['chat-attach', 'chat-kb-add', 'chat-mic', 'chat-schedule-button', 'chat-broadcast-count', 'chat-send'].map(name => controls[name]);
  for (const item of shown) {
    assert.ok(item.visible, `${sample.label}: ${item.name} hidden`);
    assert.ok(item.left >= bar.left - 1 && item.right <= bar.right + 1 && item.top >= bar.top - 1 && item.bottom <= bar.bottom + 1,
      `${sample.label}: ${item.name} escapes toolbar ${JSON.stringify(item)}`);
  }
  assert.ok(sample.scrollWidth <= sample.clientWidth + 1, `${sample.label}: composer horizontal overflow`);
  for (const name of ['chat-attach', 'chat-kb-add', 'chat-mic', 'chat-broadcast-count']) {
    assert.ok(Math.abs(controls[name].cy - send.cy) <= 1, `${sample.label}: ${name} center ${controls[name].cy} differs from Send ${send.cy}`);
  }
  assert.ok(controls['chat-schedule-button'].bottom <= send.top + 1 && Math.abs(controls['chat-schedule-button'].cx - send.cx) <= 1,
    `${sample.label}: Schedule is not above Send`);
  // Consecutive toggles keep the pitch a single chat uses between Attach and
  // the provider button, so an emptied column never shows as a hole.
  const pitch = single.controls['chat-provider-button'].left - single.controls['chat-attach'].left;
  const gap = pitch - single.controls['chat-attach'].width;
  assert.ok(controls['chat-kb-add'].left - controls['chat-attach'].left <= pitch + 1,
    `${sample.label}: Knowledge Base leaves a hole after Attach (${controls['chat-kb-add'].left - controls['chat-attach'].left} > ${pitch})`);
  assert.ok(controls['chat-mic'].left - controls['chat-kb-add'].left <= pitch + 1,
    `${sample.label}: Microphone leaves a hole after Knowledge Base (${controls['chat-mic'].left - controls['chat-kb-add'].left} > ${pitch})`);
  assert.ok(count.left >= controls['chat-mic'].right - 1 && count.right <= send.left + 1 && send.left - count.right <= gap + 1,
    `${sample.label}: the count is not beside Send ${JSON.stringify([count, send])}`);
  assert.ok(Math.abs(bar.height - single.bar.height) <= 1, `${sample.label}: toolbar height ${bar.height} differs from a single chat ${single.bar.height}`);
  for (const name of ['chat-attach', 'chat-schedule-button', 'chat-send']) {
    const item = controls[name], reference = single.controls[name];
    assert.ok(Math.abs((item.left - bar.left) - (reference.left - single.bar.left)) <= 1 && Math.abs((item.top - bar.top) - (reference.top - single.bar.top)) <= 1,
      `${sample.label}: ${name} moved with the selection`);
  }
  for (let i = 0; i < shown.length; i++) for (let j = i + 1; j < shown.length; j++) {
    const a = shown[i], b = shown[j];
    assert.ok(Math.min(a.right, b.right) - Math.max(a.left, b.left) <= 1 || Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) <= 1,
      `${sample.label}: ${a.name} overlaps ${b.name}`);
  }
}
async function measure(label, extra = []) {
  const result = await page(`(() => {
    const pane = document.getElementById('chat-input').closest('.chat-pane');
    const rect = node => {const r=node.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height,cx:r.left+r.width/2,cy:r.top+r.height/2};};
    const names=['chat-attach','chat-provider-button','chat-kb-add','chat-context-usage','chat-YAAM-compact','chat-subagent-archive','chat-permission-button','chat-mic','chat-schedule-button','chat-send'];
    if(fixture.field(pane,'chat-enqueue')?.checkVisibility())names.push('chat-enqueue');
    names.push(...${JSON.stringify(extra)});
    const box=pane.querySelector('.chat-composer-box');
    return {label:${JSON.stringify(label)},pane:rect(pane),bar:rect(pane.querySelector('.chat-composer-bar')),controls:Object.fromEntries(names.map(name=>{const el=fixture.field(pane,name)||pane.querySelector('#'+name);if(!el)throw Error('Missing geometry control '+name);return [name,{name,...rect(el),visible:el.checkVisibility()}]})),scrollWidth:box.scrollWidth,clientWidth:box.clientWidth,subagents:pane.querySelectorAll('.chat-subagent').length};
  })()`);
  samples.push(result); return result;
}
async function setWidth(width) {
  await page(`(async()=>{
    // Same CSS properties the sidebar drag handlers persist. Keep the window
    // fixed to isolate sidebar/container changes from media-query changes.
    document.getElementById('project-sidebar').classList.add('is-resizing');
    document.getElementById('chat-history').classList.add('is-resizing');
    document.documentElement.style.setProperty('--project-sidebar-width',((innerWidth-12-${width})/2)+'px');
    document.documentElement.style.setProperty('--chat-history-width',((innerWidth-12-${width})/2)+'px');
    await fixture.until(()=>Math.abs(document.getElementById('chat-input').closest('.chat-pane').getBoundingClientRect().width-${width})<1);
  })()`);
}
async function main() {
  await app.whenReady();
  const preload = path.join(scratch, 'rendering.cjs');
  fs.writeFileSync(preload, "const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('YAAMRenderingFixture',{renderContentSync:p=>ipcRenderer.sendSync('alignment:render',p)});");
  ipcMain.on('alignment:render', async (event, payload) => { event.returnValue = await renderContent(payload); });
  win = new BrowserWindow({ show: false, width: 1280, height: 900, useContentSize: true, webPreferences: { preload, contextIsolation: true, sandbox: true, backgroundThrottling: false } });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (_detail, callback) => callback({ cancel: true }));
  let html = fs.readFileSync(path.join(rendererRoot, 'project.html'), 'utf8').replace(/<script src="js\/(?:workflow|kb-explorer)\.js"><\/script>/g, '');
  if (process.env.YAAM_COMPOSER_STYLES) html = html.replace('href="styles.css"', `href="${pathToFileURL(process.env.YAAM_COMPOSER_STYLES).href}"`);
  html = html.replace('<head>', `<head><base href="${pathToFileURL(rendererRoot + path.sep).href}"><script>${mocks};mocks();YAAM.getSettingsSync=()=>({theme:'light',connectors:{openai:'connected',claude:'connected',grok:'connected',qwen:'connected',antigravity:'connected'}});</script>`);
  const fixtureFile = path.join(scratch, 'fixture.html'); fs.writeFileSync(fixtureFile, html); await win.loadFile(fixtureFile);
  await page(`(async()=>{
    document.getElementById('workflow-view').classList.add('hidden');
    for(const id of ['chat-view','chat-history','chat-history-divider'])document.getElementById(id).classList.remove('hidden');
    ${helpers}
    fixture.openQueueChat=async id=>{fixture.click('[data-chat-id="'+id+'"] .chat-history-open');await fixture.until(()=>YAAMChat.active()?.id===id&&!document.getElementById('chat-model').disabled);};
  })()`);
  for (const provider of ['openai', 'claude', 'grok', 'qwen', 'antigravity']) for (const theme of ['light', 'dark']) {
    await page(`(async()=>{
      document.documentElement.dataset.theme=${JSON.stringify(theme)};
      await fixture.seedSplitChats([{id:'alignment-${provider}-${theme}',provider:${JSON.stringify(provider)},model:'gpt-5.4',permissionMode:'ask',messages:[{role:'assistant',provider:${JSON.stringify(provider)},status:'complete',content:'Fixture result',subagents:Array.from({length:5},(_,i)=>({id:'child-'+i,title:'Controllare allineamento durante il ridimensionamento '+i,status:i===0?'running':'completed',output:i===0?'':'Verifica completata'}))}]}]);
      document.getElementById('chat-context-count').textContent='106.1k / 258.4k';
      document.getElementById('chat-permission-label').textContent='Never ask';
    })()`);
    await test(`${provider} ${theme}: sidebar resizing preserves toolbar rows`, async () => {
      const results = [];
      for (const width of [800, 761, 760, 759, 680, 560, 540, 520, 501, 500, 499, 480, 400, 352, 501, 680, 800]) {
        await setWidth(width);
        const sample = await measure(`${provider} ${theme} width ${width}`);
        assert.ok(Math.abs(sample.pane.width - width) <= 1, 'fixture must exercise intended panel width');
        assert.equal(sample.subagents, 5); results.push(sample);
      }
      results.forEach(aligned);
    });
  }
  await test('subagent chips cannot change the toolbar geometry', async () => {
    const states=[];
    for(const withChildren of [false,true,false]) {
      await page(`(async()=>{
        await fixture.seedSplitChats([{id:'alignment-chips-'+${withChildren},provider:'qwen',model:'gpt-5.4',messages:[{role:'assistant',status:'complete',content:'Fixture answer',subagents:${withChildren}?Array.from({length:8},(_,i)=>({id:'long-child-'+i,title:'Un incarico molto lungo del subagente '+i,status:'completed',output:'Completato'})):[]}]}]);
        document.getElementById('chat-context-count').textContent='106.1k / 258.4k';
        document.getElementById('chat-permission-label').textContent='Never ask';
      })()`);
      await setWidth(560);states.push(await measure('subagent chips '+withChildren));
    }
    assert.deepEqual(states.map(state=>state.subagents),[0,8,0]);
    const relative=state=>Object.fromEntries(Object.entries(state.controls).map(([name,item])=>[name,[item.left-state.bar.left,item.top-state.bar.top,item.width,item.height]]));
    assert.deepEqual(relative(states[0]),relative(states[1]));
    assert.deepEqual(relative(states[0]),relative(states[2]));
    states.forEach(aligned);
  });
  await test('125 percent zoom retains complete rows while resizing', async () => {
    win.webContents.setZoomFactor(1.25);
    try {
      const results=[];
      for(const width of [761,760,759,680,560,520,501,500,480,400,352,680]) {
        await setWidth(width);results.push(await measure('zoom125 '+width));
      }
      results.forEach(aligned);
    } finally { win.webContents.setZoomFactor(1);await page('fixture.settle()'); }
  });
  await test('the empty composer shows every wrapped placeholder line after resizing and clearing a draft', async () => {
    const key = await page("document.getElementById('chat-input').dataset.i18nPlaceholder");
    const languages = require('../src/i18n/default-translations.json');
    const heights = () => page("(() => { const el = document.getElementById('chat-input'); return [el.clientHeight, el.scrollHeight]; })()");
    for (const language of ['it', 'en']) {
      const placeholder = languages[language].chat_composer[key];
      await page(`document.getElementById('chat-input').placeholder = ${JSON.stringify(placeholder)}`);
      await setWidth(800);
      const [wide] = await heights();
      await setWidth(352);
      const [wrapped, content] = await heights();
      assert.ok(wrapped > wide, language + ': a wrapped hint needs more height');
      assert.equal(wrapped, content, language + ': all lines fit');
      await page("fixture.input('A')");
      const [draft] = await heights();
      assert.ok(draft < wrapped, 'a one-line draft fits the smaller field');
      await page("fixture.input('')");
      assert.deepEqual(await heights(), [wrapped, wrapped]);
    }
  });
  await test('active response and queued input preserve aligned controls', async () => {
    const index = await page(`(async()=>{const index=fixture.data.calls.length;fixture.enter('A response in progress');await fixture.until(()=>fixture.data.calls.length===index+1);fixture.input('A follow-up draft');await fixture.settle();return index;})()`);
    const results=[];
    for(const width of [800, 680, 560, 501, 500, 352]){await setWidth(width);results.push(await measure('active '+width));}
    await page(`(async()=>{fixture.finish(${index},'Done');await fixture.until(()=>!YAAMChat.active().isRunning);})()`);
    results.forEach(aligned);
  });
  await test('split panes keep rows aligned independently at 320px and low height', async () => {
    await page(`(async()=>{
      document.documentElement.style.setProperty('--project-sidebar-width','160px');
      document.documentElement.style.setProperty('--chat-history-width','200px');
      await fixture.seedSplitChats([{id:'alignment-split-a',provider:'qwen'},{id:'alignment-split-b',provider:'grok'},{id:'alignment-split-c',provider:'claude'}]);
      const a=fixture.pane('alignment-split-a'),b=await fixture.splitChat('alignment-split-b',a,'right');await fixture.splitChat('alignment-split-c',b,'bottom');
    })()`);
    const results=[];
    for(const width of [1700,1280,1018]) {
      win.setContentSize(width,800);await page('fixture.settle()');
      for(const id of ['alignment-split-a','alignment-split-b','alignment-split-c']) {
        await page(`fixture.activatePane(fixture.pane(${JSON.stringify(id)}))`);
        results.push(await measure('split '+width+' '+id));
      }
    }
    results.forEach(aligned);
  });
  await test('offline alert lines up with each split composer, including the collapsed input, in both themes', async () => {
    const results = await page(`(async () => {
      const panes = ['a','b','c'].map(key => fixture.pane('alignment-split-' + key));
      const field = (pane, id) => fixture.field(pane, 'chat-' + id);
      const samples = [];
      fixture.setOffline(true);
      try {
        for (const theme of ['light', 'dark']) {
          document.documentElement.dataset.theme = theme;
          field(panes[2], 'composer-collapse').click();
          await fixture.settle();
          for (const pane of panes) {
            const alert = field(pane, 'offline'), box = pane.querySelector('.chat-composer-box');
            const a = alert.getBoundingClientRect(), b = box.getBoundingClientRect(), p = pane.getBoundingClientRect();
            samples.push({ theme, visible: a.height > 0 && a.top >= p.top && b.bottom <= p.bottom + 1,
              aligned: Math.abs(a.left-b.left)<1 && Math.abs(a.right-b.right)<1 && a.bottom <= b.top,
              wrapped: alert.scrollWidth <= alert.clientWidth + 1, disabled: field(pane,'input').disabled,
              collapsed: box.classList.contains('is-composer-collapsed') });
          }
          field(panes[2], 'composer-restore').click();
          await fixture.settle();
        }
      } finally { fixture.setOffline(false); }
      return { samples, restored: panes.every(pane => !field(pane,'input').disabled && !field(pane,'offline').checkVisibility()) };
    })()`);
    assert.ok(results.restored);
    assert.equal(results.samples.filter(item => item.collapsed).length, 2);
    for (const item of results.samples) assert.ok(item.visible && item.aligned && item.wrapped && item.disabled, JSON.stringify(item));
  });
  await test('Stop and Enqueue stay distinct in a running 320px by 448px pane', async()=>{
    const started=await page(`(async()=>{
      const pane=fixture.pane('alignment-split-c');await fixture.activatePane(pane);
      const index=fixture.data.calls.length;fixture.paneInput(pane,'Long response',true);
      await fixture.until(()=>fixture.data.calls.length===index+1);fixture.paneInput(pane,'Draft to queue');
      await fixture.settle();return {index,stop:fixture.field(pane,'chat-send').classList.contains('is-stop')};
    })()`);
    const sample=await measure('320x448 Stop and Enqueue');
    await page(`(async()=>{fixture.finish(${started.index},'Done');await fixture.until(()=>!YAAMChat.active().isRunning);})()`);
    assert.equal(started.stop,true);assert.equal(sample.pane.width,320);assert.equal(sample.pane.height,448);
    assert.ok(sample.controls['chat-enqueue']);aligned(sample);
  });
  await test('provider, permissions, microphone and schedule remain clickable at 320px', async()=>{
    const result=await page(`(async()=>{
      const pane=fixture.pane('alignment-split-c');await fixture.activatePane(pane);fixture.paneInput(pane,'Draft retained by controls');
      const results=[];
      for(const [buttonName,menuName,closeName] of [
        ['chat-provider-button','chat-provider-menu','chat-provider-close'],
        ['chat-permission-button','chat-permission-menu','chat-permission-close'],
        ['chat-mic','chat-mic-menu','chat-mic-close'],
        ['chat-schedule-button','chat-schedule-menu','chat-schedule-close']]) {
        const button=fixture.field(pane,buttonName),menu=fixture.field(pane,menuName);
        button.scrollIntoView({block:'center',inline:'center'});await fixture.settle();
        const r=button.getBoundingClientRect(),hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);
        const clickable=hit===button||button.contains(hit);button.click();
        await fixture.until(()=>menu.matches(':popover-open'));const m=menu.getBoundingClientRect();
        results.push({buttonName,clickable,open:menu.matches(':popover-open'),bounded:m.left>=0&&m.top>=0&&m.right<=innerWidth+1&&m.bottom<=innerHeight+1});
        fixture.field(pane,closeName).click();await fixture.until(()=>!menu.matches(':popover-open'));
      }
      return {results,draft:fixture.field(pane,'chat-input').value};
    })()`);
    for(const item of result.results) {
      assert.equal(item.clickable,true,item.buttonName+' native hit area');
      assert.equal(item.open,true,item.buttonName+' popover');
      assert.equal(item.bounded,true,item.buttonName+' viewport bounds');
    }
    assert.equal(result.draft,'Draft retained by controls');
  });
  await test('selected chats keep the remaining controls packed on the Send row at every width', async()=>{
    win.setContentSize(1280,900);await page('fixture.settle()');
    await page(`(async()=>{
      document.documentElement.dataset.theme='light';
      await fixture.seedSplitChats([{id:'alignment-broadcast-a',provider:'claude',permissionMode:'ask'},{id:'alignment-broadcast-b',provider:'openai'},{id:'alignment-broadcast-c',provider:'grok'}]);
      // Every composer update re-renders the real context usage, so the fixture
      // labels are applied again after each selection change.
      fixture.labels=()=>{document.getElementById('chat-context-count').textContent='106.1k / 258.4k';document.getElementById('chat-permission-label').textContent='Never ask';};
      fixture.input('Draft for the selected chats');await fixture.settle();fixture.labels();
      fixture.selection=async on=>{const toggle=document.getElementById('chat-history-select');if((toggle.getAttribute('aria-pressed')==='true')!==on)toggle.click();await fixture.settle();};
      fixture.check=async id=>{document.querySelector('#chat-history-list [data-chat-id="'+id+'"] .chat-history-check').click();await fixture.settle();};
    })()`);
    const composer=()=>page(`(()=>{const pane=document.getElementById('chat-input').closest('.chat-pane');return {broadcast:pane.querySelector('.chat-composer-bar').classList.contains('is-broadcast'),count:document.getElementById('chat-broadcast-count').textContent,hint:document.getElementById('chat-submit-hint').textContent,draft:document.getElementById('chat-input').value};})()`);
    const widths=[900,761,760,759,560,400,352];
    const single={},selected={},restored={};
    for(const width of widths){await setWidth(width);single[width]=await measure('single chat '+width);}
    await page(`(async()=>{await fixture.selection(true);await fixture.check('alignment-broadcast-b');await fixture.check('alignment-broadcast-c');})()`);
    assert.deepEqual(await composer(),{broadcast:true,count:'2',hint:'Send to 2 chats',draft:'Draft for the selected chats'});
    for(const width of widths){await setWidth(width);selected[width]=await measure('selected chats '+width,['chat-broadcast-count']);}
    await page('(async()=>{await fixture.selection(false);fixture.labels();})()');
    assert.deepEqual(await composer(),{broadcast:false,count:'0',hint:'Send',draft:'Draft for the selected chats'});
    for(const width of widths){await setWidth(width);restored[width]=await measure('selection left '+width);}
    const relative=sample=>Object.fromEntries(Object.entries(sample.controls).map(([name,item])=>[name,[item.left-sample.bar.left,item.top-sample.bar.top,item.width,item.height,item.visible]]));
    for(const width of widths){
      aligned(single[width]);aligned(restored[width]);
      broadcastAligned(selected[width],single[width]);
      assert.deepEqual(relative(restored[width]),relative(single[width]),'leaving the selection restores the single-chat toolbar at '+width);
    }
  });
  await test('a long draft in a new or existing chat keeps the composer anchored at the bottom', async()=>{
    win.setContentSize(1100,870);await page('fixture.settle()');
    const draft=Array.from({length:60},(_,i)=>'Line '+(i+1)+' of a long draft that must not move the composer.').join('\n');
    for(const messages of [[],[{role:'user',content:'Hello',status:'complete'},{role:'assistant',status:'complete',content:'Answer'}]]){
      const result=await page(`(async()=>{
        await fixture.seedSplitChats([{id:'alignment-anchor-${messages.length}',provider:'claude',permissionMode:'ask',messages:${JSON.stringify(messages)}}]);
        const input=document.getElementById('chat-input');input.focus();
        input.value=${JSON.stringify(draft)};input.setSelectionRange(input.value.length,input.value.length);
        input.dispatchEvent(new Event('input',{bubbles:true}));await fixture.settle();
        const view=document.getElementById('chat-view');view.scrollTop=10000;await fixture.settle();
        const pane=input.closest('.chat-pane'),composer=pane.querySelector('.chat-composer').getBoundingClientRect(),box=pane.getBoundingClientRect();
        return {overflow:view.scrollHeight-view.clientHeight,scrollTop:view.scrollTop,gap:Math.round(box.bottom-composer.bottom),inputScroll:input.scrollHeight>input.clientHeight};
      })()`);
      assert.deepEqual(result,{overflow:0,scrollTop:0,gap:0,inputScroll:true},messages.length?'existing chat':'new chat');
    }
  });
  await test('no application errors occurred', async()=>assert.deepEqual(await page('fixture.data.errors'), []));
  fs.writeFileSync(path.join(scratchRoot,'composer-alignment-metrics.json'),JSON.stringify(samples,null,2));
  win.destroy();stopContentRenderer();fs.rmSync(scratch,{recursive:true,force:true});
  process.stdout.write(`${samples.length} geometry samples; ${failures.length} failed groups\n`);app.exit(failures.length?1:0);
}
main().catch(error=>{process.stderr.write(error.stack+'\n');stopContentRenderer();if(win&&!win.isDestroyed())win.destroy();app.exit(1);});
