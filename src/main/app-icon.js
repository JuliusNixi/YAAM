/* YAAM's application icon (src/assets/app-icon, built by scripts/app-icon.js)
 * in the variant of the theme: the dark monogram for the dark theme, the
 * light one for the light theme.
 *
 * macOS shows the Dock icon in the Dock, in the application switcher, in the
 * About panel and in message boxes; the bundle icon is the dark one
 * (YAAM.icns, see scripts/macos-app-name.js). Windows and Linux show the
 * window icon on the title bar and in the taskbar, and the tile alone in
 * notifications.
 */
const path = require("path");
const { ASSETS_DIR } = require("./paths");

const APP_ICON_DIR = path.join(ASSETS_DIR, "app-icon");

function appIconVariant(theme) {
  return theme === "light" ? "light" : "dark";
}

// The Dock icon (macOS) or the window icon (Windows, Linux).
function appIconFile(theme, platform = process.platform) {
  const variant = appIconVariant(theme);
  if (platform === "darwin") return path.join(APP_ICON_DIR, `yaam-${variant}.png`);
  if (platform === "win32") return path.join(APP_ICON_DIR, `yaam-${variant}.ico`);
  return path.join(APP_ICON_DIR, `yaam-${variant}-tile.png`);
}

// The image of a notification (Windows, Linux): the tile, without margin and shadow.
function notificationIconFile(theme) {
  return path.join(APP_ICON_DIR, `yaam-${appIconVariant(theme)}-tile.png`);
}

module.exports = { APP_ICON_DIR, appIconFile, appIconVariant, notificationIconFile };
