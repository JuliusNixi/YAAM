const test = require('node:test');
const assert = require('node:assert/strict');
const { targets, matches, activeQuery } = require('../src/renderer/js/chat-mention-matching');

const files = targets([
  { name: 'report.pdf', path: '/docs/report.pdf', size: 12 },
  { name: 'weekly report.pdf', path: '/docs/weekly report.pdf' },
  { name: 'Résumé 東京.png', path: '/docs/Résumé 東京.png' },
]);

test('targets preserve attachment metadata, deduplicate paths and derive both POSIX and Windows names', () => {
  const source = [
    { path: '/tmp/a.txt', kind: 'file', name: 'a.txt', id: 'first' },
    { path: '/tmp/a.txt', name: 'duplicate.txt', id: 'second' },
    { path: 'C:\\files\\b.txt' },
    { path: '/tmp/folder/' },
  ];
  assert.deepEqual(targets(source), [
    { path: '/tmp/a.txt', name: 'a.txt', kind: 'file', id: 'first', token: '@a.txt' },
    { path: 'C:\\files\\b.txt', name: 'b.txt', token: '@b.txt' },
    { path: '/tmp/folder/', name: 'folder', token: '@folder' },
  ]);
  assert.equal(source[0].token, undefined);
  assert.deepEqual(targets([null, {}, { path: '' }, { path: '/' }, { path: '/a\n.txt' }, { path: '/safe', name: 'bad\u0000.txt' }, { path: '/bad\u202efile' }]), []);
});

test('duplicate basenames require their own full paths and removed targets stop matching', () => {
  const duplicate = targets([{ path: '/one/report.pdf' }, { path: '/two/report.pdf' }]);
  assert.deepEqual(duplicate.map(item => item.token), ['@/one/report.pdf', '@/two/report.pdf']);
  const text = '@report.pdf @/one/report.pdf @/two/report.pdf';
  assert.deepEqual(matches(text, duplicate).map(match => match.item.path), ['/one/report.pdf', '/two/report.pdf']);
  assert.deepEqual(matches(text, []), []);
  assert.deepEqual(matches(text, targets([{ path: '/one/report.pdf' }])).map(match => match.token), ['@report.pdf', '@/one/report.pdf']);
});

test('matching recognizes filename and path aliases, Unicode and spaces with exact textarea ranges', () => {
  const text = '🐬 Vedi @weekly report.pdf e @Résumé 東京.png, poi @/docs/report.pdf.';
  const found = matches(text, files);
  assert.deepEqual(found.map(match => match.token), ['@weekly report.pdf', '@Résumé 東京.png', '@/docs/report.pdf']);
  for (const match of found) assert.equal(text.slice(match.start, match.end), match.token);
  assert.equal(found[0].start, text.indexOf('@'));
  assert.equal(found[2].item.size, 12);
  assert.deepEqual(matches('@REPORT.pdf', files), []);
});

test('boundaries reject emails, paths, word fragments and extension prefixes', () => {
  for (const text of [
    'name@report.pdf', 'é@report.pdf', '𐐀@report.pdf', 'x.@report.pdf', 'x+@report.pdf',
    '/@report.pdf', '\\@report.pdf', 'prefix-@report.pdf', '@@report.pdf',
    '@report.pdf.bak', '@report.pdf...bak', '@report.pdf2', '@report.pdf_backup',
    '@report.pdf/other', '@report.pdf\\other', '@report.pdf-old', '@report.pdf@host',
  ]) assert.deepEqual(matches(text, files), [], text);
  const text = '(@report.pdf), “@report.pdf”; @report.pdf. @report.pdf...';
  assert.equal(matches(text, files).length, 4);
  assert.equal(matches('@report.pdf.', files).length, 1);
});

test('longest literal tokens win without overlaps or interpreting HTML and regex characters', () => {
  const special = targets([
    { path: '/a/report' }, { path: '/a/report final.txt' },
    { path: '/a/[x](a)+.txt' }, { name: '<img onerror=run>.txt', path: '/a/html-name' },
  ]);
  const text = '@report final.txt @report @[x](a)+.txt @<img onerror=run>.txt';
  const found = matches(text, special);
  assert.deepEqual(found.map(match => match.token), ['@report final.txt', '@report', '@[x](a)+.txt', '@<img onerror=run>.txt']);
  for (let i = 1; i < found.length; i++) assert.ok(found[i].start >= found[i - 1].end);
});

test('active queries filter case-insensitively by name/path and support spaces and Unicode', () => {
  assert.deepEqual(activeQuery('Compare @', 9, files).items, files);
  assert.deepEqual(activeQuery('Compare @WEEKLY re', 18, files).items.map(item => item.name), ['weekly report.pdf']);
  assert.deepEqual(activeQuery('@東京', 3, files).items.map(item => item.name), ['Résumé 東京.png']);
  assert.deepEqual(activeQuery('@/DOCS/wee', 10, files).items.map(item => item.name), ['weekly report.pdf']);
  assert.deepEqual(activeQuery('@unknown', 8, files).items, []);
  const ranked = activeQuery('@report', 7, files);
  assert.deepEqual(ranked.items.map(item => item.name), ['report.pdf', 'weekly report.pdf']);
});

test('active query replacement covers a whole existing mention when the caret is inside it', () => {
  const text = 'Vedi @weekly report.pdf, grazie';
  const caret = text.indexOf('report') + 2;
  const query = activeQuery(text, caret, files);
  assert.equal(query.start, 5);
  assert.equal(query.end, text.indexOf(','));
  assert.equal(query.query, 'weekly re');
  assert.equal(text.slice(0, query.start) + query.items[0].token + text.slice(query.end), text);
  assert.equal(activeQuery(text, query.start, files), null);
});

test('choosing a mention does not reopen suggestions after its trailing space or subsequent prose', () => {
  for (const text of ['@report.pdf ', '@weekly report.pdf ', '@report.pdf and then', '@report.pdf, then', '@report.pdf\n', 'person@report', '/@report', '@report\nother']) {
    assert.equal(activeQuery(text, text.length, files), null, text);
  }
  const text = '@report.pdf @week';
  const query = activeQuery(text, text.length, files);
  assert.equal(query.start, text.lastIndexOf('@'));
  assert.deepEqual(query.items.map(item => item.name), ['weekly report.pdf']);
});

test('duplicate-name suggestions use distinct insertion tokens and literal embedded at signs remain valid', () => {
  const duplicate = targets([{ path: '/one/report.pdf' }, { path: '/two/report.pdf' }, { path: '/docs/a@b.txt' }]);
  assert.deepEqual(activeQuery('@report', 7, duplicate).items.map(item => item.token), ['@/one/report.pdf', '@/two/report.pdf']);
  assert.equal(activeQuery('@/two/rep', 9, duplicate).items[0].path, '/two/report.pdf');
  const literal = activeQuery('@a@b', 4, duplicate);
  assert.equal(literal.start, 0);
  assert.equal(literal.items[0].token, '@a@b.txt');
  assert.equal(matches('@a@b.txt', duplicate)[0].token, '@a@b.txt');
});

const chat = (chatId, name, extra = {}) => ({ kind: 'chat', chatId, name, path: `chat:${chatId}`, ...extra });

test('chat targets keep identifiers and metadata while colliding files use their full paths', () => {
  const source = [
    { name: 'DELFINO', path: '/one/DELFINO' },
    chat('uuid-1', 'delfino', { title: 'Delfini felici', color: '#2F81BC' }),
    { name: 'delfino', path: '/two/delfino' },
    { name: 'report.pdf', path: '/one/report.pdf' },
    { name: 'report.pdf', path: '/two/report.pdf' },
  ];
  const prepared = targets(source);
  assert.deepEqual(prepared.map(item => item.token), ['@/one/DELFINO', '@delfino', '@/two/delfino', '@/one/report.pdf', '@/two/report.pdf']);
  assert.deepEqual(prepared[1], { ...source[1], color: '#2f81bc', token: '@delfino' });
  assert.equal(source[1].color, '#2F81BC');
  assert.equal(source[1].token, undefined);
  assert.equal(activeQuery('@DELFINO', 8, prepared).items[0].chatId, 'uuid-1');
  const found = matches('@DELFINO @delfino @/one/DELFINO @/two/delfino @report.pdf @/two/report.pdf', prepared);
  assert.deepEqual(found.map(match => match.item.path), ['chat:uuid-1', 'chat:uuid-1', '/one/DELFINO', '/two/delfino', '/two/report.pdf']);
  assert.deepEqual(found.slice(0, 2).map(match => match.token), ['@DELFINO', '@delfino']);
  assert.deepEqual(matches('@/one/delfino', prepared), []);
});

test('chat identifier matching preserves Unicode UTF-16 offsets and prefers complete longest identifiers', () => {
  const prepared = targets([
    chat('uuid-1', 'delfino'), chat('uuid-2', 'delfino2'),
    chat('uuid-3', 'βίδρα2'), chat('uuid-4', '青い鯨3'), chat('uuid-5', 'Caffè4'),
    chat('uuid-6', '𐐀5'),
  ]);
  const text = '🐬 @DELFINO2, @delfino. @ΒΊΔΡΑ2! (@青い鯨3), @CAFFÈ4; @𐐨5 @chat:uuid-1';
  const found = matches(text, prepared);
  assert.deepEqual(found.map(match => match.item.chatId), ['uuid-2', 'uuid-1', 'uuid-3', 'uuid-4', 'uuid-5', 'uuid-6', 'uuid-1']);
  for (const match of found) assert.equal(text.slice(match.start, match.end), match.token);
  assert.equal(found[0].start, 3);
  assert.equal(found[5].end - found[5].start, 4);
});

test('chat mentions reject emails, paths, prefixes and suffixes without consuming ordinary prose', () => {
  const prepared = targets([chat('uuid-1', 'delfino')]);
  for (const text of ['person@delfino', '𐐀@delfino', 'a+@delfino', '/@delfino', '@@delfino', '@delfino2', '@delfino_blu', '@delfino.txt', '@delfino...txt', '@delfino/path', '@delfino@host', '@delfino-blue']) {
    assert.deepEqual(matches(text, prepared), [], text);
  }
  const text = 'Consulta @DELFINO, poi scrivi il riepilogo.';
  assert.equal(matches(text, prepared).length, 1);
  assert.equal(activeQuery(text, text.length, prepared), null);
  assert.equal(activeQuery('person@delf', 11, prepared), null);
  assert.equal(activeQuery('@delfino ', 9, prepared), null);
});

test('chat suggestions search identifiers and titles and replace a selected identifier as a whole', () => {
  const prepared = targets([
    chat('uuid-1', 'delfino2', { title: 'Ricerca su mammiferi marini' }),
    chat('uuid-2', 'balena', { title: 'Il report di settembre' }),
    { name: 'report.pdf', path: '/docs/report.pdf' },
  ]);
  assert.deepEqual(activeQuery('@mammiferi MARINI', 18, prepared).items.map(item => item.chatId), ['uuid-1']);
  assert.deepEqual(activeQuery('@DELFINO', 8, prepared).items.map(item => item.token), ['@delfino2']);
  assert.deepEqual(activeQuery('@report', 7, prepared).items.map(item => item.name), ['report.pdf', 'balena']);
  const text = 'Rivedi @DELFINO2, grazie';
  const query = activeQuery(text, text.indexOf('FINO') + 2, prepared);
  assert.equal(query.start, 7);
  assert.equal(query.end, text.indexOf(','));
  assert.equal(query.items[0].token, '@delfino2');
  assert.equal(activeQuery('@missing', 8, prepared).items.length, 0);
});

test('only supplied chat targets match, and removing or renaming a target drops stale identifiers', () => {
  const included = targets([chat('other-chat', 'balena', { title: 'Altra chat' })]);
  assert.deepEqual(matches('@delfino @balena @chat:current-chat @chat:other-chat', included).map(match => match.item.chatId), ['other-chat', 'other-chat']);
  assert.deepEqual(activeQuery('@delfino', 8, included).items, []);
  assert.deepEqual(matches('@balena', targets([])), []);
  const renamed = targets([chat('other-chat', 'orca')]);
  assert.deepEqual(matches('@balena @orca @chat:other-chat', renamed).map(match => match.token), ['@orca', '@chat:other-chat']);
});

test('malformed chat identities are ignored and unsafe colors cannot become CSS', () => {
  assert.deepEqual(targets([
    { kind: 'chat', name: 'delfino', path: 'chat:uuid-1' },
    chat('uuid-1', 'delfino', { path: '/not-a-chat' }),
    chat('', 'delfino'), chat('uuid-1', ''), chat('uuid-1', 'bad\u202ename'),
  ]), []);
  const prepared = targets([
    chat('uuid-1', 'delfino', { color: 'red; background: url(https://example.invalid)' }),
    chat('uuid-2', 'balena', { color: '#fff' }),
    chat('uuid-3', 'orca', { color: '#D34F4F' }),
  ]);
  assert.equal(prepared[0].color, undefined);
  assert.equal(prepared[1].color, undefined);
  assert.equal(prepared[2].color, '#d34f4f');
});

test('typed chat IDs resolve exactly, including alongside a file named after the ID', () => {
  const id = 'chat-Test-123';
  const file = { name: id, path: `files/${id}` };
  const items = targets([file, chat(id, 'Balena')]);
  const source = `@${id}:read, @chat:${id} @${file.path} @chat-test-123 x@${id} @${id}.bak`;
  assert.deepEqual(matches(source, items).map(match => match.item.path), [`chat:${id}`, `chat:${id}`, file.path]);
  assert.equal(activeQuery(`@${id}`, id.length + 1, items).items[0].chatId, id);

  const legacy = targets([chat('other', 'Whale'), chat('second', 'Other')]);
  assert.deepEqual(matches('@other @chat:other', legacy).map(match => match.item.chatId), ['second', 'other']);
});

test('autocomplete continues through a space when a shorter filename is already a tag', () => {
  const items = targets([{ path: 'files/report' }, { path: 'files/report final.txt' }]);
  const query = activeQuery('@report fi', 10, items);
  assert.deepEqual(query.items.map(item => item.name), ['report final.txt']);
  assert.equal(activeQuery('@report is ready', 16, items), null);
});
