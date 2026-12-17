// Real project, renderer, preload, chat storage and process pool. A local
// stdio fixture holds the response until the test finishes inspecting it.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { launch } = require("./code-editor-app.cjs");

const peer = `
const emit = value => process.stdout.write(JSON.stringify(value) + "\\n");
let turn;
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const command = JSON.parse(line);
  if (!command.type) {
    turn = command;
    emit({type:"chunk", requestId:turn.requestId, text:"Streaming " + turn.permissionMode, answer:true});
  } else if (command.type === "finish-fixture") {
    emit({type:"result", requestId:turn.requestId, result:{ok:true, output:"Final " + turn.permissionMode}});
    emit({type:"session", requestId:turn.requestId, status:"idle"});
  }
});
`;
const children = [];
let pool;
const harness = launch({ language: "it", connectors: { openai: "connected" }, beforeMain() {
  const connectors = require("../src/shared/connectors");
  connectors.listProviderModels = async () => ({ ok:true, defaultModel:"fixture", models:[{id:"fixture", efforts:["high"]}], efforts:["high"] });
  connectors.listProviderUsage = async () => ({ ok:true });
  const runner = require("../src/main/chat-run");
  pool = runner.createChatRunPool({
    resolvePython: async () => process.execPath,
    spawn(bin, _args, options) {
      const child = spawn(bin, ["-e", peer], { ...options, env:{ ...options.env, ELECTRON_RUN_AS_NODE:"1" } });
      children.push(child);
      return child;
    },
  });
  Object.assign(runner, pool);
} });
const { page, until } = harness;

async function click(selector) {
  const point = await page(`(async () => {
    const node = document.querySelector(${JSON.stringify(selector)});
    node.scrollIntoView({block:"nearest"});
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const rect = node.getBoundingClientRect(), x = rect.left + rect.width/2, y = rect.top + rect.height/2;
    if (!node.contains(document.elementFromPoint(x, y))) throw new Error("Cannot click " + node.outerHTML.slice(0,100));
    return {x, y};
  })()`);
  const debug = harness.win.webContents.debugger;
  await debug.sendCommand("Input.dispatchMouseEvent", {type:"mousePressed", ...point, button:"left", clickCount:1});
  await debug.sendCommand("Input.dispatchMouseEvent", {type:"mouseReleased", ...point, button:"left", clickCount:1});
}

async function send(text) {
  await page(`(() => {
    const input = document.getElementById("chat-input");
    input.value = ${JSON.stringify(text)};
    input.dispatchEvent(new Event("input", {bubbles:true}));
    input.dispatchEvent(new KeyboardEvent("keydown", {key:"Enter", bubbles:true, cancelable:true}));
  })()`);
}

async function main() {
  const win = await harness.start();
  win.webContents.debugger.attach("1.3");
  await page('document.getElementById("nav-chat").click()');
  await until(() => page('document.getElementById("chat-model")?.value === "fixture"'), "the selected model");
  const initial = await page("YAAMChat.active().selection.permissionMode");
  await send("Verifica i permessi");
  const streaming = value => until(() => page(`document.getElementById("chat-thread").textContent.includes(${JSON.stringify("Streaming " + value)})`), "streamed permissions");
  await streaming(initial);
  await click("#chat-permission-button");
  // The access reply resizes and repositions the popover. In this fresh
  // chat the empty state confirms that the real IPC request has finished.
  await until(() => page('document.querySelector("#chat-permission-menu:popover-open #chat-access-empty")?.checkVisibility()'),
    "permission panel with no additional access");
  for (const [axis, count] of [["mode",2], ["sandbox",3], ["reviewer",2]]) {
    const selector = "#chat-permission-" + axis + " + details";
    await click(selector + " summary");
    await until(() => page(`document.querySelector(${JSON.stringify(selector)}).open`), axis + " submenu");
    assert.equal(await page(`Array.from(document.querySelectorAll(${JSON.stringify(selector + " li")})).filter(row => row.checkVisibility()).length`), count);
    await click(selector + " summary");
    await until(() => page(`!document.querySelector(${JSON.stringify(selector)}).open`), axis + " submenu closing");
  }
  assert.equal(await page("YAAMChat.active().selection.permissionMode"), initial);
  children[0].stdin.write('{"type":"finish-fixture"}\n');
  await until(() => page('!YAAMChat.active().isRunning'), "the final answer");
  assert.equal(children[0].exitCode, null);
  assert.equal(await page('document.getElementById("chat-permission-menu").matches(":popover-open")'), true);
  assert.equal(await page('document.getElementById("chat-permission-sandbox").disabled'), true);
  assert.deepEqual(await page('["chat-context-usage","chat-YAAM-compact"].map(id=>document.getElementById(id).disabled)'), [true,true]);
  await pool.stopChat();
  await until(() => page('!document.getElementById("chat-permission-sandbox").disabled'), "unlock after process exit");
  await page(`(() => {
    const sandbox = document.getElementById("chat-permission-sandbox");
    sandbox.value = "workspace-write"; sandbox.dispatchEvent(new Event("change", {bubbles:true}));
  })()`);
  const edited = "openai:on-request:workspace-write:user";
  assert.equal(await page("YAAMChat.active().selection.permissionMode"), edited);
  await click("#chat-permission-close");
  await send("Usa i permessi aggiornati");
  await streaming(edited);
  assert.equal(children.length, 2);
  assert.notEqual(children[0].pid, children[1].pid);
  assert.ok(children[0].exitCode !== null || children[0].signalCode !== null);
  children[1].stdin.write('{"type":"finish-fixture"}\n');
  await until(() => page("!YAAMChat.active().isRunning"), "the second final answer");
  console.log("PASS readable permissions during streaming and idle, compaction locked, unlock at process exit, fresh process with edited sandbox");
}

let failed = false;
main().catch(async error => {
  failed = true;
  console.error(error.stack);
  if (harness.win) console.error(await page('({running:YAAMChat.active()?.isRunning, draft:document.querySelector("#chat-input")?.value, thread:document.querySelector("#chat-thread")?.innerText})'));
}).finally(async () => {
  await pool.stopChat();
  harness.cleanup();
  harness.app.exit(failed ? 1 : 0);
});
