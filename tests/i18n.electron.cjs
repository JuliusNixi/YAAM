/* Real main/preload/renderer with isolated settings, profile and project. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { launch } = require('./code-editor-app.cjs');
const scheme = require('../src/i18n/scheme.json');
const defaults = require('./flat-translations.cjs');
const groups = require('../src/i18n/default-translations.json');
const fixture = launch({ language: 'it' });
let failures = 0;
async function check(name, run) {
  try { await run(); console.log('PASS ' + name); }
  catch (error) { failures++; console.error('FAIL ' + name, error); }
}
(async () => {
  await fixture.start();
  await check('installed catalogs align in a separate real YAAM instance', async () => {
    for (const id of ['it', 'en']) {
      const pack = JSON.parse(fs.readFileSync(path.join(fixture.home, '.YAAM/lang', id + '.json'), 'utf8'));
      assert.deepEqual(pack.translations, groups[id]);
      assert.equal(Object.keys(pack.translations).at(-1), 'chat_inspiration');
      assert.deepEqual(Object.values(pack.translations).flatMap(Object.keys), scheme);
    }
  });
  const heading = "document.querySelector('#chat-thread .chat-empty h2')?.textContent";
  const inspirationKey = 'What would you love to understand better?';
  await check('new empty chats draw their own localized heading', async () => {
    await fixture.page("document.getElementById('nav-chat').click()");
    await fixture.until(() => fixture.page(heading), 'initial empty chat');
    for (const language of ['it', 'en']) {
      await fixture.page(`YAAM.setLanguage(${JSON.stringify(language)})`);
      const phrases = Object.values(groups[language].chat_inspiration);
      for (const [index, expected] of phrases.entries()) {
        await fixture.page(`(() => {
          const random = Math.random;
          Math.random = () => ${(index + 0.5) / phrases.length};
          try { document.getElementById('chat-new').click(); }
          finally { Math.random = random; }
        })()`);
        assert.equal(await fixture.page(heading), expected);
      }
    }
  });
  for (const language of ['it', 'en', 'it']) await check('real IPC language switch: ' + language, async () => {
    await fixture.page(`YAAM.setLanguage(${JSON.stringify(language)})`);
    await fixture.page(`new Promise(resolve => requestAnimationFrame(resolve))`);
    const value = await fixture.page(`(() => ({ language:document.documentElement.lang,
      taskLabel:(() => {
        const host = document.createElement('template');
        host.innerHTML = YAAMMarkdown.render('- [ ] Notes');
        return host.content.querySelector('input').getAttribute('aria-label');
      })(), archive:t('Archive subagent'), cancelled:t('Cancelled'),
      page:t('Page {{page}} of {{pages}}',{page:2,pages:5}),
      diagnostic:t('Could not parse abc as a number.'),
      detail:YAAMChatNotificationText.errorSummary({detail:'Invalid image URL\\nFile changed during preview'}, t),
      toolErrors:(() => {
        const host = document.createElement('template');
        const tick = String.fromCharCode(96);
        const tool = {type:'tool',title:'Error · mcp__YAAM_manage_chat_sys__test',text:tick+'Invalid image URL'+tick,complete:true};
        host.innerHTML = YAAMLlmOutput.formatChunks([tool,{...tool,title:'Error · external_tool'}]);
        return [...host.content.querySelectorAll('code')].map(el=>el.textContent);
      })(),
      storedToolError:(() => {
        const host = document.createElement('template');
        const fence = String.fromCharCode(96).repeat(3);
        const data = {ok:false,error:'Could not parse $& as a number.',path:'Read'};
        const source = ['<<<YAAM_TOOL:Result · mcp__YAAM_example__check>>>', fence, JSON.stringify(data), fence, '<<<END_YAAM_TOOL>>>'].join('\\n');
        host.innerHTML = YAAMLlmOutput.formatHtml(source);
        return JSON.parse(host.content.querySelector('code').textContent);
      })(),
      toolHeading:(() => {
        const host = document.createElement('template');
        host.innerHTML = YAAMLlmOutput.formatChunks([{type:'tool',title:'Result · Web search',text:'',complete:true}]);
        return host.content.querySelector('summary').textContent;
      })(),
      microphone:YAAMChatDictation.audioInputs([{kind:'audioinput',deviceId:'unlabelled',label:''}])[0].label,
      close:[...document.querySelectorAll('.modal-backdrop button')].map(el=>el.textContent.trim()),
      missing:[...document.querySelectorAll('[data-i18n]')].map(el=>el.getAttribute('data-i18n')).filter(key=>!Object.hasOwn(YAAM.getI18nSync().translations,key))
    }))()`);
    assert.equal(value.language, language);
    assert.equal(await fixture.page(heading), groups[language].chat_inspiration[inspirationKey]);
    assert.equal(value.taskLabel, defaults[language].Task);
    assert.equal(value.detail, [defaults[language]['Invalid image URL'], defaults[language]['File changed during preview']].join('\n'));
    assert.deepEqual(value.toolErrors, [defaults[language]['Invalid image URL'], 'Invalid image URL']);
    assert.deepEqual(value.storedToolError, {ok:false,
      error:defaults[language]['Could not parse {value} as a number.'].replace('{value}', () => '$&'),path:'Read'});
    assert.equal(value.toolHeading, defaults[language]['Result · {tool}'].replace('{tool}',defaults[language]['Web search']));
    assert.equal(value.archive, defaults[language]['Archive subagent']);
    assert.equal(value.cancelled, defaults[language].Cancelled);
    assert.equal(value.page, language === 'it' ? 'Pagina 2 di 5' : 'Page 2 of 5');
    assert.equal(value.microphone, language === 'it' ? 'Microfono 1' : 'Microphone 1');
    assert.equal(value.diagnostic, defaults[language]['Could not parse {value} as a number.'].replace('{value}', 'abc'));
    assert.deepEqual(value.missing, []);
    assert.ok(value.close.length > 5); assert.ok(value.close.every(text => text === defaults[language].Close));
  });
  await check('a conversation with a message shows its thread', async () => {
    await fixture.page(`(async () => {
      const id = 'chat-inspiration-history';
      const saved = await YAAM.saveChat({ id, title: 'Saved conversation',
        messages: [{role:'user', content:'First message'}] });
      if (!saved.ok) throw new Error(saved.error || 'Could not save test chat');
      await YAAMChat.openChat(id);
    })()`);
    assert.match(await fixture.page("document.querySelector('#chat-thread').textContent"), /First message/);
    assert.equal(await fixture.page(heading), undefined);
  });
  await check('native startup and validation dialogs use the selected language', async () => {
    await fixture.page(`YAAM.showError('Settings','{file} is not valid JSON.',{file:'custom.json'})`);
    const dialog = fixture.native.dialogs.at(-1);
    assert.equal(dialog.title, defaults.it.Settings);
    assert.equal(dialog.message, 'custom.json non contiene JSON valido.');
  });
})().catch(error => { failures++; console.error(error); }).finally(() => {
  fixture.win?.destroy(); fixture.cleanup(); fixture.app.exit(failures ? 1 : 0);
});
