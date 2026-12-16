#!/usr/bin/env node
/* Builds YAAM's application icon (src/assets/app-icon) from its two sources,
 * drawn on the macOS icon grid: an 824 px tile with continuous corners and
 * its shadow, centred in a 1024 px canvas.
 *
 *   yaam-dark.svg   dark theme (the default)
 *   yaam-light.svg  light theme
 *
 * Built for each theme (src/main/app-icon.js picks the file):
 *   yaam-<theme>.png       1024 px: the Dock icon while YAAM runs (macOS)
 *   yaam-<theme>-tile.png  512 px, the tile alone, without margin and shadow:
 *                          windows (Linux) and notifications (Linux, Windows)
 *   yaam-<theme>.ico       16-256 px, the tile alone: windows (Windows)
 * and, from the dark source, YAAM.icns (16-1024 px): the bundle icon of the
 * development Electron.app and of the notification helper
 * (scripts/macos-app-name.js).
 *
 * The home page shows the SVG sources themselves (app.css); yaam-shine-mask.svg
 * is the Y alone, the mask of its light sweep.
 *
 * Usage: node scripts/app-icon.js   (after editing a source; YAAM.icns needs macOS)
 */
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const sharp = require("sharp");

const DIR = path.join(__dirname, "..", "src", "assets", "app-icon");
const THEMES = ["dark", "light"];
const TILE_SIZE = 512;
const ICO_SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256];
// Image names of an iconset (iconutil) and their size in pixels.
const ICNS_IMAGES = {
  "16x16": 16, "16x16@2x": 32, "32x32": 32, "32x32@2x": 64, "128x128": 128,
  "128x128@2x": 256, "256x256": 256, "256x256@2x": 512, "512x512": 512, "512x512@2x": 1024,
};
// The tile spans 100-924 of the canvas: 24 units of border keep its edge
// clear of the window frame and of the taskbar.
const TILE_VIEWBOX = "76 76 872 872";

// The source without its drop shadow, cropped to the tile.
function tileSvg(svg) {
  const shadow = /<path\b[^>]*\bfilter="url\(#[\w-]*shadow\)"[^>]*\/>\s*/;
  if (!shadow.test(svg) || !svg.includes('viewBox="0 0 1024 1024"')) {
    throw new Error("The icon source is not on the 1024 px grid with a drop shadow.");
  }
  return svg.replace(shadow, "").replace('viewBox="0 0 1024 1024"', `viewBox="${TILE_VIEWBOX}"`);
}

const PNG = { compressionLevel: 9, adaptiveFiltering: true };
// The sources are 1024 px wide at 72 dpi.
const render = svg => sharp(Buffer.from(svg), { density: 72 }).png(PNG).toBuffer();
const resize = (png, size) => sharp(png).resize(size, size, { kernel: "lanczos3" }).png(PNG).toBuffer();

// An ICO of PNG images (Windows Vista and later), smallest first.
function ico(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length + 16 * images.length;
  const entries = images.map(({ size, png }) => {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size >= 256 ? 0 : size, 0);
    entry.writeUInt8(size >= 256 ? 0 : size, 1);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += png.length;
    return entry;
  });
  return Buffer.concat([header, ...entries, ...images.map(image => image.png)]);
}

async function icns(full, file) {
  if (process.platform !== "darwin") {
    process.stderr.write(`${path.basename(file)} is built only on macOS (iconutil): left unchanged.\n`);
    return;
  }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "yaam-icon-"));
  try {
    const iconset = path.join(work, "YAAM.iconset");
    fs.mkdirSync(iconset);
    for (const [name, size] of Object.entries(ICNS_IMAGES)) {
      fs.writeFileSync(path.join(iconset, `icon_${name}.png`), size === 1024 ? full : await resize(full, size));
    }
    execFileSync("iconutil", ["-c", "icns", "-o", file, iconset]);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

async function main() {
  for (const theme of THEMES) {
    const svg = fs.readFileSync(path.join(DIR, `yaam-${theme}.svg`), "utf8");
    const full = await render(svg);
    const tile = await render(tileSvg(svg));
    const icoImages = [];
    for (const size of ICO_SIZES) icoImages.push({ size, png: await resize(tile, size) });
    fs.writeFileSync(path.join(DIR, `yaam-${theme}.png`), full);
    fs.writeFileSync(path.join(DIR, `yaam-${theme}-tile.png`), await resize(tile, TILE_SIZE));
    fs.writeFileSync(path.join(DIR, `yaam-${theme}.ico`), ico(icoImages));
    if (theme === "dark") await icns(full, path.join(DIR, "YAAM.icns"));
  }
  process.stdout.write(`Built the application icon in ${path.relative(process.cwd(), DIR) || "."}\n`);
}

main().catch(error => {
  process.stderr.write(`${error.stack || error}\n`);
  process.exitCode = 1;
});
