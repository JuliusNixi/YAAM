const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { createPreviewFileWatches, MISSING_FILE_KEY } = require('../src/main/preview-file-watch');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
  const end = Date.now() + 3000;
  while (!check()) { if (Date.now() > end) assert.fail('Missing filesystem notification'); await pause(10); }
}
async function fixture(t) {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'YAAM-preview-watch-'));
  const source = path.join(root, 'file.txt'); await fs.promises.writeFile(source, 'Fixture');
  const owner = new EventEmitter(), messages = []; owner.send = (channel, event) => messages.push({channel, ...event});
  const service = createPreviewFileWatches({debounceMs:5});
  t.after(() => { service.close(); return fs.promises.rm(root, {recursive:true, force:true}); });
  return {root, source, owner, messages, service};
}
test('loaded previews invalidate on deletion and rename; tickets belong to their renderer', async t => {
  for (const rename of [false, true]) {
    const f = await fixture(t), id = f.service.track(f.owner, f.source);
    f.service.activate({}, id); f.service.release({}, id);
    f.service.activate(f.owner, id);
    await pause(15);
    if (rename) await fs.promises.rename(f.source, f.source + '.moved'); else await fs.promises.unlink(f.source);
    await until(() => f.messages.length);
    assert.deepEqual(f.messages, [{channel:'preview:file-missing', id, errorKey:MISSING_FILE_KEY}]);
  }
});
test('deletion between read and listener activation is reported, including a removed parent', async t => {
  const f = await fixture(t), id = f.service.track(f.owner, f.source);
  await fs.promises.rm(f.root, {recursive:true});
  f.service.activate(f.owner, id);
  await until(() => f.messages.length);
  assert.equal(f.messages[0].errorKey, MISSING_FILE_KEY);
});
test('deleting the canonical target of an authorized symlink invalidates its preview', async t => {
  const f = await fixture(t), directory = path.join(f.root, 'links');
  await fs.promises.mkdir(directory);
  const link = path.join(directory, 'alias.txt'); await fs.promises.symlink(f.source, link);
  const id = f.service.track(f.owner, link, f.source); f.service.activate(f.owner, id);
  await pause(15); await fs.promises.unlink(f.source);
  await until(() => f.messages.length);
  assert.equal(f.messages[0].id, id);
});
test('watchers share directories, release on close/navigation and never poll', async t => {
  const f = await fixture(t); let opened = 0, closed = 0, stats = 0;
  const service = createPreviewFileWatches({fileSystem:{
    promises:{stat:async source => { stats++; return fs.promises.stat(source); }},
    watch:() => { opened++; return {on(){}, close(){closed++;}}; },
  }});
  t.after(() => service.close());
  const first = service.track(f.owner, f.source), second = service.track(f.owner, f.source);
  assert.equal(opened, 0);
  service.activate(f.owner, first); service.activate(f.owner, second);
  await pause(30); assert.equal(opened, 1); assert.equal(stats, 2);
  service.release(f.owner, first); assert.equal(closed, 0);
  f.owner.emit('did-start-navigation', {}, '', false, true); assert.equal(closed, 1);
  await pause(30); assert.equal(stats, 2);
});
test('filesystem changes during an in-flight stat trigger another check', async t => {
  const f = await fixture(t); let changed, release, calls = 0;
  const service = createPreviewFileWatches({debounceMs:1, fileSystem:{
    promises:{stat:async () => {
      if (++calls === 1) return new Promise(resolve => { release = () => resolve({isFile:()=>true}); });
      throw Object.assign(new Error('Deleted'), {code:'ENOENT'});
    }},
    watch:(_source, _options, callback) => { changed = callback; return {on(){}, close(){}}; },
  }});
  t.after(() => service.close());
  const id = service.track(f.owner, f.source); service.activate(f.owner, id);
  changed(); await pause(10); release();
  await until(() => f.messages.length);
  assert.equal(calls, 2);
});
