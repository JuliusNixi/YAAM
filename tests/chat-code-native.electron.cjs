/* End-to-end shell smoke: production preload + IPC + runner, temporary project.
 * Uses only printf/echo/Write-Output and a stopped wait, never a provider or user data.
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createChatCodeRunner } = require('../src/main/chat-code-runner');
const { registerChatCodeIpc } = require('../src/main/chat-code-ipc');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-code-native-'));
const projectPage = path.join(scratch, 'project.html');
fs.writeFileSync(projectPage, '<!doctype html><meta charset="utf-8"><title>Code IPC test</title>');
app.setPath('userData', path.join(scratch, 'user-data'));
app.setPath('sessionData', path.join(scratch, 'session-data'));
app.commandLine.appendSwitch('disable-background-networking');
app.on('window-all-closed', () => {});
const runner = createChatCodeRunner({ getProjectRoot: () => scratch });
registerChatCodeIpc({ ipcMain, runner, projectPage });
let win;
const page = (fn, ...args) => win.webContents.executeJavaScript(`(${fn.toString()})(...${JSON.stringify(args)})`);
async function until(check) {
  const deadline = Date.now() + 12000;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error('Native command did not produce the expected event');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

app.whenReady().then(async () => {
  win = new BrowserWindow({ show: false, webPreferences: {
    preload: path.resolve(__dirname, '../src/main/preload.js'), sandbox: true,
    nodeIntegration: false, contextIsolation: true, backgroundThrottling: false,
  } });
  await win.loadFile(projectPage);
  const caps = await page(() => YAAM.codeCapabilities());
  assert.equal(caps.ok, true);
  const language = process.platform === 'win32'
    ? ['powershell', 'pwsh', 'cmd'].find(item => caps.languages.includes(item))
    : ['bash', 'sh', 'zsh'].find(item => caps.languages.includes(item));
  assert.ok(language, 'A native platform shell is installed');
  const powershell = ['powershell', 'pwsh'].includes(language);
  const code = powershell
    ? 'Write-Output "YAAM-native-output"\n[Console]::Error.WriteLine("YAAM-native-stderr")\n(Get-Location).Path\nexit 7'
    : language === 'cmd'
      ? 'echo YAAM-native-output\necho YAAM-native-stderr 1>&2\ncd\nexit /b 7'
      : 'printf "YAAM-native-output\\n"\nprintf "YAAM-native-stderr\\n" >&2\npwd -P\nexit 7';
  await page(() => {
    window.codeChunks = [];
    window.removeChunks = YAAM.onChatCodeChunk(chunk => codeChunks.push(chunk));
  });
  const result = await page(payload => YAAM.runChatCode(payload), { requestId: 'native-output', language, code });
  assert.equal(result.exitCode, 7);
  assert.equal(result.ok, false);
  assert.match(result.stdout, /YAAM-native-output/);
  assert.match(result.stderr, /YAAM-native-stderr/);
  assert.ok(result.stdout.includes(fs.realpathSync(scratch)) || result.stdout.includes(scratch));
  const chunks = await page(() => codeChunks);
  assert.ok(chunks.length >= 2);
  assert.equal(chunks.filter(item => item.stream === 'stdout').map(item => item.text).join(''), result.stdout);
  assert.equal(chunks.filter(item => item.stream === 'stderr').map(item => item.text).join(''), result.stderr);
  assert.ok(chunks.every((chunk, index) => chunk.sequence === index + 1 && chunk.requestId === 'native-output'));

  const waitingCode = powershell
    ? 'Write-Output "YAAM-waiting"\nStart-Sleep -Seconds 30'
    : language === 'cmd'
      ? 'echo YAAM-waiting\nping -n 31 127.0.0.1 >nul'
      : 'printf "YAAM-waiting\\n"\nsleep 30';
  await page(payload => { window.waitResult = null; YAAM.runChatCode(payload).then(result => { window.waitResult = result; }); },
    { requestId: 'native-stop', language, code: waitingCode });
  await until(() => page(() => codeChunks.some(item => item.requestId === 'native-stop' && item.text.includes('YAAM-waiting'))));
  const stopped = await page(() => YAAM.stopChatCode('native-stop'));
  assert.equal(stopped.ok, true);
  assert.equal(stopped.stopped, true);
  await until(() => page(() => Boolean(window.waitResult)));
  assert.equal(await page(() => waitResult.cancelled), true);
  await page(() => removeChunks());
  assert.equal((await runner.closeAll()).ok, true);
  process.stdout.write(`PASS native ${language}: production preload/IPC, cwd, stdout/stderr, nonzero exit and Stop (${process.platform})\n`);
}).then(async () => {
  if (win && !win.isDestroyed()) win.destroy();
  fs.rmSync(scratch, { recursive: true, force: true });
  app.exit(0);
}).catch(async error => {
  console.error(error.stack);
  await runner.closeAll();
  if (win && !win.isDestroyed()) win.destroy();
  fs.rmSync(scratch, { recursive: true, force: true });
  app.exit(1);
});
