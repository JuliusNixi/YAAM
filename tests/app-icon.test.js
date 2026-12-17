const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { APP_ICON_DIR, appIconFile, appIconVariant, notificationIconFile } = require("../src/main/app-icon");
const { createChatNotifier, toastXml } = require("../src/main/chat-notifications");

const root = path.join(__dirname, "..");

function pngSize(file) {
  const data = fs.readFileSync(file);
  assert.equal(data.readUInt32BE(0), 0x89504e47, `${path.basename(file)} is not a PNG`);
  return [data.readUInt32BE(16), data.readUInt32BE(20)];
}

// The images of an ICO: PNG entries (Windows Vista and later).
function icoSizes(file) {
  const data = fs.readFileSync(file);
  assert.deepEqual([data.readUInt16LE(0), data.readUInt16LE(2)], [0, 1], `${path.basename(file)} is not an ICO`);
  const sizes = [];
  let end = 6 + 16 * data.readUInt16LE(4);
  for (let i = 0; i < data.readUInt16LE(4); i++) {
    const entry = 6 + 16 * i;
    const size = data.readUInt8(entry) || 256;
    const length = data.readUInt32LE(entry + 8), offset = data.readUInt32LE(entry + 12);
    assert.equal(data.readUInt32BE(offset), 0x89504e47);
    assert.deepEqual([data.readUInt32BE(offset + 16), data.readUInt32BE(offset + 20)], [size, size]);
    end = Math.max(end, offset + length);
    sizes.push(size);
  }
  assert.equal(end, data.length);
  return sizes;
}

function icnsTypes(file) {
  const data = fs.readFileSync(file);
  assert.equal(data.toString("latin1", 0, 4), "icns");
  assert.equal(data.readUInt32BE(4), data.length);
  const types = [];
  for (let offset = 8; offset < data.length; offset += data.readUInt32BE(offset + 4)) types.push(data.toString("latin1", offset, offset + 4));
  return types;
}

test("each theme has its own variant, dark by default", () => {
  assert.equal(appIconVariant("light"), "light");
  assert.equal(appIconVariant("dark"), "dark");
  assert.equal(appIconVariant(undefined), "dark");
  assert.equal(appIconVariant("unknown"), "dark");
});

test("the Dock icon of macOS keeps the margin and shadow of the icon grid", () => {
  for (const theme of ["dark", "light"]) {
    const file = appIconFile(theme, "darwin");
    assert.equal(file, path.join(APP_ICON_DIR, `yaam-${theme}.png`));
    assert.deepEqual(pngSize(file), [1024, 1024]);
  }
});

test("Windows windows use an ICO of the tile, Linux windows and notifications a PNG of the tile", () => {
  for (const theme of ["dark", "light"]) {
    assert.deepEqual(icoSizes(appIconFile(theme, "win32")), [16, 20, 24, 32, 40, 48, 64, 128, 256]);
    const tile = path.join(APP_ICON_DIR, `yaam-${theme}-tile.png`);
    assert.equal(appIconFile(theme, "linux"), tile);
    assert.equal(notificationIconFile(theme), tile);
    assert.deepEqual(pngSize(tile), [512, 512]);
  }
});

test("the bundle icon has every size macOS asks for, up to 1024 px", () => {
  const types = icnsTypes(path.join(APP_ICON_DIR, "YAAM.icns"));
  // 16, 32, 64, 128, 256, 512 and 1024 px images (iconutil's PNG types).
  for (const type of ["ic11", "ic12", "ic07", "ic13", "ic08", "ic14", "ic09", "ic10"]) assert.ok(types.includes(type), `${type} in ${types}`);
});

test("the SVG sources are on the 1024 px grid of the build script", () => {
  for (const theme of ["dark", "light"]) {
    const svg = fs.readFileSync(path.join(APP_ICON_DIR, `yaam-${theme}.svg`), "utf8");
    assert.match(svg, /viewBox="0 0 1024 1024"/);
    assert.match(svg, /<path\b[^>]*\bfilter="url\(#[\w-]*shadow\)"[^>]*\/>/);
  }
});

test("a Windows toast shows the icon as its logo; without an icon it is unchanged", () => {
  const icon = path.join(APP_ICON_DIR, "yaam-dark-tile.png");
  const plain = toastXml({ title: "T", body: "B", launch: "a=1&b=2" });
  assert.doesNotMatch(plain, /<image/);
  const xml = toastXml({ title: "T", body: "B", launch: "a=1&b=2", icon });
  const src = pathToFileURL(icon).href.replace(/&/g, "&amp;");
  assert.equal(xml, plain.replace("</binding>", `<image placement="appLogoOverride" src="${src}"/></binding>`));
});

test("notifications carry YAAM's icon on Windows and Linux, never on macOS", async () => {
  for (const platform of ["linux", "win32", "darwin"]) {
    const shown = [];
    class Notification {
      constructor(options) { this.options = options; this.handlers = {}; }
      static isSupported() { return true; }
      on(event, handler) { this.handlers[event] = handler; }
      show() { shown.push(this.options); this.handlers.show?.(); }
    }
    const icon = notificationIconFile("light");
    const api = createChatNotifier({ Notification, platform, getMode: () => "always", windowsAppId: "YAAM-test", iconFile: () => icon, showTimeoutMs: 10 });
    const result = await api.notify({ conversationId: "chat-i", title: "Titolo", body: "Corpo" });
    assert.equal(result.shown, true, platform);
    const options = shown[0];
    if (platform === "darwin") {
      assert.equal(options.icon, undefined);
    } else {
      assert.equal(options.icon, icon);
    }
    if (platform === "win32") assert.match(options.toastXml, /<image placement="appLogoOverride" src="file:\/\/[^"]+yaam-light-tile\.png"\/>/);
  }
});

test("the caption uses the matching PNG tile for each theme", () => {
  const css = fs.readFileSync(path.join(root, "src", "renderer", "app.css"), "utf8");
  assert.match(css, /\.window-caption::before\s*\{[^}]*url\("\.\.\/assets\/app-icon\/yaam-dark-tile\.png"\)/);
  assert.match(css, /\[data-theme="light"\] \.window-caption::before\s*\{[^}]*url\("\.\.\/assets\/app-icon\/yaam-light-tile\.png"\)/);
});

test("the home page shows the icon of the theme before the wordmark", () => {
  const html = fs.readFileSync(path.join(root, "src", "renderer", "index.html"), "utf8");
  assert.match(html, /<header class="home-brand">\s*<span class="home-logo" aria-hidden="true"><\/span>\s*<h1 class="home-wordmark">YAAM<\/h1>/);
  const css = fs.readFileSync(path.join(root, "src", "renderer", "app.css"), "utf8");
  // The window caption has a separate pair of PNG tiles. Check the home
  // selectors independently so those tiles cannot substitute for the SVG logo.
  const logo = [...css.matchAll(/\.home-logo(?:::[a-z-]+)?\s*\{([^}]*)\}/g)].map(match => match[1]).join("\n");
  const images = [...logo.matchAll(/url\("\.\.\/assets\/app-icon\/([^"]+)"\)/g)].map(match => match[1]);
  assert.deepEqual([...new Set(images)].sort(), ["yaam-dark.svg", "yaam-light.svg", "yaam-shine-mask.svg"]);
  for (const name of images) assert.ok(fs.existsSync(path.join(APP_ICON_DIR, name)), name);
  assert.match(css, /\[data-theme="light"\] \.home-logo \{\s*background-image: url\("\.\.\/assets\/app-icon\/yaam-light\.svg"\);/);
});
