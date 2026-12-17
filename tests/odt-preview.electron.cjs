/* Check the same Writer document in all three YAAM preview surfaces. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');
const {officeLayout} = require('./office-preview-layout.cjs');
const { launch } = require('./code-editor-app.cjs');
const { chatFile } = require('../src/shared/project-layout');

const id = 'chat-odt-draft';
const sample = path.resolve(__dirname, '../Tests Files YAAM/ODT.odt');
const harness = launch({ theme: 'dark', connectors: {openai: 'connected'}, beforeMain({project}) {
  const file = chatFile(path.join(project, 'YAAM-data', 'chats'), id);
  fs.mkdirSync(path.dirname(file), {recursive:true});
  fs.writeFileSync(file, JSON.stringify({id, title:'Draft thumbnails', provider:'openai', model:'fixture', messages:[]}));
  const savedId = 'chat-odt-preview';
  const saved = chatFile(path.join(project, 'YAAM-data', 'chats'), savedId);
  const odt = path.join(path.dirname(saved), 'output', 'Document.odt');
  fs.mkdirSync(path.dirname(odt), {recursive:true});
  fs.copyFileSync(sample, odt);
  fs.writeFileSync(saved, JSON.stringify({id:savedId, title:'ODT', provider:'openai', model:'fixture', messages:[
    {role:'assistant', content:':codex-file-citation{path="' + odt + '" purpose="output"}'}]}));
  require('../src/shared/connectors').listProviderModels = async () => ({ok:true,
    defaultModel:'fixture', models:[{id:'fixture', label:'Fixture', efforts:[]}], efforts:[]});
} });
const {page, until} = harness;

async function run() {
  await harness.start();
  await page("document.getElementById('nav-chat').click();0");
  await until(() => page(`!!document.querySelector('[data-chat-id="${id}"] .chat-history-open')`), 'test chat');
  await page(`YAAMChat.openChat('${id}');0`);
  await until(() => page(`YAAMChat.active()?.chat?.id==='${id}' && !document.getElementById('chat-model').disabled`), 'composer');
  harness.native.openResponses.push([sample]);
  await page("document.getElementById('chat-attach').click();0");
  const figure = "document.querySelector('#chat-attachments [data-preview-thumbnail=office]')";
  await until(() => page(`!!${figure}?.querySelector('iframe')`), 'ODT thumbnail');
  for (const expanded of [false, true]) {
    if (expanded) await page(`${figure}.querySelector('.chat-file-preview-open').click();0`);
    const boxes = await until(() => officeLayout(harness.win, 'Test ODT', expanded ? 300 : 0), 'ODT layout');
    const title = boxes.find(b => b.text === 'Test ODT');
    const body = boxes.find(b => b.text === 'Paragrafo');
    assert.equal(title.styles.color, 'rgb(201, 33, 30)');
    assert.equal(title.styles['text-align'], 'center');
    assert.match(title.styles['font-family'], /Liberation Sans/);
    assert.match(body.styles['font-family'], /Liberation Serif/);
    assert.ok(parseFloat(title.styles['font-size']) > 2 * parseFloat(body.styles['font-size']));
    const highlight = boxes.find(b => b.styles['background-color'] === 'rgb(255, 255, 0)');
    assert.ok(highlight && Math.abs(highlight.bounds[2] - title.bounds[2]) < 2, 'highlight covers the title text');
    const paper = boxes.find(b => b.tag === 'ARTICLE');
    assert.equal(paper.styles['background-color'], 'rgb(255, 255, 255)');
    assert.ok(Math.abs((title.bounds[0]-paper.bounds[0]) * 2 + title.bounds[2] - paper.bounds[2]) < 3, 'title centered on paper');
    assert.ok(boxes.some(b => b.tag === 'IMG' && b.bounds[1] > body.bounds[1] + body.bounds[3]));
  }
  await page('YAAMDocumentPreview.close();0');
  await page("YAAMChat.openChat('chat-odt-preview');0");
  await until(() => page("!!document.querySelector('.chat-msg--assistant iframe.markdown-artifact-frame')"), 'saved ODT frame');
  const inline = await until(() => officeLayout(harness.win, 'Test ODT', 300), 'saved ODT layout');
  assert.equal(inline.find(b => b.tag === 'ARTICLE').styles['background-color'], 'rgb(255, 255, 255)');
  assert.equal(inline.find(b => b.text === 'Test ODT').styles.color, 'rgb(201, 33, 30)');
  assert.match(inline.find(b => b.text === 'Paragrafo').styles['font-family'], /Liberation Serif/);
  console.log('PASS ODT in saved chat');
}
run().then(() => { app.once('quit', () => harness.cleanup()); app.quit(); })
  .catch(error => { console.error(error); app.exit(1); });
