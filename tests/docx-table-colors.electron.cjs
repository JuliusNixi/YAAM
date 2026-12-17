const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');
const JSZip = require(require.resolve('jszip', {paths: [require.resolve('mammoth')]}));
const { launch } = require('./code-editor-app.cjs');
const { officeLayout } = require('./office-preview-layout.cjs');
const { chatFile } = require('../src/shared/project-layout');

const draft = 'chat-word-draft', saved = 'chat-word-saved';
const labels = ['Codice', 'Città', 'Settore', 'Indice', 'Variazione'];
let report, savedReport;
const harness = launch({theme: 'dark', connectors: {openai: 'connected'}, beforeMain({project, scratch}) {
  report = path.join(scratch, 'Relazione.docx');
  for (const id of [draft, saved]) {
    const file = chatFile(path.join(project, 'YAAM-data', 'chats'), id);
    fs.mkdirSync(path.join(path.dirname(file), 'output'), {recursive: true});
    const messages = [];
    if (id === saved) {
      savedReport = path.join(path.dirname(file), 'output', 'Relazione.docx');
      messages.push({role: 'assistant', content: ':codex-file-citation{path="' + savedReport + '" purpose="output"}'});
    }
    fs.writeFileSync(file, JSON.stringify({id, title: id, provider: 'openai', model: 'fixture', messages}));
  }
  require('../src/shared/connectors').listProviderModels = async () => ({ok: true,
    defaultModel: 'fixture', models: [{id: 'fixture', label: 'Fixture', efforts: []}], efforts: []});
}});

async function writeReport() {
  const zip = await JSZip.loadAsync(fs.readFileSync(path.resolve(__dirname, '../Tests Files YAAM/DOCX.docx')));
  const part = 'word/document.xml';
  const xml = await zip.file(part).async('string');
  const header = labels.map(label => '<w:tc><w:tcPr><w:shd w:val="clear" w:fill="203864"/></w:tcPr>'
    + '<w:p><w:r><w:rPr><w:b/><w:color w:val="FFFFFF"/></w:rPr><w:t>' + label + '</w:t></w:r></w:p></w:tc>');
  const data = ['IND-01', 'Padova', 'Logistica', '57.9%', '+0.1%']
    .map(label => '<w:tc><w:p><w:r><w:t>' + label + '</w:t></w:r></w:p></w:tc>');
  const table = '<w:tbl><w:tr>' + header.join('') + '</w:tr><w:tr>' + data.join('') + '</w:tr></w:tbl>';
  zip.file(part, xml.replace(/<w:body>[\s\S]*?<\/w:body>/, '<w:body>' + table + '</w:body>'));
  fs.writeFileSync(report, await zip.generateAsync({type: 'nodebuffer'}));
  fs.copyFileSync(report, savedReport);
}

async function verify(surface, minWidth = 0) {
  const boxes = await harness.until(() => officeLayout(harness.win, 'Codice', minWidth), surface);
  const headers = boxes.filter(box => box.tag === 'TD').slice(0, labels.length);
  assert.equal(headers.length, labels.length);
  for (const [i, label] of labels.entries()) {
    assert.equal(headers[i].styles['background-color'], 'rgb(32, 56, 100)', surface);
    const text = boxes.find(box => box.text === label);
    assert.equal(text?.styles.color, 'rgb(255, 255, 255)', label);
    assert.ok(text.bounds[2] > 0 && text.bounds[3] > 0);
  }
  for (const p of boxes.filter(box => box.tag === 'P')) {
    assert.equal(p.styles['background-color'], 'rgba(0, 0, 0, 0)', 'paragraph must expose its cell fill');
  }
  assert.notEqual(boxes.find(box => box.text === 'Padova')?.styles.color, 'rgb(255, 255, 255)');
}

async function run() {
  await writeReport();
  await harness.start();
  const {page, until} = harness;
  await page("document.getElementById('nav-chat').click();0");
  await until(() => page(`!!document.querySelector('[data-chat-id="${draft}"] .chat-history-open')`), 'chat list');
  await page(`YAAMChat.openChat('${draft}');0`);
  await until(() => page(`YAAMChat.active()?.chat?.id==='${draft}' && !document.getElementById('chat-model').disabled`), 'composer');
  harness.native.openResponses.push([report]);
  await page("document.getElementById('chat-attach').click();0");
  await verify('thumbnail');
  await page("document.querySelector('#chat-attachments .chat-file-preview-open').click();0");
  await verify('dialog', 300);
  await page('YAAMDocumentPreview.close();0');
  await page(`YAAMChat.openChat('${saved}');0`);
  await until(() => page("!!document.querySelector('.chat-msg--assistant iframe.markdown-artifact-frame')"), 'saved chat');
  await verify('inline', 300);
  console.log('PASS DOCX table header in thumbnail, dialog and saved chat');
}

run().then(() => { app.once('quit', () => harness.cleanup()); app.quit(); })
  .catch(error => { console.error(error); app.exit(1); });
