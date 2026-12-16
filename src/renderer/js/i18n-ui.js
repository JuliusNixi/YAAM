// getI18nSync() copies every translation across the context bridge: once per
// label, that took seconds to draw a long chat. Keep the copy until the preload
// reports another revision; without one (test pages) ask every time.
let i18nCopy = null, i18nCopyRevision;
function currentI18n() {
  const revision = window.YAAM?.getI18nRevision?.();
  if (revision === undefined) return window.YAAM?.getI18nSync?.();
  if (!i18nCopy || revision !== i18nCopyRevision) {
    i18nCopy = window.YAAM?.getI18nSync?.() || null;
    i18nCopyRevision = revision;
  }
  return i18nCopy;
}

function t(key, vars = {}) {
  const table = currentI18n()?.translations || {};
  if (window.YAAMI18nMessage) return window.YAAMI18nMessage.translateMessage(key, table, vars);
  return String(table[key] ?? key).replace(/\{\{(\w+)\}\}|\{(\w+)\}/g, (match, double, single) =>
    Object.hasOwn(vars, double || single) ? String(vars[double || single]) : match);
}

function applyI18n(root = document) {
  for (const template of root.querySelectorAll("template")) applyI18n(template.content);
  root.querySelectorAll("[data-i18n]").forEach((el) => {
    if (el.classList.contains("agent-name")) return;
    el.textContent = t(el.getAttribute("data-i18n"));
  });
  root.querySelectorAll("[data-i18n-aria]").forEach((el) => {
    const label = t(el.getAttribute("data-i18n-aria"));
    el.setAttribute("aria-label", label);
    // Native tooltips stay on the title attribute. When it starts as the same
    // catalog key as the accessible name, keep the two translations together.
    if (el.hasAttribute("title") && !el.hasAttribute("data-i18n-title")) {
      el.setAttribute("title", label);
    }
  });
  root.querySelectorAll("[data-i18n-title]").forEach((el) => {
    el.setAttribute("title", t(el.getAttribute("data-i18n-title")));
  });
  root.querySelectorAll("[data-i18n-alt]").forEach((el) => {
    el.setAttribute("alt", t(el.getAttribute("data-i18n-alt")));
  });
  root.querySelectorAll("[data-i18n-tip]").forEach((el) => {
    el.setAttribute("data-tip", t(el.getAttribute("data-i18n-tip")));
  });
  root.querySelectorAll("[data-i18n-placeholder]").forEach((el) => {
    el.setAttribute("placeholder", t(el.getAttribute("data-i18n-placeholder")));
  });
  if (root !== document) return;
  const language = currentI18n()?.language;
  if (language) document.documentElement.lang = language;
  const titleKey = document.documentElement.getAttribute("data-i18n-title");
  if (titleKey) {
    document.title = t(titleKey);
  }
}

function fillLanguageSelect() {
  const select = document.getElementById("language-select");
  if (!select) return;
  const i18n = currentI18n();
  if (!i18n?.languages) return;

  const current = i18n.language;
  select.innerHTML = "";
  for (const lang of i18n.languages) {
    const option = document.createElement("option");
    option.value = lang.id;
    option.textContent = lang.lang_name;
    if (lang.id === current) option.selected = true;
    select.appendChild(option);
  }
}

window.YAAM?.onLanguageChanged?.(() => window.dispatchEvent(new Event("YAAM:language-changed")));
window.addEventListener("YAAM:language-changed", () => {
  applyI18n();
  fillLanguageSelect();
});

document.addEventListener("DOMContentLoaded", () => {
  applyI18n();
  fillLanguageSelect();

  const select = document.getElementById("language-select");
  if (!select) return;
  select.addEventListener("change", async () => {
    await window.YAAM?.setLanguage?.(select.value);
    if (typeof window.refreshConnectorLabels === "function") {
      window.refreshConnectorLabels();
    }
  });
});
