// Run from a fresh release checkout with "npm ci --ignore-scripts".
// Keep engine/ and its renderer assets as real files for Python and QuickJS.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { root, manifest, appFiles, copyFiles } = require('./files.cjs');
const { platform, arch } = process;
const mac = platform === 'darwin';
const win = platform === 'win32';
const build = path.join(root, '.release');
const artifacts = path.join(root, 'dist');
const product = mac ? 'YAAM.app' : 'YAAM';
const bundle = path.join(build, 'stage', product);
const resources = path.join(bundle, mac ? 'Contents/Resources' : 'resources');
const app = path.join(resources, 'app');
const python = win ? 'python' : 'python3';
const tag = 'v' + manifest.version;
const run = (file, args, cwd = root) => execFileSync(file, args, { cwd, stdio: 'inherit', windowsHide: true });
function npm(args, cwd = root) {
  if (!process.env.npm_execpath) throw Error('Run npm run release:build.');
  run(process.execPath, [process.env.npm_execpath, ...args], cwd);
}

function installElectron() {
  const dist = path.join(root, 'node_modules', 'electron', 'dist');
  // require triggers the checksum-verified download on recent versions.
  const exe = require('electron');
  if (path.relative(dist, exe).startsWith('..') || fs.existsSync(path.join(dist, 'YAAM.app'))) {
    throw Error('A clean Electron distribution is required. Run npm ci --ignore-scripts in a new checkout.');
  }
  if (mac) {
    run(process.execPath, ['scripts/macos-app-name.js', '--notifications-only']);
    fs.mkdirSync(path.dirname(bundle), { recursive: true });
    run('ditto', [path.join(dist, 'Electron.app'), bundle]);
    run('ditto', [path.join(root, 'node_modules/.yaam/YAAM Notifications.app'),
      path.join(resources, 'YAAM Notifications.app')]);
    for (const name of ['LICENSE', 'LICENSES.chromium.html']) {
      fs.copyFileSync(path.join(dist, name), path.join(resources, name));
    }
  } else {
    fs.cpSync(dist, bundle, { recursive: true, verbatimSymlinks: true });
    fs.renameSync(path.join(bundle, path.basename(exe)), path.join(bundle, win ? 'YAAM.exe' : 'yaam'));
    const crash = path.join(bundle, 'electron_wer.dll');
    if (win && fs.existsSync(crash)) fs.renameSync(crash, path.join(bundle, 'YAAM_wer.dll'));
  }
  fs.rmSync(path.join(resources, 'default_app.asar'), { force: true });
  fs.mkdirSync(app);
}

function installApplication() {
  copyFiles(appFiles(), app);
  copyFiles(['package.json', 'package-lock.json'], app);
  npm(['ci', '--ignore-scripts', '--omit=dev', '--include=optional', '--no-fund', '--no-audit', '--bin-links=false'], app);
  const fields = ['name', 'productName', 'desktopName', 'version', 'yaamReleaseChannel',
    'description', 'author', 'license', 'main', 'repository'];
  const runtime = Object.fromEntries(fields.map(key => [key, manifest[key]]));
  runtime.yaamBundledRuntime = true;
  fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify(runtime, null, 2) + '\n');
  fs.unlinkSync(path.join(app, 'package-lock.json'));
  const modules = path.join(app, 'node_modules');
  fs.rmSync(path.join(modules, '.package-lock.json'), { force: true });
  // Electron on Linux exports system GLib symbols that conflict with the
  // copy in native libvips. Use sharp's own WASM backend in this bundle.
  // Other platforms keep their native bindings and need no WASM fallback.
  const wasm = path.join(modules, '@img/sharp-wasm32');
  if (platform === 'linux') {
    const meta = name => JSON.parse(fs.readFileSync(path.join(modules, name, 'package.json'), 'utf8'));
    if (meta('@img/sharp-wasm32').version !== meta('sharp').version) throw Error('Mismatched sharp backends.');
    for (const prefix of ['sharp-linux-', 'sharp-libvips-linux-']) {
      fs.rmSync(path.join(modules, '@img', prefix + arch), { recursive: true, force: true });
    }
  } else {
    fs.rmSync(wasm, { recursive: true, force: true });
  }
  // These libraries are consumed exclusively via their browser distributions.
  for (const folder of ['monaco-editor/esm', 'monaco-editor/dev', 'monaco-editor/min-maps',
    'mermaid/dist/chunks/mermaid.esm', 'mermaid/dist/chunks/mermaid.esm.min']) {
    fs.rmSync(path.join(modules, folder), { recursive: true, force: true });
  }
  for (const filename of fs.globSync('**/*.map', { cwd: modules })) fs.unlinkSync(path.join(modules, filename));
  const names = Object.keys(manifest.dependencies);
  for (const name of names) fs.accessSync(path.join(modules, name, 'package.json'));
  for (const name of ['electron', 'jsdom', 'tailwindcss', '@tailwindcss/cli']) {
    if (fs.existsSync(path.join(modules, name))) throw Error('Bundled a development dependency: ' + name);
  }
  const packages = require('../package-lock.json').packages;
  const components = Object.entries(packages)
    .filter(([name]) => name && fs.existsSync(path.join(app, name, 'package.json')))
    .map(([name, info]) => ({ name: name.split('node_modules/').pop(), version: info.version,
      license: info.license, source: info.resolved, integrity: info.integrity }));
  fs.writeFileSync(path.join(resources, 'npm-components.json'), JSON.stringify(components, null, 2) + '\n');
}

function main() {
  if (!/^\d+\.\d+\.\d+$/.test(manifest.version) || manifest.version !== require('../package-lock.json').version) throw Error('Invalid release version.');
  if (process.env.GITHUB_REF_TYPE === 'tag' && process.env.GITHUB_REF_NAME !== tag) throw Error('Tag must be ' + tag);
  if (!['darwin-x64', 'darwin-arm64', 'linux-x64', 'linux-arm64', 'win32-x64'].includes(platform + '-' + arch)) throw Error('Unsupported host.');
  if (fs.existsSync(build) || fs.existsSync(artifacts)) throw Error('Build in a fresh checkout. Existing output was left untouched.');
  fs.mkdirSync(build);
  fs.mkdirSync(artifacts);
  npm(['run', 'build:css']);
  installElectron();
  installApplication();
  run(python, ['-I', '-B', 'packaging/runtime.py', resources, platform + '-' + arch]);
  run(python, ['-I', '-B', 'packaging/installers.py', bundle, artifacts, manifest.version, arch]);
}

if (require.main === module) main();
