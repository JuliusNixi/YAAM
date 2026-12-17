const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");
const quotes = require("../src/renderer/js/chat-quotes");
const context = require("../src/renderer/js/chat-context");
const composer = require("../src/main/chat-composer-state");
const {createChatStorage} = require("../src/main/chat-storage");
const selection = {provider:"openai",model:"fixture",effort:"high",permissionMode:"ask"};
const draft = () => ({text:"",quotes:[],attachments:[],kb:[],...selection});
const state = () => ({version:1,draft:draft(),queue:{paused:true,pending:[]}});
const source = (content, extra = {}) => ({id:"message-source",role:"assistant",content,status:"complete",...extra});

test("UMD exposes the same API, UTF-16 offsets and synchronous SHA-256 in browser and require", async () => {
  const sandbox = vm.createContext({});
  vm.runInContext(await fs.readFile(path.join(__dirname,"../src/renderer/js/chat-quotes.js"),"utf8"),sandbox);
  for (const text of ["Una citazione 😀!","x".repeat(20000),"\ud800"]) {
    const message = source("prefix " + text + " suffix");
    const ref = quotes.create(message,"chat-one",text);
    assert.equal(ref.digest,"sha256:" + crypto.createHash("sha256").update(Buffer.from(text,"utf16le")).digest("hex"));
    assert.deepEqual(ref.parts,[{start:7,end:7+text.length}]);
    assert.equal(quotes.resolve(ref,{id:"chat-one",messages:[message]}),text);
    assert.equal(JSON.stringify(sandbox.YAAMChatQuotes.create(message,"chat-one",text)),JSON.stringify(ref));
    assert.ok(!JSON.stringify(ref).includes(text));
  }
});

test("exact and Markdown occurrences follow visible order, preserve code and select the named answer field", () => {
  for (const [markdown,text] of [
    ["**ciao** mondo ciao mondo","ciao mondo"],
    ["# Titolo\n\n- **voce** [link](https://private.invalid)","Titolo\nvoce link"],
    ["```js\nx * y\n```","x * y"],
    ["`a_b` e **forte**","a_b e forte"],
    ["primo<br>secondo","primo\nsecondo"],
  ]) {
    const message = source(markdown), ref = quotes.create(message,"chat-one",text);
    assert.ok(ref,markdown); assert.equal(quotes.resolve(ref,[message]),text);
    assert.ok(ref.parts.every(part => part.separator === undefined || /^\s+$/.test(part.separator)));
  }
  const message = source("**ciao** mondo ciao mondo");
  const first = quotes.create(message,"chat-one","ciao mondo");
  const second = quotes.create(message,"chat-one","ciao mondo",{occurrence:1});
  assert.notDeepEqual(first.parts,second.parts);
  assert.deepEqual(second.parts,[{start:15,end:25}]);
  assert.equal(quotes.create(message,"chat-one","ciao mondo",{occurrence:2}),null);
  const exact = source("ripeti ripeti ripeti");
  assert.deepEqual(quotes.create(exact,"chat-one","ripeti",{occurrence:2}).parts,[{start:14,end:20}]);
  assert.equal(quotes.create(source("tool log",{answerText:"Visible answer"}),"chat-one","Visible answer").field,"answerText");
});

test("normalization rejects text injection, huge, overlapping and forged refs; resolution never shifts to changed or duplicate sources", () => {
  const message = source("testo origine"), ref = quotes.create(message,"chat-one","origine");
  assert.equal(quotes.isReference("legacy"),false);
  assert.equal(quotes.normalize({...ref,parts:[{separator:"copied text"}]}),null);
  assert.equal(quotes.normalize({...ref,parts:[{start:1,end:5},{start:3,end:8}]}),null);
  assert.equal(quotes.normalize({...ref,parts:Array.from({length:1025},()=>({start:0,end:1}))}),null);
  assert.equal(quotes.normalize({...ref,chatId:"../escape"}),null);
  assert.deepEqual(quotes.normalize({...ref,selectedText:"do not save this"}),ref);
  assert.equal(quotes.resolve(ref,{id:"other",messages:[message]}),null);
  assert.equal(quotes.resolve(ref,[{...message,content:"testo cambiato"}]),null);
  assert.equal(quotes.resolve(ref,[message,message]),null);
  assert.equal(quotes.resolve(ref,[]),null);
  assert.equal(quotes.create(message,"chat-one","not in source"),null);
  assert.equal(quotes.create(source("x".repeat(1024*1024+1)),"chat-one","x".repeat(1024*1024+1)),null);
});

test("rendered section ranges exclude hidden tools and retain exact original offsets after streaming", () => {
  const first = "Prima **parte** 😀.", second = "Seconda parte.";
  const hidden = "\n<<<YAAM_TOOL:Seconda parte.>>>\nSeconda parte.\n```\nunfinished tool\n<<<END_YAAM_TOOL>>>\n";
  const message = source(first + hidden + second, {status:"running"});
  const ranges = [{start:0,end:first.length},{start:first.length+hidden.length,end:message.content.length}];
  const text = "Prima parte 😀.\n\nSeconda parte.";
  const ref = quotes.createInRanges(message,"chat-one",text,ranges);
  assert.ok(ref); assert.equal(ref.field,"content");
  assert.equal(quotes.resolve(ref,[message]),text);
  assert.ok(JSON.stringify(ref).length < 600);
  assert.equal(quotes.createInRanges(message,"chat-one","unfinished tool",ranges),null);
  const last = quotes.createInRanges(message,"chat-one",second,[ranges[1]]);
  assert.equal(last.parts[0].start,first.length+hidden.length);
  message.content += "\n<<<YAAM_TOOL:More>>>\nWaiting";
  message.answerText = "A final answer without the earlier commentary";
  message.status = "complete";
  assert.equal(quotes.resolve(ref,[message]),text);
  message.content = message.content.replace("Seconda parte.","Changed hidden title");
  assert.equal(quotes.resolve(ref,[message]),null,"changed source offsets must not be silently relocated");
  for (const invalid of [[{start:-1,end:2}], [{start:2,end:1}], [{start:0,end:999999}], [ranges[1],ranges[0]], []]) {
    const original = {role:"assistant",content:"Test"};
    assert.equal(quotes.createInRanges(original,"chat-one","Test",invalid),null);
    assert.equal(original.id,undefined);
  }
  const windows = source("😀 **Prima**.\r\n<<<YAAM_TOOL:Check>>>hidden<<<END_YAAM_TOOL>>>\r\nSeconda.");
  const winRef = quotes.createInRanges(windows,"chat-one","😀 Prima.\n\nSeconda.",
    [{start:0,end:windows.content.indexOf('<<<')},{start:windows.content.indexOf('\r\nSeconda.'),end:windows.content.length}]);
  assert.equal(quotes.resolve(winRef,[windows]),"😀 Prima.\n\nSeconda.");
});

test("long exact selections containing underscore stay one range and preserve indentation and final spaces", () => {
  const selected = "PASSAGGIO_LUNGO_UNICO " + "parole da consultare su richiesta ".repeat(1500);
  const message = source("prefix\n" + selected + "\nend");
  const ref = quotes.create(message,"chat-one",selected);
  assert.ok(ref); assert.equal(ref.parts.length,1);
  assert.equal(quotes.resolve(ref,[message]),selected);
  assert.equal(ref.digest,"sha256:" + crypto.createHash("sha256").update(Buffer.from(selected,"utf16le")).digest("hex"));
  for (const selected of ["    indented();\n", " leading and trailing ", "\t😀 code\t"]) {
    const message = source("```js\n" + selected + "\n```");
    const ref = quotes.create(message,"chat-one",selected);
    assert.ok(ref); assert.equal(quotes.resolve(ref,[message]),selected);
  }
  const markdown = source("  **bold**\n\nend ");
  const withWhitespace = quotes.create(markdown,"chat-one","  bold\nend ");
  assert.ok(withWhitespace); assert.equal(quotes.resolve(withWhitespace,[markdown]),"  bold\nend ");
  const longMarkdown = source("**bold** " + selected);
  const formatted = quotes.create(longMarkdown,"chat-one","bold " + selected);
  assert.ok(formatted); assert.ok(formatted.parts.length <= 3);
  assert.equal(quotes.resolve(formatted,[longMarkdown]),"bold " + selected);
});

test("subselections preserve the original occurrence, foreign chat identity and Markdown separators without source lookup", () => {
  const message = source("repeat **middle** repeat tail");
  const ref = quotes.create(message,"foreign-chat","repeat middle repeat tail");
  const resolved = quotes.resolve(ref,[message]);
  const second = quotes.select(ref,resolved,"repeat",{occurrence:1});
  assert.equal(second.chatId,"foreign-chat"); assert.equal(second.messageId,ref.messageId);
  assert.deepEqual(second.parts,[{start:message.content.lastIndexOf("repeat"),end:message.content.lastIndexOf("repeat")+6}]);
  assert.equal(quotes.resolve(second,[message]),"repeat");
  assert.equal(quotes.select(ref,"tampered transient text","repeat"),null);
  assert.equal(quotes.select(ref,resolved,"absent"),null);
  assert.equal(quotes.select(ref,resolved,"repeat",{occurrence:2}),null);
  const markdown = source("**alpha**\n\n**beta**");
  const original = quotes.create(markdown,"foreign-chat","alpha beta");
  for (const selected of ["ha b"," beta","alpha "]) {
    const sliced = quotes.select(original,"alpha beta",selected);
    assert.ok(sliced); assert.equal(quotes.resolve(sliced,[markdown]),selected);
    assert.ok(sliced.parts.every(part => part.separator === undefined || /^\s+$/.test(part.separator)));
    assert.ok(!JSON.stringify(sliced).includes(selected));
  }
});

test("saving a transcript leaves legacy quote strings and source messages intact", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),"YAAM-quote-storage-"));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const folder = path.join(root,"YAAM-data/chats");
  const chat = {id:"chat-one",identifier:{word:"fixture",suffix:"1"},identifierColor:"#aa6688",...selection,
    messages:[{role:"assistant",content:"An earlier **source** phrase",status:"complete"},
      {role:"user",content:"> source phrase\n\nrequest",promptText:"request",quotes:["source phrase"]},
      {role:"assistant",content:"Unrelated legacy message",status:"complete"}]};
  assert.equal((await createChatStorage({useWorker:false}).save(folder,chat)).ok,true);
  const filename = path.join(folder,chat.id,chat.id+".json");
  const saved = JSON.parse(await fs.readFile(filename,"utf8"));
  assert.deepEqual(saved.messages, chat.messages);
  assert.equal((await createChatStorage().save(folder, saved)).ok, true);
  assert.deepEqual(JSON.parse(await fs.readFile(filename, "utf8")).messages, chat.messages);
});

test("composer keeps refs in quote-only draft, pending, edit and scheduled entries without text copies", () => {
  const ref = quotes.create(source("citation"),"chat-one","citation");
  const original = state(); original.draft.quotes = [ref,"manual legacy"];
  original.queue.pending = [{id:"queued",...draft(),quotes:[ref]}];
  original.edit = {index:0,entry:{id:"edit",...draft(),quotes:[ref]},draft:{...draft(),quotes:[ref]}};
  original.scheduled = [{id:"scheduled",...draft(),quotes:[ref],sendAt:"2026-10-01T12:00:00.000Z"}];
  const normalized = composer.normalizeComposerState(original);
  assert.deepEqual(normalized,original); assert.equal(composer.hasComposerContent(normalized),true);
  assert.equal(composer.composerTitleSource(normalized),"manual legacy");
  normalized.draft.quotes = [ref]; assert.equal(composer.composerTitleSource(normalized),"");
});

test("prompts and compaction retain descriptors and quote-only turns without expanding excerpts", () => {
  const message = source("PRIVATE QUOTED PASSAGE");
  const ref = quotes.create(message,"chat-one","PRIVATE QUOTED PASSAGE");
  const user = {role:"user",content:"",promptText:"",quotes:[ref]}, entry = {text:"",promptText:"",quotes:[ref]};
  const compaction = {summary:"earlier",through:1};
  const prompt = context.buildPrompt([message,user],entry,undefined,compaction);
  assert.ok(!prompt.includes("PRIVATE QUOTED PASSAGE"));
  assert.match(prompt,/read_quote/); assert.match(prompt,/"quotes"/);
  const current = JSON.parse(prompt.split("Current user message (JSON):\n\n").at(-1));
  assert.equal(current.content,""); assert.deepEqual(current.quotes,[ref]);
  const history = JSON.parse(prompt.split("Conversation history (JSON):\n\n")[1].split("\n\nCurrent user message")[0]);
  assert.deepEqual(history,[{role:"user",content:"",quotes:[ref]}]);
  assert.match(context.buildFollowupPrompt(entry),/read_quote/);
  const refs = context.compactionReferences([message,user]); assert.deepEqual(refs.quotes,[ref]);
  assert.deepEqual(context.compactionReferences([],{references:refs}).quotes,[ref]);
  const plan = context.buildCompactionPlan([message,user],compaction);
  assert.ok(plan.chunks.flat().some(item => item.role === "user" && item.quotes?.length));
  const legacy = context.buildPrompt([],{text:"> literal quote\n\nrequest",quotes:["literal quote"]});
  assert.equal(JSON.parse(legacy.split("Current user message (JSON):\n\n").at(-1)).content,"> literal quote\n\nrequest");
});

test("deletion replaces JSON, revokes quote sources, compaction and native snapshots, and survives stale saves", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),"YAAM-quote-delete-"));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const folder = path.join(root,"YAAM-data/chats"), message = source("DELETE ME");
  const ref = quotes.create(message,"chat-one","DELETE ME");
  const payload = {id:"chat-one",identifier:{word:"fixture",suffix:"1"},identifierColor:"#aa6688",...selection,
    messages:[message,{id:"message-user",role:"user",content:"",promptText:"",quotes:[ref]}]};
  const storage = createChatStorage({useWorker:false});
  assert.equal((await storage.save(folder,payload)).ok,true);
  const filename = path.join(folder,"chat-one/chat-one.json"), tmp = path.join(folder,"chat-one/tmp");
  const stale = JSON.parse(await fs.readFile(filename,"utf8"));
  stale.compaction = {summary:"contains DELETE ME",through:1};
  stale.providerSession = {provider:"openai",model:"fixture",sessionId:"native-session"};
  await fs.writeFile(path.join(tmp,"provider-session.json"),JSON.stringify(stale.providerSession));
  const next = {...stale,messages:stale.messages.slice(1),contextInvalidated:true};
  assert.equal((await storage.save(folder,next)).ok,true);
  const saved = JSON.parse(await fs.readFile(filename,"utf8"));
  assert.deepEqual(saved.messages,next.messages);
  assert.equal(saved.compaction,undefined); assert.equal(saved.providerSession,undefined);
  assert.equal(saved.contextInvalidated,true);
  assert.equal(quotes.resolve(ref,saved),null);
  assert.ok(!(await fs.readFile(filename,"utf8")).includes("DELETE ME"));
  await assert.rejects(fs.stat(path.join(tmp,"provider-session.json")),{code:"ENOENT"});
  const generation = await fs.readFile(path.join(tmp,"provider-session-generation"),"utf8");
  assert.equal(generation,saved.messageDeletionVersion);
  const restarted = createChatStorage({useWorker:false});
  assert.equal((await restarted.save(folder,stale)).ok,true);
  const afterStale = JSON.parse(await fs.readFile(filename,"utf8"));
  assert.deepEqual(afterStale.messages,saved.messages); assert.equal(afterStale.compaction,undefined);
  assert.equal(afterStale.providerSession,undefined); assert.equal(quotes.resolve(ref,afterStale),null);
  const fresh = {...afterStale,contextInvalidated:false,providerSession:stale.providerSession,
    messages:[...afterStale.messages,{id:"message-fresh",role:"user",content:"a new turn"}]};
  assert.equal((await restarted.save(folder,fresh)).ok,true);
  assert.deepEqual(JSON.parse(await fs.readFile(filename,"utf8")).providerSession,stale.providerSession);
});

test("deleting one of two identical legacy messages preserves one through real JSON save/reload and stale snapshots", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),"YAAM-legacy-multiset-"));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const folder = path.join(root,"YAAM-data/chats"), repeated = {role:"user",content:"duplicate legacy prompt"};
  const chat = {id:"chat-one",identifier:{word:"fixture",suffix:"1"},identifierColor:"#aa6688",...selection,
    messages:[{...repeated},{...repeated}],compaction:{summary:"both old messages",through:2}};
  const filename = path.join(folder,"chat-one/chat-one.json"), tmp = path.join(folder,"chat-one/tmp");
  assert.equal((await createChatStorage({useWorker:false}).save(folder,chat)).ok,true);
  const stale = JSON.parse(await fs.readFile(filename,"utf8"));
  await fs.writeFile(path.join(tmp,"provider-session.json"),JSON.stringify({sessionId:"stale-native"}));
  const deleting = {...stale,messages:[stale.messages[1]],contextInvalidated:true};
  assert.equal((await createChatStorage({useWorker:false}).save(folder,deleting)).ok,true);
  const saved = JSON.parse(await fs.readFile(filename,"utf8"));
  assert.deepEqual(saved.messages,[repeated]); assert.equal(saved.compaction,undefined);
  assert.equal(Object.values(saved.deletedMessageCounts)[0],1);
  assert.equal(await fs.readFile(path.join(tmp,"provider-session-generation"),"utf8"),saved.messageDeletionVersion);
  await assert.rejects(fs.stat(path.join(tmp,"provider-session.json")),{code:"ENOENT"});
  for (const snapshot of [saved,stale,saved,stale]) {
    assert.equal((await createChatStorage({useWorker:false}).save(folder,snapshot)).ok,true);
    assert.deepEqual(JSON.parse(await fs.readFile(filename,"utf8")).messages,[repeated]);
  }
});

test("saving and deleting identical legacy messages keeps the quoted sibling's identity", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-quote-siblings-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = path.join(root, "YAAM-data/chats");
  const storage = createChatStorage({ useWorker: false });
  for (const quotedFirst of [false, true]) {
    const id = "chat-siblings-" + quotedFirst;
    const plain = { role: "user", content: "Stesse parole" };
    const linked = { ...plain, id: "selected-source" };
    const ref = quotes.create(linked, id, plain.content);
    const quoting = { role: "user", content: "Commenta", promptText: "Commenta", quotes: [ref] };
    const messages = quotedFirst ? [linked, plain, quoting] : [plain, linked, quoting];
    const payload = { id, ...selection, messages };
    const filename = path.join(folder, id, id + ".json");
    const read = async () => JSON.parse(await fs.readFile(filename, "utf8"));
    assert.ok((await storage.save(folder, payload)).ok);
    assert.ok((await storage.save(folder, payload)).ok);
    assert.deepEqual((await read()).messages, messages);
    assert.ok((await storage.save(folder, { ...payload, messages: [linked, quoting], contextInvalidated: true })).ok);
    const saved = await read();
    assert.equal(quotes.resolve(ref, saved), plain.content);
    assert.ok((await storage.save(folder, payload)).ok);
    const afterStaleSave = await read();
    assert.deepEqual(afterStaleSave.messages, [linked, quoting]);
    assert.equal(quotes.resolve(ref, afterStaleSave), plain.content);
  }
});

test("an earlier streaming checkpoint cannot restore a deleted reply with different content", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-quote-checkpoint-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = path.join(root, "YAAM-data/chats");
  const storage = createChatStorage({ useWorker: false });
  const id = "chat-stream-delete", queueEntryId = "turn-123";
  const user = { role: "user", content: "Domanda", queueEntryId };
  const partial = { role: "assistant", content: "Prima parte", status: "running", queueEntryId };
  const complete = { ...partial, content: "Prima parte e conclusione.", status: "complete" };
  const filename = path.join(folder, id, id + ".json");
  const save = async (messages, extra = {}) => {
    assert.ok((await storage.save(folder, { id, ...selection, messages, ...extra })).ok);
  };
  await save([user, partial]);
  await save([user, complete]);
  await save([user], { contextInvalidated: true });
  await save([user, partial]);
  const saved = JSON.parse(await fs.readFile(filename, "utf8"));
  assert.deepEqual(saved.messages, [user]);
  assert.ok(!context.buildPrompt(saved.messages, { text: "Continua" }).includes(partial.content));
});

test("frequent words remain quotable at their selected offset in long messages and excerpts", () => {
  const message = source("parola ".repeat(15000));
  const whole = quotes.create(message, "chat-one", message.content);
  for (const occurrence of [0, 10001, 14999]) {
    const ref = quotes.create(message, "chat-one", "parola", { occurrence });
    const start = occurrence * 7;
    assert.deepEqual(ref?.parts, [{ start, end: start + 6 }]);
    assert.deepEqual(quotes.select(whole, message.content, "parola", { occurrence }), ref);
  }
});
