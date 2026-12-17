/* End-to-end test of the queue pause in the real application: real main
 * process, preload, IPC and run pool inside an isolated HOME (see
 * code-editor-app.cjs). No provider CLI is started: the pause is registered
 * for a conversation without a live session, as when an idle queue is paused;
 * the runner, engine and synthetic CLI paths are covered by
 * live-chat-runner.test.js, test_live_chat.py and live-chat-stack.test.js.
 * Run: node_modules/.bin/electron tests/chat-queue-pause.electron.cjs
 */
const assert = require("node:assert/strict");
const { launch } = require("./code-editor-app.cjs");

const app = launch({ files: { "notes.txt": "ciao\n" } });
const { page, native } = app;
const failures = [];

async function test(name, run) {
  try { await run(); process.stdout.write(`PASS ${name}\n`); }
  catch (error) { failures.push(name); process.stdout.write(`FAIL ${name}: ${error.stack}\n`); }
}

async function main() {
  await app.start();
  await page('document.getElementById("nav-chat").click(); 0');
  await app.until(() => page('Boolean(document.getElementById("chat-queue-pause"))'), 'the chat composer');

  await test("the project page offers the pause button of the queue with the Icons8 pause glyph", async () => {
    const result = await page(`(() => {
      const button = document.getElementById("chat-queue-pause");
      const icon = button.querySelector(".chat-queue-icon");
      return { pressed: button.getAttribute("aria-pressed"), type: button.type, icon: icon.className,
        mask: getComputedStyle(icon).getPropertyValue("--queue-icon").trim(), inHeading: button.parentElement.className };
    })()`);
    assert.deepEqual({ pressed: result.pressed, type: result.type, icon: result.icon, inHeading: result.inHeading },
      { pressed: "false", type: "button", icon: "chat-queue-icon chat-queue-icon--pause", inHeading: "chat-queue-heading" });
    assert.match(result.mask, /assets\/icons\/pause\.png/);
  });

  await test("a pause of an idle conversation reaches the real run pool through the trusted IPC", async () => {
    assert.deepEqual(await page(`window.YAAM.holdChatSession("chat-idle", true)`), { ok: true, held: true, applied: false });
    assert.deepEqual(await page(`window.YAAM.holdChatSession("chat-idle", "yes")`), { ok: true, held: false, applied: false }, "only a real true pauses");
    assert.deepEqual(await page(`window.YAAM.holdChatSession("", true)`), { ok: false, held: false });
  });

  await test("no script errors were reported", async () => {
    assert.deepEqual(native.consoleErrors, []);
  });
}

main().catch(error => { failures.push("harness"); process.stderr.write(`${error.stack}\n`); }).finally(() => {
  process.stdout.write(`${failures.length ? `FAILED ${failures.length}` : "ALL PASSED"}\n`);
  app.cleanup();
  app.app.exit(failures.length ? 1 : 0);
});
