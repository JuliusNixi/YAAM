const { execFileSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

if (process.platform !== "darwin") {
  process.exit(0);
}

const root = path.join(__dirname, "..");
const electronPackage = path.join(root, "node_modules", "electron");
const dist = path.join(electronPackage, "dist");
const stockAppPath = path.join(dist, "Electron.app");
const appPath = path.join(dist, "YAAM.app");
const plist = path.join(appPath, "Contents", "Info.plist");
const macOS = path.join(appPath, "Contents", "MacOS");
const electronPath = path.join(macOS, "Electron");
const electronBinPath = path.join(macOS, "ElectronBin");
const libraryPath = path.join(macOS, "libYAAM-task-policy.dylib");
const entitlements = path.join(__dirname, "macos-dev-entitlements.plist");
// YAAM's icon instead of Electron's, for the development app and the
// notification helper (src/assets/app-icon, built by scripts/app-icon.js).
const appIcon = path.join(root, "src", "assets", "app-icon", "YAAM.icns");
const BUNDLE_ICON = "YAAM.icns";

function plistValue(key) {
  try {
    return execFileSync("plutil", ["-extract", key, "raw", "-o", "-", plist], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

function sourceIsNewer(source, target) {
  if (!fs.existsSync(target)) return true;
  return fs.statSync(source).mtimeMs > fs.statSync(target).mtimeMs;
}

function sign(target, withEntitlements) {
  const args = ["--force", "--sign", "-"];
  if (withEntitlements) args.push("--entitlements", entitlements);
  args.push(target);
  // codesign --force prints "replacing existing signature" for every nested
  // binary. A successful development re-sign does not need that transcript.
  execFileSync("codesign", args, { stdio: ["ignore", "ignore", "pipe"] });
}

// The Dock uses the bundle's filename even when its Info.plist says YAAM.
// Keep Electron's npm launcher and installer working through their original path.
function nameDockBundle() {
  if (!fs.existsSync(appPath)) {
    if (!fs.existsSync(stockAppPath)) {
      // Recent Electron versions install the runtime on first use.
      if (!fs.existsSync(path.join(electronPackage, "package.json")) || process.env.ELECTRON_OVERRIDE_DIST_PATH) return;
      if (process.env.ELECTRON_SKIP_BINARY_DOWNLOAD && process.env.npm_lifecycle_event !== "start") return;
      require("electron");
    }
    try {
      fs.renameSync(stockAppPath, appPath);
    } catch (error) {
      if (!fs.existsSync(appPath)) throw error;
    }
  }
  // Also repairs a preparation interrupted between the rename and the link.
  try {
    fs.symlinkSync(path.basename(appPath), stockAppPath);
  } catch (error) {
    if (error.code !== "EEXIST" || fs.realpathSync(stockAppPath) !== fs.realpathSync(appPath)) throw error;
  }
}

function prepareElectronApp() {
  nameDockBundle();
  if (!fs.existsSync(plist)) return;

  const microphoneDescription = "YAAM records from the selected microphone to transcribe speech into the chat prompt.";
  let bundleChanged = false;
  for (const key of ["CFBundleName", "CFBundleDisplayName"]) {
    if (plistValue(key) === "YAAM") continue;
    execFileSync("plutil", ["-replace", key, "-string", "YAAM", plist]);
    bundleChanged = true;
  }
  if (plistValue("NSMicrophoneUsageDescription") !== microphoneDescription) {
    execFileSync("plutil", ["-replace", "NSMicrophoneUsageDescription", "-string", microphoneDescription, plist]);
    bundleChanged = true;
  }
  // The bundle icon: Finder, the Dock until YAAM sets the icon of its theme,
  // Force Quit and the permission prompts of macOS.
  if (fs.existsSync(appIcon)) {
    const bundleIcon = path.join(appPath, "Contents", "Resources", BUNDLE_ICON);
    if (!fs.existsSync(bundleIcon) || !fs.readFileSync(bundleIcon).equals(fs.readFileSync(appIcon))) {
      fs.copyFileSync(appIcon, bundleIcon);
      bundleChanged = true;
    }
    if (plistValue("CFBundleIconFile") !== BUNDLE_ICON) {
      execFileSync("plutil", ["-replace", "CFBundleIconFile", "-string", BUNDLE_ICON, plist]);
      bundleChanged = true;
    }
  }

  const policySource = path.join(__dirname, "macos-task-policy.c");
  const wrapperSource = path.join(__dirname, "macos-electron-wrapper.c");
  const staleLibrary = path.join(macOS, "libbdnf-task-policy.dylib");
  if (fs.existsSync(staleLibrary)) fs.unlinkSync(staleLibrary);
  const binariesReady = fs.existsSync(electronBinPath)
    && !sourceIsNewer(policySource, libraryPath)
    && !sourceIsNewer(wrapperSource, electronPath);
  if (!bundleChanged && binariesReady && !fs.existsSync(staleLibrary)) {
    try {
      execFileSync("codesign", ["--verify", "--deep", "--strict", appPath], { stdio: "ignore" });
      return;
    } catch {
      // The bundle was edited since the last signature. Sign it again below.
    }
  }

  if (!fs.existsSync(electronBinPath)) {
    fs.renameSync(electronPath, electronBinPath);
  }

  execFileSync("cc", [
    "-dynamiclib",
    "-o",
    libraryPath,
    path.join(__dirname, "macos-task-policy.c"),
  ]);
  execFileSync("cc", [
    "-o",
    electronPath,
    path.join(__dirname, "macos-electron-wrapper.c"),
  ]);

  const frameworks = path.join(appPath, "Contents", "Frameworks");
  for (const name of fs.readdirSync(frameworks)) {
    if (name.endsWith(".app")) sign(path.join(frameworks, name), true);
  }
  for (const name of fs.readdirSync(frameworks)) {
    if (name.endsWith(".framework")) sign(path.join(frameworks, name), false);
  }
  sign(libraryPath, false);
  sign(electronBinPath, false);
  sign(electronPath, true);
  sign(appPath, true);
  execFileSync("codesign", ["--verify", "--deep", "--strict", appPath], { stdio: "ignore" });

  fs.utimesSync(appPath, new Date(), new Date());
}

// The notification helper (scripts/macos-notifier.m): a small application
// named "YAAM" that LaunchServices starts, so that macOS delivers the chat
// notifications of YAAM started from source. See src/main/macos-notifier.js.
const helperBundle = path.join(root, "node_modules", ".yaam", "YAAM Notifications.app");

function helperInfo(version) {
  const text = String(version).replace(/[^0-9A-Za-z.+-]/g, "") || "0";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleDisplayName</key><string>YAAM</string>
  <key>CFBundleExecutable</key><string>YAAMNotifications</string>
  <key>CFBundleIconFile</key><string>YAAM</string>
  <key>CFBundleIdentifier</key><string>com.YAAM.notifications</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>YAAM</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${text}</string>
  <key>CFBundleVersion</key><string>${text}</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSPrincipalClass</key><string>NSApplication</string>
</dict>
</plist>
`;
}

function buildNotificationHelper() {
  const source = path.join(__dirname, "macos-notifier.m");
  if (!fs.existsSync(source)) return;
  const contents = path.join(helperBundle, "Contents");
  const executable = path.join(contents, "MacOS", "YAAMNotifications");
  const stampFile = path.join(contents, "Resources", "build-stamp");
  // YAAM's icon, so the notifications show it instead of Electron's.
  const icon = appIcon;
  const info = helperInfo(JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version);
  const stamp = crypto.createHash("sha256").update(fs.readFileSync(source)).update(info)
    .update(fs.existsSync(icon) ? fs.readFileSync(icon) : Buffer.alloc(0)).digest("hex");
  if (fs.existsSync(executable) && fs.existsSync(stampFile) && fs.readFileSync(stampFile, "utf8") === stamp) {
    try {
      execFileSync("codesign", ["--verify", "--strict", helperBundle], { stdio: "ignore" });
      return;
    } catch {
      // Edited since it was signed: build it again below.
    }
  }
  fs.mkdirSync(path.join(contents, "MacOS"), { recursive: true });
  fs.mkdirSync(path.join(contents, "Resources"), { recursive: true });
  execFileSync("cc", [
    "-fobjc-arc", "-O2", "-mmacosx-version-min=11.0",
    "-framework", "Cocoa", "-framework", "UserNotifications", "-framework", "CoreGraphics",
    "-o", executable, source,
  ]);
  fs.writeFileSync(path.join(contents, "Info.plist"), info);
  if (fs.existsSync(icon)) fs.copyFileSync(icon, path.join(contents, "Resources", "YAAM.icns"));
  fs.writeFileSync(stampFile, stamp);
  sign(helperBundle, false);
  execFileSync("codesign", ["--verify", "--strict", helperBundle], { stdio: "ignore" });
}

if (!process.argv.includes("--notifications-only")) prepareElectronApp();
try {
  buildNotificationHelper();
} catch (error) {
  // Without the helper YAAM still notifies through the scripting API of macOS.
  process.stderr.write(`YAAM: could not build the notification helper: ${error.message}\n`);
  if (process.argv.includes("--notifications-only")) process.exitCode = 1;
}
