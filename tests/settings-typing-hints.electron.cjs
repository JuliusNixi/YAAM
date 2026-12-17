/* Offline settings coverage: no provider CLIs or existing application state. */
const { app, BrowserWindow } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const defaults = require("./flat-translations.cjs");
const renderer = path.resolve(__dirname, "../src/renderer");
const scratch = fs.mkdtempSync(path.join(process.env.YAAM_TEST_TMPDIR || os.tmpdir(), "settings-typing-hints-"));
app.setPath("userData", path.join(scratch, "data"));
app.setPath("sessionData", path.join(scratch, "sessions"));
app.commandLine.appendSwitch("disable-background-networking");
app.on("window-all-closed", () => {});
let win;
let checks = 0;
const page = script => win.webContents.executeJavaScript(script, true);

function setup(italian, settings, language) {
  window.__savedSettings = settings;
  window.__calls = [];
  window.__catalogError = false;
  window.__saveError = false;
  window.__language = language;
  window.YAAM = {
    getI18nSync: () => ({ language: window.__language, translations: window.__language === "it" ? italian : {}, languages: [{ id: "it", lang_name: "Italiano" }, { id: "en", lang_name: "English" }] }),
    setLanguage: async id => { window.__language = id; },
    getSettingsSync: () => structuredClone(window.__savedSettings),
    listProviderModels: async provider => {
      window.__calls.push({ type: "catalog", provider });
      if (window.__catalogError) return { ok: false };
      await Promise.resolve();
      return { ok: true, defaultModel: `${provider}-small`, models: [
        { id: `${provider}-small`, label: `${provider} Small`, efforts: ["low", "medium", "high"], defaultEffort: "low" },
        { id: `${provider}-automatic`, label: `${provider} Automatic`, efforts: [] },
      ], efforts: ["high"] };
    },
    setTypingHints: async config => {
      window.__calls.push({ type: "save", config });
      if (window.__saveError) return { ok: false, errorKey: "Could not save typing hints settings." };
      window.__savedSettings.typingHints = structuredClone(config);
      return { ok: true, config };
    },
  };
}

async function load(settings, language) {
  if (win) win.destroy();
  win = new BrowserWindow({ width: 1100, height: 820, show: false, useContentSize: true, webPreferences: { contextIsolation: false, sandbox: false, backgroundThrottling: false } });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] }, (_request, done) => done({ cancel: true }));
  let html = fs.readFileSync(path.join(renderer, "settings.html"), "utf8");
  html = html.replace("<head>", `<head><base href="${pathToFileURL(renderer + path.sep).href}"><script>(${setup})(${JSON.stringify(defaults.it).replaceAll("<", "\\u003c")},${JSON.stringify(settings)},${JSON.stringify(language)})</script>`);
  const file = path.join(scratch, "fixture.html");
  fs.writeFileSync(file, html);
  await win.loadFile(file);
}

async function test(name, run) {
  await run();
  checks += 1;
  process.stdout.write(`PASS ${name}\n`);
}

async function main() {
  await app.whenReady();
  const testProvider = process.env.YAAM_TEST_PROVIDER || "openai";
  for (const theme of ["light", "dark"]) for (const language of ["en", "it"]) {
    const tag = `${theme}/${language}`;
    await load({ theme, uiScale: 1, connectors: { [testProvider]: "connected", claude: "not connected", grok: "unknown" }, typingHints: { enabled: false, provider: "", model: "", effort: "" } }, language);
    await test(`${tag}: default off, translated section and no catalog request`, async () => {
      const result = await page(`(() => {
        document.querySelector('[data-section="writing-assistance"]').click();
        return { checked: document.getElementById('typing-hints-enabled').checked,
          section: getComputedStyle(document.getElementById('section-writing-assistance')).display,
          heading: document.querySelector('#section-writing-assistance h1').textContent.trim(),
          scope: document.getElementById('typing-hints-scope').innerText.trim(),
          describedBy: document.getElementById('typing-hints-enabled').getAttribute('aria-describedby'),
          hidden: document.getElementById('typing-hints-options').classList.contains('hidden'), calls: window.__calls.length };
      })()`);
      assert.equal(result.checked, false);
      assert.notEqual(result.section, "none");
      assert.equal(result.hidden, true);
      assert.equal(result.calls, 0);
      assert.equal(result.heading, language === "it" ? "Assistenza alla scrittura" : "Writing assistance");
      assert.equal(result.scope, language === "it" ? "Le impostazioni valgono per tutti i progetti. Per generare i suggerimenti, il provider scelto riceve la bozza e il contesto della chat." : "These settings apply to all projects. The selected provider receives your draft and the chat context to generate suggestions.");
      assert.match(result.describedBy, /\btyping-hints-scope\b/);
    });
    await test(`${tag}: enabling requires connected provider, model and effort`, async () => {
      const result = await page(`(() => {
        document.getElementById('typing-hints-enabled').click();
        document.getElementById('typing-hints-provider-button').click();
        return { disabled: document.getElementById('typing-hints-apply').disabled,
          persisted: window.__savedSettings.typingHints.enabled,
          providers: [...document.querySelectorAll('#typing-hints-provider-list button')].map(el=>el.dataset.provider),
          menu: document.getElementById('typing-hints-provider-menu').matches(':popover-open'),
          cost: document.getElementById('typing-hints-cost').textContent.trim() };
      })()`);
      assert.equal(result.disabled, true);
      assert.equal(result.persisted, false);
      assert.deepEqual(result.providers, [testProvider]);
      assert.equal(result.menu, true);
      assert.equal(result.cost, language === "it" ? defaults.it["Choose a model that is both inexpensive and fast: suggestions run frequently while you write."] : "Choose a model that is both inexpensive and fast: suggestions run frequently while you write.");
      await page(`document.querySelector('#typing-hints-provider-list [data-provider="${testProvider}"]').click()`);
      await page("new Promise(resolve=>setTimeout(resolve,0))");
      const selected = await page(`({ disabled: document.getElementById('typing-hints-apply').disabled,
        model: document.getElementById('typing-hints-model').value, effort: document.getElementById('typing-hints-effort-value').textContent,
        range: document.getElementById('typing-hints-effort').type })`);
      assert.equal(selected.disabled, false);
      assert.equal(selected.model, `${testProvider}-small`);
      assert.equal(selected.effort, "low");
      assert.equal(selected.range, "range");
    });
    await test(`${tag}: timeout defaults to 120, rejects nonpositive values and accepts fractions`, async () => {
      assert.equal(await page("document.getElementById('typing-hints-timeout').value"),'120');
      for (const value of ['', '0', '-2']) {
        const state=await page(`(()=>{const i=document.getElementById('typing-hints-timeout');i.value=${JSON.stringify(value)};i.dispatchEvent(new Event('input',{bubbles:true}));return {disabled:document.getElementById('typing-hints-apply').disabled,valid:i.checkValidity()};})()`);
        assert.deepEqual(state,{disabled:true,valid:false});
      }
      const fractional=await page(`(()=>{const i=document.getElementById('typing-hints-timeout');i.value='2.5';i.dispatchEvent(new Event('input',{bubbles:true}));return i.checkValidity()&&!document.getElementById('typing-hints-apply').disabled;})()`);
      assert.equal(fractional,true);
      await page("document.getElementById('typing-hints-timeout').value='120';document.getElementById('typing-hints-timeout').dispatchEvent(new Event('input',{bubbles:true}))");
    });
    await test(`${tag}: selection is saved atomically and reopened`, async () => {
      await page(`document.getElementById('typing-hints-apply').click()`);
      await page("new Promise(resolve=>setTimeout(resolve,0))");
      const settings = await page("window.__savedSettings");
      assert.deepEqual(settings.typingHints, { enabled: true, provider: testProvider, model: `${testProvider}-small`, effort: "low", timeoutMinutes: 120 });
      await load(settings, language);
      await page(`document.querySelector('[data-section="writing-assistance"]').click()`);
      await page("new Promise(resolve=>setTimeout(resolve,0))");
      const reopened = await page(`({ checked: document.getElementById('typing-hints-enabled').checked,
        disabled: document.getElementById('typing-hints-apply').disabled, model: document.getElementById('typing-hints-model').value })`);
      assert.equal(reopened.checked, true);
      assert.equal(reopened.disabled, true);
      assert.equal(reopened.model, `${testProvider}-small`);
    });
    await test(`${tag}: no-effort models use an explicit provider default and support keyboard dismissal`, async () => {
      const result = await page(`(() => {
        document.getElementById('typing-hints-provider-button').click();
        const select = document.getElementById('typing-hints-model');
        select.value='${testProvider}-automatic'; select.dispatchEvent(new Event('change'));
        document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
        return { label: document.getElementById('typing-hints-effort-value').textContent,
          menu: document.getElementById('typing-hints-provider-menu').matches(':popover-open'),
          active: document.activeElement.id, disabled: document.getElementById('typing-hints-apply').disabled };
      })()`);
      assert.equal(result.label, language === "it" ? "Predefinito del provider" : "Provider default");
      assert.equal(result.menu, false);
      assert.equal(result.active, "typing-hints-provider-button");
      assert.equal(result.disabled, false);
      await page(`document.getElementById('typing-hints-apply').click()`);
      await page("new Promise(resolve=>setTimeout(resolve,0))");
      assert.equal(await page("window.__savedSettings.typingHints.effort"), "default");
    });
    await test(`${tag}: disabling is saved and no further catalog work is required`, async () => {
      const before = await page("window.__calls.filter(x=>x.type==='catalog').length");
      // An unfinished number must not lock the user out of switching hints off.
      await page(`(() => {
        const timeout = document.getElementById('typing-hints-timeout');
        timeout.focus();
        timeout.value = '';
        timeout.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await page(`document.getElementById('typing-hints-enabled').click();document.getElementById('typing-hints-apply').click()`);
      await page("new Promise(resolve=>setTimeout(resolve,0))");
      assert.equal(await page("window.__savedSettings.typingHints.enabled"), false);
      assert.equal(await page("window.__savedSettings.typingHints.timeoutMinutes"), 120);
      assert.equal(await page("window.__calls.filter(x=>x.type==='catalog').length"), before);
    });
  }
  await test("catalog failures prevent enabling and can recover", async () => {
    await load({ theme: "dark", connectors: { claude: "connected", grok: "connected" }, typingHints: { enabled: false, provider: "", model: "", effort: "" } }, "it");
    await page(`document.querySelector('[data-section="writing-assistance"]').click();document.getElementById('typing-hints-enabled').click();window.__catalogError=true;document.getElementById('typing-hints-provider-button').click();document.querySelector('[data-provider="claude"].chat-provider-option').click()`);
    await page("new Promise(resolve=>setTimeout(resolve,0))");
    assert.equal(await page("document.getElementById('typing-hints-apply').disabled"), true);
    assert.equal(await page("document.getElementById('typing-hints-catalog-error').classList.contains('hidden')"), false);
    await page(`window.__catalogError=false;document.querySelector('[data-provider="claude"].chat-provider-option').click()`);
    await page("new Promise(resolve=>setTimeout(resolve,0))");
    assert.equal(await page("document.getElementById('typing-hints-apply').disabled"), false);
    await page(`window.__saveError=true;document.getElementById('typing-hints-apply').click()`);
    await page("new Promise(resolve=>setTimeout(resolve,0))");
    assert.equal(await page("window.__savedSettings.typingHints.enabled"), false);
    assert.equal(await page("document.getElementById('typing-hints-status').textContent"), defaults.it["Could not save typing hints settings."]);
  });
  await test("disconnected selections cannot be applied, newly connected Grok becomes available", async () => {
    await page(`window.__savedSettings.connectors.claude='not connected';window.dispatchEvent(new Event('YAAM:connectors-changed'));document.getElementById('typing-hints-provider-button').click()`);
    const values = await page(`({disabled:document.getElementById('typing-hints-apply').disabled,providers:[...document.querySelectorAll('#typing-hints-provider-list button')].map(x=>x.dataset.provider)})`);
    assert.equal(values.disabled, true);
    assert.deepEqual(values.providers, ["grok"]);
    await page(`document.querySelector('[data-provider="grok"].chat-provider-option').click()`);
    await page("new Promise(resolve=>setTimeout(resolve,0))");
    assert.equal(await page("document.getElementById('typing-hints-model').value"), "grok-small");
    await page(`window.__saveError=false;document.getElementById('typing-hints-apply').click()`);
    await page("new Promise(resolve=>setTimeout(resolve,0))");
    assert.equal(await page("window.__savedSettings.typingHints.provider"), "grok");
  });
  process.stdout.write(`${checks} passed\n`);
  win.destroy();
  fs.rmSync(scratch, { recursive: true, force: true });
  app.exit(0);
}

main().catch(error => { process.stderr.write(error.stack + "\n"); app.exit(1); });
