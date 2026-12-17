/* Offline If module: triangle pins, Boolean/Evaluate condition dropdown, no forward refs.
 * Run: node_modules/.bin/electron tests/workflow-if.electron.cjs
 */
const { app, BrowserWindow, ipcMain } = require("electron");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const assert = require("node:assert/strict");
const { pathToFileURL } = require("node:url");
const defaults = require("./flat-translations.cjs");
const { configureIf } = require("../src/main/engine");
const renderer = path.resolve(__dirname, "../src/renderer");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "YAAM-if-ui-"));
app.setPath("userData", path.join(scratch, "data"));
app.setPath("sessionData", path.join(scratch, "sessions"));
app.commandLine.appendSwitch("disable-background-networking");
const base = fs.readFileSync(path.join(__dirname, "chat-ui.electron.cjs"), "utf8");
const start = base.indexOf("function mocks() {"), end = base.indexOf("\nfunction page(script)", start);
assert.ok(start >= 0 && end > start);
const workflow = fs.readFileSync(path.join(renderer, "js/workflow.js"), "utf8");
const hook = workflow.lastIndexOf("\n}");
assert.ok(hook > workflow.indexOf("function collectWorkflow"));
const instrumented = workflow.slice(0, hook) + `\n  fixture.workflow={collect:collectWorkflow,find:findNodeByName,select:selectAgent,open:openSettingsFor,save:saveIfSettings,close:closeAllModuleSettings,path:workflowRunPath,hideMenus};\n` + workflow.slice(hook);
let win, total = 0;
const failures = [];
const page = async (script) => {
  const result = await win.webContents.executeJavaScript(`(async()=>{try{return await eval(${JSON.stringify(script)})}catch(error){return{__fixtureError:error.stack||String(error)}}})()`, true);
  if (result?.__fixtureError) throw new Error(result.__fixtureError);
  return result;
};
async function test(name, run) {
  total++;
  try { await run(); process.stdout.write(`PASS ${name}\n`); }
  catch (error) { failures.push({ name, message: error.message }); process.stdout.write(`FAIL ${name}: ${error.stack}\n`); }
}
function setup(defaults) {
  document.addEventListener("DOMContentLoaded", () => document.getElementById("nav-workflow").click());
  fixture.errorDetails = [];
  window.addEventListener("unhandledrejection", (event) => fixture.errorDetails.push(event.reason?.stack || String(event.reason)));
  fixture.language = "it";
  fixture.edge = (from, to, fromPin = "bottom", toPin = "top") => ({ from: { name: from, pin: fromPin }, to: { name: to, pin: toPin } });
  fixture.seed = {
    agents: [
      { type: "boolean", name: "Flag", x: 120, y: 80, value: "true", booleanIndex: 1 },
      { type: "evaluate", name: "Check", x: 120, y: 200, valueType: "boolean", left: "{{boolean_1_out}}", operator: "==", right: "{{boolean_1_out}}", evaluateIndex: 1 },
      { type: "if", name: "Gate", x: 120, y: 340, source: "{{boolean_1_out}}" },
      { type: "text", name: "Yes", x: 280, y: 460, text: "yes", textIndex: 1 },
      { type: "text", name: "No", x: 40, y: 460, text: "no", textIndex: 2 },
      { type: "boolean", name: "Later", x: 280, y: 580, value: "false", booleanIndex: 2 },
      { type: "number", name: "Count", x: 480, y: 200, value: "3", numberIndex: 1 },
    ],
    startPoint: { x: 24, y: 80 },
    stopPoint: { x: 280, y: 700 },
    edges: [
      { from: { name: "__start__", pin: "bottom" }, to: { name: "Flag", pin: "top" } },
      { from: { name: "Flag", pin: "bottom" }, to: { name: "Check", pin: "top" } },
      { from: { name: "Check", pin: "bottom" }, to: { name: "Gate", pin: "top" } },
      { from: { name: "Gate", pin: "true" }, to: { name: "Yes", pin: "top" } },
      { from: { name: "Gate", pin: "false" }, to: { name: "No", pin: "top" } },
      { from: { name: "Yes", pin: "bottom" }, to: { name: "Later", pin: "top" } },
      { from: { name: "Later", pin: "bottom" }, to: { name: "__stop__", pin: "top" } },
      { from: { name: "No", pin: "bottom" }, to: { name: "__stop__", pin: "top" } },
    ],
    view: { x: 0, y: 0, zoom: 1 },
  };
  YAAM.getI18nSync = () => ({
    language: fixture.language,
    translations: { ...(defaults[fixture.language] || {}) },
    languages: [],
  });
  YAAM.getProject = async () => ({ ok: true, root: "/offline/if-project", workflow: fixture.seed });
  YAAM.saveProject = async () => ({ ok: true });
  YAAM.listRuns = async () => ({ ok: true, runs: [] });
  YAAM.listKnowledgeBase = async () => ({ ok: true, resources: [] });
  YAAM.listShells = async () => ({ ok: true, default: "fixture", shells: [{ id: "fixture", name: "Offline shell" }] });
  YAAM.listProviderModels = async () => ({ ok: true, models: [], efforts: [] });
  YAAM.getUsage = async () => ({ ok: true, providers: [] });
  YAAM.setProjectDirty = () => {};
  YAAM.runNode = async () => ({ ok: true, output: "fixture" });
  YAAM.onEngineChunk = () => () => {};
  YAAM.configureIf = (...args) => fixtureAuthority.configureIf(...args);
  fixture.options = (id) => [...document.getElementById(id).options].map((item) => item.value);
  fixture.idle = (id) => fixture.until(() => !document.getElementById(id).hasAttribute("aria-busy"));
}
async function main() {
  await app.whenReady();
  ipcMain.handle("fixture:if-config", (_event, ...args) => configureIf(...args));
  const preload = path.join(scratch, "preload.cjs");
  fs.writeFileSync(preload, `const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('fixtureAuthority',{configureIf:(...args)=>ipcRenderer.invoke('fixture:if-config',...args)});`);
  win = new BrowserWindow({
    width: 1360, height: 900, useContentSize: true, show: false,
    webPreferences: { preload, contextIsolation: true, sandbox: true, backgroundThrottling: false, partition: "if-workflow-" + Date.now() },
  });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] }, (_details, done) => done({ cancel: true }));
  let html = fs.readFileSync(path.join(renderer, "project.html"), "utf8");
  html = html.replace('<script src="js/workflow.js"></script>', () => "<script>" + instrumented + "</script>");
  html = html.replace("<head>", () => `<head><base href="${pathToFileURL(renderer + path.sep).href}"><script>${base.slice(start, end)};mocks();(${setup})(${JSON.stringify(defaults).replaceAll("<", "\\u003c")});</script>`);
  const filename = path.join(scratch, "fixture.html");
  fs.writeFileSync(filename, html);
  await win.loadFile(filename);
  await page("fixture.until(()=>fixture.workflow&&fixture.workflow.find('Gate'))");
  assert.deepEqual(await page("fixture.errorDetails"), [], "workflow initialization");

  await test("If is a triangle with IN on top and IF/ELSE on the side vertices", async () => {
    const result = await page(`(()=>{
      const node=fixture.workflow.find('Gate');
      const pins=[...node.querySelectorAll('.workflow-pin')].map(pin=>({
        id:pin.dataset.pin,
        label:pin.querySelector('.workflow-pin-label')?.textContent||'',
      }));
      return {
        type:node.dataset.type,
        triangle:node.classList.contains('workflow-if'),
        shape:Boolean(node.querySelector('.workflow-if-shape')),
        label:node.querySelector('[data-i18n="If"]')?.textContent||'',
        pins,
        collected:fixture.workflow.collect().agents.find(agent=>agent.name==='Gate'),
      };
    })()`);
    assert.equal(result.type, "if");
    assert.equal(result.triangle, true);
    assert.equal(result.shape, true);
    assert.equal(result.label, "Se");
    assert.deepEqual(result.pins, [
      { id: "top", label: "IN" },
      { id: "false", label: "ALTRIMENTI (false)" },
      { id: "true", label: "SE (true)" },
    ]);
    assert.equal(result.collected.type, "if");
    assert.equal(result.collected.source, "{{boolean_1_out}}");
    assert.equal(Object.hasOwn(result.collected, "ways"), false);
  });

  await test("If settings lists only earlier Boolean and Evaluate outputs", async () => {
    const result = await page(`(async()=>{
      await fixture.workflow.open(fixture.workflow.find('Gate'));
      await fixture.idle('if-settings-source');
      const select=document.getElementById('if-settings-source');
      return {
        visible:document.getElementById('if-settings').checkVisibility(),
        options:fixture.options('if-settings-source'),
        value:select.value,
        output:document.getElementById('if-output-ref'),
      };
    })()`);
    assert.equal(result.visible, true);
    assert.deepEqual(result.options, ["{{boolean_1_out}}", "{{evaluate_1_out}}"]);
    assert.equal(result.value, "{{boolean_1_out}}");
    assert.equal(result.output, null);
  });

  await test("If play path requires both outgoing pins and test execution is disabled", async () => {
    const result = await page(`(()=>{
      const node=fixture.workflow.find('Gate');
      node.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:40,clientY:40}));
      const disabled=document.getElementById('agent-test-execution').disabled;
      fixture.workflow.hideMenus();
      return {disabled, path:fixture.workflow.path()};
    })()`);
    assert.equal(result.disabled, true);
    assert.equal(result.path.ok, true);
  });

  if (failures.length) {
    for (const failure of failures) process.stdout.write(`FAIL ${failure.name}: ${failure.message}\n`);
    process.exitCode = 1;
  } else process.stdout.write(`PASS ${total}/${total} if workflow tests\n`);
  app.exit(process.exitCode || 0);
}
app.whenReady().then(main).catch((error) => {
  process.stderr.write(String(error.stack || error) + "\n");
  app.exit(1);
});
