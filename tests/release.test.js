const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { root, manifest, safeFile, sourceFiles, repositoryFiles, appFiles } = require('../packaging/files.cjs');
const { names } = require('../packaging/checksums.cjs');
const { windowsAppId } = require('../src/main/desktop-identity');

test('Linux can inventory its running process before quitting', { skip: process.platform !== 'linux' }, async () => {
  const { createAppProcesses } = require('../src/main/app-processes');
  await createAppProcesses({ env: { ...process.env } }).capture();
});

test('Windows uses its isolated bundled interpreter for process snapshots', async () => {
  const { createAppProcesses } = require('../src/main/app-processes');
  const snapshots = [];
  const tracker = createAppProcesses({ pid: 37, platform: 'win32', python: 'packaged-python.exe', env: {},
    command: async (file, args, options) => {
      assert.equal(file, 'packaged-python.exe');
      assert.deepEqual(args.slice(0, 2), ['-I', '-B']);
      assert.equal(path.basename(args[2]), 'windows_processes.py');
      assert.ok(fs.statSync(args[2]).isFile());
      assert.equal(options.env.YAAM_PROCESS_OWNER, undefined);
      snapshots.push(options.timeout);
      return { stdout: '[{"ProcessId":37,"ParentProcessId":1,"CreationDate":12.5}]' };
    } });
  await tracker.capture();
  await tracker.stop();
  assert.equal(snapshots.length, 2);
  assert.ok(snapshots.every(timeout => timeout > 1000 && timeout <= 3500));
});

test('only explicit release inputs are selected, with no machine-specific files', () => {
  const sources = sourceFiles();
  assert.equal(sources.length, new Set(sources.map(key => key.toLowerCase())).size);
  for (const filename of ['package-lock.json', '.github/workflows/release.yml', 'LICENSE',
    'README.md', 'docs/yaam-chat.png', 'packaging/build.cjs', 'packaging/smoke.cjs', 'packaging/verify.cjs']) {
    assert.ok(sources.includes(filename), filename);
  }
  for (const filename of sources) {
    assert.doesNotMatch(filename, /^(?:node_modules|tests? files |testdev2|\.release|dist)\b|\.env$|__pycache__|\.venv/i);
  }
  for (const filename of ['engine/../private.py', 'src/main/.env', 'src/YAAM-data/local.js',
    'src/node_modules/dep/main.js', 'src/assets/icons/Tests Files YAAM/private.svg',
    'src/main/secret.key', 'src/main/x.tmp.js', 'testdev2/config.json', 'engine/.venv/lib/module.py']) {
    assert.throws(() => safeFile(root, filename), /Excluded|Unexpected/);
  }
  assert.equal(manifest.license, 'AGPL-3.0-only');
  assert.equal(require('../package-lock.json').version, manifest.version);
  assert.equal(require('../package-lock.json').packages[''].version, manifest.version);
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  const { applicationVersion, versionLabel } = require('../src/shared/app-version');
  assert.equal(applicationVersion(), manifest.version);
  assert.equal(versionLabel(), manifest.yaamReleaseChannel
    ? `${manifest.version} (${manifest.yaamReleaseChannel})` : manifest.version);
  assert.ok(!manifest.yaamBundledRuntime);
});

test('development sources belong in Git, with local reports outside both manifests', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yaam-sources-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const release = sourceFiles();
  const development = ['tests/example.test.js', 'scripts/probe_example.py', 'docs/testing.md',
    'tests/fixtures/example.json', 'tests/helpers/example.js'];
  const ignored = ['docs/evidence/session.json', 'docs/run-smoke.json', 'tests/.secrets.js',
    'scripts/private.tmp.py', 'testdev2/private.py', 'Tests Files YAAM/chat.json'];
  for (const filename of [...release, ...development, ...ignored]) {
    const file = path.join(dir, filename);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
  }
  assert.deepEqual(sourceFiles(dir), release);
  assert.deepEqual(repositoryFiles(dir), [...release, ...development].sort());
});

test('the README links the five versioned downloads and its illustration', () => {
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  const prefix = 'https://github.com/JuliusNixi/YAAM/releases/download/v' + manifest.version + '/';
  for (const name of names) assert.ok(readme.includes('](' + prefix + name + ')'), name);
  assert.ok(readme.includes('](' + prefix + 'SHA256SUMS)'));
  assert.ok(readme.includes('YAAM ' + require('../src/shared/app-version').versionLabel()));
  assert.ok(readme.includes('](docs/yaam-chat.png)'));
});

test('release selection refuses symbolic links even through a parent directory', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'yaam-manifest-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.mkdirSync(path.join(base, 'src'));
  fs.mkdirSync(path.join(base, 'private'));
  fs.writeFileSync(path.join(base, 'private', 'file.js'), 'sample');
  fs.symlinkSync(path.join(base, 'private'), path.join(base, 'src/main'), 'junction');
  assert.throws(() => safeFile(base, 'src/main/file.js'), /Not a regular source/);
});

test('runtime includes generated styles and native worker inputs, excluding build tools', () => {
  if (!fs.existsSync(path.join(root, 'src/renderer/styles.css'))) {
    assert.throws(() => appFiles(), /styles\.css/);
    return;
  }
  const files = appFiles();
  for (const name of [manifest.main, 'src/renderer/styles.css', 'src/renderer/chat-terminals.css',
    'engine/__main__.py', 'engine/service.py', 'engine/rendering/document-adapter.cjs',
    'src/i18n/default-translations.json', 'src/renderer/vendor/katex/katex.min.js', 'LICENSE']) {
    assert.ok(files.includes(name), name);
  }
  for (const name of files) assert.doesNotMatch(name, /^(?:tests|docs|scripts|packaging|\.github)\/|requirements.*\.txt$|app\.css$/);
});

test('all installer targets use the release version, lock dependencies and register the Windows app ID', () => {
  const windows = fs.readFileSync(path.join(root, 'packaging/windows.iss'), 'utf8');
  assert.ok(windows.includes('AppId=' + windowsAppId + '\n'));
  assert.ok(windows.includes('AppUserModelID: "' + windowsAppId + '"'));
  assert.equal(names.length, 5);
  for (const name of names) assert.ok(name.startsWith('YAAM-' + manifest.version + '-'));
  for (const lock of ['linux', 'darwin-arm64', 'darwin-x64', 'win32-x64']) {
    const data = fs.readFileSync(path.join(root, 'packaging', lock + '.lock'), 'utf8');
    const entries = data.replace(/\\\r?\n\s*/g, ' ').split(/\r?\n/).filter(Boolean);
    assert.ok(entries.length > 50);
    for (const line of entries) assert.match(line, /^[\w.-]+==\S+ .*--hash=sha256:[a-f0-9]{64}/);
    assert.match(data, /^mcp==2\./m);
    assert.match(data, /^quickjs==/m);
    assert.match(data, lock === 'win32-x64' ? /^pywinpty==/m : /^ptyprocess==/m);
  }
});

test('the source checkout keeps its development interpreter and CLI environment', () => {
  const { cliEnv } = require('../src/shared/connectors');
  const { BUNDLED_PYTHON, ROOT } = require('../src/main/paths');
  assert.equal(BUNDLED_PYTHON, null);
  const original = cliEnv();
  assert.equal(original.PYTHONPATH, process.env.PYTHONPATH);
  assert.equal(cliEnv({ engineRoot: ROOT, project: true }).PYTHONPATH,
    [ROOT, original.PYTHONPATH].filter(Boolean).join(path.delimiter));
});

test('bundled streams preserve caller settings while isolating the Python runtime', () => {
  const { bundledPythonEnv } = require('../src/shared/connectors');
  const source = { PythonHome: 'bad', PYTHONPATH: 'other', VIRTUAL_ENV: 'dev', PYTHONUNBUFFERED: '1' };
  const env = bundledPythonEnv(source, root);
  assert.equal(env.PYTHONPATH, root);
  assert.equal(env.PYTHONDONTWRITEBYTECODE, '1');
  assert.equal(env.PYTHONSAFEPATH, '1');
  assert.equal(env.PYTHONUNBUFFERED, '1');
  assert.ok(!('PythonHome' in env || 'VIRTUAL_ENV' in env));
  assert.equal(source.PYTHONPATH, 'other');
});
