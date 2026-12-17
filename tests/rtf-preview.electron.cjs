/* Check the same TextEdit document in all three YAAM preview surfaces. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');
const {officeLayout} = require('./office-preview-layout.cjs');
const { launch } = require('./code-editor-app.cjs');
const { chatFile } = require('../src/shared/project-layout');

const id = 'chat-rtf-draft';
const theme = process.argv.includes('--light') ? 'light' : 'dark';
const sample = path.resolve(__dirname, '../Tests Files YAAM/RTF.rtf');
const harness = launch({ theme, connectors: {openai: 'connected'}, beforeMain({project}) {
  const file = chatFile(path.join(project, 'YAAM-data', 'chats'), id);
  fs.mkdirSync(path.dirname(file), {recursive:true});
  fs.writeFileSync(file, JSON.stringify({id, title:'Draft thumbnails', provider:'openai', model:'fixture', messages:[]}));
  const savedId = 'chat-rtf-preview';
  const saved = chatFile(path.join(project, 'YAAM-data', 'chats'), savedId);
  const rtf = path.join(path.dirname(saved), 'output', 'Document.rtf');
  fs.mkdirSync(path.dirname(rtf), {recursive:true});
  fs.copyFileSync(sample, rtf);
  fs.writeFileSync(saved, JSON.stringify({id:savedId, title:'RTF', provider:'openai', model:'fixture', messages:[
    {role:'assistant', content:':codex-file-citation{path="' + rtf + '" purpose="output"}'}]}));
  require('../src/shared/connectors').listProviderModels = async () => ({ok:true,
    defaultModel:'fixture', models:[{id:'fixture', label:'Fixture', efforts:[]}], efforts:[]});
} });
const {page, until} = harness;

function verifyFormat(boxes, title, surface, hasAndale) {
  assert.equal(title.styles.color, 'rgb(252, 41, 19)');
  assert.equal(title.styles['text-align'], 'center');
  assert.ok(title.styles['font-family'].includes('AndaleMono'));
  assert.ok(title.fonts.some(font => font.glyphCount > 0));
  if (hasAndale) assert.ok(title.fonts.some(font => font.postScriptName === 'AndaleMono'), JSON.stringify(title.fonts));
  assert.ok(Math.abs(parseFloat(title.styles['font-size']) - 14 * 96 / 72) < .02);
  assert.ok(boxes.some(b => b.tag === 'U' && b.styles['text-decoration-line'] === 'underline'));
  assert.ok(boxes.some(b => b.tag === 'S' && b.styles['text-decoration-line'] === 'line-through'));
  const paper = boxes.find(b => b.tag === 'ARTICLE');
  assert.ok(Math.abs((title.bounds[0]-paper.bounds[0]) * 2 + title.bounds[2] - paper.bounds[2]) < 3);
  assert.equal(boxes.find(b => b.tag === 'HTML').styles['background-color'],
    theme === 'dark' ? 'rgb(30, 30, 30)' : 'rgb(255, 255, 255)');
  console.log('PASS TextEdit formatting in', surface, theme, title.fonts.map(font => font.postScriptName));
}

async function run() {
  await harness.start();
  const hasAndale = await page(`new FontFace("RTF reference", 'local("AndaleMono")').load().then(() => true, () => false)`);
  await page("document.getElementById('nav-chat').click();0");
  await until(() => page(`!!document.querySelector('[data-chat-id="${id}"] .chat-history-open')`), 'test chat');
  await page(`YAAMChat.openChat('${id}');0`);
  await until(() => page(`YAAMChat.active()?.chat?.id==='${id}' && !document.getElementById('chat-model').disabled`), 'composer');
  harness.native.openResponses.push([sample]);
  await page("document.getElementById('chat-attach').click();0");
  const figure = "document.querySelector('#chat-attachments [data-preview-thumbnail=office]')";
  await until(() => page(`!!${figure}?.querySelector('iframe')`), 'RTF thumbnail');
  for (const expanded of [false, true]) {
    if (expanded) await page(`${figure}.querySelector('.chat-file-preview-open').click();0`);
    const boxes = await until(() => officeLayout(harness.win, 'Test RTF', expanded ? 300 : 0, true), 'RTF layout');
    const title = boxes.find(b => b.text === 'Test RTF');
    verifyFormat(boxes, title, expanded ? 'viewer' : 'thumbnail', hasAndale);
  }
  await page('YAAMDocumentPreview.close();0');
  await page("YAAMChat.openChat('chat-rtf-preview');0");
  await until(() => page("!!document.querySelector('.chat-msg--assistant iframe.markdown-artifact-frame')"), 'saved RTF frame');
  const inline = await until(() => officeLayout(harness.win, 'Test RTF', 300, true), 'saved RTF layout');
  verifyFormat(inline, inline.find(b => b.text === 'Test RTF'), 'saved chat', hasAndale);
}
run().then(() => { app.once('quit', () => harness.cleanup()); app.quit(); })
  .catch(error => { console.error(error); app.exit(1); });
