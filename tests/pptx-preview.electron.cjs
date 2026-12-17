/* Measure objects against their slide, as PowerPoint does, at different viewer sizes. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {app} = require('electron');
const {officeLayout} = require('./office-preview-layout.cjs');
const {launch} = require('./code-editor-app.cjs');
const {chatFile} = require('../src/shared/project-layout');
const JSZip = require(require.resolve('jszip', {paths:[require.resolve('mammoth')]}));
const sample = path.resolve(__dirname, '../Tests Files YAAM/PPTX.pptx');
const draft = 'chat-pptx-draft', saved = 'chat-pptx-saved';
let noCover, savedDeck;
const harness = launch({theme:'dark', connectors:{openai:'connected'}, beforeMain({project,scratch}) {
  noCover = path.join(scratch, 'Without cover.pptx');
  for (const id of [draft, saved]) {
    const file = chatFile(path.join(project,'YAAM-data','chats'), id);
    const deck = path.join(path.dirname(file),'output','Slides.pptx');
    fs.mkdirSync(path.dirname(deck), {recursive:true});
    const messages = [];
    if (id === saved) {
      savedDeck = deck;
      messages.push({role:'assistant', content:':codex-file-citation{path="' + deck + '" purpose="output"}'});
    }
    fs.writeFileSync(file, JSON.stringify({id, title:id, provider:'openai', model:'fixture', messages}));
  }
  require('../src/shared/connectors').listProviderModels = async () => ({ok:true,
    defaultModel:'fixture', models:[{id:'fixture',label:'Fixture',efforts:[]}], efforts:[]});
}});
const {page,until} = harness;

// Add a native DrawingML table to the test copy so Chromium sees the same
// cell fills as a PowerPoint reader, including a color from the slide theme.
function tableFrame(styleId = '') {
  const rows = [
    ['Città', 'Settore', 'Punteggio', 'Budget'],
    ['Roma', 'Robotica', '79 pt', '44.4 k€'],
    ['Milano', 'Logistica', '60 pt', '36.8 k€'],
  ];
  const fills = ['<a:srgbClr val="1E3A5F"/>', '<a:schemeClr val="bg1"/>', '<a:srgbClr val="E2E8F0"/>'];
  const rowXml = rows.map((row, i) => {
    const ink = i === 0 ? 'FFFFFF' : '0F172A';
    const inherit = styleId && i === 0;
    const textFill = inherit ? '' : `<a:solidFill><a:srgbClr val="${ink}"/></a:solidFill>`;
    const cellFill = inherit ? '' : `<a:solidFill>${fills[i]}</a:solidFill>`;
    const cells = row.map(label => `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r>
      <a:rPr sz="1200">${textFill}</a:rPr><a:t>${label}</a:t>
      </a:r></a:p></a:txBody><a:tcPr>${cellFill}</a:tcPr></a:tc>`);
    return `<a:tr h="280000">${cells.join('')}</a:tr>`;
  });
  return `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="6" name="Table"/>
    <p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>
    <p:xfrm><a:off x="360000" y="160000"/><a:ext cx="8000000" cy="840000"/></p:xfrm>
    <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">
    <a:tbl><a:tblPr firstRow="1">${styleId && `<a:tableStyleId>${styleId}</a:tableStyleId>`}</a:tblPr>
    <a:tblGrid>${'<a:gridCol w="2000000"/>'.repeat(4)}</a:tblGrid>
    ${rowXml.join('')}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
}

function verify(boxes, thumbnail, headerBackground) {
  const sheets = boxes.filter(b => b.tag === 'SECTION');
  assert.equal(sheets.length, thumbnail ? 1 : 2);
  const [x,y,w,h] = sheets[0].bounds;
  const near = (a,b,tolerance) => assert.ok(Math.abs(a-b) < tolerance, `${a} vs ${b}`);
  const fills = boxes.filter(b => b.tag === 'TD').map(b => b.styles['background-color']);
  assert.deepEqual(fills, [headerBackground, 'rgb(255, 255, 255)', 'rgb(226, 232, 240)']
    .flatMap(fill => Array(4).fill(fill)));
  for (const label of ['Città', 'Settore', 'Punteggio', 'Budget']) {
    assert.equal(boxes.find(b => b.text === label)?.styles.color, 'rgb(255, 255, 255)', label);
  }
  near(w/h,16/9,.025);
  const [px,py,pw,ph] = boxes.find(b => b.tag === 'IMG').bounds;
  near((px-x)/w, .3569,.005);
  near((py-y)/h, .6114,.005);
  near(pw/w, .2329,.005);
  near(ph/h, .3105,.005);
  const title = boxes.find(b => b.text?.trim() === 'Test');
  const end = boxes.find(b => b.text === 'Galattico!');
  assert.equal(end.styles.color,'rgb(255, 0, 0)');
  assert.ok(boxes.some(b => b.tag === 'SPAN' && b.styles['background-color'] === 'rgb(255, 255, 0)'));
  near((title.bounds[0]+end.bounds[0]+end.bounds[2]-2*x)/(2*w),.5,.015);
  near(parseFloat(end.styles['font-size'])/parseFloat(title.styles['font-size']),40/60,.015);
  const subtitle = boxes.find(b => b.text?.includes('Altro testo'));
  assert.ok(subtitle.bounds[1] > title.bounds[1] && subtitle.bounds[1] < py);
  if (!thumbnail) assert.ok(boxes.some(b => b.text?.includes('Altra slide') && b.bounds[1] > y+h));
}
async function run() {
  const zip = await JSZip.loadAsync(fs.readFileSync(sample));
  const first = 'ppt/slides/slide1.xml';
  const slide = await zip.file(first).async('string');
  const withTable = styleId => slide.replace('</p:spTree>', tableFrame(styleId) + '</p:spTree>');
  const styleId = '{9BEFD3D3-674D-49C8-AA73-343181D76243}';
  zip.file('ppt/tableStyles.xml', `<a:tblStyleLst xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" def="${styleId}">
    <a:tblStyle styleId="${styleId}" styleName="Sample"><a:firstRow>
      <a:tcTxStyle><a:schemeClr val="lt1"/></a:tcTxStyle>
      <a:tcStyle><a:fill><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></a:fill></a:tcStyle>
    </a:firstRow></a:tblStyle></a:tblStyleLst>`);
  zip.file(first, withTable(styleId));
  fs.writeFileSync(savedDeck, await zip.generateAsync({type:'nodebuffer'}));
  zip.file(first, withTable());
  zip.remove('docProps/thumbnail.jpeg');
  fs.writeFileSync(noCover, await zip.generateAsync({type:'nodebuffer'}));
  await harness.start();
  await page("document.getElementById('nav-chat').click();0");
  await until(() => page(`!!document.querySelector('[data-chat-id="${draft}"] .chat-history-open')`),'draft chat');
  await page(`YAAMChat.openChat('${draft}');0`);
  await until(() => page(`YAAMChat.active()?.chat?.id==='${draft}' && !document.getElementById('chat-model').disabled`),'composer');
  harness.native.openResponses.push([noCover]);
  await page("document.getElementById('chat-attach').click();0");
  const layout = (size) => officeLayout(harness.win,'Galattico!',size);
  verify(await until(() => layout(0),'generated first slide thumbnail'), true, 'rgb(30, 58, 95)');
  await page("document.querySelector('#chat-attachments .chat-file-preview-open').click();0");
  verify(await until(() => layout(300),'expanded slide layout'), false, 'rgb(30, 58, 95)');
  await page('YAAMDocumentPreview.close();0');
  await page(`YAAMChat.openChat('${saved}');0`);
  await until(() => page("!!document.querySelector('.chat-msg--assistant iframe.markdown-artifact-frame')"),'saved frame');
  verify(await until(() => layout(300),'saved slide layout'), false, 'rgb(21, 96, 130)');
  console.log('PASS PPTX slide layout and table colors in thumbnail, dialog and saved chat');
}
run().then(() => {app.once('quit', () => harness.cleanup()); app.quit();})
  .catch(error => {console.error(error); app.exit(1);});
