/* Real Chat renderer with offline IPC/provider mocks. No application preload,
 * native CLI, account, user chat or network is used.
 * Run: node_modules/.bin/electron tests/chat-native-permissions.electron.cjs
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const { renderContent, stopContentRenderer } = require('../src/main/content-renderer');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const translations = require('./flat-translations.cjs');
const nativePermissions = require('../src/shared/chat-permissions');
const renderer = path.resolve(__dirname, '../src/renderer');
const scratch = fs.mkdtempSync(path.join(process.env.YAAM_TEST_TMPDIR || os.tmpdir(), 'YAAM-native-permissions-'));
app.setPath('userData', path.join(scratch, 'data'));
app.setPath('sessionData', path.join(scratch, 'sessions'));
app.commandLine.appendSwitch('disable-background-networking');
const shared = fs.readFileSync(path.join(__dirname, 'chat-ui.electron.cjs'), 'utf8');
const from = shared.indexOf('function mocks() {'), to = shared.indexOf('\nfunction page(script)', from);
assert.ok(from >= 0 && to > from);
let win, total = 0;
const failures = [];
const screenshotRoot = scratch;
const page = script => win.webContents.executeJavaScript(script, true);
async function test(name, run) {
  total++;
  try { await run(); process.stdout.write(`PASS ${name}\n`); }
  catch (error) { failures.push({ name, error: error.message }); process.stdout.write(`FAIL ${name}: ${error.stack}\n`); }
}

function setup(italian) {
  fixture.language = 'it';
  YAAM.getI18nSync = () => ({ language: fixture.language, translations: fixture.language === 'it' ? italian : {}, languages: [] });
  YAAM.getSettingsSync = () => ({ theme: 'light', connectors: { openai: 'connected', claude: 'connected', grok: 'connected', antigravity: 'connected', qwen: 'connected' } });
  fixture.catalogPending = [];
  YAAM.listProviderModels = async provider => {
    const result = { ok: true, defaultModel: provider + '-native', models: [{ id: provider + '-native', label: provider + ' native', efforts: ['low', 'high'] }], efforts: ['low', 'high'] };
    if (provider === 'antigravity') result.autoModeAvailable = false;
    if (fixture.holdCatalog) await new Promise(resolve => fixture.catalogPending.push({ provider, resolve }));
    return result;
  };
  fixture.field = (root, id) => root.querySelector('[data-chat-field="' + id + '"]');
  fixture.rect = node => { const r = node.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
  fixture.seed = (id, provider = 'openai', permissionMode = 'ask') => {
    const chat = { id, title: id, provider, model: provider + '-native', effort: 'high', permissionMode, messages: [], kb: [] };
    fixture.data.chats[id] = chat;
    return chat;
  };
  fixture.open = async id => {
    YAAMChat.show();
    await fixture.until(() => document.querySelector('[data-chat-id="' + id + '"] .chat-history-open'));
    document.querySelector('[data-chat-id="' + id + '"] .chat-history-open').click();
    await fixture.until(() => YAAMChat.active()?.id === id && !fixture.field(YAAMChat.active().root, 'chat-model').disabled);
    return YAAMChat.active().root;
  };
  fixture.mode = root => YAAMChat.forConversation(root.dataset.chatPaneId).selection.permissionMode;
  fixture.change = (root, field, value) => {
    const node = fixture.field(root, 'chat-permission-' + field);
    node.value = value;
    if (node.value !== value) throw new Error('Missing native option ' + field + ':' + value);
    node.dispatchEvent(new Event('change', { bubbles: true }));
  };
  fixture.type = (root, text, send = false) => {
    const input = fixture.field(root, 'chat-input');
    input.value = text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    if (send) input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  };
  fixture.chooseProvider = (root, provider) => fixture.field(root, 'chat-provider-list').querySelector('[data-provider="' + provider + '"]').click();
  fixture.idle = async root => fixture.until(() => !YAAMChat.forConversation(root.dataset.chatPaneId).isRunning);
  fixture.split = async (id, target, edge = 'right') => {
    const source = document.querySelector('[data-chat-id="' + id + '"] .chat-history-open');
    const dataTransfer = new DataTransfer(), r = target.getBoundingClientRect();
    const clientX = edge === 'bottom' ? r.left + r.width / 2 : r.right - 20;
    const clientY = edge === 'bottom' ? r.bottom - 20 : r.top + r.height / 2;
    source.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer }));
    target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer, clientX, clientY }));
    target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer, clientX, clientY }));
    source.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer }));
    await fixture.until(() => YAAMChat.active()?.id === id && !fixture.field(YAAMChat.active().root, 'chat-model').disabled);
    return YAAMChat.active().root;
  };
  for (const provider of ['openai', 'claude', 'grok', 'antigravity', 'qwen']) {
    fixture.seed('native-' + provider, provider);
    fixture.seed('legacy-auto-' + provider, provider, 'auto');
  }
  for (const id of ['queue-native', 'native-layout-a', 'native-layout-b', 'native-layout-c', 'native-compact']) fixture.seed(id);
  fixture.seed('native-plan', 'claude', 'claude:plan');
  fixture.seed('native-access', 'claude', 'claude:bypassPermissions');
}

async function main() {
  await app.whenReady();
  const preload = path.join(scratch, 'rendering-preload.cjs');
  fs.writeFileSync(preload, "const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('YAAMRenderingFixture',{renderContentSync:payload=>ipcRenderer.sendSync('fixture:render-content',payload)});");
  ipcMain.on('fixture:render-content',async(event,payload)=>{event.returnValue=await renderContent(payload);});
  win = new BrowserWindow({ width: 1300, height: 850, useContentSize: true, show: false,
    webPreferences: { preload, contextIsolation: true, sandbox: true, backgroundThrottling: false, partition: 'native-permissions-' + Date.now() } });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (_d, callback) => callback({ cancel: true }));
  let html = fs.readFileSync(path.join(renderer, 'project.html'), 'utf8').replace(/<script src="js\/(?:workflow|kb-explorer)\.js"><\/script>/g, '');
  html = html.replace('<head>', `<head><base href="${pathToFileURL(renderer + path.sep).href}"><script>${shared.slice(from, to)};mocks();(${setup})(${JSON.stringify(translations.it).replaceAll('<', '\\u003c')});</script>`);
  const filename = path.join(scratch, 'fixture.html'); fs.writeFileSync(filename, html); await win.loadFile(filename);
  await page(`(async()=>{document.getElementById('workflow-view').classList.add('hidden');for(const id of ['chat-view','chat-history','chat-history-divider'])document.getElementById(id).classList.remove('hidden');document.getElementById('nav-workflow').classList.remove('menu-active');document.getElementById('nav-chat').classList.add('menu-active');await fixture.open('native-openai')})()`);

  await test('provider-native defaults and legacy automatic chats restore without mixing provider options', async () => {
    const result = await page(`(async()=>{const output=[];for(const provider of ['openai','claude','grok']){const root=await fixture.open('native-'+provider);fixture.field(root,'chat-permission-button').click();await fixture.settle();output.push({provider,mode:fixture.mode(root),options:[...fixture.field(root,'chat-permission-mode').options].map(node=>node.value),sandbox:fixture.field(root,'chat-permission-sandbox').checkVisibility(),reviewer:fixture.field(root,'chat-permission-reviewer').checkVisibility()});fixture.field(root,'chat-permission-close').click();const automatic=await fixture.open('legacy-auto-'+provider);output.at(-1).automatic=fixture.mode(automatic);}return output})()`);
    assert.deepEqual(result.map(item => item.mode), ['openai:on-request:read-only:user', 'claude:manual', 'grok:default:configured']);
    assert.deepEqual(result.map(item => item.automatic), ['openai:never:danger-full-access:user', 'claude:bypassPermissions', 'grok:bypassPermissions:off']);
    assert.deepEqual(result[0].options, ['on-request', 'never']);
    assert.deepEqual(result[1].options, ['manual', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions']);
    assert.deepEqual(result[2].options, ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions']);
    assert.equal(result[0].sandbox, true); assert.equal(result[0].reviewer, true);
    assert.equal(result[1].sandbox, false); assert.equal(result[2].sandbox, true);
    assert.equal(result[1].reviewer, true); assert.equal(result[2].reviewer, false);
  });

  for (const provider of ['openai', 'claude', 'grok', 'antigravity', 'qwen']) {
    await test(provider + ': inspect permissions during the response and grace period, edit after process exit', async () => {
      const observed = await page(`(async () => {
        const provider = ${JSON.stringify(provider)}, id = 'inspect-' + provider;
        fixture.seed(id, provider, provider === 'openai' ? 'openai:never:read-only:auto_review' : 'ask');
        const root = await fixture.open(id), field = name => fixture.field(root, name);
        const button = field('chat-permission-button'), menu = field('chat-permission-menu');
        let removals = 0;
        YAAM.chatAccess = async () => ({ok:true, entries:[{path:'example.txt', source:'typed', access:'read'}]});
        YAAM.removeChatAccess = async () => { removals++; return {ok:true, entries:[]}; };
        const initial = fixture.mode(root), index = fixture.data.calls.length;
        fixture.type(root, 'Verifica i permessi', true);
        await fixture.until(() => fixture.data.calls.length > index);
        fixture.session(index, 'open');
        button.click();
        await fixture.until(() => menu.matches(':popover-open') && menu.querySelector('.chat-access-remove'));
        const remove = menu.querySelector('.chat-access-remove'), removalLocked = remove.disabled;
        remove.click();
        remove.dispatchEvent(new MouseEvent('click', {bubbles:true}));
        const axes = [];
        for (const name of ['mode','execution','sandbox','reviewer']) {
          const select = field('chat-permission-' + name), details = select.nextElementSibling;
          if (!details.checkVisibility()) continue;
          const summary = details.querySelector('summary');
          summary.click();
          const rows = [...details.querySelectorAll('li')];
          axes.push({name, visible: details.open && select.disabled && rows.every(row => row.checkVisibility()),
            labels: rows.map(row => row.querySelector('strong').textContent),
            descriptions: rows.map(row => row.querySelector('p').textContent),
            current: details.querySelector('[aria-current=true] strong')?.textContent === summary.textContent});
          fixture.emit(index, 'Risposta parziale.');
          await fixture.settle();
          if (!details.open || !menu.matches(':popover-open')) throw new Error('Menu closed during streaming');
          fixture.change(root, name, select.options[1].value);
          summary.click();
        }
        const blocked = fixture.mode(root);
        await YAAMChat.active().flushPendingState({waitForTurn:false});
        const saved = fixture.data.chats[id].permissionMode;
        menu.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true,cancelable:true}));
        const escaped = !menu.matches(':popover-open') && document.activeElement === button;
        button.click();
        await fixture.until(() => menu.matches(':popover-open') && menu.querySelector('.chat-access-remove'));
        fixture.finish(index, 'Risposta finale.');
        fixture.session(index, 'idle');
        await fixture.idle(root);
        const idleLocked = field('chat-permission-mode').disabled && menu.querySelector('.chat-access-remove').disabled;
        fixture.change(root, 'mode', [...field('chat-permission-mode').options].find(option => !option.selected).value);
        const idleSelection = fixture.mode(root);
        fixture.session(index, 'closed');
        await fixture.settle();
        const mode = field('chat-permission-mode'), open = menu.matches(':popover-open');
        const editable = mode.checkVisibility() && !mode.disabled && !menu.querySelector('.chat-access-remove').disabled;
        fixture.change(root, 'mode', [...mode.options].find(option => !option.selected).value);
        menu.querySelector('.chat-access-remove').click();
        await fixture.until(() => !menu.querySelector('.chat-access-remove'));
        const edited = fixture.mode(root);
        fixture.type(root, 'Usa i nuovi permessi', true);
        await fixture.until(() => fixture.data.calls.length > index+1);
        const next = fixture.data.calls[index+1].permissionMode;
        fixture.finish(index+1, 'Fine.'); fixture.session(index, 'closed'); await fixture.idle(root);
        return {initial, axes, blocked, saved, escaped, removalLocked, removals, editable, open, edited, next, idleLocked, idleSelection};
      })()`);
      const spec = nativePermissions.catalog(provider);
      const expected = Object.entries({mode:spec.modes, execution:spec.executions, sandbox:spec.sandboxes, reviewer:spec.reviewers}).filter(([,items]) => items.length);
      assert.deepEqual(observed.axes.map(axis => axis.name), expected.map(([name]) => name));
      for (const [index, [,items]] of expected.entries()) {
        const axis = observed.axes[index];
        assert.ok(axis.visible && axis.current);
        assert.deepEqual(axis.labels, items.map(item => translations.it[item.label] + ' · ' + item.value));
        assert.deepEqual(axis.descriptions, items.map(item => translations.it[item.description]));
      }
      assert.ok(observed.escaped && observed.open && observed.removalLocked && observed.editable);
      assert.equal(observed.removals, 1);
      assert.equal(observed.blocked, observed.initial);
      assert.equal(observed.saved, observed.initial);
      assert.equal(observed.idleLocked, true);
      assert.equal(observed.idleSelection, observed.initial);
      assert.notEqual(observed.edited, observed.initial);
      assert.equal(observed.next, observed.edited);
    });
  }

  await test('a grant read started before send honors the current lock, then releases after Stop', async () => {
    const observed = await page(`(async () => {
      fixture.seed('inspect-stop');
      const root = await fixture.open('inspect-stop'), field = name => fixture.field(root, name);
      let release, removals = 0;
      YAAM.chatAccess = () => new Promise(resolve => { release = resolve; });
      YAAM.removeChatAccess = async () => { removals++; return {ok:true, entries:[]}; };
      field('chat-permission-button').click();
      await fixture.until(() => !!release);
      const index = fixture.data.calls.length;
      fixture.type(root, 'Verifica arresto', true);
      await fixture.until(() => fixture.data.calls.length > index);
      const grants = {ok:true, entries:[{path:'example.txt', source:'typed', access:'read'}]};
      YAAM.chatAccess = async () => grants;
      release(grants);
      await fixture.until(() => root.querySelector('.chat-access-remove'));
      const remove = root.querySelector('.chat-access-remove');
      const blocked = remove.disabled;
      remove.dispatchEvent(new MouseEvent('click', {bubbles:true}));
      field('chat-send').click();
      await fixture.idle(root);
      return {blocked, removals, editable: !field('chat-permission-mode').disabled && !remove.disabled};
    })()`);
    assert.deepEqual(observed, {blocked:true, removals:0, editable:true});
  });

  await test('OpenAI approval, filesystem access and reviewer remain independent and reach the selected CLI unchanged', async () => {
    const result = await page(`(async()=>{const root=await fixture.open('native-openai'),states=[];for(const mode of ['on-request','never'])for(const sandbox of ['read-only','workspace-write','danger-full-access'])for(const reviewer of ['user','auto_review']){fixture.change(root,'mode','on-request');fixture.change(root,'sandbox',sandbox);fixture.change(root,'reviewer',reviewer);fixture.change(root,'mode',mode);states.push({wanted:'openai:'+mode+':'+sandbox+':'+reviewer,actual:fixture.mode(root),disabled:fixture.field(root,'chat-permission-reviewer').disabled});}const index=fixture.data.calls.length;fixture.type(root,'Controlla la selezione nativa',true);await fixture.until(()=>fixture.data.calls.length===index+1);const call=fixture.data.calls[index];fixture.finish(index,'Selezione ricevuta');await fixture.idle(root);await YAAMChat.active().flushPendingState({waitForTurn:false});return{states,call,draft:fixture.data.chats['native-openai'].composerState.draft}})()`);
    for (const item of result.states) { assert.equal(item.actual, item.wanted); assert.equal(item.disabled, item.wanted.startsWith('openai:never:')); }
    assert.equal(result.call.permissionMode, 'openai:never:danger-full-access:auto_review');
    assert.equal(result.call.provider, 'openai'); assert.equal(result.call.model, 'openai-native'); assert.equal(result.call.effort, 'high');
    assert.equal(result.draft.permissionMode, result.call.permissionMode);
  });

  await test('every Claude and Grok native mode is sent by its own exact value', async () => {
    const result = await page(`(async()=>{const output=[];for(const provider of ['claude','grok']){const root=await fixture.open('native-'+provider),modes=[...fixture.field(root,'chat-permission-mode').options].map(node=>node.value);for(const mode of modes){fixture.change(root,'mode',mode);const index=fixture.data.calls.length;fixture.type(root,'Modalità '+provider+' '+mode,true);await fixture.until(()=>fixture.data.calls.length===index+1);output.push({provider,mode,call:fixture.data.calls[index]});fixture.finish(index,'Completato');await fixture.idle(root);}}return output})()`);
    assert.equal(result.length, 12);
    for (const item of result) { assert.equal(item.call.provider, item.provider); assert.equal(item.call.permissionMode, item.provider + ':' + item.mode + (item.provider === 'grok' ? ':configured' : '')); }
  });

  for (const provider of ['antigravity', 'qwen']) for (const theme of ['light', 'dark']) {
    await test(`${provider}/${theme}: native permissions, original icon and exact selections reach the runner`, async () => {
      const result = await page(`(async()=>{
        const provider=${JSON.stringify(provider)};
        document.documentElement.dataset.theme=${JSON.stringify(theme)};
        const root=await fixture.open('native-'+provider);
        fixture.field(root,'chat-permission-button').click();await fixture.settle();
        const modes=[...fixture.field(root,'chat-permission-mode').options].map(node=>node.value),states=[];
        fixture.change(root,'mode',modes[0]);
        const description=fixture.field(root,'chat-permission-description').textContent;
        const icon=fixture.field(root,'chat-provider-symbol').querySelector('img');await icon.decode();
        for(const mode of modes){fixture.change(root,'mode',mode);const index=fixture.data.calls.length;
          fixture.type(root,'Verifica '+provider+' '+mode,true);await fixture.until(()=>fixture.data.calls.length===index+1);
          states.push(fixture.data.calls[index]);fixture.finish(index,'Verificato');await fixture.idle(root);}
        await YAAMChat.active().flushPendingState({waitForTurn:false});
        return{modes,states,description,icon:icon.getAttribute('src'),width:icon.naturalWidth,
          saved:fixture.data.chats['native-'+provider].composerState.draft};
      })()`);
      assert.deepEqual(result.modes, nativePermissions.catalog(provider).modes.map(item=>item.value));
      for (const [index, call] of result.states.entries()) {
        assert.equal(call.provider,provider);assert.equal(call.permissionMode,nativePermissions.encode(provider,{mode:result.modes[index]}));
        assert.match(call.prompt,/Current user message/);
      }
      assert.ok(result.width>0);assert.match(result.icon,new RegExp(provider));
      assert.equal(result.saved.permissionMode,nativePermissions.encode(provider,{mode:result.modes.at(-1)}));
      if(provider==='antigravity')assert.match(result.description,/Chiede conferma/);
    });
  }

  await test('Agy and Claude send independent native settings from the selector', async () => {
    const result = await page(`(async () => {
      const observed = [];
      for (const provider of ['antigravity', 'claude']) {
        const id = 'independent-permissions-' + provider;
        fixture.seed(id, provider);
        const root = await fixture.open(id);
        const execution = fixture.field(root, 'chat-permission-execution');
        const autoDisabled = execution.querySelector('option[value="auto"]')?.disabled;
        if (provider === 'antigravity') {
          fixture.change(root, 'mode', 'request-review');
          fixture.change(root, 'execution', 'accept-edits');
          fixture.change(root, 'sandbox', 'on');
        } else {
          fixture.change(root, 'mode', 'manual');
          fixture.change(root, 'reviewer', 'none');
        }
        const index = fixture.data.calls.length;
        fixture.type(root, 'Verifica selezione', true);
        await fixture.until(() => fixture.data.calls.length > index);
        observed.push({selection: fixture.data.calls[index].permissionMode, autoDisabled});
        fixture.finish(index, 'Fine.');
        await fixture.idle(root);
      }
      return observed;
    })()`);
    assert.equal(result[0].autoDisabled, true);
    assert.deepEqual(result.map(item => item.selection),
      ['antigravity:request-review:on:accept-edits', 'claude:manual:none']);
  });

  for (const [errorKey, expected] of [
    ['Antigravity could not obtain permission in headless mode.', 'Antigravity non può ottenere questo permesso'],
    ['Antigravity is waiting for input that headless mode cannot request.', 'Antigravity attende una risposta'],
  ]) {
    await test(`Antigravity reports a blocked native request without a stuck spinner: ${errorKey}`, async () => {
      const result = await page(`(async()=>{
        const root=await fixture.open('native-antigravity');fixture.change(root,'mode','request-review');
        const index=fixture.data.calls.length;fixture.type(root,'Verifica richiesta bloccata',true);
        await fixture.until(()=>fixture.data.calls.length===index+1);
        fixture.finish(index,'Risposta parziale',{ok:false,errorKey:${JSON.stringify(errorKey)},
          stderr:'Permission denied: run_command <img src=x onerror=alert(1)>'});
        await fixture.idle(root);await YAAMChat.active().flushPendingState({waitForTurn:false});
        const error=[...root.querySelectorAll('.chat-error')].at(-1);
        return{text:error?.textContent,role:error?.getAttribute('role'),unsafe:!!error?.querySelector('img'),
          waiting:root.querySelectorAll('.chat-thinking,.chat-interaction').length,
          selection:fixture.mode(root),saved:fixture.data.chats['native-antigravity'].messages.at(-1)};
      })()`);
      assert.ok(result.text.includes(expected));
      assert.match(result.text, /Permission denied: run_command <img/);
      assert.equal(result.role, 'alert'); assert.equal(result.unsafe, false); assert.equal(result.waiting, 0);
      assert.equal(result.selection, 'antigravity:request-review');
      assert.equal(result.saved.error.key, errorKey);
      assert.equal(result.saved.status, 'error');
    });
  }

  await test('Grok sandbox profiles stay independent of bypass permissions and persist into the next request', async () => {
    const result = await page(`(async()=>{const root=await fixture.open('native-grok');fixture.change(root,'mode','auto');const profiles=[...fixture.field(root,'chat-permission-sandbox').options].map(node=>node.value),states=[];for(const sandbox of profiles){fixture.change(root,'sandbox',sandbox);states.push(fixture.mode(root));}fixture.change(root,'mode','bypassPermissions');const selected=fixture.mode(root),index=fixture.data.calls.length;fixture.type(root,'Mantieni il sandbox selezionato',true);await fixture.until(()=>fixture.data.calls.length===index+1);const call=fixture.data.calls[index];fixture.finish(index,'Completato');await fixture.idle(root);return{profiles,states,selected,call}})()`);
    assert.deepEqual(result.profiles, ['configured', 'off', 'workspace', 'devbox', 'read-only', 'strict']);
    assert.deepEqual(result.states, result.profiles.map(profile => 'grok:auto:' + profile));
    assert.equal(result.selected, 'grok:bypassPermissions:strict'); assert.equal(result.call.permissionMode, result.selected);
  });

  await test('provider changes during delayed model loading cannot carry foreign permissions into another provider', async () => {
    const result = await page(`(async()=>{const root=await fixture.open('native-openai');fixture.change(root,'mode','on-request');fixture.change(root,'sandbox','workspace-write');fixture.change(root,'reviewer','auto_review');fixture.holdCatalog=true;fixture.chooseProvider(root,'claude');fixture.change(root,'mode','plan');const claude=fixture.mode(root);fixture.chooseProvider(root,'grok');fixture.change(root,'mode','dontAsk');const grok=fixture.mode(root);fixture.catalogPending.reverse().forEach(item=>item.resolve());fixture.catalogPending=[];fixture.holdCatalog=false;await fixture.until(()=>!fixture.field(root,'chat-model').disabled);const stable=fixture.mode(root);fixture.chooseProvider(root,'openai');await fixture.until(()=>!fixture.field(root,'chat-model').disabled);return{claude,grok,stable,final:fixture.mode(root),finalProvider:YAAMChat.active().selection.provider}})()`);
    assert.equal(result.claude, 'claude:plan'); assert.equal(result.grok, 'grok:dontAsk:configured'); assert.equal(result.stable, 'grok:dontAsk:configured');
    assert.equal(result.finalProvider, 'openai'); assert.match(result.final, /^openai:(on-request|never):(read-only|workspace-write|danger-full-access):(user|auto_review)$/);
  });

  await test('queued turns and edit cancellation preserve locked permissions across saved draft recovery', async () => {
    const result = await page(`(async()=>{const root=await fixture.open('queue-native');fixture.change(root,'mode','on-request');fixture.change(root,'sandbox','workspace-write');fixture.change(root,'reviewer','auto_review');const initial=fixture.mode(root),index=fixture.data.calls.length;fixture.type(root,'Turno attivo',true);await fixture.until(()=>fixture.data.calls.length===index+1);fixture.type(root,'Accodato protetto',true);fixture.change(root,'mode','never');fixture.change(root,'sandbox','danger-full-access');fixture.change(root,'reviewer','user');const changed=fixture.mode(root);fixture.type(root,'Accodato libero',true);fixture.change(root,'mode','on-request');fixture.change(root,'sandbox','read-only');fixture.type(root,'Bozza conservata');const draft=fixture.mode(root);const row=[...root.querySelectorAll('.chat-queue-item')].find(node=>node.textContent.includes('Accodato protetto'));row.querySelector('.chat-queue-icon--edit').parentElement.click();const editing=fixture.mode(root);fixture.field(root,'chat-queue-edit-cancel').click();const cancelled=fixture.mode(root);await YAAMChat.active().flushPendingState({waitForTurn:false});const saved=JSON.parse(JSON.stringify(fixture.data.chats['queue-native'].composerState));fixture.field(root,'chat-send').click();await fixture.idle(root);const clone=fixture.seed('queue-recovered');clone.composerState=saved;const recovered=await fixture.open('queue-recovered');const recoveredSelection=fixture.mode(recovered),recoveredText=fixture.field(recovered,'chat-input').value;const recoveryCalls=fixture.data.calls.length;await fixture.settle();return{initial,changed,draft,editing,cancelled,saved,recoveredSelection,recoveredText,queued:recovered.querySelectorAll('.chat-queue-item').length,autoran:fixture.data.calls.length!==recoveryCalls}})()`);
    assert.equal(result.initial, 'openai:on-request:workspace-write:auto_review');
    assert.equal(result.changed, result.initial); assert.equal(result.draft, result.initial);
    assert.equal(result.editing, result.initial); assert.equal(result.cancelled, result.draft);
    assert.deepEqual(result.saved.queue.pending.map(item => item.permissionMode), [result.initial, result.changed]);
    assert.equal(result.saved.draft.permissionMode, result.draft); assert.equal(result.recoveredSelection, result.draft);
    assert.equal(result.recoveredText, 'Bozza conservata'); assert.equal(result.queued, 2); assert.equal(result.autoran, false);
  });

  await test('queued turns keep the live configuration and provider changes unlock after process exit', async () => {
    const result = await page(`(async()=>{
      fixture.seed('native-mixed-queue');const root=await fixture.open('native-mixed-queue');
      fixture.change(root,'sandbox','workspace-write');fixture.change(root,'reviewer','auto_review');
      const index=fixture.data.calls.length;fixture.type(root,'Turno attivo OpenAI',true);
      await fixture.until(()=>fixture.data.calls.length===index+1);fixture.session(index,'open');
      fixture.chooseProvider(root,'claude');const blocked=YAAMChat.active().selection.provider;
      fixture.type(root,'Accodato nella stessa CLI',true);fixture.type(root,'Bozza conservata');
      fixture.finish(index,'OpenAI completato');await fixture.until(()=>fixture.data.calls.length===index+2);
      fixture.session(index+1,'open');const queued=fixture.data.calls[index+1];
      fixture.finish(index+1,'Follow-up completato');await fixture.idle(root);
      const locked=fixture.field(root,'chat-model').disabled;
      fixture.session(index+1,'closed');fixture.chooseProvider(root,'grok');
      await fixture.until(()=>!fixture.field(root,'chat-model').disabled);
      fixture.change(root,'mode','auto');fixture.change(root,'sandbox','strict');
      await YAAMChat.active().flushPendingState({waitForTurn:false});
      const inputs=fixture.data.saveInputs.filter(chat=>chat.id==='native-mixed-queue'),invalid=inputs.filter(chat=>!ChatPermissions.isValid(chat.provider,chat.permissionMode));
      return{blocked,locked,queued,invalid,selection:YAAMChat.active().selection,saved:fixture.data.chats['native-mixed-queue'],text:fixture.field(root,'chat-input').value};
    })()`);
    assert.equal(result.blocked,'openai');assert.equal(result.locked,true);
    assert.equal(result.queued.provider,'openai');assert.equal(result.queued.permissionMode,'openai:on-request:workspace-write:auto_review');
    assert.equal(result.selection.provider,'grok');assert.equal(result.selection.permissionMode,'grok:auto:strict');
    assert.deepEqual(result.invalid,[]);assert.equal(result.saved.composerState.draft.permissionMode,'grok:auto:strict');
    assert.equal(result.text,'Bozza conservata');
  });

  await test('ExitPlanMode and questions require an explicit card response even in native auto mode', async () => {
    const result = await page(`(async()=>{const root=await fixture.open('native-plan');fixture.change(root,'mode','auto');const index=fixture.data.calls.length,responses=fixture.data.interactionResponses.length;fixture.type(root,'Prepara il piano',true);await fixture.until(()=>fixture.data.calls.length===index+1);fixture.emit(index,'<<<YAAM_THINK>>>\\nRagionamento da mantenere chiuso\\n<<<END_YAAM_THINK>>>\\n');fixture.interaction(index,{id:'plan-exit',kind:'permission',tool:'ExitPlanMode',title:'Approval required',detail:'Approvare questo piano prima di modificare i file.'});await fixture.settle();const card=root.querySelector('.chat-interaction'),before={count:fixture.data.interactionResponses.length-responses,outside:!card.closest('details'),tool:card.querySelector('.chat-interaction-tool').textContent,buttons:[...card.querySelectorAll('[data-chat-interaction-action]')].map(node=>node.textContent)};card.querySelector('[data-chat-interaction-action="allow"]').click();await fixture.until(()=>fixture.data.interactionResponses.length===responses+1&&!root.querySelector('.chat-interaction'));const selection=fixture.mode(root);fixture.interaction(index,{id:'plan-question',kind:'question',questions:[{id:'path',question:'Quale cartella?'}]});await fixture.settle();const question=root.querySelector('.chat-interaction');fixture.field(root,'chat-send').click();await fixture.idle(root);question.querySelector('[data-chat-interaction-action="deny"]').click();await fixture.settle();return{before,selection,response:fixture.data.interactionResponses[responses],count:fixture.data.interactionResponses.length-responses,remaining:root.querySelectorAll('.chat-interaction').length}})()`);
    assert.deepEqual(result.before, { count: 0, outside: true, tool: 'ExitPlanMode', buttons: ['Nega', 'Consenti'] });
    assert.equal(result.selection, 'claude:auto'); assert.equal(result.response.decision, 'allow');
    assert.equal(result.count, 1); assert.equal(result.remaining, 0);
  });

  await test('new chats inherit permissions and context compaction passes the selected native configuration', async () => {
    const result = await page(`(async()=>{const root=await fixture.open('native-compact');fixture.change(root,'mode','on-request');fixture.change(root,'sandbox','workspace-write');fixture.change(root,'reviewer','auto_review');const index=fixture.data.calls.length;fixture.type(root,'Contenuto da riepilogare. '.repeat(30),true);await fixture.until(()=>fixture.data.calls.length===index+1);fixture.finish(index,'Risposta da riepilogare. '.repeat(30));await fixture.idle(root);fixture.field(root,'chat-YAAM-compact').click();await fixture.until(()=>fixture.data.calls.length===index+2);const call=fixture.data.calls[index+1];fixture.finish(index+1,'Sintesi conservata');await fixture.idle(root);const expected=fixture.mode(root);document.getElementById('chat-new').click();await fixture.until(()=>YAAMChat.active().id!=='native-compact'&&!document.getElementById('chat-model').disabled);return{call,expected,inherited:YAAMChat.active().selection.permissionMode}})()`);
    assert.equal(result.call.mode, 'compact'); assert.equal(result.call.permissionMode, 'openai:on-request:workspace-write:auto_review');
    assert.equal(result.inherited, result.expected);
  });

  await test('the permission popup fits narrow split panes, keeps context controls unobscured and localizes while open', async () => {
    win.setContentSize(1000, 600);
    const result = await page(`(async()=>{while(document.querySelectorAll('.chat-pane').length>1){document.querySelectorAll('.chat-pane').item(1).querySelector('.chat-pane-close').click();await fixture.settle();}const a=await fixture.open('native-layout-a'),b=await fixture.split('native-layout-b',a);b.scrollIntoView({block:'center',inline:'center'});await fixture.settle();const root=await fixture.split('native-layout-c',b,'bottom');fixture.change(root,'sandbox','workspace-write');fixture.change(root,'reviewer','auto_review');const selections=[fixture.mode(a),fixture.mode(b),fixture.mode(root)];root.querySelector('.chat-composer').scrollIntoView({block:'end',inline:'nearest'});fixture.field(root,'chat-context-count').textContent='128k / 200k';fixture.field(root,'chat-permission-button').click();await fixture.settle();const menu=fixture.field(root,'chat-permission-menu'),controls=['mode','sandbox','reviewer'].map(name=>fixture.field(root,'chat-permission-'+name));const output={selections,pane:fixture.rect(root),menu:fixture.rect(menu),context:fixture.rect(fixture.field(root,'chat-context-usage')),button:fixture.rect(fixture.field(root,'chat-permission-button')),send:fixture.rect(fixture.field(root,'chat-send')),open:menu.matches(':popover-open'),overflow:menu.scrollWidth>menu.clientWidth+1,controls:controls.map(node=>{const rect=fixture.rect(node),hit=document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2);return{rect,visible:node.checkVisibility(),hit:hit===node||node.contains(hit)}}),italian:menu.textContent};fixture.layoutRoot=root;fixture.language='en';window.dispatchEvent(new Event('YAAM:language-changed'));await fixture.settle();output.english=menu.textContent;fixture.language='it';window.dispatchEvent(new Event('YAAM:language-changed'));await fixture.settle();return output})()`);
    assert.deepEqual(result.selections, ['openai:on-request:read-only:user', 'openai:on-request:read-only:user', 'openai:on-request:workspace-write:auto_review']);
    assert.equal(result.open, true); assert.equal(result.overflow, false); assert.ok(result.pane.width >= 319 && result.pane.width < 400);
    assert.ok(result.menu.left >= 0 && result.menu.top >= 0 && result.menu.right <= 1000 && result.menu.bottom <= 600);
    for (const control of result.controls) { assert.equal(control.visible, true); assert.equal(control.hit, true); }
    assert.ok(result.button.left >= result.context.right - 1 || result.button.top >= result.context.bottom - 1 || result.button.bottom <= result.context.top + 1,
      'permission and context controls must remain separate when the compact control makes the narrow toolbar wrap');
    assert.ok(result.button.right <= result.send.left || result.button.bottom <= result.send.top || result.button.top >= result.send.bottom);
    assert.notEqual(result.italian, result.english); assert.match(result.italian, /Permessi/); assert.match(result.english, /Permissions/);
    for (const theme of ['light', 'dark']) {
      await page(`(async()=>{document.documentElement.dataset.theme='${theme}';await fixture.settle();await new Promise(resolve=>setTimeout(resolve,350));})()`);
      fs.writeFileSync(path.join(screenshotRoot, 'YAAM-native-permissions-' + theme + '.png'), (await win.webContents.capturePage()).toPNG());
    }
    const close = await page(`(async()=>{const root=fixture.layoutRoot,menu=fixture.field(root,'chat-permission-menu'),button=fixture.field(root,'chat-permission-button');menu.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));await fixture.settle();const escape=!menu.matches(':popover-open');button.click();await fixture.settle();fixture.field(root,'chat-input').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));await fixture.settle();const outside=!menu.matches(':popover-open');fixture.field(root,'chat-provider-button').click();button.click();await fixture.settle();const modelClosed=!fixture.field(root,'chat-provider-menu').matches(':popover-open');fixture.field(root,'chat-provider-button').click();await fixture.settle();const permissionClosed=!menu.matches(':popover-open');return{escape,outside,modelClosed,permissionClosed}})()`);
    assert.deepEqual(close, { escape: true, outside: true, modelClosed: true, permissionClosed: true });
  });

  await test('language events update native options and descriptions in an open menu and parked panes without changing permissions', async () => {
    const result = await page(`(async()=>{
      const root=fixture.layoutRoot,parked=YAAMChat.forConversation('native-grok').root;
      fixture.field(root,'chat-permission-button').click();await fixture.settle();
      const menu=fixture.field(root,'chat-permission-menu');
      const snapshot=owner=>{
        const api=YAAMChat.forConversation(owner.dataset.chatPaneId),popup=fixture.field(owner,'chat-permission-menu');
        return{provider:api.selection.provider,mode:fixture.mode(owner),connected:owner.isConnected,open:popup.matches(':popover-open'),
          options:['mode','sandbox','reviewer'].map(name=>[...fixture.field(owner,'chat-permission-'+name).options].map(option=>({value:option.value,label:option.textContent}))),
          descriptions:['chat-permission-description','chat-permission-sandbox-description','chat-permission-reviewer-description'].map(id=>fixture.field(owner,id).textContent),
          labels:[...popup.querySelectorAll('[data-i18n]')].map(node=>({key:node.dataset.i18n,text:node.textContent}))};
      };
      const italian=[snapshot(root),snapshot(parked)];
      fixture.language='en';window.dispatchEvent(new Event('YAAM:language-changed'));await fixture.settle();
      const english=[snapshot(root),snapshot(parked)],same=menu===fixture.field(root,'chat-permission-menu');
      fixture.language='it';window.dispatchEvent(new Event('YAAM:language-changed'));await fixture.settle();
      return{italian,english,restored:[snapshot(root),snapshot(parked)],same};
    })()`);
    assert.equal(result.same, true);
    assert.equal(result.italian[0].open, true); assert.equal(result.english[0].open, true); assert.equal(result.restored[0].open, true);
    assert.equal(result.italian[1].connected, false); assert.equal(result.english[1].connected, false);
    assert.deepEqual(result.restored, result.italian);
    for (const [index, before] of result.italian.entries()) {
      const after = result.english[index];
      assert.equal(after.mode, before.mode);
      const spec = nativePermissions.catalog(before.provider), selected = nativePermissions.decode(before.provider, before.mode);
      for (const [axis, key] of ['modes', 'sandboxes', 'reviewers'].entries()) {
        assert.deepEqual(after.options[axis], spec[key].map(option => ({ value: option.value, label: option.label + ' · ' + option.value })));
        assert.deepEqual(before.options[axis], spec[key].map(option => ({ value: option.value, label: (translations.it[option.label] || option.label) + ' · ' + option.value })));
        const description = spec[key].find(option => option.value === selected[['mode', 'sandbox', 'reviewer'][axis]])?.description || '';
        assert.equal(after.descriptions[axis], description);
        assert.equal(before.descriptions[axis], translations.it[description] || description);
      }
      for (const label of after.labels) assert.equal(label.text, label.key);
      for (const label of before.labels) assert.equal(label.text, translations.it[label.key] || label.key);
    }
  });

  await test('the chat access list shows every grant with its source and removes each one with its x', async () => {
    win.setContentSize(1300, 850);
    const result = await page(`(async()=>{
      while(document.querySelectorAll('.chat-pane').length>1){document.querySelectorAll('.chat-pane').item(1).querySelector('.chat-pane-close').click();await fixture.settle();}
      fixture.access=[
        {path:'/Users/u/Desktop/YAAM',source:'attachment',access:'create',kind:'folder',grantedAt:4},
        {id:'grant-declared',path:'/Users/u/Desktop/YAAM',source:'declared',access:'write',kind:'folder',grantedAt:3,declared:'PUOI MODIFICARE TUTTO INPLACE'},
        {path:'/Users/u/Downloads',source:'typed',access:'create',kind:'folder',grantedAt:2},
        {id:'grant-read',path:'/Users/u/.gitconfig',source:'request',access:'read',kind:'file',grantedAt:1,reason:'git'},
        {chat:'other-chat',source:'chat',access:'read',kind:'chat',grantedAt:0}];
      fixture.accessCalls=[];fixture.accessRemovals=[];
      YAAM.chatAccess=async id=>{fixture.accessCalls.push(id);return fixture.accessFails?{ok:false,error:'engine'}:{ok:true,entries:fixture.access.map(entry=>({...entry}))};};
      YAAM.removeChatAccess=async(id,removal)=>{fixture.accessRemovals.push({id,removal});
        fixture.access=fixture.access.filter(entry=>removal.grant?entry.id!==removal.grant:removal.chat?entry.chat!==removal.chat:(entry.id||entry.path!==removal.path));
        return{ok:true,entries:fixture.access.map(entry=>({...entry}))};};
      const root=await fixture.open('native-access'),list=fixture.field(root,'chat-access-list');
      const read=()=>[...list.children].map(item=>({name:item.querySelector('.chat-access-path').textContent,
        detail:[...item.querySelectorAll('.chat-access-detail')].map(node=>node.textContent),
        label:item.querySelector('.chat-access-remove').getAttribute('aria-label')}));
      const visible=id=>!fixture.field(root,id).classList.contains('hidden');
      fixture.field(root,'chat-permission-button').click();
      await fixture.until(()=>list.children.length===5);
      const italian=read();
      fixture.language='en';window.dispatchEvent(new Event('YAAM:language-changed'));await fixture.settle();
      const english=read();
      fixture.language='it';window.dispatchEvent(new Event('YAAM:language-changed'));await fixture.settle();
      const remove=text=>[...list.children].find(item=>item.textContent.includes(text)).querySelector('.chat-access-remove').click();
      remove('Downloads');await fixture.until(()=>list.children.length===4);
      remove('Le tue parole');await fixture.until(()=>list.children.length===3);
      remove('@other-chat');await fixture.until(()=>list.children.length===2);
      const rest=read();
      remove('.gitconfig');await fixture.until(()=>list.children.length===1);
      remove('Desktop/YAAM');await fixture.until(()=>list.children.length===0);
      const empty={empty:visible('chat-access-empty'),error:visible('chat-access-error')};
      fixture.field(root,'chat-permission-close').click();await fixture.settle();
      fixture.accessFails=true;fixture.field(root,'chat-permission-button').click();
      await fixture.until(()=>visible('chat-access-error'));
      const failed={empty:visible('chat-access-empty'),error:visible('chat-access-error'),entries:list.children.length};
      fixture.field(root,'chat-permission-close').click();await fixture.settle();fixture.accessFails=false;
      return{italian,english,rest,empty,failed,removals:fixture.accessRemovals,calls:fixture.accessCalls};
    })()`);
    assert.deepEqual(result.italian.map(item => item.name),
      ['/Users/u/Desktop/YAAM', '/Users/u/Desktop/YAAM', '/Users/u/Downloads', '/Users/u/.gitconfig', '@other-chat']);
    assert.deepEqual(result.italian.map(item => item.detail), [
      ['Allegato · Lettura e nuovi file'],
      ['Dichiarata in chat · Lettura, nuovi file e modifica in place', 'Le tue parole: “PUOI MODIFICARE TUTTO INPLACE”'],
      ['Percorso digitato · Lettura e nuovi file'],
      ['Richiesta approvata · Lettura'],
      ['Chat taggata · Lettura']]);
    assert.equal(result.italian[2].label, "Togli l'accesso: /Users/u/Downloads");
    assert.deepEqual(result.english[1].detail,
      ['Declared in chat · Read, create and change in place', 'Your words: “PUOI MODIFICARE TUTTO INPLACE”']);
    assert.equal(result.english[4].detail[0], 'Tagged chat · Read');
    assert.deepEqual(result.removals, [
      { id: 'native-access', removal: { path: '/Users/u/Downloads' } },
      { id: 'native-access', removal: { grant: 'grant-declared' } },
      { id: 'native-access', removal: { chat: 'other-chat' } },
      { id: 'native-access', removal: { grant: 'grant-read' } },
      { id: 'native-access', removal: { path: '/Users/u/Desktop/YAAM' } }]);
    assert.deepEqual(result.rest.map(item => item.name), ['/Users/u/Desktop/YAAM', '/Users/u/.gitconfig']);
    assert.deepEqual(result.empty, { empty: true, error: false });
    assert.deepEqual(result.failed, { empty: false, error: true, entries: 0 });
    assert.deepEqual(result.calls, ['native-access', 'native-access']);
  });

  await test('a file access request shows its paths, access and reason in the UI language and waits for the click', async () => {
    const result = await page(`(async()=>{
      const root=await fixture.open('native-access'),index=fixture.data.calls.length,responses=fixture.data.interactionResponses.length;
      fixture.type(root,'Leggi la configurazione globale di git',true);
      await fixture.until(()=>fixture.data.calls.length===index+1);
      fixture.interaction(index,{id:'access-request',kind:'permission',tool:'request_file_access',title:'File access request',
        detail:'/Users/u/.gitconfig\\n\\nRead.\\nraw engine text',
        access:{paths:['/Users/u/.gitconfig','/Users/u/.config/git'],access:'read',reason:'Serve il nome dell\\'autore dei commit'}});
      await fixture.settle();
      const card=root.querySelector('.chat-interaction');
      const shown={title:card.querySelector('h3').textContent,detail:card.querySelector('.chat-interaction-detail').textContent,
        tool:!!card.querySelector('.chat-interaction-tool'),buttons:[...card.querySelectorAll('[data-chat-interaction-action]')].map(node=>node.textContent),
        waited:fixture.data.interactionResponses.length-responses};
      card.querySelector('[data-chat-interaction-action="allow"]').click();
      await fixture.until(()=>fixture.data.interactionResponses.length===responses+1&&!root.querySelector('.chat-interaction'));
      fixture.finish(index,'Letto');await fixture.idle(root);
      return{shown,response:fixture.data.interactionResponses[responses]};
    })()`);
    assert.equal(result.shown.title, 'Richiesta di accesso ai file');
    assert.equal(result.shown.detail, ['/Users/u/.gitconfig', '/Users/u/.config/git', '', 'Accesso: Lettura',
      "Motivo: Serve il nome dell'autore dei commit",
      "L'approvazione resta valida per tutta la chat, finché non la togli dagli accessi della chat."].join('\n'));
    assert.equal(result.shown.tool, false); assert.equal(result.shown.waited, 0);
    assert.deepEqual(result.shown.buttons, ['Nega', 'Consenti']);
    assert.equal(result.response.decision, 'allow'); assert.equal(result.response.interactionId, 'access-request');
  });

  await test('native permission controls leave no unhandled renderer errors', async () => assert.deepEqual(await page('fixture.data.errors'), []));
  process.stdout.write(`RESULT ${total - failures.length}/${total} tests passed\n`);
  win.destroy(); await stopContentRenderer(); fs.rmSync(scratch, { recursive: true, force: true }); app.exit(failures.length ? 1 : 0);
}
main().catch(async error => { await stopContentRenderer(); process.stderr.write(error.stack + '\n'); if (win && !win.isDestroyed()) win.destroy(); fs.rmSync(scratch, { recursive: true, force: true }); app.exit(1); });
