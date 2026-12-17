/* Render the sample attachments from the composer screenshots in a private app and project. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');
const xlsx = require('xlsx');
const {officeLayout} = require('./office-preview-layout.cjs');
const { launch } = require('./code-editor-app.cjs');
const { chatFile } = require('../src/shared/project-layout');

const id = 'chat-composer-thumbnails';
const samples = ['C.c', 'CSV.csv', 'DOCX.docx', 'JSON.json', 'MP3.mp3', 'MP4.mp4',
  'PDF.pdf', 'PNG.png', 'PPTX.pptx', 'XLSX.xlsx', 'YAML.yaml'];
const paths = samples.map(name => path.resolve(__dirname, '../Tests Files YAAM', name));
const harness = launch({ theme: 'dark', connectors: {openai: 'connected'}, beforeMain({project, scratch}) {
  const file = chatFile(path.join(project, 'YAAM-data', 'chats'), id);
  fs.mkdirSync(path.dirname(file), {recursive:true});
  const tasks = Array.from({length: 8}, (_, i) => ({id: 'task-' + i, text: 'Review file ' + i, done: true}));
  const messages = [{role: 'user', content: 'Review these files.\n'.repeat(40)}];
  fs.writeFileSync(file, JSON.stringify({id, title:'Draft thumbnails', provider:'openai', model:'fixture', tasks, messages}));
  const book = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(book, xlsx.utils.aoa_to_sheet([['Legacy', 42]]), 'Sheet');
  const legacy = path.join(scratch, 'Legacy.xls');
  xlsx.writeFile(book, legacy, {bookType:'xls'});
  paths.push(legacy);
  const markdown = path.join(scratch, 'Code samples.md');
  fs.writeFileSync(markdown, '## Example\n\n```js\nconst value = 42;\n```\n\n'.repeat(8));
  paths.push(markdown);
  for (const [name, source] of Object.entries({
    'Wide.mmd': 'flowchart LR\nA[First station] --> B[Second station] --> C[Third station] --> D[Last station]',
    'Tall.mermaid': 'flowchart TD\nA --> B --> C --> D --> E --> F',
    'Dashboard.html': '<!doctype html><style>body{margin:0}main{width:960px;height:340px;margin:auto;background:teal}</style><main>Dashboard</main>',
  })) {
    const file = path.join(scratch, name);
    fs.writeFileSync(file, source);
    paths.push(file);
  }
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
  harness.native.openResponses.push(paths);
  await page("document.getElementById('chat-attach').click();0");
  await until(() => page(`document.querySelectorAll('#chat-attachments [data-preview-thumbnail]').length===${paths.length}`), 'selected files');
  for (const file of paths) {
    const name = path.basename(file);
    const figure = `document.querySelector('#chat-attachments [data-preview-path='+CSS.escape(${JSON.stringify(file)})+']')`;
    await page(`${figure}.scrollIntoView({block:'nearest'});0`);
    await until(() => page(`${figure}.getAttribute('aria-busy')==='false'`), name);
    const stage = `${figure}.querySelector('.markdown-artifact-stage')`;
    assert.equal(await page(`!!${stage}.querySelector('.is-error')`), false, name);
    if (/\.(c|json|yaml)$/i.test(name)) {
      const source = fs.readFileSync(file, 'utf8').trimEnd();
      assert.equal(await page(`${stage}.querySelector('pre').textContent.trimEnd()`), source);
      assert.equal(await page(`!!${stage}.querySelector('button')`), false);
      assert.ok(await page(`(() => {
        const range=document.createRange(), box=${stage}.getBoundingClientRect();
        range.selectNodeContents(${stage}.querySelector('code'));
        return [...range.getClientRects()].every(r=>r.bottom<=box.bottom+1 && r.right<=box.right+1);
      })()`), name + ' code fits');
      await page(`${figure}.querySelector('.chat-file-preview-open').click();0`);
      const viewer = "document.querySelector('#document-preview[open] .document-preview-stage.is-code')";
      await until(() => page(`!!${viewer}?.querySelector('pre code')`), name + ' code viewer');
      const layout = await page(`(() => {
        const stage = ${viewer};
        const code = stage.querySelector('pre code');
        const left = code.getBoundingClientRect().left;
        return {source: code.textContent, inset: left - stage.getBoundingClientRect().left,
          alignment: left - stage.querySelector('.markdown-code-language').getBoundingClientRect().left};
      })()`);
      assert.equal(layout.source.trimEnd(), source);
      assert.ok(layout.inset > 1 && Math.abs(layout.alignment) < 1, name + ' code aligns with the language label');
      const openButton = "document.querySelector('#document-preview [data-document-preview-action=open]')";
      const previousOpens = harness.native.opened.length;
      await page(`${openButton}.click();0`);
      await until(() => page(`!${openButton}.disabled`), name + ' Open completed');
      assert.deepEqual(harness.native.opened.slice(previousOpens), [fs.realpathSync(file)], name + ' Open uses the original file');
      await page('YAAMDocumentPreview.close();0');
    } else if (/\.(csv|xlsx?)$/i.test(name)) {
      const values = await page(`[...${stage}.querySelectorAll('td')].map(cell=>cell.textContent)`);
      const workbook = xlsx.readFile(file);
      const rows = xlsx.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], {header:1, raw:false, defval:''});
      const expected = rows.slice(0, 6).flatMap(row => row.slice(0, 4));
      assert.deepEqual(values, expected);
      assert.ok(await page(`${stage}.querySelector('table').getBoundingClientRect().bottom<=${stage}.getBoundingClientRect().bottom+1`), name + ' cells fit');
    } else if (/\.(mmd|mermaid|html)$/.test(name)) {
      const html = name.endsWith('.html');
      const target = stage + (html ? ".querySelector('iframe')" : ".querySelector('.markdown-mermaid-image')");
      if (!html) await until(() => page(`${target}?.naturalWidth > 0`), name + ' diagram');
      const checkFit = async () => {
        const box = await page(`(() => {
          const item = ${target}, rect = item.getBoundingClientRect(), tile = ${stage}.getBoundingClientRect();
          return {width:rect.width, height:rect.height, tileWidth:tile.width, tileHeight:tile.height,
            dx:rect.left + rect.width / 2 - tile.left - tile.width / 2,
            dy:rect.top + rect.height / 2 - tile.top - tile.height / 2,
            aspect:(item.naturalWidth || item.clientWidth) / (item.naturalHeight || item.clientHeight)};
        })()`);
        assert.ok(box.width > 0 && box.height > 0 && box.width <= box.tileWidth + 1 && box.height <= box.tileHeight + 1, name + ' fits');
        assert.ok(Math.abs(box.dx) < 1 && Math.abs(box.dy) < 1, name + ' centered on both axes');
        assert.ok(Math.abs(box.width / box.height / box.aspect - 1) < 0.02, name + ' proportions preserved');
      };
      await checkFit();
      if (html) {
        const frameName = await page(`${target}.name`);
        const child = harness.win.webContents.mainFrame.frames.find(frame => frame.name === frameName);
        assert.ok(await child.executeJavaScript('innerWidth >= document.querySelector("main").offsetWidth'), 'HTML fits its layout viewport');
        await child.executeJavaScript('document.querySelector("main").style.height="1200px"');
        await until(() => page(`${target}.clientHeight === 1200`), 'updated HTML layout');
        await checkFit();
      }
    } else if (name.endsWith('.md')) {
      const scroll = await page(`(() => {
        const view = document.getElementById('chat-view');
        const thread = document.getElementById('chat-thread');
        const attachments = document.getElementById('chat-attachments');
        const composer = view.querySelector('.chat-composer');
        thread.scrollTop = thread.scrollHeight;
        attachments.scrollTop = attachments.scrollHeight;
        const lastRow = Math.max(...[...attachments.children].map(chip => chip.getBoundingClientRect().bottom));
        const stripGap = attachments.getBoundingClientRect().bottom - lastRow;
        attachments.scrollTop = 0;
        view.scrollTop = view.scrollHeight;
        return {blocks: ${stage}.querySelectorAll('pre').length, thread: thread.scrollTop,
          stripRange: attachments.scrollHeight - attachments.clientHeight, stripGap, outer: view.scrollTop,
          composerGap: view.getBoundingClientRect().bottom - composer.getBoundingClientRect().bottom};
      })()`);
      assert.equal(scroll.blocks, 8, 'Markdown preview rendered all code blocks');
      assert.ok(scroll.thread > 0 && scroll.stripRange > 0, 'transcript and attachments can scroll independently');
      assert.ok(Math.abs(scroll.stripGap) <= 1, 'attachment scrolling ends at the last row');
      assert.equal(scroll.outer, 0, 'thumbnail content must not scroll the chat past the composer');
      assert.ok(Math.abs(scroll.composerGap) <= 1, 'composer stays at the bottom of the view');
    } else if (name.endsWith('.docx')) {
      const boxes = await until(() => officeLayout(harness.win, 'TEST 1'), 'Word thumbnail');
      const [width, height] = await page(`[${stage}.clientWidth,${stage}.clientHeight]`);
      const heading = boxes.find(box => box.text?.includes('TEST 1'));
      const [x,y,w,h] = heading.bounds;
      assert.ok(w > 0 && h > 0 && x+w <= width+1 && y+h <= height+1, 'Word heading fits in thumbnail');
      // The current sample has a picture between two headings. Later content
      // is visible when expanded even if it is below the thumbnail viewport.
      await page(`${figure}.querySelector('.chat-file-preview-open').click();0`);
      const expanded = await until(() => officeLayout(harness.win, 'TEST 2', 300), 'Word viewer');
      assert.ok(expanded.some(box => box.tag === 'IMG' && box.bounds[2] > 0 && box.bounds[3] > 0));
      await page('YAAMDocumentPreview.close();0');
    } else if (name.endsWith('.mp3')) {
      await until(() => page(`Number.isFinite(${stage}.querySelector('audio')?.duration)`), 'MP3 metadata');
      assert.ok(await page(`(() => {
        const audio=${stage}.querySelector('audio'), box=audio.getBoundingClientRect();
        return audio.controls && box.width>=200 && document.elementFromPoint(box.x+20,box.y+box.height/2)===audio;
      })()`), 'native audio controls accessible');
      await page(`const draftAudio=${stage}.querySelector('audio'); draftAudio.muted=true;draftAudio.play()`);
      await until(() => page('draftAudio.currentTime>0'), 'MP3 playback');
      await page(`${figure}.querySelector('.chat-file-preview-open').click();0`);
      await until(() => page("!!document.querySelector('#document-preview[open] audio[controls]') && draftAudio.paused"), 'full audio player');
      await page('YAAMDocumentPreview.close();0');
    } else if (name.endsWith('.mp4')) {
      await until(() => page(`${stage}.querySelector('video')?.videoWidth>0`), 'video frame');
      assert.equal(await page(`${stage}.querySelector('video').controls`), false);
    } else {
      await until(() => page(`${stage}.querySelector('img')?.naturalWidth>0`), name + ' pixels');
      assert.equal(await page(`getComputedStyle(${stage}.querySelector('img')).objectFit`), 'contain');
      if (name.endsWith('.pdf')) assert.ok(await page(`Math.max(${stage}.firstChild.naturalWidth,${stage}.firstChild.naturalHeight)<=256`));
      if (name.endsWith('.pptx')) {
        await page(`${figure}.querySelector('.chat-file-preview-open').click();0`);
        const layout = await until(() => officeLayout(harness.win, 'Galattico!'), 'PowerPoint viewer');
        assert.equal(layout.filter(box => box.tag === 'SECTION').length, 2);
        assert.ok(layout.some(box => box.tag === 'IMG' && box.bounds[2] > 0 && box.bounds[3] > 0));
        await page('YAAMDocumentPreview.close();0');
      }
    }
    console.log('PASS', name);
  }
}
run().then(() => { app.once('quit', () => harness.cleanup()); app.quit(); })
  .catch(error => { console.error(error); app.exit(1); });
