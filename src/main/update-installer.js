// Called only for a verified download in a bundled app. The helper is started
// by requestQuit's final hook, after YAAM's child process sweep.
const { execFile, spawn } = require("node:child_process");
const fs = require("node:fs/promises");
const path = require("node:path");
const { promisify } = require("node:util");
const { BUNDLED_PYTHON, ROOT } = require("./paths");
const { UpdateError } = require("./app-releases");

const run = promisify(execFile);
const helper = path.join(ROOT, "engine", "app_update.py");

// A Windows helper must not load a DLL from the installation it replaces.
// Use the system PowerShell and pass paths as data, never as script source.
// Only Setup is elevated. Restart from the original user's process.
const WINDOWS_INSTALL = String.raw`
$ErrorActionPreference = 'Stop'
$parent = Get-Process -Id ([int]$env:YAAM_INSTALL_PID)
$file = $env:YAAM_INSTALL_FILE
$exe = $env:YAAM_INSTALL_EXE
$folder = [IO.Path]::GetDirectoryName($exe)
$profileDir = $env:YAAM_INSTALL_PROFILE
$hash = $env:YAAM_INSTALL_HASH
$version = $env:YAAM_INSTALL_VERSION
Get-ChildItem Env:YAAM_INSTALL_* | Remove-Item
[Console]::WriteLine('ready')
if ([Console]::ReadLine() -ne 'install') { exit 1 }
$exited = $false
$installer = $null
try {
  $exited = $parent.WaitForExit(60000)
  if (-not $exited) { exit 1 }
  $env:YAAM_UPDATE_FAILURE = 'install'
  # Get-FileHash can be unavailable in Windows PowerShell. Keep a read-only
  # handle open through Setup so the verified bytes cannot be overwritten.
  $installer = [IO.File]::OpenRead($file)
  $sha256 = [Security.Cryptography.SHA256]::Create()
  try { $actual = [BitConverter]::ToString($sha256.ComputeHash($installer)).Replace('-', '') }
  finally { $sha256.Dispose() }
  if ($actual -ne $hash) { throw 'integrity' }
  if (Get-Process -Name YAAM -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe }) {
    $env:YAAM_UPDATE_FAILURE = 'busy'
    throw 'busy'
  }
  $flags = @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/NOCLOSEAPPLICATIONS',
             '/NORESTARTAPPLICATIONS', ('/DIR="' + $folder + '"'))
  $setup = Start-Process -FilePath $file -ArgumentList $flags -Verb RunAs -Wait -PassThru
  if ($setup.ExitCode -ne 0) { throw 'setup' }
  $package = Get-Content -Raw -LiteralPath (Join-Path $folder 'resources\app\package.json') | ConvertFrom-Json
  if ($package.name -eq 'YAAM' -and $package.version -eq $version -and $package.yaamBundledRuntime) {
    Remove-Item Env:YAAM_UPDATE_FAILURE
  }
} catch {
  if ($_.Exception.GetBaseException().NativeErrorCode -eq 1223) { $env:YAAM_UPDATE_FAILURE = 'cancelled' }
} finally {
  if ($null -ne $installer) { $installer.Dispose() }
  Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
  try { [IO.Directory]::Delete([IO.Path]::GetDirectoryName($file)) } catch {}
  if ($exited) {
    Start-Process -FilePath $exe -WorkingDirectory $folder -ArgumentList ('--user-data-dir="' + $profileDir + '"')
  }
}
`;

function launchHelper(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      ...options, windowsHide: true, detached: true, stdio: ["pipe", "pipe", "ignore"],
    });
    let reply = "", done = false;
    const timeout = setTimeout(fail, 15000);
    function fail() {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      child.kill();
      reject(new UpdateError("install"));
    }
    child.once("error", fail);
    child.once("exit", fail);
    child.stdin.once("error", fail);
    child.stdout.once("error", fail);
    child.stdout.setEncoding("utf8").on("data", data => {
      reply += data;
      if (done || !reply.includes("\n")) return;
      if (reply.trim() !== "ready") return fail();
      child.stdin.end("install\n", error => {
        if (error) return fail();
        if (done) return;
        done = true;
        clearTimeout(timeout);
        child.stdout.destroy();
        child.unref();
        resolve();
      });
    });
  });
}

function installationPaths() {
  const exe = process.execPath;
  const mac = process.platform === "darwin";
  const windows = process.platform === "win32";
  const root = path.dirname(exe);
  const bundle = path.resolve(root, "../..");
  if (!BUNDLED_PYTHON || path.resolve(root, mac ? "../Resources/app" : "resources/app") !== ROOT ||
      (mac && (!bundle.endsWith(".app") || bundle.startsWith("/Volumes/") || bundle.includes("/AppTranslocation/"))) ||
      (process.platform === "linux" && exe !== "/opt/YAAM/yaam")) {
    throw new UpdateError(mac ? "location" : "unsupported");
  }
  const powershell = windows && path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
  return { mac, windows, exe, bundle, powershell };
}

// Fail before requesting a large asset if this copy cannot be replaced.
// The actual writes and native package checks remain authoritative.
async function checkInstallation({ temp, size }) {
  const { mac, windows, bundle, powershell } = installationPaths();
  try {
    await fs.access(BUNDLED_PYTHON, fs.constants.X_OK);
    if (mac) await fs.access(path.dirname(bundle), fs.constants.W_OK);
    else if (windows) await fs.access(powershell);
    else {
      for (const program of ["/usr/bin/pkexec", "/usr/bin/apt-get", "/usr/bin/dpkg-deb"]) {
        await fs.access(program, fs.constants.X_OK);
      }
    }
  } catch {
    throw new UpdateError(mac ? "location" : "unsupported");
  }
  const disk = await fs.statfs(temp).catch(() => null);
  if (disk && disk.bsize > 0 && disk.bavail >= 0 && disk.bsize * disk.bavail < size) {
    throw new UpdateError("space");
  }
}

async function prepareInstaller({ file, hash, version, profile }) {
  const { exe, mac, windows, bundle, powershell } = installationPaths();
  // The staged .app must share a filesystem with the installed copy for the
  // atomic swap. Only this newly created directory is eligible for cleanup.
  let stage;
  if (mac) {
    try { stage = await fs.mkdtemp(path.join(path.dirname(bundle), ".yaam-update-")); }
    catch (error) {
      if (error.code === "ENOSPC") throw error;
      throw new UpdateError("location");
    }
  }
  const discard = async () => {
    if (stage) await fs.rm(stage, { recursive: true, force: true, maxRetries: 3 });
  };
  try {
    const options = { cwd: path.dirname(file), windowsHide: true, env: { ...process.env } };
    const args = [String(process.pid), exe, file, version, hash, process.arch, profile, stage || ""];
    const python = ["-I", "-B", helper];
    const { stdout } = await run(BUNDLED_PYTHON, [...python, "prepare", ...args], options);
    const result = stdout.trim();
    if (result !== "ready") throw new UpdateError(result);
    return {
      discard,
      launch() {
        delete options.env.YAAM_PROCESS_OWNER;
        if (!windows) return launchHelper(BUNDLED_PYTHON, [...python, "apply", ...args], options);
        Object.assign(options.env, {
          YAAM_INSTALL_PID: String(process.pid), YAAM_INSTALL_EXE: exe, YAAM_INSTALL_FILE: file,
          YAAM_INSTALL_PROFILE: profile, YAAM_INSTALL_HASH: hash, YAAM_INSTALL_VERSION: version,
        });
        // Windows locks the process working directory, including while
        // PowerShell is cleaning up the download and starting the updated app.
        return launchHelper(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", WINDOWS_INSTALL],
          { ...options, cwd: path.dirname(powershell) });
      },
    };
  } catch (error) {
    await discard().catch(() => {});
    throw error;
  }
}

module.exports = { checkInstallation, prepareInstaller, launchHelper, WINDOWS_INSTALL };
