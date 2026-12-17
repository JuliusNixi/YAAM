const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createHistorySearch, registerHistorySearchIpc } = require('../src/main/chat-history-search');
const { normalize, matches, ranges } = require('../src/shared/chat-history-search');
const { EventEmitter } = require('node:events');

async function fixture(t, options) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'yaam-history-search-'));
  const service = createHistorySearch({ threads: 3, ...options });
  t.after(async () => { service.dispose(); await fs.rm(folder, { recursive: true, force: true }); });
  const write = async (id, value, name = `${id}.json`) => {
    await fs.mkdir(path.join(folder, id), { recursive: true });
    await fs.writeFile(path.join(folder, id, name), JSON.stringify({ id, ...value }));
  };
  const search = async (query, options) => {
    const result = await service.search(folder, query, options);
    assert.equal(result.ok, true); assert.equal(result.done, true);
    return result;
  };
  return { folder, service, write, search };
}

test('searches every requested field, normalized text, literal punctuation, and the entire transcript', async t => {
  const f = await fixture(t);
  const cases = {
    title: { title: 'IntestazioneUnica' }, user: { messages: [{ role: 'user', content: 'UtenteUnico' }] },
    llm: { messages: [{ role: 'assistant', content: 'RispostaUnica', messageVersions: ['BozzaSuperata', 'RispostaUnica'],
      messageVersionTimes: ['2026-12-09T10:11:12Z', '2026-12-09T10:11:21Z'] }] },
    tag: { messages: [{ chatReferences: [{ identifierLabel: 'TagUnico', title: 'Contatto' }] }] },
    attachment: { messages: [{ attachments: [{ name: 'AllegatoUnico.pdf', path: '/synthetic/document.pdf' }] }] },
    provider: { provider: 'ProviderUnico' }, model: { model: 'ModelloUnico' }, effort: { effort: 'SforzoUnico' },
    task: { tasks: [{ text: 'CompitoUnico' }] }, identity: { identifier: { custom: 'IdentitaUnica' } },
    queued: { composerState: { queue: { pending: [{ text: 'CodaUnica' }] } } },
    agent: { messages: [{ subagents: [{ id: 'child', title: 'SubtitoloUnico', messages: [{ content: 'SubmessaggioUnico' }] }] }] },
    archived: { dismissedSubagents: [{ id: 'old', title: 'ArchivioUnico', output: 'RisultatoArchiviato' }] },
    huge: { messages: [{ role: 'assistant', content: 'x'.repeat(1_000_000) + 'FondoUnico' }] },
    unicode: { messages: [{ content: 'CAFFÈ\n   più [x].*' }] },
  };
  for (const [id, value] of Object.entries(cases)) await f.write(id, value);
  const queries = { title: 'intestazioneunica', user: 'utenteunico', llm: 'rispostaunica', tag: 'tagunico', attachment: 'allegatounico',
    provider: 'providerunico', model: 'modellounico', effort: 'sforzounico', task: 'compitounico', identity: 'identitaunica',
    queued: 'codaunica', agent: 'submessaggiounico', archived: 'risultatoarchiviato', huge: 'fondounico', unicode: 'caffe piu [x].*' };
  for (const [id, query] of Object.entries(queries)) assert.deepEqual((await f.search(query, { ignoreCase: true })).ids, [id], query);
  assert.deepEqual((await f.search('subtitolounico', { ignoreCase: true })).ids, ['agent']);
  await f.write('google-provider', { provider: 'antigravity' });
  assert.deepEqual((await f.search('Google Antigravity')).ids, ['google-provider']);
  assert.deepEqual((await f.search('messages')).ids, [], 'JSON keys are not content');
  for (const hidden of ['BozzaSuperata', '2026-12-09T10:11:12Z']) {
    assert.deepEqual((await f.search(hidden)).ids, []);
    assert.equal(matches(cases.llm, hidden), false);
  }
  assert.equal(normalize(' Caffè\nPIÙ '), 'Caffe PIU');
  assert.equal(normalize(' Caffè\nPIÙ ', { ignoreCase: true }), 'caffe piu');
  assert.equal(matches({ messages: [{ content: '[literal].*' }] }, '[literal].*'), true);
});

test('sidebar scans only requested roots and counts a descendant tree once, including KB and artifact names', async t => {
  const f = await fixture(t);
  const marker = 'Exact  Match';
  await f.write('one', {identifier: {custom: 'NamedOne'}, messages: [
    {role:'assistant', content:'<<<YAAM_THINK>>>HiddenNeedle<<<END_YAAM_THINK>>>',
      subagents:[{id:'inner', messages:[{role:'assistant', subagents:[{id:'deep',output:marker}]}]}]},
    {role:'user', kb:[{kind:'mcp',name:'Local Connector',server:'ExactServer'}]},
    {role:'tool', subagents:[{id:'secret',output:'ToolOnlyNeedle'}]},
  ]});
  await f.write('two', {tasks:[{done:true,text:marker}]});
  await fs.mkdir(path.join(f.folder, 'one', 'output', 'figures'), {recursive:true});
  await fs.writeFile(path.join(f.folder,'one','output','figures','FigureName.svg'), 'HiddenFileBody');
  const scope = {chatIds:['one','two'],runningIds:['one']};
  const scan = (query, options=scope) => f.search(query,options);
  const result = await scan(marker);
  assert.deepEqual(result.ids,['one','two']);
  assert.equal(result.scanned,2); assert.equal(result.total,2);
  assert.equal(new Map(result.targets).get('one').agentId,'inner');
  for(const term of ['@NamedOne','Local Connector','ExactServer','FigureName.svg']) assert.deepEqual((await scan(term)).ids,['one']);
  for(const term of ['HiddenFileBody','HiddenNeedle','ToolOnlyNeedle','Exact Match','exact  match']) assert.deepEqual((await scan(term)).ids,[]);
  assert.deepEqual((await scan('exact  match',{...scope,ignoreCase:true})).ids,['one','two']);
  const delta = {chatIds:['two'],childSources:[]};
  await f.write('two',{messages:[{role:'assistant',content:'prefix Nee'}]});
  assert.deepEqual((await scan('Needle',delta)).ids,[]);
  await f.write('two',{messages:[{role:'assistant',content:'prefix Needle'}]});
  assert.deepEqual((await scan('Needle',delta)).ids,['two']);
  await f.write('two',{messages:[{role:'assistant',content:'replaced body'}]});
  assert.deepEqual((await scan('Needle',delta)).ids,[]);
});

test('case is respected by default in every source and cached searches can switch modes', async t => {
  const f = await fixture(t);
  const cases = {
    title: { title: 'cIaO' }, user: { messages: [{ role: 'user', content: 'cIaO' }] },
    assistant: { messages: [{ role: 'assistant', content: '<<<YAAM_THINK>>>privato<<<END_YAAM_THINK>>>\ncIaO' }] },
    tag: { messages: [{ chatReferences: [{ identifierLabel: 'cIaO' }] }] },
    attachment: { attachments: [{ name: 'cIaO.pdf', path: '/synthetic/cIaO.pdf' }] },
    provider: { provider: 'cIaO' }, model: { model: 'cIaO' }, effort: { effort: 'cIaO' },
    task: { tasks: [{ text: 'cIaO' }] }, identity: { identifier: { custom: 'cIaO' } },
    queued: { composerState: { draft: { text: 'cIaO' }, queue: { pending: [{ text: 'cIaO' }] } } },
    agent: { messages: [{ subagents: [{ id: 'child', title: 'cIaO', output: 'cIaO' }] }] },
    archived: { dismissedSubagents: [{ id: 'old', output: 'cIaO' }] },
    native: {}, ledger: {}, exact: { messages: [{ content: 'ciao' }] },
  };
  for (const [id, value] of Object.entries(cases)) await f.write(id, value);
  const child = 'subchat-' + createHash('sha256').update(JSON.stringify(['native', 'child'])).digest('hex').slice(0, 40);
  await f.write(child, { id: 'child', parentChatId: 'native', output: 'cIaO' }, 'native.json');
  await fs.writeFile(path.join(f.folder, '.chat-messages.json'), JSON.stringify({ transfers: [{ sourceId: 'ledger', targetId: 'ledger', content: 'cIaO' }] }));
  assert.deepEqual((await f.search('ciao')).ids, ['exact']);
  for (const ignoreCase of [true, false, true, false]) {
    assert.deepEqual((await f.search('ciao', { ignoreCase })).ids.sort(), ignoreCase ? Object.keys(cases).sort() : ['exact']);
    assert.equal(matches({ title: 'cIaO' }, 'ciao', { ignoreCase }), ignoreCase, 'metadata preview agrees with workers');
    assert.equal(matches({ title: 'cIaO' }, 'CIAO', { ignoreCase }), ignoreCase);
    assert.equal(ranges('cIaO', 'ciao', { ignoreCase }).length, ignoreCase ? 1 : 0);
  }
  assert.deepEqual((await f.search('cIaO')).ids.sort(), Object.keys(cases).filter(id => id !== 'exact').sort());
  const previous = f.service.search(f.folder, 'ciao', { requestId: 'folded', ignoreCase: true });
  const replacement = f.service.search(f.folder, 'ciao', { requestId: 'sensitive' });
  assert.equal((await previous).cancelled, true);
  assert.deepEqual((await replacement).ids, ['exact']);
});

test('full native transcripts, continuations and authoritative child tasks resolve to their parent', async t => {
  const f = await fixture(t);
  const parent = 'parent', agent = 'native-agent';
  const child = 'subchat-' + createHash('sha256').update(JSON.stringify([parent, agent])).digest('hex').slice(0, 40);
  await f.write(parent, { title: 'Parent' });
  await f.write(child, { subagentOrigin: { chatId: parent, id: agent }, messages: [{ content: 'continuazione' }] });
  await f.write(child, { id: agent, parentChatId: parent, chatId: child, output: 'z'.repeat(250000) + 'oltrelimite', input: 'assegnazioneoriginale' }, 'native.json');
  await f.write(child, { parentChatId: parent, agentId: agent, tasks: [{ text: 'compitonativo' }] }, 'native-tasks.json');
  for (const query of ['continuazione', 'oltrelimite', 'assegnazioneoriginale', 'compitonativo']) assert.deepEqual((await f.search(query)).ids, [parent]);
  const alone = 'native-only', aloneChild = 'subchat-' + createHash('sha256').update(JSON.stringify([parent, alone])).digest('hex').slice(0, 40);
  await f.write(aloneChild, { id: alone, parentChatId: parent, output: 'senzaapertura' }, 'native.json');
  assert.deepEqual((await f.search('senzaapertura')).ids, [parent]);
});

test('mailbox pending messages, translated identifiers and modified files are searchable', async t => {
  const f = await fixture(t);
  await f.write('one', { title: 'Prima', identifier: { custom: 'speciale' } });
  await f.write('two', { title: 'Seconda' });
  await fs.writeFile(path.join(f.folder, '.chat-messages.json'), JSON.stringify({ version: 1, transfers: [{ sourceId: 'one', targetId: 'two', status: 'pending', content: 'PostaInCoda' }] }));
  assert.deepEqual((await f.search('PostaInCoda')).ids.sort(), ['one', 'two']);
  assert.deepEqual((await f.search('speciale', { language: 'it' })).ids, ['one']);
  const words = require('../src/shared/chat-wordlists').getBundledIdentifierLists();
  await f.write('translated', { identifier: { word: words.en[0], suffix: '12' } });
  assert.deepEqual((await f.search(words.it[0] + '12', { language: 'it' })).ids, ['translated']);
  await f.write('one', { title: 'Nuova' });
  assert.deepEqual((await f.search('Prima')).ids, []);
  assert.deepEqual((await f.search('Nuova')).ids, ['one']);
  await fs.rm(path.join(f.folder, 'one'), { recursive: true });
  assert.deepEqual((await f.search('Nuova')).ids, []);
});

test('search respects its worker limit, publishes progress, rejects stale batches, and restarts its idle pool', async t => {
  const f = await fixture(t, { idleMs: 20 });
  for (let i = 0; i < 30; i++) await f.write('chat-' + i, { messages: [{ content: 'a'.repeat(100_000) + 'needle' }] });
  const batches = [];
  const result = await f.search('needle', { progress: result => batches.push(result) });
  assert.ok(result.threads >= 1 && result.threads <= 3);
  assert.equal(result.ids.length, 30); assert.equal(result.scanned, result.total);
  assert.ok(batches.some(item => !item.done)); assert.equal(batches.at(-1).done, true);
  const stale = [], old = f.service.search(f.folder, 'needle', { requestId: 'old', progress: item => stale.push(item) });
  const fresh = f.service.search(f.folder, 'missing', { requestId: 'new' });
  assert.equal((await old).cancelled, true); assert.deepEqual((await fresh).ids, []); assert.equal(stale.length, 0);
  await new Promise(resolve => setTimeout(resolve, 35));
  assert.equal((await f.search('needle')).ids.length, 30);
});

test('bad records and symlinks cannot crash a scan or read outside the chat directory', async t => {
  const f = await fixture(t);
  await f.write('good', { title: 'legittimo' });
  await f.write('bad', {}); await fs.writeFile(path.join(f.folder, 'bad', 'bad.json'), '{bad');
  await fs.symlink(path.join(f.folder, 'good'), path.join(f.folder, 'linked'));
  await f.write('filelink', {});
  await fs.rm(path.join(f.folder, 'filelink', 'filelink.json'));
  await fs.symlink(path.join(f.folder, 'good', 'good.json'), path.join(f.folder, 'filelink', 'filelink.json'));
  const result = await f.search('legittimo');
  assert.deepEqual(result.ids, ['good']); assert.equal(result.errors, 2);
  assert.equal((await f.service.search(f.folder, 'x'.repeat(1001))).ok, false);
  assert.deepEqual((await f.search('   ')).ids, []);
  const missing = await f.service.search(path.join(f.folder, 'absent'), 'x');
  assert.equal(missing.ok, false); assert.equal(missing.done, true);
});

test('storage root aliases are searchable without following symlinks inside chats', async t => {
  const f = await fixture(t);
  await f.write('good', { title: 'legittimo' });
  const alias = path.join(f.folder, 'storage-alias');
  await fs.symlink(f.folder, alias, 'dir');
  await fs.symlink(path.join(f.folder, 'good'), path.join(f.folder, 'linked'), 'dir');
  await fs.mkdir(path.join(f.folder, 'filelink'));
  await fs.symlink(path.join(f.folder, 'good', 'good.json'), path.join(f.folder, 'filelink', 'filelink.json'));
  const result = await f.service.search(alias, 'legittimo');
  assert.equal(result.ok, true); assert.equal(result.done, true);
  assert.deepEqual(result.ids, ['good']); assert.equal(result.errors, 1);
});

test('IPC accepts only the main local frame, keeps windows separate and disposes on destruction', async t => {
  const f = await fixture(t), handlers = new Map(), events = new Map();
  const ipcMain = { handle: (key, fn) => handlers.set(key, fn), on: (key, fn) => events.set(key, fn) };
  const dispose = registerHistorySearchIpc({ ipcMain, getFolder: () => f.folder, getLanguage: () => 'en' }); t.after(dispose);
  await f.write('one', { title: 'needle' });
  const sender = new EventEmitter(), received = [];
  sender.mainFrame = { url: 'file:///fixture.html' }; sender.isDestroyed = () => false; sender.send = (channel, value) => received.push([channel, value]);
  const run = handlers.get('chat:search-history');
  assert.equal((await run({ sender, senderFrame: { url: 'file:///iframe.html' } }, { query: 'needle', requestId: 'a' })).ok, false);
  assert.deepEqual((await run({ sender, senderFrame: sender.mainFrame }, { query: 'needle', requestId: 'a' })).ids, ['one']);
  assert.ok(received.every(([channel, item]) => channel === 'chat:history-search-progress' && item.requestId === 'a'));
  assert.deepEqual((await run({ sender, senderFrame: sender.mainFrame }, { query: 'NEEDLE', requestId: 'b' })).ids, []);
  assert.deepEqual((await run({ sender, senderFrame: sender.mainFrame }, { query: 'NEEDLE', requestId: 'c', ignoreCase: true })).ids, ['one']);
  assert.deepEqual((await run({ sender, senderFrame: sender.mainFrame }, { query: 'NEEDLE', requestId: 'd', ignoreCase: false })).ids, []);
  sender.emit('destroyed');
});

test('history excludes canonical, legacy, open and structured reasoning in parents and native children', async t => {
  const f = await fixture(t);
  const marked = '<<<YAAM_THINK>>>\nPensieroPrivato\n<<<END_YAAM_THINK>>>\nRispostaPubblica';
  await f.write('parent', { messages: [
    { role: 'assistant', content: marked, reasoning: 'CampoPrivato', analysis: { text: 'AnalisiPrivata' } },
    { role: 'assistant', content: [{ type: 'thinking', text: 'BloccoPrivato' }, { type: 'reasoning_summary_text', text: 'RiassuntoPrivato' },
      { type: 'text', thought: true, text: 'PensieroGemini' }, { type: 'text', text: 'BloccoVisibile' }], thinking_content: 'AltroCampoPrivato' },
    { role: 'assistant', channel: 'analysis', content: 'CanalePrivato' },
    { role: 'assistant', content: '<<<YAAM_THINK>>>\nApertoPrivato' },
    { role: 'assistant', content: '\u001eBDNF:THINK\nLegacyPrivato\n\u001eBDNF:/THINK\nLegacyVisibile' },
    { role: 'assistant', subagents: [{ id: 'child', title: 'Sottotitolo', output: marked, messages: [{ role: 'assistant', channel: 'analysis', content: 'FiglioPrivato' }] }] },
  ], dismissedSubagents: [{ id: 'old', output: marked, reasoning_content: 'ArchivioPrivato' }] });
  const child = 'subchat-' + createHash('sha256').update(JSON.stringify(['parent', 'child'])).digest('hex').slice(0, 40);
  await f.write(child, { id: 'child', parentChatId: 'parent', output: marked + '\nSoloNativo',
    messages: [{ type: 'reasoning', content: 'NativoPrivato' }, { role: 'assistant', content: 'ContinuazioneVisibile' }] }, 'native.json');
  for (const query of ['PensieroPrivato', 'CampoPrivato', 'AnalisiPrivata', 'BloccoPrivato', 'RiassuntoPrivato', 'PensieroGemini', 'AltroCampoPrivato', 'CanalePrivato', 'ApertoPrivato', 'LegacyPrivato', 'FiglioPrivato', 'ArchivioPrivato', 'NativoPrivato']) {
    const result = await f.search(query);
    assert.deepEqual(result.ids, [], query); assert.equal(result.errors, 0);
  }
  for (const query of ['RispostaPubblica', 'BloccoVisibile', 'LegacyVisibile', 'ContinuazioneVisibile']) assert.deepEqual((await f.search(query)).ids, ['parent'], query);
  assert.equal(new Map((await f.search('RispostaPubblica')).targets).get('parent').chatId, 'parent', 'direct matches take precedence over child copies');
  assert.equal(new Map((await f.search('SoloNativo')).targets).get('parent').chatId, child);
  assert.equal(new Map((await f.search('Sottotitolo')).targets).get('parent').agentId, 'child');
});

test('protocol examples in user prose and fenced assistant code remain searchable; cached projections update', async t => {
  const f = await fixture(t);
  await f.write('literal-user', { messages: [{ role: 'user', content: '<<<YAAM_THINK>>>EsempioUtente<<<END_YAAM_THINK>>>' }] });
  await f.write('literal-code', { messages: [{ role: 'assistant', content: '```text\n<<<YAAM_THINK>>>EsempioCodice<<<END_YAAM_THINK>>>\n```' }] });
  assert.deepEqual((await f.search('EsempioUtente')).ids, ['literal-user']);
  assert.deepEqual((await f.search('EsempioCodice')).ids, ['literal-code']);
  await f.write('changing', { messages: [{ role: 'assistant', content: '<<<YAAM_THINK>>>TermineSpostato<<<END_YAAM_THINK>>>\nPrima' }] });
  assert.deepEqual((await f.search('TermineSpostato')).ids, []);
  await f.write('changing', { messages: [{ role: 'assistant', content: '<<<YAAM_THINK>>>Privato<<<END_YAAM_THINK>>>\nTermineSpostato' }] });
  assert.deepEqual((await f.search('TermineSpostato')).ids, ['changing']);
});

test('search projections exclude tool calls and results but retain neighbouring public text', async t => {
  const f = await fixture(t);
  const structured = { messages: [
    { role: 'assistant', content: 'Risposta strutturata', tool_calls: [{ function: { name: 'SoloTool', arguments: 'SoloTool' } }] },
    { role: 'tool', content: 'SoloTool' }, { role: 'function', content: 'SoloTool' },
    { role: 'assistant', content: [{ type: 'tool_use', input: { text: 'SoloTool' } }, { type: 'text', text: 'Blocco normale' }] },
    { role: 'user', content: [{ type: 'tool_result', content: 'SoloTool' }, { type: 'text', text: 'Testo utente' }] },
    { content: [{ functionCall: { name: 'SoloTool' } }, { functionResponse: { response: 'SoloTool' } }] },
    { role: 'assistant', recipient: 'functions.exec', content: 'SoloTool' },
    { role: 'assistant', recipient: 'skills.lookup', content: 'SoloTool' },
    { role: 'assistant', type: 'skill_call', content: 'SoloTool' },
    { role: 'assistant', recipient: 'all', content: 'Destinato alla chat' },
    { sessionUpdate: 'tool_call_update', content: 'SoloTool' }, { type: 'mcp_call', output: 'SoloTool' },
    { subagentSeed: 'result', answerText: 'Risultato figlio\n\n[YAAM subagent context]\nSoloTool' },
  ] };
  assert.equal(matches(structured, 'SoloTool'), false);
  await f.write('structured', structured);
  for (const query of ['Risposta strutturata', 'Blocco normale', 'Testo utente', 'Risultato figlio', 'Destinato alla chat']) {
    assert.equal(matches(structured, query), true);
    assert.deepEqual((await f.search(query)).ids, ['structured']);
  }
  const framed = 'Prima parte\n<<<YAAM_TOOL:SoloTool>>>\nSoloTool\n<<<END_YAAM_TOOL>>>\nSeconda parte';
  await f.write('framed', { messages: [
    { role: 'assistant', content: framed },
    { role: 'assistant', content: '\u001eBDNF:TOOL:Result · MCP\nSoloTool\n\u001eBDNF:/TOOL\nRisposta storica' },
    { role: 'assistant', content: '<<<YAAM_TOOL:In corso>>>\nSoloTool' },
    { role: 'user', content: '<<<YAAM_TOOL:Demo>>>Esempio utente<<<END_YAAM_TOOL>>>' },
    { role: 'assistant', content: '```text\n<<<YAAM_TOOL:Demo>>>Esempio codice<<<END_YAAM_TOOL>>>\n```' },
  ], dismissedSubagents: [{ id: 'archived', output: framed }] });
  assert.deepEqual((await f.search('SoloTool')).ids, []);
  for (const query of ['Prima parte', 'Seconda parte', 'Risposta storica', 'Esempio utente', 'Esempio codice']) {
    assert.deepEqual((await f.search(query)).ids, ['framed']);
  }
});

test('highlight offsets preserve accents, decomposed glyphs, ligatures, emoji, whitespace and literal punctuation', () => {
  const source = '☕ CAFFÈ, caffe\u0300, caﬀè e\n  [x].* 😀';
  assert.deepEqual(ranges(source, 'caffe').map(({start,end}) => source.slice(start,end)), ['caffe\u0300', 'caﬀè']);
  assert.deepEqual(ranges(source, 'caffe', { ignoreCase: true }).map(({start,end}) => source.slice(start,end)), ['CAFFÈ', 'caffe\u0300', 'caﬀè']);
  assert.deepEqual(ranges(source, 'CAFFE').map(({start,end}) => source.slice(start,end)), ['CAFFÈ']);
  assert.deepEqual(ranges(source, 'caffe e [x].*').map(({start,end}) => source.slice(start,end)), ['caﬀè e\n  [x].*']);
  assert.deepEqual(ranges(source, '😀').map(({start,end}) => source.slice(start,end)), ['😀']);
  assert.deepEqual(ranges(source, ''), []);
  assert.deepEqual(ranges(source, 'assente'), []);
});

test('selected child sources load in full, validate ownership and reject symlinks', async t => {
  const { loadHistorySearchSource } = require('../src/main/chat-history-search-source');
  const f = await fixture(t), parent = 'parent', agent = 'child';
  const child = 'subchat-' + createHash('sha256').update(JSON.stringify([parent, agent])).digest('hex').slice(0, 40);
  const target = { chatId: child, agentId: agent };
  await f.write(parent, { messages: [{ role: 'assistant', subagents: [{ id: agent, title: 'Titolo corretto', output: 'Prefisso' }] }] });
  const output = 'x'.repeat(260000) + 'RisultatoIntegrale';
  await f.write(child, { id: agent, parentChatId: parent, output }, 'native.json');
  const result = await loadHistorySearchSource(f.folder, parent, target);
  assert.equal(result.item.output, output); assert.equal(result.item.title, 'Titolo corretto');
  await assert.rejects(loadHistorySearchSource(f.folder, parent, { ...target, chatId: 'other' }));
  await assert.rejects(loadHistorySearchSource(f.folder, '../parent', target));
  await f.write(child, { id: agent, parentChatId: 'other', output }, 'native.json');
  await assert.rejects(loadHistorySearchSource(f.folder, parent, target), /ownership/);
  await fs.rm(path.join(f.folder, child, 'native.json'));
  assert.equal((await loadHistorySearchSource(f.folder, parent, target)).item.output, 'Prefisso');
  await fs.symlink(path.join(f.folder, parent, `${parent}.json`), path.join(f.folder, child, 'native.json'));
  await assert.rejects(loadHistorySearchSource(f.folder, parent, target), /Unsafe/);
});
