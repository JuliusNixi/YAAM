const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { terminateTree } = require('../src/main/chat-process-tree');

// Keep real failures visible, run both suites, and bound a leaked worker or
// subprocess even when it keeps the test runner alive after its last test.
async function runStage(stage, { cwd, timeoutMs = stage.timeoutMs ?? 10 * 60 * 1000, stdio = 'inherit', signal } = {}) {
  const interruptedCode = () => signal?.reason === 'SIGTERM' ? 143 : 130;
  if (signal?.aborted) return interruptedCode();
  console.log(`\nRunning ${stage.name} tests`);
  const child = spawn(stage.command, stage.args, {
    cwd, stdio, windowsHide: true, detached: process.platform !== 'win32',
  });
  let launchError, timedOut = false, stopping;
  child.once('error', error => { launchError = error; });
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  const stop = () => {
    if (stopping) return;
    stopping = terminateTree(child).catch(error => {
      console.error(`Could not stop ${stage.name} tests: ${error.message}`);
    });
  };
  signal?.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    console.error(`${stage.name} tests timed out after ${timeoutMs} ms.`);
    stop();
  }, timeoutMs);
  const result = await closed;
  clearTimeout(timer);
  signal?.removeEventListener('abort', stop);
  await stopping;
  if (signal?.aborted) return interruptedCode();
  if (launchError) console.error(`${stage.name} tests could not start: ${launchError.message}`);
  if (result.signal && !timedOut) console.error(`${stage.name} tests stopped by ${result.signal}.`);
  return timedOut ? 124 : launchError ? 1 : result.code ?? 1;
}

async function runStages(stages, options) {
  let exitCode = 0;
  for (const stage of stages) {
    const code = await runStage(stage, options);
    if (code !== 0 && exitCode === 0) exitCode = code;
    if (options?.signal?.aborted) break;
  }
  return exitCode;
}

async function main() {
  const root = path.join(__dirname, '..');
  const tests = fs.readdirSync(path.join(root, 'tests'))
    .filter(name => name.endsWith('.test.js')).sort().map(name => path.join('tests', name));
  const controller = new AbortController();
  const interrupt = () => controller.abort('SIGINT');
  const terminate = () => controller.abort('SIGTERM');
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
  try {
    return await runStages([
      { name: 'JavaScript', command: process.execPath, args: ['--test', '--test-timeout=60000', ...process.argv.slice(2), ...tests] },
      { name: 'Python', command: process.execPath, args: [path.join(__dirname, 'python-tests.js')], timeoutMs: 20 * 60 * 1000 },
    ], { cwd: root, signal: controller.signal });
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', terminate);
  }
}

if (require.main === module) {
  main().then(code => { process.exitCode = code; }).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { runStage, runStages };
