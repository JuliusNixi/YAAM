/* Offline coverage: left double-click on a canvas module opens its settings.
 * Run: node_modules/.bin/electron tests/workflow-node-dblclick.electron.cjs
 */
const { app, BrowserWindow } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { pathToFileURL } = require("node:url");
const defaults = require("./flat-translations.cjs");
const renderer = path.resolve(__dirname, "../src/renderer");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "YAAM-workflow-dblclick-ui-"));
app.setPath("userData", path.join(scratch, "data"));
app.setPath("sessionData", path.join(scratch, "sessions"));
app.commandLine.appendSwitch("disable-background-networking");
const base = fs.readFileSync(path.join(__dirname, "chat-ui.electron.cjs"), "utf8");
const begin = base.indexOf("function mocks() {"), end = base.indexOf("\nfunction page(script)", begin);
assert.ok(begin >= 0 && end > begin);
const seed = {
  agents: [
    { type: "llm", name: "Alpha", x: 120, y: 180, provider: "openai", model: "gpt-5.4", effort: "high", preamble: "Fixture" },
    { type: "text", name: "TextA", x: 360, y: 180, text: "Alpha", textIndex: 1 },
    { type: "shell", name: "Shell", x: 600, y: 180, command: "echo offline", shellIndex: 1 },
    { type: "number", name: "Number", x: 840, y: 180, value: "7", numberIndex: 1 },
  ],
  startPoint: { x: 24, y: 180 },
  stopPoint: { x: 1080, y: 180 },
  edges: [
    ["__start__", "Alpha"],
    ["Alpha", "TextA"],
    ["TextA", "Shell"],
    ["Shell", "Number"],
    ["Number", "__stop__"],
  ].map(([from, to]) => ({ from: { name: from, pin: "right" }, to: { name: to, pin: "left" } })),
  view: { x: 0, y: 0, zoom: 1 },
};
let win, total = 0;
const failures = [];
const page = (script) => win.webContents.executeJavaScript(script, true);
function setup(translations, workflow) {
  fixture.errorDetails = [];
  window.addEventListener("error", (event) => fixture.errorDetails.push(event.message));
  window.addEventListener("unhandledrejection", (event) => fixture.errorDetails.push(event.reason?.stack || String(event.reason)));
  YAAM.getI18nSync = () => ({ language: "it", translations: translations.it || {}, languages: [] });
  YAAM.getProject = async () => ({ ok: true, root: "/offline/dblclick-project", workflow });
  YAAM.saveProject = async () => ({ ok: true });
  YAAM.setProjectDirty = () => {};
  YAAM.listRuns = async () => ({ ok: true, runs: [] });
  YAAM.listKnowledgeBase = async () => ({ ok: true, resources: [] });
  YAAM.listShells = async () => ({ ok: true, default: "fixture", shells: [{ id: "fixture", name: "Offline shell" }] });
  YAAM.getUsage = async () => ({ ok: true, providers: [] });
  YAAM.listProviderModels = async () => ({
    ok: true, defaultModel: "gpt-5.4",
    models: [{ id: "gpt-5.4", label: "GPT-5.4", efforts: ["low", "medium", "high"] }],
    efforts: ["low", "medium", "high"],
  });
  YAAM.configureRole = async () => ({ ok: true, booleanOptions: [], timeoutOptions: [], textOptions: [], colorOptions: [] });
  fixture.panels = () => Object.fromEntries(
    ["agent", "shell", "text", "number", "write", "print", "open", "evaluate", "boolean", "color", "compute", "parallel", "if"]
      .map((id) => [id, document.getElementById(`${id}-settings`).checkVisibility()])
  );
  fixture.dblclick = (name, extra = {}) => {
    const node = fixture.workflow.find(name);
    const target = extra.pin ? node.querySelector(".workflow-pin") : node;
    const box = target.getBoundingClientRect();
    const x = box.left + box.width / 2, y = box.top + box.height / 2;
    const point = { bubbles: true, cancelable: true, view: window, button: extra.button ?? 0, clientX: x, clientY: y };
    const canvas = document.getElementById("workflow-canvas");
    target.dispatchEvent(new PointerEvent("pointerdown", { ...point, pointerId: 1, detail: 1 }));
    target.dispatchEvent(new PointerEvent("pointerup", { ...point, pointerId: 1, detail: 1 }));
    target.dispatchEvent(new PointerEvent("pointerdown", { ...point, pointerId: 1, detail: 2 }));
    target.dispatchEvent(new PointerEvent("pointerup", { ...point, pointerId: 1, detail: 2 }));
    canvas.dispatchEvent(new MouseEvent("dblclick", { ...point, detail: 2 }));
  };
}
async function test(name, run) {
  total++;
  try { await run(); process.stdout.write(`PASS ${name}\n`); }
  catch (error) { failures.push({ name, message: error.message }); process.stdout.write(`FAIL ${name}: ${error.stack}\n`); }
}
async function main() {
  await app.whenReady();
  win = new BrowserWindow({
    width: 1360, height: 900, useContentSize: true, show: false,
    webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false, partition: "dblclick-" + Date.now() },
  });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] }, (_request, done) => done({ cancel: true }));
  const source = fs.readFileSync(path.join(renderer, "js/workflow.js"), "utf8");
  const hook = source.lastIndexOf("\n}");
  assert.ok(hook > source.indexOf("function collectWorkflow"));
  const instrumented = source.slice(0, hook) + `\n  fixture.workflow={collect:collectWorkflow,find:findNodeByName,select:selectAgent,open:openSettingsFor,clear:clearSelection,hideMenus,close:closeAllModuleSettings};\n` + source.slice(hook);
  let html = fs.readFileSync(path.join(renderer, "project.html"), "utf8");
  html = html.replace('<script src="js/workflow.js"></script>', () => "<script>" + instrumented + "</script>");
  html = html.replace("<head>", () => `<head><base href="${pathToFileURL(renderer + path.sep).href}"><script>${base.slice(begin, end)};mocks();(${setup})(${JSON.stringify(defaults).replaceAll("<", "\\u003c")},${JSON.stringify(seed).replaceAll("<", "\\u003c")});</script>`);
  const filename = path.join(scratch, "fixture.html");
  fs.writeFileSync(filename, html);
  await win.loadFile(filename);
  await page("fixture.until(()=>fixture.workflow&&document.querySelectorAll('.workflow-node').length>=6)");
  assert.deepEqual(await page("fixture.errorDetails"), [], "workflow initialization");
  await page("document.getElementById('nav-workflow').click()");
  await test("the first visible edge starts at the loaded Start node's output", async () => {
    const points = await page(`(() => {
      const start = document.querySelector(".workflow-start");
      const point = document.querySelector(".workflow-edge").getPointAtLength(0);
      return { drawn: [point.x, point.y], pin: [Number(start.dataset.x) + start.offsetWidth / 2,
        Number(start.dataset.y) + start.offsetHeight] };
    })()`);
    assert.deepEqual(points.drawn, points.pin);
  });
  await page("fixture.workflow.clear();document.activeElement?.blur?.()");

  await test("a left double-click on a module rectangle opens that module's settings", async () => {
    const result = await page(`(()=>{fixture.dblclick('TextA');return{panels:fixture.panels(),selected:fixture.workflow.find('TextA').classList.contains('is-selected'),grabbing:document.getElementById('workflow-canvas').classList.contains('is-moving-node')}})()`);
    assert.equal(result.selected, true);
    assert.equal(result.panels.text, true);
    assert.equal(result.panels.shell, false);
    assert.equal(result.panels.agent, false);
    assert.equal(result.grabbing, false);
  });
  await test("a single click selects without the grabbing cursor, then a second click opens settings", async () => {
    const result = await page(`(()=>{
      fixture.workflow.close();fixture.workflow.clear();
      const node=fixture.workflow.find('Shell');
      const box=node.getBoundingClientRect();
      const point={bubbles:true,cancelable:true,view:window,button:0,clientX:box.left+box.width/2,clientY:box.top+box.height/2,pointerId:1};
      node.dispatchEvent(new PointerEvent('pointerdown',{...point,detail:1}));
      const duringClick={grabbing:document.getElementById('workflow-canvas').classList.contains('is-moving-node'),dragging:node.classList.contains('is-dragging')};
      node.dispatchEvent(new PointerEvent('pointerup',{...point,detail:1}));
      const afterClick={panels:fixture.panels(),grabbing:document.getElementById('workflow-canvas').classList.contains('is-moving-node')};
      node.dispatchEvent(new PointerEvent('pointerdown',{...point,detail:2}));
      return {duringClick,afterClick,afterSecond:fixture.panels()};
    })()`);
    assert.deepEqual(result.duringClick, { grabbing: false, dragging: false });
    assert.equal(result.afterClick.grabbing, false);
    assert.equal(Object.values(result.afterClick.panels).some(Boolean), false);
    assert.equal(result.afterSecond.shell, true);
  });
  await test("double-clicking another module switches the open settings panel", async () => {
    const result = await page(`(()=>{fixture.dblclick('Shell');const shell=fixture.panels();fixture.dblclick('Alpha');const agent=fixture.panels();fixture.dblclick('Number');return{shell,agent,number:fixture.panels()}})()`);
    assert.equal(result.shell.shell, true);
    assert.equal(result.shell.text, false);
    assert.equal(result.agent.agent, true);
    assert.equal(result.agent.shell, false);
    assert.equal(result.number.number, true);
    assert.equal(result.number.agent, false);
  });
  await test("Start, Stop, pins, a single click and a non-left double-click do not open settings", async () => {
    const result = await page(`(()=>{
      fixture.workflow.close();fixture.workflow.clear();
      const click=new MouseEvent('click',{bubbles:true,button:0,detail:1});
      fixture.workflow.find('TextA').dispatchEvent(click);
      const afterClick=fixture.panels();
      fixture.dblclick('__start__');
      const afterStart=fixture.panels();
      fixture.dblclick('__stop__');
      const afterStop=fixture.panels();
      fixture.dblclick('Shell',{pin:true});
      const afterPin=fixture.panels();
      fixture.dblclick('Number',{button:2});
      return{afterClick,afterStart,afterStop,afterPin,afterRight:fixture.panels(),open:Object.values(fixture.panels()).some(Boolean)};
    })()`);
    assert.equal(result.open, false);
    for (const snapshot of [result.afterClick, result.afterStart, result.afterStop, result.afterPin, result.afterRight]) {
      assert.equal(Object.values(snapshot).some(Boolean), false);
    }
  });
  await test("double-clicking the already open module keeps its settings without a second panel", async () => {
    const result = await page(`(()=>{fixture.dblclick('TextA');const first=fixture.panels();fixture.dblclick('TextA');return{first,second:fixture.panels(),count:[...document.querySelectorAll('#text-settings')].length}})()`);
    assert.equal(result.first.text, true);
    assert.equal(result.second.text, true);
    assert.equal(result.count, 1);
  });

  process.stdout.write(JSON.stringify({ total, passed: total - failures.length, failures }, null, 2) + "\n");
  win.destroy();
  app.exit(failures.length ? 1 : 0);
}
main().catch((error) => { process.stderr.write(error.stack + "\n"); app.exit(1); });
