# Building and distributing YAAM

To install YAAM, choose a package from the [0.0.2 alpha](https://github.com/JuliusNixi/YAAM/releases/tag/v0.0.2) or the [latest stable release](https://github.com/JuliusNixi/YAAM/releases/latest). Each installer includes a standalone CPython interpreter and the native dependencies for its target platform.

To build installers, use a machine or runner that matches each target operating system and CPU architecture.

<a name="verifica-del-download"></a>

## Verify your download

Download the installer and `SHA256SUMS` from the **same release**. In the download directory, run the command for your platform, substituting the exact filename you downloaded. Compare the resulting SHA-256 hash with the entry for that filename in `SHA256SUMS`.

| Platform | Example command |
| --- | --- |
| macOS | `shasum -a 256 YAAM-0.0.2-macOS-arm64.dmg` |
| Windows PowerShell | `Get-FileHash .\YAAM-0.0.2-Windows-x64-Setup.exe -Algorithm SHA256` |
| Linux | `sha256sum YAAM-0.0.2-Linux-amd64.deb` |

You can also use GitHub CLI to verify the installer’s build provenance. Replace the filename in this example with the name of your installer.

```sh
gh attestation verify YAAM-0.0.2-macOS-arm64.dmg --repo JuliusNixi/YAAM
```

**Stop the installation if the hash differs or verification fails.** A GitHub attestation verifies build provenance. Your operating system checks the publisher’s signature separately.

In the 0.0.2 alpha, the macOS app has an ad hoc signature and lacks Apple notarization. The Windows installer has no Authenticode signature from YAAM. Your system’s policies may prevent the app from opening. See [Apple’s guide to opening apps](https://support.apple.com/en-us/102445) or contact your device administrator.

## Update an installed copy

The original 0.0.1 installers predate the update button. To try the [0.0.2 alpha](https://github.com/JuliusNixi/YAAM/releases/tag/v0.0.2), install it manually. The button in this alpha checks for newer stable versions and skips prereleases.

1. Close any other windows running the same installation. From the home screen, choose **Settings → Advanced → Check for updates**.
2. YAAM checks the public GitHub releases when you click. If there is a newer stable version, the download starts immediately. You can cancel while it downloads.
3. YAAM verifies the file, installs the update and restarts. Approve the operating system’s authorization prompt if it appears. Your projects and preferences stay in place.

On macOS, run YAAM from a writable Applications folder. Eject the disk image after installing. Windows uses the existing installation directory. Ubuntu uses APT and requires a desktop authorization agent for `pkexec`. When running from source with `npm start`, the button checks for releases and leaves the checkout unchanged.

## Run from source

On Windows, follow the [Windows setup guide](windows-installation.md). On macOS and Linux, install Git, Node.js 24 with npm, Python 3.12, and the native build tools for your platform.

### macOS

Install the Command Line Tools for Xcode. On **Intel Macs**, also install Rust and OpenSSL 3. If you use Homebrew, run these commands in the shell you’ll use to install the dependencies.

```sh
brew install rust openssl@3
export OPENSSL_STATIC=1 OPENSSL_DIR="$(brew --prefix openssl@3)"
```

Only source builds require these tools.

### Ubuntu 24.04

Install the build tools, the GTK backend for Python windows, and the required system libraries.

```sh
sudo apt install build-essential pkg-config python3.12-dev python3.12-venv libcairo2-dev libgirepository1.0-dev gir1.2-gtk-3.0 gir1.2-webkit2-4.1 libarchive13t64 libasound2t64 libnss3 libgbm1
```

### Start the development app

Start in a new directory. If you already have YAAM running, use a separate user profile and a new test project.

```sh
git clone https://github.com/JuliusNixi/YAAM.git
cd YAAM
python3.12 -m venv engine/.venv
lock=$(node -p "process.platform === 'linux' ? 'linux' : process.platform + '-' + process.arch")
engine/.venv/bin/python -m pip install --require-hashes -r "packaging/$lock.lock"
engine/.venv/bin/python -m pip check
npm ci --include=dev --include=optional
npm test
npm start
```

The development app uses `engine/.venv`. An installed copy of YAAM uses the Python interpreter in its own resources. If your project needs additional libraries, create a separate environment for the project and leave the installed application intact.

## Build native installers

Use a fresh checkout for each build. On macOS, the development `postinstall` script customizes Electron. Release builds need the original Electron executable, so the command below skips install scripts. The build stops if its output directories already exist.

Make sure Node.js 24 and Python 3.12 or later are on your `PATH`. The [Native installers workflow](../.github/workflows/release.yml) lists the reference runners and prerequisites.

```sh
npm ci --include=dev --include=optional --ignore-scripts
node packaging/files.cjs --check
npm run release:build
```

| Target | Additional tools | Output in `dist/` |
| --- | --- | --- |
| macOS 15+ on Apple Silicon or Intel | Command Line Tools for Xcode, `codesign`, and `hdiutil`. Intel builds also need Rust and static OpenSSL 3 libraries to build `cryptography`. | DMG containing YAAM and a shortcut to Applications |
| Windows x64 | PowerShell 7 (`pwsh.exe`) and Inno Setup 6.3 or later | Setup EXE with Microsoft prerequisites |
| Ubuntu 24.04 on AMD64 or ARM64 | The GTK dependencies listed above, `dpkg-deb`, and `xz` | DEB package with a desktop menu entry and the `yaam` command |

### Test the installers

Start **Native installers** manually from the **Actions** tab on GitHub. For each target, the workflow builds the installer, installs YAAM on a dedicated runner, and opens a new project in a temporary profile. On Windows and Linux, it also tests uninstallation.

The final job checks all five installers, calculates their SHA-256 hashes, and records provenance attestations. Publishing a release is a separate manual step.

To repeat the checks on a test machine, run `node packaging/smoke.cjs` with the installation path as its argument.

| Platform | Path to pass |
| --- | --- |
| macOS | The `YAAM.app` bundle |
| Windows | The folder containing `YAAM.exe` |
| Linux | `/opt/YAAM` |

The full test requires a graphical session. Add `--headless` after the path to check only the runtime, dependencies, project operations, and rendering.

## Maintain a release

### Check the source files

The `files` list in `package.json` selects the source files, tools, and tests for distribution. `packaging/files.cjs` adds the npm lockfile and the project’s Git metadata files. Run `node packaging/files.cjs --check` to flag missing or unexpected entries in the Git index. Run `node packaging/files.cjs --export <new-directory>` to export just the selected files.

The repository includes the development scripts, design notes, automated tests and fixtures. `node packaging/files.cjs --repository-null` lists the complete set of repository inputs. The installer workflow builds from a separate export of the files selected for distribution. It runs the packaging, update, startup statistics, first-launch and translation tests there. Only application files and their runtime dependencies ship in the installers. Local projects, profiles, generated reports and virtual environments stay outside Git.

For the full development suite, run `npm test` in the repository. Some tests depend on local tools or sample files. See the [testing notes](testing.md).

### Update the Python lockfiles

Update `engine/requirements.txt` and `packaging/requirements.in`. Choose the target platform from `packaging/runtime.py`. For Apple targets, set `MACOSX_DEPLOYMENT_TARGET=15.0` before resolving dependencies.

This example generates the Apple Silicon lockfile. Change `target` and `lockfile` for other platforms.

```sh
export MACOSX_DEPLOYMENT_TARGET=15.0
target=aarch64-apple-darwin
lockfile=packaging/darwin-arm64.lock
uv pip compile --generate-hashes --no-header --no-annotate \
  --python-version 3.12.16 --python-platform "$target" \
  --only-binary onnxruntime,ctranslate2,av,pypandoc-binary,pymupdf,numpy,lxml,tokenizers,pyobjc-core,pyobjc-framework-Cocoa,pyobjc-framework-Quartz,pyobjc-framework-WebKit \
  packaging/requirements.in -o "$lockfile"
```

Test both Linux architectures before sharing a single Linux lockfile.

### Publish a release

The updater compares numeric `vMAJOR.MINOR.PATCH` tags and skips drafts and prereleases. Keep the filenames produced by the build. Automatic installation requires exactly one matching installer and one `SHA256SUMS` in the same release. The updater checks both files against GitHub’s SHA-256 digests and the installer against its entry in `SHA256SUMS`.

1. Keep the numeric package version, lockfile, README download links, and Git tag in sync. For an alpha, set `yaamReleaseChannel` to `alpha` in `package.json` and mark the GitHub release as a **pre-release**. For a stable build, remove that field and use a new version number.
2. Download the five installers from **one successful workflow run** for the commit you intend to release. Put them in an empty directory.
3. Run `node packaging/checksums.cjs <directory>` and verify each installer with `gh attestation verify` as described [above](#verify-your-download).
4. Create a draft release for the same commit. Check the installers and `SHA256SUMS` before publishing.
