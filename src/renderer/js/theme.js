function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
}

document.addEventListener("dragstart", (event) => {
  event.preventDefault();
});

const initialSettings = window.YAAM?.getSettingsSync?.();
applyTheme(initialSettings?.theme === "light" ? "light" : "dark");
if (window.YAAM?.platform === "win32") window.YAAM.onWindowTheme?.(applyTheme);

document.addEventListener("DOMContentLoaded", () => {
  const toggle = document.getElementById("theme-toggle");
  if (!toggle) return;

  const theme = document.documentElement.getAttribute("data-theme") || "dark";
  toggle.checked = theme === "dark";
  toggle.addEventListener("change", async () => {
    const next = toggle.checked ? "dark" : "light";
    applyTheme(next);
    await window.YAAM?.setTheme?.(next);
  });
});
