# YAAM on Windows

For a standard installation, [download the Windows x64 installer for 0.0.2 (alpha)](https://github.com/JuliusNixi/YAAM/releases/download/v0.0.2/YAAM-0.0.2-Windows-x64-Setup.exe), [verify your download](distribution.md#verify-your-download), and run Setup as an administrator. The installer includes the app runtime, Python, the Visual C++ Redistributable, and WebView2. Open YAAM from the Start menu.

The steps below explain how to **run YAAM 0.0.2 (alpha) from source on Windows 11 x64** with an Intel or AMD processor. You’ll need an internet connection for the initial setup. You can try the interface, terminal, and project features before connecting a provider. To chat with a model, install its provider’s CLI and sign in under the same Windows account you use for YAAM.

## 1. Prepare your PC

If you already use YAAM on this PC, sign in to a different Windows account or use a dedicated virtual machine. YAAM stores preferences in `%USERPROFILE%\.YAAM`, and provider CLIs store sign-in details per user. A second checkout under the same account shares those settings.

Install Git and [Node.js 24.x](https://nodejs.org/download/release/latest-v24.x/). Choose the Node.js installer ending in `-x64.msi`. Keep npm and the option to add Node.js to `PATH` selected. Node.js runs the build tools, and the project downloads its own copy of Electron.

Open PowerShell and install [uv](https://docs.astral.sh/uv/getting-started/installation/) to manage Python. Also install the x64 Visual C++ Redistributable required by native libraries such as [CTranslate2](https://opennmt.net/CTranslate2/installation.html), which YAAM uses for transcription.

```powershell
winget install --id astral-sh.uv --exact --source winget
winget install --id Microsoft.VCRedist.2015+.x64 --exact --source winget
```

Close and reopen PowerShell. The first command below should print `v24.x.x win32 x64`. The next two should print the installed versions of npm and uv.

```powershell
node -p "process.version + ' ' + process.platform + ' ' + process.arch"
npm.cmd --version
uv --version
```

## 2. Clone the repository and install dependencies

Run these commands one at a time. If a command fails, resolve the error before continuing. Choose a new destination for each checkout.

```powershell
$app = Join-Path $env:USERPROFILE 'YAAM-test\app'
git clone https://github.com/JuliusNixi/YAAM.git $app
Set-Location -LiteralPath $app
Get-Item package.json, package-lock.json, engine\requirements.txt
uv venv --managed-python --python 3.12 .\engine\.venv
$py = '.\engine\.venv\Scripts\python.exe'
uv pip install --python $py --require-hashes -r .\packaging\win32-x64.lock
uv pip check --python $py
npm.cmd ci --include=dev --include=optional
```

YAAM looks for Python at `engine\.venv\Scripts\python.exe`. Python 3.12 has a [prebuilt QuickJS package for Windows x64](https://pypi.org/project/quickjs/1.19.4/). The Python dependencies cover RDP, audio, documents, notebooks, MCP, and the Windows terminal (`pywinpty`). The npm lockfile selects Electron and the native modules for your platform.

## 3. Test and start YAAM

In the same PowerShell window, run the first-launch tests. They create temporary profiles, initialize the language files, and check preferences through the Python engine. Wait for the test summary to show zero failures before starting YAAM.

```powershell
node --test .\tests\first-start.test.js
npm.cmd start
```

On startup, YAAM builds its CSS and may download Electron. Check that you can create and reopen a project.

1. Select **New Project**. Under your user folder, create `YAAM-test\Project-01` alongside `YAAM-test\app`.
2. Close and reopen the project. Its folder should contain `kb`, `codebase`, and `YAAM-data`.
3. Go to **Code → Files**, open a PowerShell terminal, and run `Get-Location`. The path should end in `Project-01\codebase`.

For subsequent launches, open PowerShell and run the following commands.

```powershell
Set-Location "$env:USERPROFILE\YAAM-test\app"
npm.cmd start
```

## 4. Try a chat

This example uses **Codex CLI**. Follow the **Windows** instructions in the [official Codex CLI guide](https://learn.chatgpt.com/docs/cli) to install the native executable. Reopen PowerShell under the same Windows account, check the executable, and sign in.

```powershell
where.exe codex.exe
codex --version
codex login
codex login status
```

Restart YAAM from the new PowerShell window. Go to **Settings → LLM Connectors** and select **Connect** next to **OpenAI**. In the test project, create a chat, select an available model, and send “Reply with OK.”

To try another provider, install its Windows CLI and sign in. YAAM also looks for `claude`, `grok`, `agy`, and `qwen`.

## Troubleshooting

- **PowerShell blocks `npm.ps1`.** Use `npm.cmd` as shown in the examples.
- **The engine won’t start.** From the directory containing `package.json`, run `.\engine\.venv\Scripts\python.exe --version` and `uv pip check --python .\engine\.venv\Scripts\python.exe`. If the executable is missing, repeat the setup starting with `uv venv`.
- **A download fails.** npm uses the SheetJS CDN listed in the lockfile. Electron downloads its runtime from GitHub Releases. Retry the failed step once the URL in the error message is reachable.
- **Python windows are blank.** For windows opened by [pywebview](https://pywebview.flowrl.com/guide/installation), check that the [Microsoft Edge WebView2 Evergreen Runtime](https://developer.microsoft.com/microsoft-edge/webview2/) is installed. Windows 11 usually includes it.
