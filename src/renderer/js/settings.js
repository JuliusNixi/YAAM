function statusLabel(status) {
  if (status === "connected") return "Connected";
  if (status === "not connected") return "Not Connected";
  return "Unknown";
}

const links = document.querySelectorAll("[data-section]");
const sections = {
  general: document.getElementById("section-general"),
  appearance: document.getElementById("section-appearance"),
  "llm-connectors": document.getElementById("section-llm-connectors"),
  "writing-assistance": document.getElementById("section-writing-assistance"),
  advanced: document.getElementById("section-advanced"),
};

function showSection(id) {
  if (id !== "appearance") {
    resetScaleSlider();
  }
  for (const [name, el] of Object.entries(sections)) {
    if (!el) continue;
    el.classList.toggle("hidden", name !== id);
  }
  for (const link of links) {
    link.classList.toggle("menu-active", link.dataset.section === id);
  }
  window.dispatchEvent(new CustomEvent("YAAM:settings-section-changed", { detail: { id } }));
}

function applyConnectorStatus(provider, status) {
  const light = document.querySelector(
    `.connector-light[data-provider="${provider}"]`
  );
  if (!light) return;
  light.dataset.status = status;
  const key = statusLabel(status);
  const label = t(key);
  light.setAttribute("data-i18n-aria", key);
  light.setAttribute("aria-label", label);
  const tip = light.closest(".tooltip");
  if (tip) {
    tip.setAttribute("data-i18n-tip", key);
    tip.setAttribute("data-tip", label);
  }
}

function applySettings(settings) {
  if (!settings?.connectors) return;
  for (const [provider, status] of Object.entries(settings.connectors)) {
    applyConnectorStatus(provider, status);
  }
}

applySettings(window.YAAM?.getSettingsSync?.());
window.refreshConnectorLabels = () => {
  applySettings(window.YAAM?.getSettingsSync?.());
};
let checkingInstallations = false;
async function refreshInstallations() {
  if (checkingInstallations || !sections["llm-connectors"] || sections["llm-connectors"].classList.contains("hidden")) return;
  checkingInstallations = true;
  try {
    await window.YAAM?.getSettings?.({ checkInstallations: true });
  } finally {
    checkingInstallations = false;
  }
}
window.addEventListener("focus", refreshInstallations);
window.addEventListener("YAAM:settings-section-changed", event => {
  if (event.detail?.id === "llm-connectors") void refreshInstallations();
});
window.YAAM?.onConnectorsChanged?.(() => {
  applySettings(window.YAAM?.getSettingsSync?.());
  window.dispatchEvent(new Event("YAAM:connectors-changed"));
});

const notificationsSelect = document.getElementById("notifications-select");

function resetNotificationsSelect() {
  if (!notificationsSelect) return;
  const mode = window.YAAM?.getSettingsSync?.()?.notifications;
  if (typeof mode === "string" && [...notificationsSelect.options].some(option => option.value === mode)) notificationsSelect.value = mode;
}

resetNotificationsSelect();
notificationsSelect?.addEventListener("change", async () => {
  try { await window.YAAM?.setNotifications?.(notificationsSelect.value); }
  catch { resetNotificationsSelect(); }
});

// Use the host platform and the OS permission, not the chat notification mode.
const notificationsBlocked = document.getElementById("notifications-blocked");
const openNotificationSettings = document.getElementById("open-notification-settings");
const testNotification = document.getElementById("test-notification");
const notificationTestResult = document.getElementById("notification-test-result");
const isMacNotifications = window.YAAM?.platform === "darwin";
let notificationStatusRevision = 0;
function showNotificationStatus(status) {
  notificationsBlocked?.classList.toggle("hidden", !isMacNotifications || status !== "denied");
  if (openNotificationSettings) {
    openNotificationSettings.classList.toggle("hidden", !isMacNotifications);
    openNotificationSettings.disabled = !isMacNotifications || (status !== "denied" && status !== "notDetermined");
  }
}
async function refreshNotificationStatus() {
  if (!isMacNotifications) return;
  const revision = ++notificationStatusRevision;
  showNotificationStatus("unknown");
  try {
    const status = await window.YAAM?.getNotificationStatus?.();
    if (revision === notificationStatusRevision) showNotificationStatus(status);
  } catch {
    if (revision === notificationStatusRevision) showNotificationStatus("unknown");
  }
}
showNotificationStatus("unknown");
window.YAAM?.onNotificationStatus?.(status => {
  notificationStatusRevision += 1;
  showNotificationStatus(status);
});
void refreshNotificationStatus();
window.addEventListener("focus", () => { void refreshNotificationStatus(); });
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) void refreshNotificationStatus();
});
window.addEventListener("YAAM:settings-section-changed", event => {
  if (event.detail?.id === "general") void refreshNotificationStatus();
});

function showNotificationTestResult(key, failed = false) {
  if (!notificationTestResult) return;
  notificationTestResult.dataset.i18n = key;
  notificationTestResult.textContent = t(key);
  notificationTestResult.classList.remove("hidden");
  notificationTestResult.classList.toggle("text-warning", failed);
}
openNotificationSettings?.addEventListener("click", async () => {
  if (openNotificationSettings.disabled) return;
  openNotificationSettings.disabled = true;
  try {
    if (!(await window.YAAM?.openNotificationSettings?.())) {
      showNotificationTestResult("Could not open notification settings.", true);
    }
  } catch {
    showNotificationTestResult("Could not open notification settings.", true);
  } finally {
    await refreshNotificationStatus();
  }
});
testNotification?.addEventListener("click", async () => {
  if (testNotification.disabled) return;
  testNotification.disabled = true;
  notificationTestResult?.classList.add("hidden");
  try {
    const result = await window.YAAM?.sendTestNotification?.();
    if (result?.pending) showNotificationTestResult("Waiting for macOS notification permission.");
    else if (result?.shown) showNotificationTestResult("Test notification sent. Check your system notifications.");
    else if (result?.reason === "denied") showNotificationTestResult("Notifications are blocked in your system settings.", true);
    else if (result?.reason === "unsupported") showNotificationTestResult("System notifications are not available.", true);
    else showNotificationTestResult("Could not send the test notification.", true);
  } catch {
    showNotificationTestResult("Could not send the test notification.", true);
  } finally {
    testNotification.disabled = false;
    void refreshNotificationStatus();
  }
});

const scaleInput = document.getElementById("ui-scale");
const scaleValue = document.getElementById("ui-scale-value");

function savedUiScale() {
  return window.YAAM?.getSettingsSync?.()?.uiScale ?? 1;
}

function resetScaleSlider() {
  if (!scaleInput || !scaleValue) return;
  const scale = savedUiScale();
  scaleInput.value = String(scale);
  scaleValue.textContent = `${Math.round(scale * 100)}%`;
}

resetScaleSlider();
scaleInput?.addEventListener("input", () => {
  const uiScale = Number(scaleInput.value);
  scaleValue.textContent = `${Math.round(uiScale * 100)}%`;
});
document.getElementById("ui-scale-apply")?.addEventListener("click", () => {
  window.YAAM?.setUiScale?.(Number(scaleInput.value));
});

for (const link of links) {
  link.addEventListener("click", (event) => {
    event.preventDefault();
    showSection(link.dataset.section);
  });
}

document.getElementById("open-general-settings-folder")?.addEventListener("click", () => {
  window.YAAM?.openGeneralSettingsFolder?.();
});
document.getElementById("reset-settings")?.addEventListener("click", () => {
  window.YAAM?.resetSettings?.();
});
document.getElementById("show-credits")?.addEventListener("click", () => {
  window.YAAM?.showCredits?.();
});

document.querySelectorAll("[data-connect]").forEach((button) => {
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      const result = await window.YAAM?.connectProvider?.(
        button.dataset.connect
      );
      if (result?.status) {
        applyConnectorStatus(button.dataset.connect, result.status);
        window.dispatchEvent(new Event("YAAM:connectors-changed"));
      }
    } finally {
      button.disabled = false;
    }
  });
});
