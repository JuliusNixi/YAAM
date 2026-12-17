const {test} = require('node:test');
const assert = require('node:assert/strict');
const context = require('../src/renderer/js/chat-context');
const messaging = require('../src/renderer/js/chat-messaging');

test('fresh context uses the checkpoint, later final answers and durable references', () => {
  const messages = [{role:'user',content:'OLD_USER_SENTINEL',attachments:[{name:'source',path:'/selected/source'}],
    chatTargets:[{id:'other',identifierLabel:'Blue'}],kb:[{kind:'mcp',server:'selected-server',name:'tool'}]},
  {role:'assistant',content:'OLD_ASSISTANT_SENTINEL',generatedFiles:[{path:'/created/result.pdf'}]},
  {role:'user',content:'LATER_USER'},
  {role:'assistant',status:'complete',content:'INTERMEDIATE_AND_TOOLS',answerText:'INTERMEDIATE_AND_FINAL',contextAnswer:'FINAL_ONLY'},
  {role:'assistant',status:'complete',content:'COMMENTARY_ONLY',contextAnswer:''}];
  const prompt = context.buildPrompt(messages,{text:'CURRENT_USER'},undefined,{through:2,summary:'CHECKPOINT'});
  for(const text of ['CHECKPOINT','LATER_USER','FINAL_ONLY','CURRENT_USER','/selected/source','/created/result.pdf','Blue','selected-server']) assert.ok(prompt.includes(text),text);
  assert.doesNotMatch(prompt,/OLD_USER_SENTINEL|OLD_ASSISTANT_SENTINEL|INTERMEDIATE_AND|COMMENTARY_ONLY/);
  const plan=context.buildCompactionPlan(messages,{through:2,summary:'CHECKPOINT'});
  assert.doesNotMatch(JSON.stringify(plan),/INTERMEDIATE_AND|COMMENTARY_ONLY|OLD_USER_SENTINEL/);
  assert.deepEqual(context.conversationKnowledgeBase({messages},{}),[{name:'tool',path:'',kind:'mcp',server:'selected-server'}]);
});

test('inter-chat checkpoint replaces covered mail and preserves complete later replies',()=>{
  const chat={id:'current',messages:[{role:'user',content:'old user'}],
    compaction:{through:1,summary:'MAIL CHECKPOINT',correspondenceIds:['old']},correspondence:[
    {id:'old',sourceId:'other',targetId:'current',content:'OLD_MAIL'},
    {id:'new',sourceId:'other',targetId:'current',content:'NEW_MAIL'.repeat(10000)}]};
  const records=messaging.context(chat);
  assert.equal(records.length,2);assert.equal(records[1].content,chat.correspondence[1].content);
  const prompt=context.buildPrompt(chat.messages,{text:'current'},undefined,chat.compaction,records);
  assert.doesNotMatch(prompt,/OLD_MAIL/);
  assert.ok(prompt.includes(chat.correspondence[1].content));
  const plan=context.buildCompactionPlan(chat.messages,chat.compaction,undefined,records);
  assert.doesNotMatch(JSON.stringify(plan),/OLD_MAIL/);
  assert.deepEqual(plan.correspondenceIds,['old','new']);
});

test('an invalid checkpoint never drops correspondence or inherits stale covered IDs',()=>{
  const chat={id:'current',messages:[{role:'user',content:'retained user'}],
    compaction:{through:99,summary:'INVALID CHECKPOINT',correspondenceIds:['old','stale']},
    correspondence:[{id:'old',sourceId:'other',targetId:'current',content:'RETAINED_MAIL'}]};
  const records=messaging.context(chat);
  const prompt=context.buildPrompt(chat.messages,{text:'current'},undefined,chat.compaction,records);
  assert.match(prompt,/RETAINED_MAIL/);
  assert.doesNotMatch(prompt,/INVALID CHECKPOINT/);
  const plan=context.buildCompactionPlan(chat.messages,chat.compaction,undefined,records);
  assert.deepEqual(plan.correspondenceIds,['old']);
  assert.match(JSON.stringify(plan),/RETAINED_MAIL/);
});
