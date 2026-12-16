const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { version } = require('../package.json');

const targets = ['Linux-amd64.deb', 'Linux-arm64.deb', 'Windows-x64-Setup.exe', 'macOS-arm64.dmg', 'macOS-x64.dmg'];
const names = targets.map(target => 'YAAM-' + version + '-' + target).sort();

async function checksum(folder, name) {
  const file = path.join(folder, name);
  const stat = fs.lstatSync(file);
  assert.ok(stat.isFile() && stat.size > 50 * 1024 ** 2 && stat.size < 2 * 1024 ** 3, 'Unexpected asset size or type: ' + name);
  const [offset, magic] = name.endsWith('.dmg') ? [stat.size - 512, 'koly']
    : name.endsWith('.exe') ? [0, 'MZ'] : [0, '!<arch>\n'];
  const header = Buffer.alloc(magic.length);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, header, 0, magic.length, offset); } finally { fs.closeSync(fd); }
  assert.equal(header.toString(), magic, name);
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex') + '  ' + name + '\n';
}

async function main(folder) {
  const output = path.join(folder, 'SHA256SUMS');
  assert.deepEqual(fs.readdirSync(folder).filter(n => n !== 'SHA256SUMS').sort(), names);
  let text = '';
  for (const name of names) text += await checksum(folder, name);
  if (fs.existsSync(output)) assert.equal(fs.readFileSync(output, 'utf8'), text);
  else fs.writeFileSync(output, text, { flag: 'wx' });
  process.stdout.write(text);
}
if (require.main === module) main(process.argv[2] || 'dist').catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { names, checksum };
