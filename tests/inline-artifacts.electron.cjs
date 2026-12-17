/* Real Python engine + Electron IPC, with entirely synthetic local artifacts. */
const {app, BrowserWindow, ipcMain} = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {pathToFileURL} = require('node:url');
const assert = require('node:assert/strict');
const engine = require('../src/main/engine');
const root = path.resolve(__dirname, '..');
const testPython = path.join(root, 'engine', '.venv-tests', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
// Use the installed test dependencies for both the fixture writer and the real
// rendering workers. Both paths exercise the regular engine modules and IPC.
if (fs.existsSync(testPython)) {
  const {mock} = require('node:test');
  mock.method(engine, 'resolvePython', () => testPython);
  mock.method(engine, 'resolvePythonAsync', async () => testPython);
}
const {renderContent, stopContentRenderer} = require('../src/main/content-renderer');
const {createOutputPreviews, guardOutputPreviewNavigation} = require('../src/main/output-preview');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-inline-'));
app.setPath('userData', path.join(scratch,'user'));
app.setPath('sessionData', path.join(scratch,'session'));
app.on('window-all-closed', () => {});
const renderer = path.join(root,'src/renderer');
let win;
const page = source => win.webContents.executeJavaScript(source, true);
async function until(check) {
  const end = Date.now()+25000;
  while (!await check()) { if(Date.now()>end)throw Error('Preview timeout'); await new Promise(r=>setTimeout(r,40)); }
}
app.whenReady().then(async()=>{
  const fixture = spawnSync(engine.resolvePython(), ['-c', `
import sys
import wave
from pathlib import Path
import pymupdf
from docx import Document
from openpyxl import Workbook
from PIL import Image
from pptx import Presentation
from engine.print_dialog import render_page
p=Path(sys.argv[1])
(p/'note.md').write_text('# Titolo condiviso\\n\\n**Testo** $x^2$\\n\\n| A | B |\\n| --- | --- |\\n| uno | due |')
(p/'chart.html').write_text('<h1>Chart</h1><button onclick="this.textContent=42">Run</button>')
(p/'data.csv').write_text('Name,Value\\nCaffe,42')
(p/'archive.unknown').write_bytes(b'unknown')
(p/'shape.svg').write_text('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="80" height="40" fill="green"/></svg>')
Image.new('RGB',(80,40),'green').save(p/'image.png')
Image.new('RGB',(80,40),'blue').save(p/'generated image.png')
with wave.open(str(p/'audio.wav'),'wb') as audio:
 audio.setnchannels(1);audio.setsampwidth(2);audio.setframerate(8000);audio.writeframes(b'\\0' * 1600)
deck=Presentation();slide=deck.slides.add_slide(deck.slide_layouts[0]);slide.shapes.title.text='Presentazione';deck.save(p/'slides.pptx')
d=Document();d.add_heading('Documento',1);d.add_paragraph('Testo Word');d.save(p/'word.docx')
w=Workbook();w.active.append(['Nome','Valore']);w.active.append(['Test',42]);w.save(p/'table.xlsx')
with pymupdf.open() as d:
 for text in ['Pagina uno','Pagina due']:
  sheet=d.new_page();sheet.insert_text((50,50),text)
 d.save(p/'paper.pdf')
(p/'print.html').write_text(render_page('# Finestra Print\\n\\n' + '\\n\\n'.join('[' + name + '](' + name + ')' for name in ['note.md','chart.html','data.csv','image.png','word.docx','table.xlsx','paper.pdf','shape.svg','audio.wav','slides.pptx','archive.unknown'])))
`,scratch], {cwd:root,encoding:'utf8'});
  assert.equal(fixture.status,0,fixture.stderr);
  const load = createOutputPreviews({getProjectRoot:()=>scratch});
  ipcMain.on('engine:parse-transcript-sync',async(event,payload)=>{event.returnValue=await renderContent(JSON.parse(payload.slice(13)));});
  ipcMain.handle('output:preview',(_event,source,options)=>load(source,options));
  ipcMain.handle('output:copy-code',()=>({ok:true}));
  const files=['note.md','chart.html','data.csv','image.png','word.docx','table.xlsx','paper.pdf','shape.svg','audio.wav','slides.pptx','archive.unknown'];
  const generatedPath=path.join(scratch,'generated image.png');
  const generatedBytes=fs.readFileSync(generatedPath).toString('base64');
  const source=[...files, 'image.png', 'missing.md'].map(name=>`:codex-file-citation{path="${name}" purpose="output"}`).join('\n\n')
    + `\n\n![Generated](data:image/png;base64,${generatedBytes} "${generatedPath}")`;
  const doc=`<!doctype html><html data-theme="light"><head><base href="${pathToFileURL(renderer+path.sep)}"><link rel="stylesheet" href="styles.css"><link rel="stylesheet" href="../../node_modules/katex/dist/katex.min.css"><style>body{padding:20px;font:14px system-ui}#chat-thread{max-width:780px;margin:auto}.markdown-artifact-stage{min-height:60px}</style></head><body><div id="chat-thread"></div><script>window.errors=[];addEventListener('error',e=>errors.push(e.message));window.t=k=>k;</script><script src="js/markdown.js"></script><script src="js/llm-output.js"></script><script src="../shared/preview-style.js"></script><script src="js/output-preview.js"></script><script>document.getElementById('chat-thread').innerHTML=YAAMLlmOutput.formatHtml(${JSON.stringify(source)});</script></body></html>`;
  fs.writeFileSync(path.join(scratch,'app.html'),doc);
  win=new BrowserWindow({width:960,height:800,show:false,webPreferences:{preload:path.join(root,'src/main/preload.js'),contextIsolation:true,sandbox:true}});
  guardOutputPreviewNavigation(win.webContents);
  await win.loadFile(path.join(scratch,'app.html'));
  async function assertVisiblePath(name) {
    const actual=await page(`(()=>{const figure=document.querySelector('[data-preview-path="${name}"]');const paths=figure.querySelectorAll('.markdown-preview-path');const footer=paths[0];const bounds=footer?.getBoundingClientRect();return {count:paths.length,text:footer?.textContent,display:footer&&getComputedStyle(footer).display,width:bounds?.width,height:bounds?.height};})()`);
    assert.equal(actual.count,1,name);
    assert.equal(actual.text,name,name);
    assert.notEqual(actual.display,'none',name);
    assert.ok(actual.width>0 && actual.height>0,name);
  }
  for(const name of files){
    await page(`document.querySelector('[data-preview-path="${name}"]').scrollIntoView()`);
    await until(()=>page(`document.querySelector('[data-preview-path="${name}"]').getAttribute('aria-busy')==='false'`));
    assert.equal(await page(`document.querySelector('[data-preview-path="${name}"] .is-error') !== null`),false,name);
    await assertVisiblePath(name);
  }
  await page(`document.querySelector('[data-preview-path="missing.md"]').scrollIntoView()`);
  await until(()=>page(`document.querySelector('[data-preview-path="missing.md"] .is-error') !== null`));
  await assertVisiblePath('missing.md');
  assert.equal(await page(`document.querySelector('.markdown-image-preview .markdown-preview-path').textContent`),generatedPath);
  assert.equal(await page(`document.querySelector('.markdown-image-preview img').naturalWidth`),80);
  assert.equal(await page(`document.querySelectorAll('.markdown-output-file').length`),1);
  await page(`document.querySelectorAll('[data-preview-path="image.png"]')[1].scrollIntoView()`);
  await until(()=>page(`document.querySelectorAll('[data-preview-path="image.png"]')[1].hidden`));
  assert.equal(await page(`document.querySelectorAll('[data-preview-path="note.md"] h1').length`),1);
  assert.equal(await page(`document.querySelector('[data-preview-path="note.md"] .katex') !== null`),true);
  assert.equal(await page(`document.querySelector('[data-preview-path="image.png"] img').naturalWidth`),80);
  await page(`document.querySelector('[data-preview-path="paper.pdf"]').scrollIntoView()`);
  let pdf=win.webContents.mainFrame.frames.find(f=>f.name===undefined); // selected below by the validated frame title
  const frameName=await page(`document.querySelector('[data-preview-path="paper.pdf"] iframe').name`);
  pdf=win.webContents.mainFrame.frames.find(f=>f.name===frameName);
  assert.match(await pdf.executeJavaScript(`document.getElementById('pdf-text').textContent`),/Pagina uno/);
  await pdf.executeJavaScript(`document.getElementById('next').click()`);
  await until(async()=>/Pagina due/.test(await pdf.executeJavaScript(`document.getElementById('pdf-text').textContent`)));
  // Detach and reattach as retained chat panes do. Previews must hydrate again.
  await page(`window.parked=document.getElementById('chat-thread');parked.remove()`);
  await new Promise(r=>setTimeout(r,80));
  await page(`document.body.append(parked);document.querySelector('[data-preview-path="paper.pdf"]').scrollIntoView()`);
  await until(()=>page(`document.querySelector('[data-preview-path="paper.pdf"] iframe')!==null`));
  assert.deepEqual(await page('errors'),[]);
  // Use the exact page produced by Python Print, with only its native transport
  // replaced by IPC for this headless test. No Markdown renderer is in the page.
  let printed=fs.readFileSync(path.join(scratch,'print.html'),'utf8');
  printed=printed.replace('const engineReady =', `window.pywebview={api:{preview:(source,options)=>window.YAAM.loadOutputPreview(source,options),ready(){},acknowledge(){}}};const nativeBridge=window.YAAM;pywebview.api.preview=(source,options)=>nativeBridge.loadOutputPreview(source,options);setTimeout(()=>dispatchEvent(new Event('pywebviewready')),150);const engineReady =`);
  fs.writeFileSync(path.join(scratch,'print-test.html'),printed);
  await win.loadFile(path.join(scratch,'print-test.html'));
  await until(()=>page(`document.querySelector('[data-preview-path="note.md"] h1')!==null`));
  assert.equal(await page(`document.querySelector('[data-preview-path="note.md"] h1').textContent`),'Titolo condiviso');
  for(const name of files){
    await page(`document.querySelector('[data-preview-path="${name}"]').scrollIntoView()`);
    await until(()=>page(`document.querySelector('[data-preview-path="${name}"]').getAttribute('aria-busy')==='false'`));
    assert.equal(await page(`document.querySelector('[data-preview-path="${name}"] .is-error') !== null`),false,name);
    await assertVisiblePath(name);
  }
  assert.equal(await page(`typeof YAAMMarkdown`),'undefined');
  console.log('PASS: 10 supported artifacts inline with visible paths, generated image provenance, unknown fallback and missing-file paths, PDF pagination, chat reattachment, and matching Python Print previews.');
}).then(()=>{stopContentRenderer();win?.destroy();fs.rmSync(scratch,{recursive:true,force:true});app.exit(0);})
.catch(error=>{console.error(error);stopContentRenderer();win?.destroy();fs.rmSync(scratch,{recursive:true,force:true});app.exit(1);});
