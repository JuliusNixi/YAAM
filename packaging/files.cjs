// An explicit manifest keeps the developer's projects, profiles and QA material
// out of Git and out of the application. No recursive copy of the workspace.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const manifest = require('../package.json');
const metadata = [
  '.gitattributes', '.gitignore', '.github/workflows/release.yml',
  'package.json', 'package-lock.json',
];
const forbidden = /^(?:tests? files (?:di )?yaam|testdev2|yaam-data|kb|codebase|node_modules|__pycache__|dist|evidence|archivio|\.venv.*|\.test-python.*)$/i;
const valid = /^(?:src|engine|scripts|packaging|tests|docs)\/|^(?:README\.md|LICENSE|THIRD_PARTY\.md)$/;

function safeFile(dir, file) {
  const relative = file.split(path.sep).join('/');
  if (!metadata.includes(relative) && (!valid.test(relative) || relative.split('/').some(
      part => !part || part.startsWith('.') || forbidden.test(part)))) throw Error('Excluded path: ' + relative);
  if (/[\x00-\x1f\\]|(?:^|\.)(?:old|bak|tmp|pem|key|p12|pfx|pyc)(?:\.|$)/i.test(relative)) {
    throw Error('Unexpected release file: ' + relative);
  }
  const real = fs.realpathSync(dir);
  const target = path.join(real, relative);
  if (fs.realpathSync(target) !== target || !fs.lstatSync(target).isFile()) throw Error('Not a regular source: ' + relative);
  return relative;
}

function sourceFiles(dir = root) {
  const exclude = manifest.files.filter(p => p[0] === '!').map(p => p.slice(1));
  const files = new Set(metadata);
  for (const pattern of manifest.files.filter(p => p[0] !== '!')) {
    if (path.isAbsolute(pattern) || pattern.split('/').includes('..')) throw Error('Unsafe pattern: ' + pattern);
    const matches = fs.globSync(pattern, { cwd: dir, exclude });
    if (!matches.length) throw Error('Missing release input: ' + pattern);
    for (const name of matches) files.add(name.split(path.sep).join('/'));
  }
  return [...files].sort().map(name => safeFile(dir, name));
}

function appFiles(dir = root) {
  return [...sourceFiles(dir).filter(file => {
    if (file.startsWith('src/')) return file !== 'src/renderer/app.css';
    if (file.startsWith('engine/')) return !file.endsWith('.txt');
    return file === 'LICENSE' || file === 'THIRD_PARTY.md';
  }), safeFile(dir, 'src/renderer/styles.css')];
}

function copyFiles(files, output, dir = root) {
  for (const file of files) {
    const target = path.join(output, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(dir, file), target, fs.constants.COPYFILE_EXCL);
  }
}

function verifyIndex(files) {
  const status = execFileSync('git', ['ls-files', '--stage', '-z'], { cwd: root, encoding: 'utf8' });
  const expected = new Set(files);
  for (const row of status.split('\0').filter(Boolean)) {
    const [mode, file] = row.split('\t');
    if (!/^100(?:644|755) [0-9a-f]+ 0$/.test(mode) || !expected.delete(file)) throw Error('Unexpected index entry: ' + row);
  }
  if (expected.size) throw Error('Missing from Git: ' + [...expected].join(', '));
  console.log('Verified ' + files.length + ' release inputs in the Git index.');
}

if (require.main === module) {
  const files = sourceFiles();
  const [, , option, folder] = process.argv;
  if (option === '--check') verifyIndex(files);
  else if (option === '--null') process.stdout.write(files.join('\0') + '\0');
  else if (option === '--export' && folder) {
    const output = path.resolve(folder);
    fs.mkdirSync(output, { recursive: false });
    copyFiles(files, output);
    console.log('Exported ' + files.length + ' files.');
  } else if (option) throw Error('Expected --check, --null or --export <new folder>');
  else console.log(files.join('\n'));
}
module.exports = { root, manifest, appFiles, sourceFiles, copyFiles, safeFile };
