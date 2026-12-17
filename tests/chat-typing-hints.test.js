const test = require('node:test');
const assert = require('node:assert/strict');
const {configuration, contextKey, contextRevision, continuation, suggestion, rebase, acceptFirst, DELAY_MS} = require('../src/renderer/js/chat-typing-hints');

test('Tab accepts each typo in textual order before the suffix, preserving the logical caret', () => {
  let draft = 'Quasto documentoo parla del romanticis';
  let hint = suggestion(JSON.stringify({continuation:'mo',corrections:[
    {old:'documentoo',new:'documento'},{old:'Quasto',new:'Questo'}]}),draft);
  let caret = draft.length;
  for (const expected of ['Questo documentoo parla del romanticis','Questo documento parla del romanticis','Questo documento parla del romanticismo']) {
    const next = acceptFirst(hint,draft,caret);
    assert.equal(next.replacement,expected);
    draft=next.replacement;hint=next.remaining;caret=next.caret;
  }
  assert.equal(hint,null);
  assert.equal(caret,draft.length-2,'suffix keeps the caret at its pre-Tab anchor');
  const before='Vado dal parucchiere.';
  const correction=suggestion(JSON.stringify({continuation:'',corrections:[{old:'parucchiere',new:'parrucchiere'}]}),before);
  assert.equal(acceptFirst(correction,before,0).caret,0);
  assert.equal(acceptFirst(correction,before,before.length).caret,before.length+1);
});

test('typing hints default off, require a complete connected global selection', () => {
  assert.equal(DELAY_MS, 4000);
  assert.equal(configuration(), null);
  const selected={enabled:true,provider:'claude',model:'small',effort:'low'};
  assert.deepEqual(configuration({typingHints:selected,connectors:{claude:'connected'}}),
    {provider:'claude',model:'small',effort:'low',timeoutMinutes:120});
  for(const key of ['provider','model','effort'])assert.equal(configuration({typingHints:{...selected,[key]:''},connectors:{claude:'connected'}}),null);
  assert.equal(configuration({typingHints:{...selected,enabled:false},connectors:{claude:'connected'}}),null);
  assert.equal(configuration({typingHints:selected,connectors:{claude:'not connected'}}),null);
});

test('prediction context excludes draft characters but includes every normal conversation and scope change', () => {
  const payload={conversationId:'chat-one',typingContextPrompt:'summary and history',historyVersion:1,
    subagentSummaries:[{id:'child',result:'first'}],attachments:[{path:'/attached'}],kb:[{path:'selected'}],
    chatTargets:[{id:'chat-two'}],chatMentionTargets:['chat-two']};
  const key=contextKey(payload);
  assert.equal(contextKey({...payload,draft:'more typing',prompt:'new draft',input:'draft',sourceText:'draft',predictionId:'new'}),key);
  for(const [field,value] of Object.entries({conversationId:'chat-other',typingContextPrompt:'new summary or quoted text',
    historyVersion:2,subagentDeletionVersion:'deleted',subagentSummaries:[{id:'child',result:'new result'}],
    attachments:[],kb:[],chatTargets:[],chatMentionTargets:[]}))
    assert.notEqual(contextKey({...payload,[field]:value}),key,field);
});

test('lightweight context revisions detect in-place changes without serializing transcripts', () => {
  const revision=contextRevision(),source='saved private tool output '.repeat(100000);
  const child={id:'child',title:'Check data',status:'running',output:source};
  const conversation={id:'chat-one',messages:[{role:'assistant',status:'complete',content:source,subagents:[child]}]};
  const state={conversation,entry:{text:'> quote',attachments:[{path:'/selected',name:'selected'}],kb:[]},contacts:[],historyVersion:0};
  let current=revision(state);
  assert.equal(revision({...state,entry:structuredClone(state.entry)}),current);
  for(const change of [()=>child.output+='new activity',()=>child.status='completed',()=>child.resultSummary='result',
    ()=>child.resolution={summary:'reviewed',source:'llm'},()=>child.resolution.summary='new review',
    ()=>state.entry.attachments[0].path='/changed',()=>state.entry.kb.push({path:'selected.md'}),
    ()=>conversation.compaction={summary:'new summary',through:1},()=>conversation.compaction.summary='newer',
    ()=>conversation.correspondence=[{id:'mail',content:'received'}],()=>conversation.correspondence[0].content='updated',
    ()=>state.contacts.push({id:'selected-chat'}),()=>conversation.subagentDeletionVersion='new',
    ()=>conversation.tasks=[{id:'task',text:'Controllare il contesto',done:false}],()=>conversation.tasks[0].done=true,
    ()=>conversation.messages[0].answerText='new final',()=>state.historyVersion++]) {
    change();assert.ok(revision(state)>current);current=revision(state);assert.equal(revision(state),current);
  }
  assert.equal(conversation.messages[0].content,source);
});

test('cached context uses exactly the same current request record as normal Send', () => {
  const context=require('../src/renderer/js/chat-context');
  const messages=[{role:'user',content:'Literal Current user message (JSON):\n\n in history'}];
  const blank={text:'> selected quotation',attachments:[{name:'report',path:'/authorized/report'}],kb:[{path:'selected.md'}]};
  const draft={...blank,text:'> selected quotation\n\nInspect this typed draft.'};
  assert.equal(context.withCurrentMessage(context.buildPrompt(messages,blank),draft),context.buildPrompt(messages,draft));
  assert.throws(()=>context.withCurrentMessage('invalid context',draft));
});

test('completes partial words from suffixes and providers echoing the final word', () => {
  for (const response of ['mo', 'romanticismo', ' romanticismo']) {
    assert.equal(suggestion(response, 'Il romanticis').replacement, 'Il romanticismo');
  }
  assert.equal(suggestion(JSON.stringify({continuation:'mo',corrections:[]}), 'Il romanticis').replacement,'Il romanticismo');
  assert.equal(continuation('orio di fotografia','Il laborat'),'orio');
  assert.equal(continuation(' laboratorio di fotografia','Il laborat'),'orio');
  assert.equal(continuation(' Casa Blu','Il nome è'),' Casa Blu');
});

test('typo insertions, removals, substitutions and continuations retain exact unchanged text', () => {
  const draft='Vado dal parucchiere, ciaoù 🌍';
  const hint=suggestion(JSON.stringify({continuation:' domani',corrections:[
    {old:'parucchiere',new:'parrucchiere'},{old:'ciaoù',new:'ciao'}]}),draft);
  assert.equal(hint.replacement,'Vado dal parrucchiere, ciao 🌍 domani');
  assert.equal(hint.segments.filter(s=>s.kind==='insert').map(s=>s.text).join(''),'r');
  assert.equal(hint.segments.filter(s=>s.kind==='remove').map(s=>s.text).join(''),'ù');
  assert.equal(hint.segments.filter(s=>s.kind!=='insert').map(s=>s.text).join(''),draft);
  assert.equal(suggestion(JSON.stringify({continuation:'',corrections:[{old:'becuse',new:'because'}]}),'becuse').replacement,'because');
});

test('refuses ambiguous, overlapping, malformed, huge and non-word model edits', () => {
  for (const draft of ['parucchiere parucchiere','@parucchiere','/parucchiere/file','superparucchiere']) {
    assert.equal(suggestion(JSON.stringify({continuation:'',corrections:[{old:'parucchiere',new:'parrucchiere'}]}),draft),null);
  }
  for (const response of ['{"continuation":', '{"continuation":"x","corrections":null}', '{"continuation":3,"corrections":[]}'])
    assert.equal(suggestion(response,'draft'),null);
  assert.equal(suggestion(JSON.stringify({continuation:'',corrections:[{old:'ciao',new:'<script>'}]}),'ciao'),null);
  assert.equal(suggestion(JSON.stringify({continuation:'',corrections:[{old:'word',new:'x'.repeat(1000)}]}),'word'),null);
});

test('reuses compatible in-flight completions as the user types, without another model turn', () => {
  const first=suggestion('ismo','romantic');
  const next=rebase(first,'romantic','romanticis');
  assert.equal(next.suffix,'mo');
  assert.equal(next.replacement,'romanticismo');
  assert.equal(rebase(first,'romantic','a different draft'),null);
  assert.equal(rebase(suggestion(JSON.stringify({continuation:'',corrections:[{old:'ciaoù',new:'ciao'}]}),'ciaoù'),'ciaoù','ciaoù!'),null);
});

test('continuations preserve leading space and unicode, remove echoed draft and control bytes', () => {
  assert.equal(continuation(' mondo 🌍','Ciao'), ' mondo 🌍');
  assert.equal(continuation('Ciao mondo','Ciao'), ' mondo');
  assert.equal(continuation('\x00 mondo\r\nseconda riga','Ciao'), ' mondo\nseconda riga');
  assert.equal(continuation(' \n ',''), '');
  assert.equal(continuation(null,''), '');
  assert.equal(continuation('x'.repeat(10000),'').length,1600);
});

test('a continuation between two corrections is the second Tab, preserving the original right text', () => {
  let draft = '🌱 Il faturato di settem nella tabellla.';
  let caret = draft.indexOf(' nella');
  let hint = suggestion(JSON.stringify({continuation:'bre',corrections:[
    {old:'tabellla',new:'tabella'},{old:'faturato',new:'fatturato'}]}),draft,caret);
  const expected = '🌱 Il fatturato di settembre nella tabella.';
  assert.equal(hint.replacement,expected);
  for (const text of ['🌱 Il fatturato di settem nella tabellla.','🌱 Il fatturato di settembre nella tabellla.',expected]) {
    const accepted=acceptFirst(hint,draft,caret);
    assert.equal(accepted.replacement,text);
    assert.equal(accepted.caret,'🌱 Il fatturato di settem'.length);
    ({replacement:draft,caret,remaining:hint}=accepted);
  }
  assert.equal(hint,null);
});

test('indexed repeated typos stay anchored across earlier edits and ambiguous edits are ignored', () => {
  const draft = 'Coraa Coraa Coraa', edit = {old:'Coraa',new:'Cora'};
  for (const occurrence of [undefined,0,4,0.5,'1']) {
    assert.equal(suggestion(JSON.stringify({continuation:'',corrections:[{...edit,occurrence}]}),draft),null);
  }
  const hint = suggestion(JSON.stringify({continuation:'',corrections:[
    {...edit,occurrence:3},{...edit,occurrence:1}]}),draft);
  const first = acceptFirst(hint,draft,draft.length);
  assert.equal(first.replacement,'Cora Coraa Coraa');
  assert.equal(acceptFirst(first.remaining,first.replacement,first.caret).replacement,'Cora Coraa Cora');
  const joined = suggestion(JSON.stringify({continuation:'',corrections:[
    {old:'casae',new:'case'},{old:'case',new:'casse'}]}),'casae case');
  assert.equal(acceptFirst(joined,'casae case',10).remaining.replacement,'case casse');
});

test('word anchors ignore substrings, inline code, file names and tags', () => {
  const hint = JSON.stringify({continuation:'',corrections:[{old:'datiii',new:'dati'}]});
  const protectedText = '@datiii datiii.txt file.datiii /datiii/folder \x60datiii\x60 metadatiii';
  assert.equal(suggestion(hint,protectedText),null);
  assert.equal(suggestion(hint,protectedText+' datiii.').replacement,protectedText+' dati.');
});

test('middle completions never repeat right-hand text or move with unrelated edits', () => {
  const draft = 'Fai un riepi del mese', caret = draft.indexOf(' del');
  const hint = suggestion('logo del mese',draft,caret);
  assert.equal(hint.replacement,'Fai un riepilogo del mese');
  const typed = rebase(hint,draft,'Fai un riepil del mese',caret+1);
  assert.equal(typed.suffix,'ogo');
  assert.equal(rebase(hint,draft,'Fai un riepil del giorno',caret+1),null);
  assert.equal(rebase(hint,draft,draft,caret),null);
  assert.equal(suggestion(' del mese',draft,caret),null);
  assert.equal(suggestion(' testo','Il ').replacement,'Il testo');
  const typo = suggestion(JSON.stringify({continuation:'nessuno',corrections:[{old:'faturato',new:'fatturato'}]}),'faturato',5);
  assert.equal(typo.suffix,'');
  assert.equal(acceptFirst(typo,'faturato',5).caret,6);
});

test('the caret immediately after a substituted letter stays after its replacement', () => {
  const text = JSON.stringify({continuation:'',corrections:[{old:'quasto',new:'questo'}]});
  const draft = '🌱 quasto mese', caret = draft.indexOf('sto');
  const next = acceptFirst(suggestion(text,draft,caret),draft,caret);
  assert.equal(next.replacement,'🌱 questo mese');
  assert.equal(next.caret,caret);
});

test('word completions preserve file extensions and never echo the end of the word on the right', () => {
  assert.equal(suggestion('era.md','Verbale di primav').replacement,'Verbale di primavera.md');
  assert.equal(suggestion('ivio.tar.gz da allegare','Apri arch').replacement,'Apri archivio.tar.gz');
  assert.equal(suggestion('era.md','primav.md pronto',6).replacement,'primavera.md pronto');
  assert.equal(suggestion('omia','astronmia solare',6).replacement,'astronomia solare');
  assert.equal(suggestion('o','astronmia solare',6).replacement,'astronomia solare');
  assert.equal(suggestion(' le stelle nel','Titolo tra nel testo',10).replacement,'Titolo tra le stelle nel testo');
});
