/* Isolated real KB browser/editor and shared Markdown renderer. Only the KB
 * workflow block is loaded, with memory-only files and offline IPC mocks.
 * Run: node_modules/.bin/electron tests/kb-markdown-preview.electron.cjs
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { renderContent, stopContentRenderer } = require('../src/main/content-renderer');
const defaults = require('./flat-translations.cjs');
const renderer = path.resolve(__dirname, '../src/renderer');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-kb-markdown-'));
app.setPath('userData', path.join(scratch, 'data')); app.setPath('sessionData', path.join(scratch, 'sessions'));
app.commandLine.appendSwitch('disable-background-networking');
const base = fs.readFileSync(path.join(__dirname, 'chat-ui.electron.cjs'), 'utf8');
const workflow = fs.readFileSync(path.join(renderer, 'js/workflow.js'), 'utf8');
function slice(source, first, last) {
  const from = source.indexOf(first), to = source.indexOf(last, from);
  assert.ok(from >= 0 && to > from, 'fixture source boundary: ' + first);
  return source.slice(from, to);
}
const mockSource = slice(base, 'function mocks() {', '\nfunction page(script)');
const kbTypes = slice(workflow, 'const KB_DOC_TYPES = [', '\nconst DEFAULT_KB_DOC_TYPE') + '\nconst DEFAULT_KB_DOC_TYPE = KB_DOC_TYPES[0];\n';
const declarations = slice(workflow, 'const kbEditor = document.getElementById("kb-editor");', 'const addMergeBtn =');
const state = slice(workflow, '  let kbEditorPath = "";', '  let runPollTimer =');
const handlers = slice(workflow, '  document.getElementById("kb-editor-close")?.addEventListener', '  document.getElementById("agent-settings-close")');
const feedback = slice(workflow, '  const saveFeedbackTimers = new WeakMap();', '  shellSettingsSave.addEventListener');
const place = slice(workflow, '  function placeMenu(el, event) {', '  function hasStartPoint()');
const kbSource = slice(workflow, '  let kbToken = 0;', '  document.getElementById("usage-refresh")');
const shortcut = '  document.addEventListener("keydown", (event) => {\n' + slice(workflow, '    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s")', '\n  applyView();');
assert.match(kbSource, /function openKbEditor\(/);
const markdown = '# Delfino felice\n\n**Testo importante** e *corsivo*.\n\n[Documentazione](https://example.invalid/guide)\n\n| Animale | Numero |\n| --- | ---: |\n| Delfino | 3 |\n\n- Primo elemento\n- Secondo elemento\n\n```java\npublic class Dolphin {\n  public static void main(String[] args) { System.out.println("Ciao"); }\n}\n```\n\n$$E=mc^2$$\n\n<script>window.kbUnsafeExecuted = true</script>\n';
const resources = [
  { kind: 'file', name: 'Delfino.md', path: 'Delfino.md' },
  { kind: 'file', name: 'Secondo.MD', path: 'Secondo.MD' },
  { kind: 'file', name: 'Dati.txt', path: 'Dati.txt' },
  { kind: 'folder', name: 'Cartella', path: 'Cartella', children: [{ kind: 'file', name: 'Interno.md', path: 'Cartella/Interno.md' }] },
  { kind: 'folder', name: 'MCP', children: [{ kind: 'mcp', name: 'show_file', server: 'YAAM_file_preview_chat_sys' }] },
  { kind: 'folder', name: 'SKILLS', path: 'SKILLS', children: [{ kind: 'file', name: 'skill.md', path: 'SKILLS/skill.md' }] },
];
let win, total = 0; const failures = [];
const page = script => win.webContents.executeJavaScript(script, true);
async function test(name, run) {
  total++;
  try { await run(); process.stdout.write(`PASS ${name}\n`); }
  catch (error) { failures.push({ name, error: error.message }); process.stdout.write(`FAIL ${name}: ${error.stack}\n`); }
}
function setup(resources, markdown, italian, english) {
  fixture.language = 'it';
  fixture.originalMarkdown = markdown;
  YAAM.getI18nSync = () => ({ language: fixture.language, translations: fixture.language === 'it' ? italian : english, languages: [] });
  fixture.files = { 'Delfino.md': markdown, 'Secondo.MD': '# Secondo documento\n\nVersione originale.', 'Dati.txt': 'File di testo non Markdown.', 'Cartella/Interno.md': '# Documento interno', 'SKILLS/skill.md': '# Skill' };
  fixture.resources = resources; fixture.reads = []; fixture.writes = []; fixture.pendingReads = []; fixture.pendingWrites = []; fixture.reported = []; fixture.renames = []; fixture.pendingRenames = [];
  YAAM.listKnowledgeBase = async () => ({ ok: true, resources: JSON.parse(JSON.stringify(fixture.resources)) });
  YAAM.readKbFile = async rel => {
    fixture.reads.push(rel);
    const result = Object.hasOwn(fixture.files, rel) ? { ok: true, path: rel, content: fixture.files[rel] } : { ok: false, errorKey: 'Could not open the file.' };
    if (fixture.holdReads) return new Promise(resolve => fixture.pendingReads.push({ path: rel, resolve: () => resolve(result) }));
    return result;
  };
  YAAM.writeKbFile = async (rel, content) => {
    fixture.writes.push({ path: rel, content });
    const result = fixture.failWrite ? { ok: false, errorKey: 'Could not write the file.' } : { ok: true };
    if (fixture.holdWrites) await new Promise(resolve => fixture.pendingWrites.push(resolve));
    if (result.ok) fixture.files[rel] = content;
    return result;
  };
  YAAM.renameKbFile = async (from, name) => {
    const target = name + '.md';
    fixture.renames.push({ from, target });
    if (fixture.holdRenames) await new Promise(resolve => fixture.pendingRenames.push(resolve));
    fixture.files[target] = fixture.files[from]; delete fixture.files[from];
    const item = fixture.resources.find(item => item.path === from);
    Object.assign(item, { name: target, path: target });
    return { ok: true, name: target, path: target };
  };
  YAAM.showError = async (title, message) => fixture.reported.push({ title, message });
  YAAM.onKbChanged = callback => { fixture.kbChanged = callback; return () => {}; };
  fixture.row = rel => [...document.querySelectorAll('#kb-list [data-kb-path]')].find(row => row.dataset.kbPath === rel);
  fixture.preview = () => document.getElementById('kb-editor-preview');
  fixture.editor = () => document.getElementById('kb-editor-text');
  fixture.panel = () => document.getElementById('kb-editor');
  fixture.open = async rel => { fixture.row(rel).click(); await fixture.until(() => fixture.panel().checkVisibility() && document.getElementById('kb-editor-title').textContent === rel.split('/').pop()); await fixture.settle(); };
  fixture.context = rel => { const row = fixture.row(rel); row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 480, clientY: 170 })); };
  fixture.mode = mode => document.getElementById('kb-editor-mode-' + mode).click();
  fixture.text = text => { fixture.editor().value = text; fixture.editor().dispatchEvent(new Event('input', { bubbles: true })); };
  fixture.visibleActions = () => [...document.querySelectorAll('#kb-folder-menu button')].filter(button => button.checkVisibility()).map(button => ({ id: button.id, label: button.textContent.trim() }));
  fixture.shortcut = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }));
}
async function main() {
  await app.whenReady();
  // The shared chat-ui mocks render Markdown through this test preload.
  const renderingPreload = path.join(scratch, 'rendering-preload.cjs');
  fs.writeFileSync(renderingPreload, "const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('YAAMRenderingFixture',{renderContentSync:payload=>ipcRenderer.sendSync('fixture:render-content',payload)});");
  ipcMain.on('fixture:render-content', async (event, payload) => { event.returnValue = await renderContent(payload); });
  win = new BrowserWindow({ width: 1150, height: 820, useContentSize: true, show: false,
    webPreferences: { preload: renderingPreload, contextIsolation: true, sandbox: true, backgroundThrottling: false, partition: 'kb-md-' + Date.now() } });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (_details, done) => done({ cancel: true }));
  let html = fs.readFileSync(path.join(renderer, 'project.html'), 'utf8');
  const wrapper = `(()=>{${kbTypes}${declarations}${state}
    const kbView=document.getElementById('kb-view'),world=document.createElement('div');
    function hideMenus(){document.getElementById('kb-folder-menu').classList.add('hidden');}
    function saveProjectShortcut(){fixture.projectSaves=(fixture.projectSaves||0)+1;}
    ${place}${feedback}${handlers}${kbSource}${shortcut}
    fixture.kb={render:renderKnowledgeBase,close:closeKbEditor,open:openKbEditor,save:saveKbEditor};
  })();`;
  html = html.replace('<script src="js/workflow.js"></script>', () => '<script>' + wrapper + '</script>');
  html = html.replace('<head>', () => `<head><base href="${pathToFileURL(renderer + path.sep).href}"><script>${mockSource};mocks();(${setup})(${JSON.stringify(resources).replaceAll('<', '\\u003c')},${JSON.stringify(markdown).replaceAll('<', '\\u003c')},${JSON.stringify(defaults.it).replaceAll('<', '\\u003c')},${JSON.stringify(defaults.en).replaceAll('<', '\\u003c')});</script>`);
  const filename = path.join(scratch, 'fixture.html'); fs.writeFileSync(filename, html); await win.loadFile(filename);
  assert.deepEqual(await page('fixture.data.errors'), [], 'fixture initialization');
  await page(`(async()=>{for(const id of ['workflow-view','usage-view','chat-view','chat-history','chat-history-divider'])document.getElementById(id).classList.add('hidden');document.getElementById('kb-view').classList.remove('hidden');document.getElementById('nav-workflow').classList.remove('menu-active');document.getElementById('nav-kb').classList.add('menu-active');await fixture.kb.render()})()`);

  await test('left-click Markdown opens the existing sidebar with shared headings, table, highlighted Java and LaTeX', async () => {
    const result = await page(`(async()=>{await fixture.open('Delfino.md');const preview=fixture.preview();return{visible:preview.checkVisibility(),editor:fixture.editor().checkVisibility(),save:document.getElementById('kb-editor-save').checkVisibility(),heading:preview.querySelector('h1')?.textContent,strong:preview.querySelector('strong')?.textContent,table:preview.querySelectorAll('table tbody tr').length,list:preview.querySelectorAll('ul li').length,java:preview.querySelectorAll('code.language-java .hljs-keyword').length,math:preview.querySelectorAll('.katex').length,copy:preview.querySelectorAll('.markdown-code-copy').length,unsafe:window.kbUnsafeExecuted===true,classes:preview.className,writes:fixture.writes.length}})()`);
    assert.equal(result.visible, true); assert.equal(result.editor, false); assert.equal(result.save, false);
    assert.equal(result.heading, 'Delfino felice'); assert.equal(result.strong, 'Testo importante'); assert.equal(result.table, 1); assert.equal(result.list, 2);
    assert.ok(result.java > 0); assert.ok(result.math > 0); assert.equal(result.copy, 1); assert.equal(result.unsafe, false); assert.equal(result.writes, 0);
    assert.match(result.classes, /markdown-body/);
  });

  await test('shared Copy code and output-link handling work inside the KB Markdown preview', async () => {
    const result = await page(`(async()=>{const preview=fixture.preview(),copied=fixture.data.codesCopied.length,links=fixture.data.linksOpened.length;preview.querySelector('.markdown-code-copy').click();await fixture.until(()=>fixture.data.codesCopied.length===copied+1);preview.querySelector('a').click();await fixture.until(()=>fixture.data.linksOpened.length===links+1);return{code:fixture.data.codesCopied.at(-1),link:fixture.data.linksOpened.at(-1)}})()`);
    assert.match(result.code, /public class Dolphin/); assert.equal(result.link, 'https://example.invalid/guide');
  });

  await test('Markdown context menus add translated View/Edit while preserving Rename/Delete and reuse the existing editor', async () => {
    const result = await page(`(async()=>{fixture.context('Delfino.md');const actions=fixture.visibleActions();document.getElementById('kb-file-edit').click();await fixture.until(()=>fixture.editor().checkVisibility());const editing={text:fixture.editor().value,preview:fixture.preview().checkVisibility(),save:document.getElementById('kb-editor-save').checkVisibility()};fixture.context('Delfino.md');document.getElementById('kb-file-view').click();await fixture.until(()=>fixture.preview().checkVisibility());return{actions,editing,view:fixture.preview().querySelector('h1')?.textContent}})()`);
    assert.deepEqual(result.actions.map(item => item.id).sort(), ['kb-file-edit', 'kb-file-view', 'kb-folder-delete', 'kb-folder-rename'].sort());
    assert.equal(result.actions.find(item => item.id === 'kb-file-view').label, 'Visualizza');
    assert.equal(result.actions.find(item => item.id === 'kb-file-edit').label, 'Modifica');
    assert.equal(result.editing.text, markdown); assert.equal(result.editing.preview, false); assert.equal(result.editing.save, true); assert.equal(result.view, 'Delfino felice');
  });

  await test('switching Preview/Edit retains unsaved text, preview shortcuts never write, and explicit Save persists the rendered version', async () => {
    const result = await page(`(async()=>{fixture.mode('edit');fixture.text('# Bozza nuova\\n\\n**Non perdere questa modifica**');const writes=fixture.writes.length,reads=fixture.reads.length;fixture.mode('preview');fixture.shortcut();await fixture.settle();const unsaved={heading:fixture.preview().querySelector('h1')?.textContent,writes:fixture.writes.length-writes};fixture.context('Delfino.md');document.getElementById('kb-file-edit').click();await fixture.until(()=>fixture.editor().checkVisibility());const retained=fixture.editor().value;document.getElementById('kb-editor-save').click();await fixture.until(()=>fixture.writes.length===writes+1);fixture.mode('preview');await fixture.settle();await fixture.open('Secondo.MD');await fixture.open('Delfino.md');return{unsaved,retained,saved:fixture.files['Delfino.md'],heading:fixture.preview().querySelector('h1')?.textContent,sameFileReadCount:fixture.reads.slice(reads).filter(path=>path==='Delfino.md').length}})()`);
    assert.deepEqual(result.unsaved, { heading: 'Bozza nuova', writes: 0 }); assert.match(result.retained, /Non perdere questa modifica/);
    assert.equal(result.saved, result.retained); assert.equal(result.heading, 'Bozza nuova'); assert.equal(result.sameFileReadCount, 1);
  });

  await test('rapid file openings and closing the sidebar invalidate late read results', async () => {
    const result = await page(`(async()=>{fixture.kb.close();fixture.holdReads=true;fixture.row('Delfino.md').click();fixture.row('Secondo.MD').click();await fixture.until(()=>fixture.pendingReads.length===2);fixture.pendingReads.find(item=>item.path==='Secondo.MD').resolve();await fixture.until(()=>document.getElementById('kb-editor-title').textContent==='Secondo.MD');fixture.pendingReads.find(item=>item.path==='Delfino.md').resolve();await fixture.settle();const last={title:document.getElementById('kb-editor-title').textContent,heading:fixture.preview().querySelector('h1')?.textContent};fixture.pendingReads=[];fixture.row('Delfino.md').click();await fixture.until(()=>fixture.pendingReads.length===1);document.getElementById('kb-editor-close').click();fixture.pendingReads.shift().resolve();fixture.holdReads=false;await fixture.settle();return{last,closed:!fixture.panel().checkVisibility()}})()`);
    assert.deepEqual(result.last, { title: 'Secondo.MD', heading: 'Secondo documento' }); assert.equal(result.closed, true);
  });

  await test('reopening the same clean file cannot overwrite text typed while an earlier read is pending', async () => {
    const result = await page(`(async()=>{await fixture.open('Secondo.MD');fixture.mode('edit');fixture.holdReads=true;fixture.context('Secondo.MD');document.getElementById('kb-file-edit').click();await fixture.settle();fixture.text('# Digitato durante il caricamento');for(const pending of fixture.pendingReads.splice(0))pending.resolve();fixture.holdReads=false;await fixture.settle();return{text:fixture.editor().value,editing:fixture.editor().checkVisibility()}})()`);
    assert.equal(result.text, '# Digitato durante il caricamento'); assert.equal(result.editing, true);
  });

  await test('save failures preserve the draft and delayed saves cannot replace another opened file or its feedback', async () => {
    const result = await page(`(async()=>{await fixture.open('Delfino.md');fixture.mode('edit');fixture.text('# Salvataggio fallito');fixture.failWrite=true;const errors=fixture.reported.length;document.getElementById('kb-editor-save').click();await fixture.until(()=>fixture.reported.length===errors+1);fixture.failWrite=false;const failed={text:fixture.editor().value,stored:fixture.files['Delfino.md'],editing:fixture.editor().checkVisibility(),saved:document.getElementById('kb-editor-saved').classList.contains('is-visible')};fixture.holdWrites=true;fixture.text('# Salvataggio ritardato');document.getElementById('kb-editor-save').click();await fixture.until(()=>fixture.pendingWrites.length===1);await fixture.open('Secondo.MD');fixture.pendingWrites.shift()();fixture.holdWrites=false;await fixture.settle();return{failed,title:document.getElementById('kb-editor-title').textContent,heading:fixture.preview().querySelector('h1')?.textContent,feedback:document.getElementById('kb-editor-saved').classList.contains('is-visible')}})()`);
    assert.equal(result.failed.text, '# Salvataggio fallito'); assert.notEqual(result.failed.stored, result.failed.text); assert.equal(result.failed.editing, true); assert.equal(result.failed.saved, false);
    assert.equal(result.title, 'Secondo.MD'); assert.equal(result.heading, 'Secondo documento'); assert.equal(result.feedback, false);
  });

  await test('relative Markdown links start beside the opened KB document', async () => {
    const result = await page(`(async()=>{fixture.files['Cartella/Interno.md']='# Link relativo\\n\\n[Documento vicino](../Delfino.md)';if(!fixture.row('Cartella/Interno.md').checkVisibility())fixture.row('Cartella').click();await fixture.open('Cartella/Interno.md');const preview=fixture.preview(),link=preview.querySelector('a,[data-output-link]')||preview.querySelector('[data-output-file-action="open"]'),calls=link.matches('a,[data-output-link]')?fixture.data.linksOpened:fixture.data.filesOpened,start=calls.length,source=link.dataset.outputLink||link.closest('[data-output-path]').dataset.outputPath;link.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,ctrlKey:true}));await fixture.until(()=>calls.length===start+1);return{source,opened:calls.at(-1)}})()`);
    assert.equal(result.source, 'kb/Cartella/../Delfino.md'); assert.equal(result.opened, result.source);
    await page(`fixture.open('Secondo.MD')`);
  });

  await test('renaming while a save is pending waits for the write and retargets the editor without recreating the old file', async () => {
    const result = await page(`(async()=>{fixture.files['RenameSource.md']='# Sorgente';fixture.resources.push({kind:'file',name:'RenameSource.md',path:'RenameSource.md'});await fixture.kb.render();await fixture.open('RenameSource.md');fixture.mode('edit');fixture.text('# Contenuto conservato dopo rinomina');fixture.holdWrites=true;document.getElementById('kb-editor-save').click();await fixture.until(()=>fixture.pendingWrites.length===1);fixture.holdRenames=true;fixture.context('RenameSource.md');document.getElementById('kb-folder-rename').click();document.getElementById('kb-folder-name-input').value='RenameTarget';document.getElementById('kb-folder-name-confirm').click();await fixture.settle();const waited=fixture.renames.length===0;fixture.pendingWrites.shift()();fixture.holdWrites=false;await fixture.until(()=>fixture.renames.length===1&&fixture.pendingRenames.length===1);const writeCount=fixture.writes.length,disabled=document.getElementById('kb-editor-save').disabled;fixture.shortcut();document.getElementById('kb-editor-save').click();await fixture.settle();const blocked=fixture.writes.length===writeCount;fixture.pendingRenames.shift()();fixture.holdRenames=false;await fixture.until(()=>!document.getElementById('kb-folder-name-dialog').open);fixture.mode('preview');await fixture.settle();const after={title:document.getElementById('kb-editor-title').textContent,heading:fixture.preview().querySelector('h1')?.textContent,oldExists:Object.hasOwn(fixture.files,'RenameSource.md'),stored:fixture.files['RenameTarget.md']};fixture.mode('edit');fixture.text('# Secondo salvataggio nel percorso nuovo');document.getElementById('kb-editor-save').click();await fixture.until(()=>fixture.writes.at(-1).path==='RenameTarget.md');return{waited,disabled,blocked,after,lastWrite:fixture.writes.at(-1)}})()`);
    assert.equal(result.waited, true); assert.equal(result.disabled, true); assert.equal(result.blocked, true); assert.equal(result.after.oldExists, false);
    assert.equal(result.after.title, 'RenameTarget.md'); assert.equal(result.after.heading, 'Contenuto conservato dopo rinomina');
    assert.equal(result.after.stored, '# Contenuto conservato dopo rinomina'); assert.equal(result.lastWrite.path, 'RenameTarget.md');
    await page(`fixture.open('Secondo.MD')`);
  });

  await test('folders, MCP tools and non-Markdown files do not acquire Markdown-specific actions', async () => {
    const result = await page(`(async()=>{const reads=fixture.reads.length;fixture.context('Cartella');const folder=fixture.visibleActions().map(item=>item.id);fixture.row('Cartella').click();const mcp=[...document.querySelectorAll('#kb-list [data-kb-mcp]')].find(row=>row.querySelector('.kb-row-icon-mcp')&&!row.querySelector('.kb-explorer-chevron'));mcp.click();mcp.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}));fixture.context('Dati.txt');fixture.row('Dati.txt').click();const file=fixture.visibleActions().map(item=>item.id);return{folder,file,reads:fixture.reads.length-reads,title:document.getElementById('kb-editor-title').textContent}})()`);
    assert.deepEqual(result.folder.sort(), ['kb-folder-delete', 'kb-folder-rename']);
    assert.deepEqual(result.file.sort(), ['kb-folder-delete', 'kb-folder-rename']); assert.equal(result.reads, 0); assert.equal(result.title, 'Secondo.MD');
  });

  await test('SKILLS sits under MCP and its context menu cannot rename or delete it', async () => {
    const result = await page(`(async()=>{
      const mcpRow=[...document.querySelectorAll('#kb-list .kb-explorer-row.is-folder')].find(row=>row.querySelector('.kb-explorer-label')?.textContent==='MCP');
      if(mcpRow?.classList.contains('is-collapsed')) mcpRow.click();
      const skills=fixture.row('SKILLS');
      const labels=[...document.querySelectorAll('#kb-list .kb-explorer-row.is-folder .kb-explorer-label')].map(el=>el.textContent);
      fixture.context('SKILLS');
      const actions=fixture.visibleActions().map(item=>item.id);
      const menu=document.getElementById('kb-folder-menu');
      return{
        label:skills?.querySelector('.kb-explorer-label')?.textContent,
        locked:skills?.dataset.kbLocked,
        afterMcp:labels.indexOf('SKILLS')===labels.indexOf('MCP')+1,
        insideMcp:Boolean(skills?.closest('[data-kb-mcp]')),
        search:Boolean(skills?.querySelector('.kb-skills-search')),
        actions,
        menuHidden:menu.classList.contains('hidden'),
      };
    })()`);
    assert.equal(result.label, 'SKILLS');
    assert.equal(result.locked, '1');
    assert.equal(result.afterMcp, true);
    assert.equal(result.insideMcp, false);
    assert.equal(result.search, true);
    assert.deepEqual(result.actions, []);
    assert.equal(result.menuHidden, true);
  });

  await test('YAML frontmatter is hidden only in preview and survives edit, preview, save and reopen intact', async () => {
    const header = '---\ntitle: InternalMetadataTitle\ndescription: |\n  Hidden metadata line one.\n  Hidden metadata line two.\ntags:\n  - metadata-only-tag\noptions:\n  priority: high\n---\n';
    const original = header + '# Contenuto visibile\n\n**Corpo importante** con testo.\n\n---\n\nUltimo paragrafo.';
    const edited = original.replace('Corpo importante', 'Corpo aggiornato');
    const result = await page(`(async()=>{fixture.kb.close();fixture.resources.push({kind:'file',name:'Frontmatter.md',path:'Frontmatter.md'});fixture.files['Frontmatter.md']=${JSON.stringify(original)};await fixture.kb.render();await fixture.open('Frontmatter.md');const before={text:fixture.preview().textContent,heading:fixture.preview().querySelector('h1')?.textContent,strong:fixture.preview().querySelector('strong')?.textContent,rules:fixture.preview().querySelectorAll('hr').length};fixture.mode('edit');const source=fixture.editor().value;fixture.text(${JSON.stringify(edited)});const writes=fixture.writes.length;fixture.mode('preview');fixture.shortcut();await fixture.settle();const draft={text:fixture.preview().textContent,strong:fixture.preview().querySelector('strong')?.textContent,writes:fixture.writes.length-writes};fixture.mode('edit');const retained=fixture.editor().value;document.getElementById('kb-editor-save').click();await fixture.until(()=>fixture.files['Frontmatter.md']===${JSON.stringify(edited)}&&!document.getElementById('kb-editor-save').disabled);const saved=fixture.files['Frontmatter.md'];fixture.kb.close();await fixture.open('Frontmatter.md');const reopened={source:fixture.editor().value,text:fixture.preview().textContent,strong:fixture.preview().querySelector('strong')?.textContent};await fixture.open('Secondo.MD');return{before,source,draft,retained,saved,reopened}})()`);
    assert.equal(result.before.heading, 'Contenuto visibile'); assert.equal(result.before.strong, 'Corpo importante'); assert.equal(result.before.rules, 1);
    assert.equal(result.source, original); assert.equal(result.retained, edited); assert.equal(result.saved, edited); assert.equal(result.reopened.source, edited);
    assert.equal(result.draft.strong, 'Corpo aggiornato'); assert.equal(result.draft.writes, 0); assert.equal(result.reopened.strong, 'Corpo aggiornato');
    for (const text of [result.before.text, result.draft.text, result.reopened.text]) {
      assert.ok(!text.includes('InternalMetadataTitle')); assert.ok(!text.includes('Hidden metadata line')); assert.ok(!text.includes('metadata-only-tag')); assert.ok(text.includes('Ultimo paragrafo.'));
    }
  });

  await test('Markdown without frontmatter keeps body separators and YAML examples inside code fences', async () => {
    const source = '# Documento senza metadati\n\nParagrafo iniziale.\n\n---\n\n## Sottosezione\n\nTesto centrale.\n\n---\n\n```yaml\n---\ntitle: Esempio nel codice\n---\n```\n\nUltima riga.';
    const result = await page(`(async()=>{fixture.resources.push({kind:'file',name:'Separators.md',path:'Separators.md'});fixture.files['Separators.md']=${JSON.stringify(source)};await fixture.kb.render();await fixture.open('Separators.md');const result={heading:fixture.preview().querySelector('h1')?.textContent,subheading:fixture.preview().querySelector('h2')?.textContent,rules:fixture.preview().querySelectorAll('hr').length,text:fixture.preview().textContent,code:fixture.preview().querySelector('code.language-yaml')?.textContent,source:fixture.editor().value};await fixture.open('Secondo.MD');return result})()`);
    assert.equal(result.heading, 'Documento senza metadati'); assert.equal(result.subheading, 'Sottosezione'); assert.equal(result.rules, 2);
    assert.equal(result.code.trim(), '---\ntitle: Esempio nel codice\n---'); assert.equal(result.source, source); assert.ok(result.text.includes('Paragrafo iniziale.')); assert.ok(result.text.includes('Ultima riga.'));
  });

  await test('preview and context labels support English/Italian and fit the existing narrow sidebar in both themes', async () => {
    win.setContentSize(1000, 680);
    const result = await page(`(async()=>{await fixture.open('Secondo.MD');fixture.language='en';window.dispatchEvent(new Event('YAAM:language-changed'));await fixture.settle();fixture.context('Secondo.MD');const english=fixture.visibleActions();fixture.language='it';window.dispatchEvent(new Event('YAAM:language-changed'));await fixture.settle();fixture.context('Secondo.MD');const italian=fixture.visibleActions();document.getElementById('kb-file-view').click();fixture.files['Delfino.md']=fixture.originalMarkdown;await fixture.open('Delfino.md');document.documentElement.style.setProperty('--settings-sidebar-width','320px');await fixture.settle();const panel=fixture.panel(),preview=fixture.preview(),rect=node=>{const r=node.getBoundingClientRect();return{left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width}};return{english,italian,panel:rect(panel),preview:rect(preview),overflow:preview.scrollWidth>preview.clientWidth+1,edit:document.getElementById('kb-editor-mode-edit').checkVisibility(),view:document.getElementById('kb-editor-mode-preview').checkVisibility()}})()`);
    assert.equal(result.english.find(item => item.id === 'kb-file-view').label, 'View'); assert.equal(result.english.find(item => item.id === 'kb-file-edit').label, 'Edit');
    assert.equal(result.italian.find(item => item.id === 'kb-file-view').label, 'Visualizza'); assert.equal(result.overflow, false); assert.equal(result.edit, true); assert.equal(result.view, true);
    assert.ok(result.preview.left >= result.panel.left && result.preview.right <= result.panel.right + 1); assert.ok(result.panel.right <= 1000 && result.panel.bottom <= 680);
    for (const theme of ['light', 'dark']) {
      await page(`(async()=>{document.documentElement.dataset.theme='${theme}';await fixture.settle();await new Promise(resolve=>setTimeout(resolve,350));})()`);
      fs.writeFileSync(path.join(process.env.YAAM_TEST_SCREENSHOTS || (process.platform === 'darwin' ? '/tmp' : os.tmpdir()), 'YAAM-kb-markdown-' + theme + '.png'), (await win.webContents.capturePage()).toPNG());
    }
  });
  await test('the isolated KB preview produces no unhandled renderer errors', async () => assert.deepEqual(await page('fixture.data.errors'), []));
  process.stdout.write(`RESULT ${total - failures.length}/${total} tests passed\n`);
  win.destroy(); stopContentRenderer(); fs.rmSync(scratch, { recursive: true, force: true }); app.exit(failures.length ? 1 : 0);
}
main().catch(error => { process.stderr.write(error.stack + '\n'); if (win && !win.isDestroyed()) win.destroy(); stopContentRenderer(); fs.rmSync(scratch, { recursive: true, force: true }); app.exit(1); });
