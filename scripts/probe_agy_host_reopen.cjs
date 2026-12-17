// Actual production pool/live-runner/storage, with only the engine launcher
// directed to the recording probe worker. Native controls are never simulated.
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const { createChatRunPool } = require('../src/main/chat-run');
const { createChatStorage } = require('../src/main/chat-storage');
const root = path.resolve(process.argv[2]);
const project = path.resolve(__dirname, '..');
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
const storage = createChatStorage({ useWorker: false });
const runner = createChatRunPool({ resolvePython: async () => process.env.YAAM_PROBE_PYTHON,
  spawn: (python, _args, options) => {
    const child = spawn(python, [path.join(project, 'scripts/probe_agy_parent_engine.py'), '--output', root, '--worker'], options);
    // Record the original private engine events as well as allowing the real
    // live runner to consume them. This observer never sends control input.
    child.stdout.on('data', data => process.stdout.write(data));
    child.stderr.on('data', data => process.stderr.write(data));
    return child;
  },
});
const scope = { projectRoot: path.join(root, 'work'),
  commitRecoveredCheckpoint: async proposal => {
    // A test-only latch delays the real host save, demonstrating that the
    // production runner does not acknowledge/release before its completion.
    while (!fs.existsSync(path.join(root, 'release-host-commit'))) await new Promise(resolve => setTimeout(resolve, 10));
    const folder = path.join(root, 'work/YAAM-data/chats');
    const result = await storage.recoverNativeCheckpoint(folder, 'agy-parent', proposal);
    emit({ type: 'host_recovery_commit', result, observedNs: Date.now() * 1e6,
      chat: JSON.parse(fs.readFileSync(path.join(folder, 'agy-parent/agy-parent.json'), 'utf8')) });
    return result;
  },
};
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  await runner.stopChat();
  await storage.drain();
  process.exit(0);
}
const input = readline.createInterface({ input: process.stdin });
input.on('line', async line => {
  try {
    const message = JSON.parse(line);
    if (message.type === 'close_session') return close();
    if (message.type === 'context_control') {
      const result = await runner.replaceContext({ ...message, conversationId: 'agy-parent' }, scope);
      emit({ type: 'context_control_result', controlId: message.controlId, result });
    } else if (message.type === 'followup') {
      await runner.runChat(message.payload, () => {}, scope);
    } else if (!message.type) {
      const result = await runner.runChat(message, () => {}, scope);
      if (!result.ok) emit({ type: 'host_wrapper_failure', result });
    }
  } catch (error) { emit({ type: 'host_wrapper_failure', detail: error.message }); await close(); }
});
input.on('close', close);
