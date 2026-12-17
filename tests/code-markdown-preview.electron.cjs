/* Real Monaco, asynchronous rendering and image IPC in a hidden, isolated YAAM. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { launch } = require('./code-editor-app.cjs');
const NB = require('../src/shared/notebook');
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ioAAAAASUVORK5CYII=', 'base64');
const source = '# Anteprima\n\n**Grassetto** e *corsivo*.\n\n| Nome | Valore |\n| --- | --- |\n| Prova | 42 |\n\n```js\nconst answer = 42;\n```\n\n$$E = mc^2$$\n\n![Diagramma](images/dot.png)\n\nVedi [guida](other.md) e [web](https://example.invalid/guide).\n\n<script>window.previewUnsafe = true</script>\n';
const app = launch({ language: process.env.YAAM_CODE_TEST_LANGUAGE || 'it', theme: 'dark', width: 1600, height: 1000,
  files: { 'docs/test.md': source, 'docs/other.md': '# Secondo documento', 'docs/images/dot.png': pixel,
    'plain.js': 'const value = 1;\n', 'notes.ipynb': NB.serialize(NB.empty()), 'large.md': '# Large\n' + 'x'.repeat(1024 * 1024 + 1) } });
const { page, until, wait } = app;
const open = name => page(`window.YAAMCode.open(${JSON.stringify(name)})`);
const toggle = () => page(`document.querySelector('.code-markdown-toggle').click(); 0`);
const ready = text => until(() => page(`document.querySelector('.code-markdown-preview:not([hidden])')?.textContent.includes(${JSON.stringify(text)}) && !document.querySelector('.code-markdown-preview').hasAttribute('aria-busy')`), `preview ${text}`);
const edit = text => page(`(() => { const e = monaco.editor.getEditors().find(e => e.getDomNode()?.closest('.code-pane')); e.pushUndoStop(); e.executeEdits('test', [{ range: e.getModel().getFullModelRange(), text: ${JSON.stringify(text)} }]); e.pushUndoStop(); e.focus(); })()`);
let passed = 0;
const check = async (name, fn) => { await fn(); console.log(`ok ${++passed} - ${name}`); };
(async () => {
  const watchdog = setTimeout(() => { console.error('Markdown preview timeout'); app.app.exit(1); }, 150000);
  try {
    await app.start(); await page(`document.getElementById('nav-code').click()`);
    await check('Markdown-only toggle opens rich content and local images without writing the file', async () => {
      await open('plain.js');
      assert.equal(await page(`document.querySelector('.code-markdown-toggle').hidden`), true);
      await open('docs/test.md');
      assert.equal(await page(`document.querySelector('.code-markdown-toggle').hidden`), false);
      assert.equal(await page(`document.querySelector('.code-markdown-preview').hidden`), true);
      await toggle(); await ready('Grassetto');
      await until(() => page(`document.querySelector('.code-markdown-preview img')?.naturalWidth > 0`), 'local image');
      assert.deepEqual(await page(`(() => { const p = document.querySelector('.code-markdown-preview'); return {
        heading: p.querySelector('h1')?.textContent, bold: p.querySelector('strong')?.textContent,
        table: Boolean(p.querySelector('table')), code: Boolean(p.querySelector('pre code .hljs-keyword')),
        math: Boolean(p.querySelector('.katex')), unsafe: Boolean(window.previewUnsafe || p.querySelector('script')),
        local: p.querySelector('[data-output-link]')?.dataset.outputLink,
        label: document.querySelector('.code-markdown-toggle').getAttribute('aria-label') }; })()`), {
        heading: 'Anteprima', bold: 'Grassetto', table: true, code: true, math: true, unsafe: false,
        local: 'codebase/docs/other.md', label: process.env.YAAM_CODE_TEST_LANGUAGE === 'en' ? 'Hide Markdown preview' : 'Nascondi anteprima Markdown' });
      assert.equal(app.read('docs/test.md'), source);
      assert.equal(await page(`window.YAAMCode.hasUnsavedChanges`), false);
    });
    await check('successive unsaved edits, actual typing, undo and redo update the preview without stealing focus', async () => {
      await edit('# Prima modifica'); await ready('Prima modifica');
      await edit('# Seconda modifica'); await ready('Seconda modifica');
      const before = await page(`(() => { const e = monaco.editor.getEditors()[0]; const line = e.getModel().getLineCount(); e.setPosition({lineNumber:line, column:e.getModel().getLineMaxColumn(line)}); e.focus(); return e.getValue(); })()`);
      await app.win.webContents.insertText(' in diretta'); await ready('in diretta');
      assert.equal(await page(`monaco.editor.getEditors()[0].hasTextFocus()`), true);
      assert.equal(app.read('docs/test.md'), source);
      await page(`monaco.editor.getEditors()[0].trigger('test', 'undo'); 0`); await ready(before.slice(2));
      await until(() => page(`!document.querySelector('.code-markdown-preview').textContent.includes('in diretta')`));
      await page(`monaco.editor.getEditors()[0].trigger('test', 'redo'); 0`); await ready('in diretta');
      await page(`window.YAAMCode.saveAll()`);
      assert.match(app.read('docs/test.md'), /in diretta/);
    });
    await check('hiding preview retains text, selection and undo while stopping background renders', async () => {
      await page(`window.originalMarkdown = YAAMMarkdown; window.previewCalls = 0; window.YAAMMarkdown = { ...YAAMMarkdown, renderAsync(...args) { ++window.previewCalls; return window.originalMarkdown.renderAsync(...args); } }; 0`);
      const value = await page(`monaco.editor.getEditors()[0].getValue()`);
      const selection = await page(`monaco.editor.getEditors()[0].getSelection()`);
      await toggle();
      assert.equal(await page(`document.querySelector('.code-markdown-preview').hidden`), true);
      assert.equal(await page(`monaco.editor.getEditors()[0].getValue()`), value);
      assert.deepEqual(await page(`monaco.editor.getEditors()[0].getSelection()`), selection);
      await edit('# Modifiche nascoste'); await wait(350);
      assert.equal(await page(`window.previewCalls`), 0);
      await toggle(); await ready('Modifiche nascoste');
      assert.equal(await page(`window.previewCalls`), 1);
    });
    await check('rapid typing coalesces updates and slow stale results never replace the current document', async () => {
      await page(`window.previewCalls = 0; for (let i=0;i<20;i++) monaco.editor.getEditors()[0].getModel().setValue('# Raffica ' + i); 0`);
      await ready('Raffica 19');
      assert.equal(await page(`window.previewCalls`), 1);
      await page(`window.holdPreview = true; window.YAAMMarkdown = { ...window.originalMarkdown, async renderAsync(...args) {
        const html = await window.originalMarkdown.renderAsync(...args);
        if (window.holdPreview) { window.holdPreview = false; await new Promise(resolve => { window.releasePreview = resolve; }); }
        return html;
      } }; 0`);
      await edit('# Risposta vecchia');
      await until(() => page(`Boolean(window.releasePreview)`), 'held renderer');
      await open('docs/other.md');
      assert.equal(await page(`document.querySelector('.code-markdown-preview').textContent`), '');
      await page(`window.releasePreview(); 0`);
      await ready('Secondo documento');
      assert.equal(await page(`document.querySelector('.code-markdown-preview').textContent.includes('Risposta vecchia')`), false);
      await page(`window.YAAMMarkdown = window.originalMarkdown; 0`);
    });
    await check('external changes refresh the preview and switching file types preserves unsaved Markdown', async () => {
      fs.writeFileSync(app.at('docs/other.md'), '# Modifica esterna\n'); await ready('Modifica esterna');
      await open('plain.js');
      assert.equal(await page(`document.querySelector('.code-markdown-toggle').hidden && document.querySelector('.code-markdown-preview').hidden`), true);
      await open('docs/test.md'); await ready('Risposta vecchia');
      assert.equal(app.read('docs/test.md').includes('Risposta vecchia'), false);
    });
    await check('wide and narrow panels keep editor and preview visible, in dark and light themes', async () => {
      await edit(source); await ready('Anteprima');
      const geometry = () => page(`(() => { const b = document.querySelector('.code-pane-body').getBoundingClientRect(), e = document.querySelector('.code-editor-host').getBoundingClientRect(), p = document.querySelector('.code-markdown-preview').getBoundingClientRect(); return {bodyWidth:b.width, ex:e.x, ey:e.y, ew:e.width, eh:e.height, px:p.x, py:p.y, pw:p.width, ph:p.height}; })()`);
      let g = await geometry();
      assert.ok(g.bodyWidth > 600 && g.px >= g.ex + g.ew - 1 && g.pw > 250, JSON.stringify(g));
      await app.screenshot(path.join(app.scratch, 'markdown-preview-dark.png'));
      app.win.setContentSize(900, 800);
      await until(async () => (await geometry()).bodyWidth <= 600);
      await wait(200); g = await geometry();
      assert.ok(g.py >= g.ey + g.eh - 1 && g.ew > 150 && g.ph > 100, JSON.stringify(g));
      const background = () => page(`getComputedStyle(document.querySelector('.code-markdown-preview')).backgroundColor`);
      const dark = await background();
      await page(`document.documentElement.setAttribute('data-theme', 'light'); 0`);
      await until(async () => (await background()) !== dark, 'light preview');
      await wait(150);
      await app.screenshot(path.join(app.scratch, 'markdown-preview-light-narrow.png'));
      await toggle(); await wait(100);
      assert.equal(await page(`document.querySelector('.code-pane-body').classList.contains('code-markdown-split')`), false);
    });
    await check('preview controls and rendered labels follow language changes without reopening the file', async () => {
      await page(`(async () => { await window.YAAM.setLanguage('en'); window.dispatchEvent(new Event('YAAM:language-changed')); })()`);
      assert.equal(await page(`document.querySelector('.code-markdown-toggle').title`), 'Show Markdown preview');
      await toggle(); await ready('Anteprima');
      assert.equal(await page(`document.querySelector('.code-markdown-toggle').title`), 'Hide Markdown preview');
      assert.equal(await page(`document.querySelector('.code-markdown-preview').getAttribute('aria-label')`), 'Markdown preview');
      await until(() => page(`document.querySelector('.code-markdown-preview .markdown-code-copy')?.title === 'Copy code'`));
      await page(`(async () => { await window.YAAM.setLanguage(${JSON.stringify(process.env.YAAM_CODE_TEST_LANGUAGE || 'it')}); window.dispatchEvent(new Event('YAAM:language-changed')); })()`);
      await ready('Anteprima');
    });
    await check('notebook transitions clean up the preview and oversized Markdown stays editable', async () => {
      await open('notes.ipynb');
      assert.equal(await page(`document.querySelector('.code-markdown-preview')`), null);
      await open('large.md'); await toggle();
      await ready(process.env.YAAM_CODE_TEST_LANGUAGE === 'en' ? 'too large' : 'troppo grande');
      assert.equal(await page(`monaco.editor.getEditors().find(e => e.getDomNode()?.closest('.code-pane')).getValue().length > 1024 * 1024`), true);
      assert.equal(await page(`document.querySelectorAll('.code-markdown-preview').length`), 1);
    });
    assert.deepEqual(app.native.consoleErrors, []);
    console.log(`${passed}/${passed} Markdown preview scenarios passed; scratch: ${app.scratch}`);
  } catch (error) { console.error(error.stack || error); console.error(app.native.consoleErrors); console.error('scratch:', app.scratch); process.exitCode = 1; }
  finally { clearTimeout(watchdog); app.app.exit(process.exitCode || 0); }
})();
