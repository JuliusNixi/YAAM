/* Real main/preload/renderer with a missing or partially restored ~/.YAAM.
 * Run both cases in separate Electron processes:
 *   electron tests/first-start.electron.cjs
 *   electron tests/first-start.electron.cjs --partial
 * Only the fixture's temporary home is changed; the user's home is untouched.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { launch } = require('./code-editor-app.cjs');
const { validateTranslationFile } = require('../src/shared/i18n');
const { defaultSettings, validateGeneralSettings } = require('../src/shared/general-settings');
const scheme = require('../src/i18n/scheme.json');
const defaults = require('../src/i18n/default-translations.json');
const partial = process.argv.includes('--partial');
const customLabel = 'Archivia assistente personalizzato';
let customPack;
let restoredSettings;
const fixture = launch({ beforeMain({ scratch, home }) {
  // launch() normally seeds catalogs and preferences. Remove those before the
  // real main process loads so this exercises its first-run initialization.
  assert.equal(home, path.join(scratch, 'home'));
  const dir = path.join(home, '.YAAM');
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(fs.existsSync(dir), false);
  if (!partial) return;

  fs.mkdirSync(path.join(dir, 'lang'), { recursive: true });
  customPack = JSON.stringify({ lang_name: 'Italiano personalizzato', translations:
    { ...defaults.it, subagents: { ...defaults.it.subagents, 'Archive subagent': customLabel } }
  }, null, 2) + '\n';
  fs.writeFileSync(path.join(dir, 'lang', 'it.json'), customPack);
  restoredSettings = { ...defaultSettings('it'), theme: 'light', uiScale: 1.25, notifications: 'never' };
  fs.writeFileSync(path.join(dir, 'YAAM-general-settings.json'), JSON.stringify(restoredSettings));
} });
let failures = 0;
async function check(name, run) {
  try { await run(); console.log('PASS ' + name); }
  catch (error) { failures++; console.error('FAIL ' + name, error); }
}
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
(async () => {
  await fixture.start();
  const dir = path.join(fixture.home, '.YAAM');
  await check((partial ? 'partial restore' : 'first start') + ' creates valid bundled catalogs and schema', async () => {
    assert.deepEqual(readJson(path.join(dir, 'lang', 'scheme.json')), scheme);
    for (const language of ['en', 'it']) {
      const file = path.join(dir, 'lang', language + '.json');
      const pack = readJson(file);
      assert.equal(validateTranslationFile(pack, scheme, file), null);
      const expected = { ...defaults[language] };
      if (partial && language === 'it') expected.subagents = { ...expected.subagents, 'Archive subagent': customLabel };
      assert.deepEqual(pack.translations, expected);
    }
    if (partial) assert.equal(fs.readFileSync(path.join(dir, 'lang', 'it.json'), 'utf8'), customPack);
  });
  await check('both chat word lists are installed from the bundle', async () => {
    for (const language of ['en', 'it']) {
      const name = 'chat-words.' + language + '.txt';
      assert.equal(fs.readFileSync(path.join(dir, 'lang', name), 'utf8'),
        fs.readFileSync(path.join(__dirname, '../src/i18n', name), 'utf8'));
    }
  });
  await check('valid preferences are persisted and delivered through the real preload', async () => {
    const saved = readJson(path.join(dir, 'YAAM-general-settings.json'));
    assert.equal(validateGeneralSettings(saved, new Set(['en', 'it'])), true);
    const expected = restoredSettings || defaultSettings('en');
    for (const key of Object.keys(expected).filter(key => key !== 'recentProjects')) {
      assert.deepEqual(saved[key], expected[key], key);
    }
    assert.equal(saved.recentProjects[0].path, fixture.project);
    assert.deepEqual(await fixture.page('YAAM.getSettings()'), saved);
    const catalog = await fixture.page('YAAM.getI18nSync()');
    assert.deepEqual(catalog.languages.map(language => language.id).sort(), ['en', 'it']);
    assert.equal(catalog.language, expected.language);
    assert.equal(catalog.translations['Archive subagent'], partial ? customLabel : defaults.en.subagents['Archive subagent']);
    assert.equal(await fixture.page('document.documentElement.lang'), expected.language);
  });
  await check('startup opens the real project page without error dialogs', async () => {
    assert.equal(await fixture.page('Boolean(window.YAAMCode && window.saveWorkflowProject)'), true);
    assert.deepEqual(fixture.native.dialogs.filter(dialog => dialog.type === 'error'), []);
  });
  if (process.platform === 'win32') {
    await check('changing the YAAM theme updates the Windows frame and menu in the open project', async () => {
      const { nativeTheme, Menu } = require('electron');
      for (const theme of ['dark', 'light']) {
        await fixture.page(`YAAM.setTheme(${JSON.stringify(theme)})`);
        await fixture.until(() => fixture.page(`document.documentElement.dataset.theme === ${JSON.stringify(theme)}`), 'frame theme');
        assert.equal(nativeTheme.themeSource, theme);
        assert.equal(fixture.win.isMenuBarVisible(), false);
        assert.ok(Menu.getApplicationMenu().getMenuItemById('File').submenu.items[0].enabled);
        assert.ok(await fixture.page(`(() => {
          const frame = document.querySelector('.window-chrome');
          return frame.querySelector('.window-caption').offsetHeight > 0
            && frame.querySelectorAll('[role="menuitem"]').length === 4
            && getComputedStyle(frame).backgroundColor === getComputedStyle(document.body).backgroundColor;
        })()`));
      }
    });
  }
})().catch(error => { failures++; console.error(error); }).finally(() => {
  fixture.win?.destroy(); fixture.cleanup(); fixture.app.exit(failures ? 1 : 0);
});
