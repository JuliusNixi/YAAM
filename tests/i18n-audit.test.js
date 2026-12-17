const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const { audit } = require('../scripts/i18n-audit');
const { interpolate, translateMessage, loadLanguages, bootstrapTranslations } = require('../src/shared/i18n');
const scheme = require('../src/i18n/scheme.json');
const defaults = require('./flat-translations.cjs');
const groups = require('../src/i18n/default-translations.json');

test('all application catalog references exist, catalogs align, placeholders agree, and no obsolete labels remain', () => {
  assert.deepEqual(audit().errors, []);
});

test('interpolation is single-pass, handles double braces, and preserves literal replacement values', () => {
  assert.equal(interpolate('Page {{page}} of {{pages}}', { page: 1, pages: 3 }), 'Page 1 of 3');
  assert.equal(interpolate('{name} / {other}', { name: '{other} $&', other: 'B' }), '{other} $& / B');
  assert.equal(interpolate('{unknown}', {}), '{unknown}');
});

test('formatted engine diagnostics use catalog templates without translating embedded values or foreign output', () => {
  const table = { 'Could not parse {value} as a number.': 'Impossibile interpretare {value} come numero.',
    'Invalid module {name}.': 'Modulo {name} non valido.', 'Check {x} against {x}.': 'Verifica {x} rispetto a {x}.' };
  assert.equal(translateMessage('Could not parse {name} $& as a number.', table), 'Impossibile interpretare {name} $& come numero.');
  assert.equal(translateMessage('Invalid module A.B[3].', table), 'Modulo A.B[3] non valido.');
  assert.equal(translateMessage('Provider says: Invalid module A.', table), 'Provider says: Invalid module A.');
  assert.equal(translateMessage('Check first against second.', table), 'Check first against second.');
  assert.equal(translateMessage('My own document', table), 'My own document');
});

test('native waiting receipts and multiline YAAM diagnostics translate without changing arguments', () => {
  const { toolDiagnostic } = require('../src/shared/i18n-message');
  const path = '/demo/{name}-$&';
  const original = { granted: false, message: 'Necessito di accesso read a ' + path + '.', paths: [path] };
  const chunk = { type: 'tool', title: 'Result · mcp__YAAM_example__check',
    text: '```json\n' + JSON.stringify(original) + '\n```' };
  assert.deepEqual(JSON.parse(toolDiagnostic(chunk, key => translateMessage(key, defaults.en))),
    { ...original, message: 'I need read access to ' + path + '.' });
  const key = "YAAM's required MCP servers cannot start: Python {python} cannot load the MCP v2 dependency. Install it with:\n{install}\n\n{error}";
  const vars = { python: path, install: 'demo {error}', error: 'output from provider' };
  assert.equal(translateMessage(interpolate(key, vars), defaults.it), interpolate(defaults.it[key], vars));
});

async function temporaryHome(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'YAAM-i18n-audit-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const dir = path.join(home, '.YAAM/lang'); await fs.mkdir(dir, { recursive: true });
  return { home, dir };
}

test('language lookup supplies new labels and honors overrides across repeated loads', async t => {
  const { home, dir } = await temporaryHome(t);
  for (const language of ['en', 'it']) await fs.writeFile(path.join(dir, language + '.json'), JSON.stringify({
    lang_name: language, translations: { Stop: language === 'it' ? 'Ferma tu' : 'Halt', obsolete: 'old', Send: 'Custom {not-a-slot}', Open: '  ', 'Page {{page}} of {{pages}}': '{pages}' },
  }));
  for (let round = 0; round < 2; round++) {
    const loaded = await loadLanguages(home); assert.equal(loaded.ok, true);
    for (const language of loaded.languages) {
      assert.deepEqual(Object.keys(language.translations), scheme);
      assert.equal(language.translations.Open, defaults[language.id].Open);
      assert.equal(language.translations['Page {{page}} of {{pages}}'], defaults[language.id]['Page {{page}} of {{pages}}']);
      assert.equal(language.translations.Send, 'Custom {not-a-slot}');
      assert.equal(language.translations.obsolete, undefined);
      assert.equal(language.translations['Archive subagent'], defaults[language.id]['Archive subagent']);
    }
  }
});

test('installed audit detects misplaced, duplicate, missing and malformed grouped labels', async t => {
  const { dir } = await temporaryHome(t);
  await fs.writeFile(path.join(dir, 'scheme.json'), JSON.stringify(scheme));
  await fs.writeFile(path.join(dir, 'it.json'), JSON.stringify({ lang_name: 'Italiano', translations: groups.it }));
  const translations = structuredClone(groups.en);
  translations.ui_common.Send = translations.chat_composer.Send;
  delete translations.ui_menus.View;
  const page = 'Page {{page}} of {{pages}}';
  translations.previews[page] = 'Page {{page}}';
  // The waiting phrases of a running answer, with the first one moved last.
  const [firstPhrase, ...otherPhrases] = Object.entries(translations.chat_thinking);
  translations.chat_thinking = Object.fromEntries([...otherPhrases, firstPhrase]);
  const pack = JSON.stringify({ lang_name: 'English', translations }).replace('"Send":"Send"', '"Send":"First","Send":"Send"');
  await fs.writeFile(path.join(dir, 'en.json'), pack);
  const { errors } = audit({ langDir: dir });
  for (const diagnostic of ['duplicate JSON key: Send', 'duplicate translation key: Send', 'empty/missing View',
    'translation keys/order differ in group ui_common', 'catalog keys/order differ from schema', 'placeholder mismatch: ' + page,
    'translation keys/order differ in group chat_thinking', 'chat_thinking must contain all the phrases of a running answer in order']) {
    assert.ok(errors.includes('en.json: ' + diagnostic), diagnostic);
  }
  assert.ok(!errors.some(error => error.startsWith('it.json: chat_thinking')), 'the intact catalog passes');
});

test('invalid translation object returns a validation error instead of crashing alignment', async t => {
  const { home, dir } = await temporaryHome(t);
  await fs.writeFile(path.join(dir, 'it.json'), JSON.stringify({ lang_name: 'Italiano', translations: null }));
  const result = await loadLanguages(home); assert.equal(result.ok, false);
  assert.match(result.reason, /translations/);
});

test('a legacy phrase override survives catalog installation and later loads leave the file intact', async t => {
  const { home, dir } = await temporaryHome(t);
  const file = path.join(dir, 'it.json');
  const key = 'Which detail makes you curious?';
  const text = 'Quale dettaglio vorresti esplorare?';
  await fs.writeFile(file, JSON.stringify({ lang_name: 'Italiano', translations: { [key]: text } }));
  const first = await loadLanguages(home);
  assert.equal(first.languages.find(pack => pack.id === 'it').translations[key], text);
  const saved = await fs.readFile(file, 'utf8');
  const { translations } = JSON.parse(saved);
  assert.deepEqual(Object.keys(Object.assign({}, ...Object.values(translations))), scheme);
  assert.equal(translations.chat_inspiration[key], text);
  assert.equal((await bootstrapTranslations(home, 'it'))[key], text);
  await loadLanguages(home);
  assert.equal(await fs.readFile(file, 'utf8'), saved);
});

test('startup diagnostics use the saved language even when its catalog is corrupt', async t => {
  const { home, dir } = await temporaryHome(t);
  await fs.writeFile(path.join(home, '.YAAM/YAAM-general-settings.json'), JSON.stringify({ language: 'it' }));
  await fs.writeFile(path.join(dir, 'it.json'), '{broken');
  const table = await bootstrapTranslations(home, 'en');
  const result = await loadLanguages(home, (key, vars) => translateMessage(key, table, vars));
  assert.equal(result.reason, 'it.json non contiene JSON valido.');
  assert.equal(table['The language files are invalid.'], defaults.it['The language files are invalid.']);
});

test('renderer updates text, native titles, alt text and document language when the catalog changes', async () => {
  const dom = new JSDOM('<html><body><span data-i18n="Cancelled"></span><button data-i18n-title="Archive subagent"></button><img data-i18n-alt="Preview"></body></html>', { runScripts: 'outside-only' });
  let language = 'it'; dom.window.YAAM = { getI18nSync: () => ({ language, translations: defaults[language] }) };
  dom.window.YAAMI18nMessage = { translateMessage };
  vm.runInContext(await fs.readFile(path.join(__dirname, '../src/renderer/js/i18n-ui.js'), 'utf8'), dom.getInternalVMContext());
  for (const selected of ['it', 'en']) {
    language = selected; dom.window.dispatchEvent(new dom.window.Event('YAAM:language-changed'));
    assert.equal(dom.window.document.documentElement.lang, selected);
    assert.equal(dom.window.document.querySelector('span').textContent, defaults[selected].Cancelled);
    assert.equal(dom.window.document.querySelector('button').title, defaults[selected]['Archive subagent']);
    assert.equal(dom.window.document.querySelector('img').alt, defaults[selected].Preview);
    assert.equal(dom.window.t('Page {{page}} of {{pages}}', { page: 2, pages: 9 }), selected === 'it' ? 'Pagina 2 di 9' : 'Page 2 of 9');
  }
  dom.window.close();
});

test('chat labels copy translations once per revision and refresh after either language change path', async t => {
  const listeners = new Map();
  let api, reads = 0, copies = 0;
  let payload = { language: 'it', translations: { Cancelled: 'Annullato' } };
  vm.runInNewContext(await fs.readFile(path.join(__dirname, '../src/main/preload.js'), 'utf8'), {
    process: { platform: process.platform },
    require: () => ({ contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } },
      ipcRenderer: { on: (name, listener) => listeners.set(name, listener),
        sendSync: () => { reads++; return payload; }, invoke: async () => payload } }),
  });
  const dom = new JSDOM('<html><body></body></html>', { runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  dom.window.YAAM = { getI18nRevision: api.getI18nRevision,
    getI18nSync: () => { copies++; return structuredClone(api.getI18nSync()); } };
  vm.runInContext(await fs.readFile(path.join(__dirname, '../src/renderer/js/i18n-ui.js'), 'utf8'), dom.getInternalVMContext());
  for (let i = 0; i < 5000; i++) assert.equal(dom.window.t('Cancelled'), 'Annullato');
  assert.equal(reads, 1);
  assert.equal(copies, 1, 'thousands of labels must not clone the catalog thousands of times');
  payload = { language: 'en', translations: { Cancelled: 'Cancelled' } };
  listeners.get('i18n:changed')();
  assert.equal(dom.window.t('Cancelled'), 'Cancelled');
  assert.equal(reads, 2);
  assert.equal(copies, 2);
  payload = { language: 'it', translations: { Cancelled: 'Personalizzato' } };
  await api.setLanguage('it');
  assert.equal(dom.window.t('Cancelled'), 'Personalizzato');
  assert.equal(reads, 2, 'the returned settings payload is already current');
});
