/* Offline coverage for General settings: folder label vs Open/Apri button.
 * Run: node_modules/.bin/electron tests/settings-general.electron.cjs
 */
const { app, BrowserWindow } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const defaults = require("./flat-translations.cjs");
const renderer = path.resolve(__dirname, "../src/renderer");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "YAAM-settings-general-"));
app.setPath("userData", path.join(scratch, "data"));
app.setPath("sessionData", path.join(scratch, "sessions"));
app.commandLine.appendSwitch("disable-background-networking");

let win;
const failures = [];
let total = 0;
const page = (script) => win.webContents.executeJavaScript(script, true);

function setup(italian, platform) {
  window.__opened = 0;
  window.__permission = "unknown";
  window.__testsSent = 0;
  window.__testResult = { shown: true };
  window.YAAM = {
    platform,
    getI18nSync: () => ({
      language: "it",
      translations: italian,
      languages: [{ id: "it", lang_name: "Italiano" }, { id: "en", lang_name: "English" }],
    }),
    onLanguageChanged: callback => { window.__languageChanged = callback; },
    setLanguage: async (id) => {
      window.YAAM.getI18nSync = () => ({
        language: id,
        translations: id === "it" ? italian : {},
        languages: [{ id: "it", lang_name: "Italiano" }, { id: "en", lang_name: "English" }],
      });
      window.__languageChanged?.();
      return window.YAAM.getI18nSync();
    },
    openGeneralSettingsFolder: () => { window.__opened += 1; },
    getSettingsSync: () => ({ theme: "light", connectors: {}, uiScale: 1, notifications: "background" }),
    setNotifications: async (mode) => { window.__notifications.push(mode); if (mode === "loud") throw new Error("Invalid notification setting."); },
    getNotificationStatus: async () => window.__permission,
    onNotificationStatus: (callback) => { window.__notificationStatus = callback; },
    openNotificationSettings: async () => { window.__systemSettings += 1; return true; },
    sendTestNotification: async () => { window.__testsSent += 1; return window.__testResult; },
  };
  window.__notifications = [];
  window.__systemSettings = 0;
}

async function loadSettings(platform = "darwin") {
  let html = fs.readFileSync(path.join(renderer, "settings.html"), "utf8");
  html = html.replace(
    "<head>",
    `<head><base href="${pathToFileURL(renderer + path.sep).href}"><script>(${setup})(${JSON.stringify(defaults.it).replaceAll("<", "\\u003c")}, ${JSON.stringify(platform)})</script>`,
  );
  const file = path.join(scratch, "fixture.html");
  fs.writeFileSync(file, html);
  await win.loadFile(file);
  await page("document.readyState === 'complete'");
}

async function test(name, run) {
  total += 1;
  try {
    await run();
    process.stdout.write(`PASS ${name}\n`);
  } catch (error) {
    failures.push({ name, message: error.message });
    process.stdout.write(`FAIL ${name}: ${error.stack}\n`);
  }
}

async function main() {
  await app.whenReady();
  win = new BrowserWindow({
    width: 960,
    height: 720,
    useContentSize: true,
    show: false,
    webPreferences: { contextIsolation: false, sandbox: false, backgroundThrottling: false },
  });
  win.webContents.session.webRequest.onBeforeRequest(
    { urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] },
    (_request, done) => done({ cancel: true }),
  );
  await loadSettings();

  await test("Italian General settings shows the folder description beside Apri", async () => {
    const state = await page(`(() => {
      const label = document.getElementById("general-settings-folder-label");
      const button = document.getElementById("open-general-settings-folder");
      const language = document.getElementById("language-select");
      const labelBox = label.getBoundingClientRect();
      const buttonBox = button.getBoundingClientRect();
      const languageBox = language.getBoundingClientRect();
      return {
        labelTag: label.tagName,
        labelText: label.textContent.trim(),
        buttonTag: button.tagName,
        buttonText: button.textContent.trim(),
        sameRow: Math.abs(labelBox.top - buttonBox.top) < 8,
        buttonRightOfLabel: buttonBox.left > labelBox.right,
        belowLanguage: labelBox.top > languageBox.bottom,
      };
    })()`);
    assert.equal(state.labelTag, "P");
    assert.equal(state.labelText, "Apri cartella dati impostazioni generali");
    assert.equal(state.buttonTag, "BUTTON");
    assert.equal(state.buttonText, "Apri");
    assert.equal(state.sameRow, true);
    assert.equal(state.buttonRightOfLabel, true);
    assert.equal(state.belowLanguage, true);
  });

  await test("the chat notification preference is a localized select that saves on change and reverts a rejected value", async () => {
    const state = await page(`(async () => {
      const select = document.getElementById("notifications-select");
      const row = select.closest("div.flex");
      const texts = [...row.querySelectorAll("p:not(.hidden)")].map(p => p.textContent.trim());
      const options = [...select.options].map(option => [option.value, option.textContent.trim()]);
      const initial = select.value;
      select.value = "never"; select.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 20));
      const afterNever = select.value;
      select.value = "loud"; // not a real option: the select ignores it
      select.value = "always"; select.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 20));
      return { texts, options, initial, afterNever, afterAlways: select.value, saved: window.__notifications, label: select.getAttribute("aria-label"),
        belowLanguage: row.getBoundingClientRect().top > document.getElementById("language-select").getBoundingClientRect().bottom };
    })()`);
    assert.deepEqual(state.texts, ["Notifiche delle chat", "Mostra una notifica di sistema quando una chat termina la risposta o richiede un tuo intervento."]);
    assert.deepEqual(state.options, [["always", "Sempre"], ["background", "Solo quando YAAM è in secondo piano"], ["never", "Mai"]]);
    assert.equal(state.initial, "background", "the saved preference is preselected");
    assert.deepEqual([state.afterNever, state.afterAlways, state.saved], ["never", "always", ["never", "always"]]);
    assert.equal(state.label, "Notifiche delle chat");
    assert.equal(state.belowLanguage, true);
  });

  await test("when macOS turns YAAM's notifications off, the preference says so and opens System Settings", async () => {
    const state = await page(`(async () => {
      const warning = document.getElementById("notifications-blocked");
      const initiallyHidden = warning.classList.contains("hidden");
      window.__notificationStatus("denied");
      const shownText = warning.classList.contains("hidden") ? "" : warning.textContent.replace(/\\s+/g, " ").trim();
      document.getElementById("open-notification-settings").click();
      await new Promise(resolve => setTimeout(resolve, 20));
      window.__notificationStatus("authorized");
      return { initiallyHidden, shownText, opened: window.__systemSettings, hiddenAgain: warning.classList.contains("hidden") };
    })()`);
    assert.equal(state.initiallyHidden, true);
    assert.equal(state.shownText, "macOS non mostra le notifiche di YAAM: consentile nelle Impostazioni di Sistema.");
    assert.equal(state.opened, 1);
    assert.equal(state.hiddenAgain, true);
  });

  await test("the macOS button stays visible but only confirmed missing permissions enable it", async () => {
    const states = await page(`(() => {
      const button = document.getElementById("open-notification-settings");
      return ["unknown", "", "authorized", "provisional", "denied", "notDetermined"].map(status => {
        window.__notificationStatus(status);
        return [status, getComputedStyle(button).display !== "none", button.disabled];
      });
    })()`);
    assert.deepEqual(states, [
      ["unknown", true, true], ["", true, true], ["authorized", true, true],
      ["provisional", true, true], ["denied", true, false], ["notDetermined", true, false],
    ]);
  });

  await test("returning from System Settings refreshes permission and a failed query disables the button", async () => {
    const state = await page(`(async () => {
      const button = document.getElementById("open-notification-settings");
      window.__permission = "denied";
      window.dispatchEvent(new Event("focus"));
      await new Promise(resolve => setTimeout(resolve, 0));
      const deniedDisabled = button.disabled;
      window.__permission = "authorized";
      window.dispatchEvent(new Event("focus"));
      const checkingDisabled = button.disabled;
      await new Promise(resolve => setTimeout(resolve, 0));
      const authorizedDisabled = button.disabled;
      const getter = window.YAAM.getNotificationStatus;
      window.YAAM.getNotificationStatus = async () => { throw new Error("unavailable"); };
      window.__notificationStatus("denied");
      window.dispatchEvent(new Event("focus"));
      await new Promise(resolve => setTimeout(resolve, 0));
      window.YAAM.getNotificationStatus = getter;
      return { deniedDisabled, checkingDisabled, authorizedDisabled, failedDisabled: button.disabled };
    })()`);
    assert.deepEqual(state, { deniedDisabled: false, checkingDisabled: true, authorizedDisabled: true, failedDisabled: true });
  });

  await test("a newer permission event takes precedence over an older pending status query", async () => {
    assert.equal(await page(`(async () => {
      const getter = window.YAAM.getNotificationStatus;
      let resolve;
      window.YAAM.getNotificationStatus = () => new Promise(done => { resolve = done; });
      window.dispatchEvent(new Event("focus"));
      window.__notificationStatus("authorized");
      resolve("denied");
      await new Promise(done => setTimeout(done, 0));
      window.YAAM.getNotificationStatus = getter;
      return document.getElementById("open-notification-settings").disabled;
    })()`), true);
  });

  await test("test notification prevents duplicate clicks, reports delivery, denial and IPC errors, and can retry", async () => {
    const state = await page(`(async () => {
      const button = document.getElementById("test-notification");
      const result = document.getElementById("notification-test-result");
      const sender = window.YAAM.sendTestNotification;
      let resolve;
      window.YAAM.sendTestNotification = () => { window.__testsSent += 1; return new Promise(done => { resolve = done; }); };
      button.click(); button.click();
      const during = { sent: window.__testsSent, disabled: button.disabled };
      resolve({ shown: true });
      await new Promise(done => setTimeout(done, 0));
      const success = result.textContent;
      window.YAAM.sendTestNotification = sender;
      window.__testResult = { shown: false, reason: "denied" };
      button.click();
      await new Promise(done => setTimeout(done, 0));
      const denied = result.textContent;
      window.__testResult = { shown: true, pending: true };
      button.click();
      await new Promise(done => setTimeout(done, 0));
      const pending = result.textContent;
      window.YAAM.sendTestNotification = async () => { throw new Error("IPC unavailable"); };
      button.click();
      await new Promise(done => setTimeout(done, 0));
      return { during, success, denied, pending, failure: result.textContent, retry: !button.disabled,
        visible: getComputedStyle(result).display !== "none" };
    })()`);
    assert.deepEqual(state, {
      during: { sent: 1, disabled: true },
      success: "Notifica di test inviata. Controlla le notifiche di sistema.",
      denied: "Le notifiche sono bloccate nelle impostazioni di sistema.",
      pending: "In attesa del consenso alle notifiche di macOS.",
      failure: "Impossibile inviare la notifica di test.", retry: true, visible: true,
    });
  });

  await test("only the Open button opens the folder, not the descriptive label", async () => {
    const result = await page(`(() => {
      const label = document.getElementById("general-settings-folder-label");
      const button = document.getElementById("open-general-settings-folder");
      window.__opened = 0;
      label.click();
      const afterLabel = window.__opened;
      button.click();
      return { afterLabel, afterButton: window.__opened };
    })()`);
    assert.equal(result.afterLabel, 0);
    assert.equal(result.afterButton, 1);
  });

  await test("English shows Open beside the original description", async () => {
    const state = await page(`(async () => {
      const select = document.getElementById("language-select");
      select.value = "en";
      select.dispatchEvent(new Event("change"));
      await new Promise((resolve) => setTimeout(resolve, 0));
      return {
        label: document.getElementById("general-settings-folder-label").textContent.trim(),
        button: document.getElementById("open-general-settings-folder").textContent.trim(),
      };
    })()`);
    assert.equal(state.label, "Open general settings data folder");
    assert.equal(state.button, "Open");
  });

  for (const platform of ["win32", "linux"]) {
    await test(`${platform} hides the macOS settings button and still sends a test notification`, async () => {
      await loadSettings(platform);
      const state = await page(`(async () => {
        window.__notificationStatus("denied");
        const settings = document.getElementById("open-notification-settings");
        const test = document.getElementById("test-notification");
        settings.click(); test.click();
        await new Promise(done => setTimeout(done, 0));
        return { settingsHidden: getComputedStyle(settings).display === "none", disabled: settings.disabled,
          warningHidden: getComputedStyle(document.getElementById("notifications-blocked")).display === "none",
          testVisible: getComputedStyle(test).display !== "none", sent: window.__testsSent, opened: window.__systemSettings };
      })()`);
      assert.deepEqual(state, { settingsHidden: true, disabled: true, warningHidden: true, testVisible: true, sent: 1, opened: 0 });
    });
  }

  if (failures.length) {
    process.stderr.write(`${failures.length}/${total} failed\n`);
    app.exit(1);
    return;
  }
  process.stdout.write(`${total} passed\n`);
  app.exit(0);
}

main().catch((error) => {
  process.stderr.write(error.stack + "\n");
  app.exit(1);
});
