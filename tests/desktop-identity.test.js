const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { windowsTaskbarDetails, installLinuxSourceEntry } = require("../src/main/desktop-identity");

test("Windows taskbar properties name YAAM and quote the source and packaged launch commands", () => {
  const executable = "C:\\Program Files\\Electron\\electron.exe";
  const folder = "C:\\Projects\\YAAM checkout";
  const dev = windowsTaskbarDetails(executable, folder);
  assert.equal(dev.relaunchDisplayName, "YAAM");
  assert.equal(dev.appId, "com.YAAM.app.Dev");
  assert.equal(dev.relaunchCommand, '"' + executable + '" "' + folder + '"');
  assert.ok(fs.existsSync(dev.appIconPath));
  const packagedExe = "C:\\Program Files\\YAAM\\YAAM.exe";
  const packaged = windowsTaskbarDetails(packagedExe, null);
  assert.equal(packaged.relaunchDisplayName, "YAAM");
  assert.equal(packaged.appId, "com.YAAM.app");
  assert.equal(packaged.relaunchCommand, '"' + packagedExe + '"');
  assert.equal(packaged.appIconPath, packagedExe);
});

test("Linux desktop identity matches the window and preserves a user-owned launcher", t => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "yaam-desktop-name-"));
  t.after(() => fs.rmSync(data, { recursive: true, force: true }));
  const previous = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = data;
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = previous;
  });

  installLinuxSourceEntry("/opt/Desktop Apps/electron", "/work/YAAM 100%");
  const file = path.join(data, "applications", "YAAM.desktop");
  const content = fs.readFileSync(file, "utf8");
  assert.match(content, /^Name=YAAM$/m);
  assert.match(content, /^StartupWMClass=YAAM$/m);
  assert.match(content, /^Exec=sh -c .* "\/opt\/Desktop Apps\/electron" "\/work\/YAAM 100%%"$/m);
  installLinuxSourceEntry("/new/electron", "/new/YAAM");
  assert.match(fs.readFileSync(file, "utf8"), /^Exec=sh -c .* "\/new\/electron" "\/new\/YAAM"$/m);
  fs.writeFileSync(file, "[Desktop Entry]\nName=My launcher\n");
  installLinuxSourceEntry("/new/electron", "/new/YAAM");
  assert.equal(fs.readFileSync(file, "utf8"), "[Desktop Entry]\nName=My launcher\n");
});
