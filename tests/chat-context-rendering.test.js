const {test, after} = require('node:test');
const assert = require('node:assert/strict');
const {renderContent, renderContentSync, stopContentRenderer} = require('../src/main/content-renderer');
const context = require('../src/renderer/js/chat-context');
after(stopContentRenderer);

test('async context preserves ordinary prompt, subagent evidence and references', async () => {
  const messages = [
    {role:'user',content:'Old request',attachments:[{path:'/authorized/source.txt',name:'source.txt'}]},
    {role:'assistant',content:'<<<YAAM_THINK>>>private reasoning<<<END_YAAM_THINK>>>\nVisible answer',subagents:[
      {id:'done',title:'Check source',status:'completed',input:'Inspect only source',output:'<<<YAAM_TOOL:Read>>>\nFile: /authorized/source.txt\n<<<END_YAAM_TOOL>>>\nVerified result'},
      {id:'failed',title:'Failed check',status:'failed',failureReason:'Known error',output:'partial'},
    ]},
    {role:'assistant',status:'running',content:'Exclude in-flight answer'},
  ];
  const entry = {text:'> Selected quote\n\n',kb:[{kind:'file',path:'chosen.md',name:'chosen'}]};
  const compaction = {through:1,summary:'Earlier context',sourcePath:'chats/current.json'};
  const correspondence = [{content:'Authorized incoming message'}];
  const answerText = source => renderContentSync({op:'answer',source}).value;
  const activitySummary = source => renderContentSync({op:'subagent_activity',source}).value;
  const parseTranscript = source => renderContentSync({op:'transcript',source}).value;
  const expected = {
    prompt:context.buildPrompt(messages,entry,answerText,compaction,correspondence),
    subagentSummaries:context.collectSubagentSummaries(messages,{answerText,activitySummary,parseTranscript}),
  };
  const result = await renderContent({op:'chat_context',messages,entry,compaction,correspondence});
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.deepEqual(result.value,expected);
  assert.doesNotMatch(result.value.prompt,/private reasoning|Exclude in-flight/);
  assert.equal(result.value.subagentSummaries[0].result,'Verified result');
});

test('context worker keeps independent requests and rejects malformed input', async () => {
  const requests = ['first','second','third'].map(text => renderContent({op:'chat_context',messages:[],entry:{text}}));
  const preview = renderContent({op:'markdown',source:'**Visible while preparing context**'});
  const results = await Promise.all(requests);
  for (const [i,result] of results.entries()) {
    assert.equal(result.ok,true);
    assert.match(result.value.prompt,new RegExp(['first','second','third'][i]));
  }
  assert.match((await preview).value,/<strong>Visible/);
  assert.equal((await renderContent({op:'chat_context',messages:'invalid'})).ok,false);
  assert.equal((await renderContent({op:'chat_context',messages:[],entry:{text:'x'.repeat(49*1024*1024)}})).ok,false);
});

test('typing keeps even compacted turns and tags, without exposing activity as answers', async () => {
  const file = { name: 'budget.csv', path: '/selected/budget.csv' };
  const messages = [
    { role: 'user', content: 'Controlla @budget.csv con @orto', attachments: [file],
      chatTargets: [{id:'chat-peer',identifierLabel:'orto'}], quotes:['totale'], kb:[{path:'units.md'}] },
    { role: 'assistant', content: '<<<YAAM_THINK>>>private trace<<<END_YAAM_THINK>>>\nReport pronto',
      subagents: [{id:'review',status:'running',title:'Controllo',output:'sensitive tool dump'}] },
    { role: 'assistant', content: 'raw tool output', answerText: 'Seconda risposta', status: 'complete' },
  ];
  const result = await renderContent({op:'chat_context',typingHints:true,messages,entry:{text:'> nota',attachments:[file]},
    compaction:{through:2,summary:'Spese'},correspondence:[{content:'Valuta in euro'}]});
  assert.equal(result.ok,true);
  const {typingContextPrompt,typingConversation} = result.value;
  assert.deepEqual(typingConversation.map(item=>item.content), ['Controlla @budget.csv con @orto','Report pronto','Seconda risposta']);
  assert.deepEqual(typingConversation[0].attachments,[file]);
  assert.deepEqual(typingConversation[0].chatTargets,[{id:'chat-peer',identifier:'orto'}]);
  assert.equal(typingConversation[0].kb[0].path,'units.md');
  assert.deepEqual(typingConversation[0].quotes,['totale']);
  assert.equal(typingConversation[1].subagents[0].status,'running');
  assert.equal(JSON.parse(typingContextPrompt).summary,'Spese');
  assert.match(typingContextPrompt,/Valuta in euro/);
  assert.match(typingContextPrompt,/> nota/);
  assert.doesNotMatch(JSON.stringify({typingContextPrompt,typingConversation}),/private trace|raw tool|sensitive tool dump|Continue this conversation/);
});
