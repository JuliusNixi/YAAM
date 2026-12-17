// Executed by the installed Electron binary, using its Node runtime.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { execFileSync } = require('node:child_process');
const [app, project] = process.argv.slice(2);
const load = createRequire(path.join(app, 'package.json'));
const { version, yaamBundledRuntime } = load('./package.json');
const expected = require('../package.json');
const { applicationVersion, versionLabel } = load('./src/shared/app-version');
assert.equal(version, expected.version);
assert.equal(applicationVersion(), expected.version);
assert.equal(versionLabel(), expected.yaamReleaseChannel
  ? `${version} (${expected.yaamReleaseChannel})` : version);
const { ENGINE_CWD, BUNDLED_PYTHON } = load('./src/main/paths');
const { cliEnv } = load('./src/shared/connectors');
const service = load('./src/main/engine-service');
const engine = load('./src/main/engine');
const renderer = load('./src/main/content-renderer');

const pythonChecks = [
  'import sys, pathlib, importlib.util, subprocess, json',
  'from engine.paths import engine_python, ENGINE_ROOT',
  'from engine.mcp_inject import _check_yaam_mcp_runtime',
  'from mcp.client import Client',
  'from mcp.client.stdio import StdioServerParameters',
  'assert pathlib.Path(sys.executable).samefile(engine_python())',
  'assert pathlib.Path(sys.prefix).resolve() == (ENGINE_ROOT.parent / "python").resolve()',
  'assert sys.flags.safe_path and sys.flags.no_user_site and sys.dont_write_bytecode',
  '_check_yaam_mcp_runtime()',
  'import engine.rdp_transport, av, faster_whisper, onnxruntime, quickjs, pymupdf, PIL',
  'import docx, pptx, openpyxl, pypandoc, webview, selenium, jupyter_client, ipykernel, psutil, regex',
  'if sys.platform == "win32": import winpty, win32api, clr',
  'else: import ptyprocess',
  'if sys.platform == "darwin":',
  '    import WebKit, platform',
  '    if platform.machine() == "arm64": assert importlib.util.find_spec("mlx_whisper")',
  'if sys.platform == "linux":',
  '    import gi, cairo',
  '    gi.require_version("Gtk", "3.0")',
  '    gi.require_version("WebKit2", "4.1")',
  '    from gi.repository import Gtk, WebKit2',
  'pandoc = pathlib.Path(pypandoc.__file__).parent / "files" / ("pandoc.exe" if sys.platform == "win32" else "pandoc")',
  'assert "pandoc" in subprocess.check_output([str(pandoc), "--version"], text=True).lower()',
  'from engine.rendering.artifacts import codec',
  'import base64',
  'sample = (ENGINE_ROOT / "src/assets/app-icon/yaam-dark-tile.png").read_bytes()',
  'assert codec({"op":"image", "bytes":base64.b64encode(sample).decode()})["src"].startswith("data:image/")',
  'from PIL import Image, features',
  'raster = Image.new("RGB", (64, 100), "#4983af")',
  'formats = ["PNG", "JPEG", "GIF", "WEBP", "TIFF", "BMP"]',
  'if "avif" in features.get_supported(): formats.append("AVIF")',
  'for fmt in formats: raster.save(pathlib.Path(sys.argv[1]) / fmt, format=fmt)',
  'print("Verified packaged Python", sys.version.split()[0], "and native dependencies.")',
].join('\n');

async function verify() {
  assert.equal(yaamBundledRuntime, true);
  for (const dir of ['tests', 'docs', 'scripts', 'testdev2', 'Tests Files YAAM', 'Test Files YAAM', 'YAAM-data']) {
    assert.ok(!fs.existsSync(path.join(app, dir)), 'Unexpected development or project directory: ' + dir);
  }
  for (const cli of ['@openai/codex', '@anthropic-ai/claude-code', '@qwen-code/qwen-code', '@xai-org/grok', '@google/antigravity']) {
    assert.ok(!fs.existsSync(path.join(app, 'node_modules', cli)), 'Unexpected bundled provider CLI: ' + cli);
  }
  assert.equal(ENGINE_CWD, app);
  assert.ok(BUNDLED_PYTHON);
  // A pre-existing Python configuration must not change this installation.
  process.env.PYTHONHOME = path.join(project, 'missing-system-python');
  process.env.PYTHONPATH = project;
  assert.equal(await engine.resolvePythonAsync(), BUNDLED_PYTHON);
  assert.equal(engine.resolvePython(), BUNDLED_PYTHON);
  const env = cliEnv({ engineRoot: app, project: true });
  assert.equal(env.PYTHONPATH, app);
  assert.equal(env.PYTHONHOME, undefined);
  const processes = load('./src/main/app-processes').createAppProcesses({ env: { ...process.env } });
  await processes.capture();
  console.log('Verified installed process inventory for shutdown.');
  const probe = await service.streamLauncher('clock', ['-c',
    'import engine, sys; assert sys.flags.safe_path and sys.flags.no_user_site and sys.dont_write_bytecode'],
    engine.resolvePythonAsync, execFileSync);
  for (const options of [{}, { env: { ...process.env } }]) {
    probe({ cwd: project, timeout: 15000, windowsHide: true, ...options });
  }
  const fixtures = fs.mkdtempSync(path.join(path.dirname(project), 'image-formats-'));
  execFileSync(BUNDLED_PYTHON, ['-c', pythonChecks, fixtures], {
    cwd: project, env, timeout: 180000, stdio: 'inherit', windowsHide: true,
  });
  for (const file of ['src/renderer/styles.css', 'src/renderer/project.html', 'src/i18n/scheme.json',
    'node_modules/monaco-editor/min/vs/loader.js', 'node_modules/mermaid/dist/mermaid.min.js',
    'node_modules/@xterm/xterm/lib/xterm.js', 'node_modules/pdfjs-dist/legacy/build/pdf.mjs',
    'node_modules/d3/dist/d3.min.js', 'node_modules/katex/dist/katex.min.css']) {
    assert.ok(fs.statSync(path.join(app, file)).size > 0, file);
  }
  for (const name of ['sharp', '@napi-rs/canvas', 'xlsx', 'sanitize-html', 'mammoth']) {
    assert.ok(load.resolve(name).startsWith(app + path.sep), name);
    load(name);
  }
  assert.equal(load('@napi-rs/canvas').createCanvas(8, 8).width, 8);
  const image = await load('sharp')(path.join(app, 'src/assets/app-icon/yaam-dark-tile.png')).metadata();
  assert.equal(image.width, 512);
  if (process.platform === 'linux') {
    assert.ok(load.resolve('@img/sharp-wasm32/sharp.node').startsWith(app + path.sep));
    assert.throws(() => load.resolve('@img/sharp-linux-' + process.arch + '/sharp.node'), { code: 'MODULE_NOT_FOUND' });
  }
  const { decodeImageInWorker, imageFormat } = load('./src/main/image-preview-decoder');
  const formats = fs.readdirSync(fixtures);
  for (const format of formats) {
    const bytes = fs.readFileSync(path.join(fixtures, format));
    const preview = await decodeImageInWorker({ bytes, size: 48 });
    assert.equal(imageFormat(preview), 'png', format);
    assert.equal(preview.readUInt32BE(20), 48, format);
  }
  console.log('Verified image preview workers for ' + formats.join(', '));
  assert.equal(await service.call('project.create', { root: project, version }), project);
  service.close();
  assert.equal((await service.call('project.open', { root: project, version })).ok, true);
  assert.equal((await service.call('project.load', { root: project })).ok, true);
  for (const name of ['kb', 'codebase', 'YAAM-data']) assert.ok(fs.statSync(path.join(project, name)).isDirectory());
  const rendered = await renderer.renderContent({ op: 'markdown', source: '**YAAM**' });
  assert.equal(rendered.ok, true);
  assert.match(rendered.value, /<strong>YAAM<\/strong>/);
  console.log('Verified packaged Node, engine restart, project and renderer for YAAM ' + version);
}
verify().catch(error => { console.error(error); process.exitCode = 1; })
  .finally(() => { renderer.stopContentRenderer(); service.close(); });
