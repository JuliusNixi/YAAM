<div align="center">
  <img src="src/assets/app-icon/yaam-dark-tile.png" width="100" alt="YAAM logo">
  <h1>YAAM</h1>
  <p><strong>One project. Multiple AI agents. The CLIs you already use.</strong></p>
  <p>
    <a href="#download-yaam"><strong>Download YAAM</strong></a>
    &nbsp; · &nbsp; <a href="#your-first-project">Your first project</a>
    &nbsp; · &nbsp; <a href="docs/distribution.md#run-from-source">Run from source</a>
    &nbsp; · &nbsp; <a href="LICENSE">AGPL-3.0</a>
  </p>
  <p>macOS &nbsp; • &nbsp; Windows &nbsp; • &nbsp; Linux</p>
</div>

**YAAM is a desktop workspace for running AI agents side by side.** Open a project folder, connect your providers’ native command-line tools, and choose a model for each task. You can work through a specification in one chat, write code in another, and ask a third agent to review the changes. You decide which files each chat can access.

![YAAM showing four CSV export test cases alongside the project’s chat history and the model assigned to each chat](docs/yaam-chat.png)

*In this sample project, `@cases` defines the test cases, `@export` writes the exporter, and `@tests` checks the results. All data is fictional.*

## What you can do

| Area | How to use it |
| --- | --- |
| **Chat** | Open conversations side by side, assign tasks, track subagents, and pass results between chats. |
| **Code** | Edit files, review Git changes, open a terminal, and work with Jupyter notebooks. |
| **Knowledge Base** | Organize specifications and reference material. Choose which files and folders to share with each chat. |
| **Workflow** | Connect agents, conditions, and tools in a visual editor. Save the workflow in your project to run it again. |
| **Previews** | Inspect documents, images, equations, diagrams, and HTML pages without leaving your workspace. |

## Download YAAM

**[YAAM 0.0.2 (alpha)](https://github.com/JuliusNixi/YAAM/releases/tag/v0.0.2)** adds a manual update check in **Settings → Advanced**, a control for [startup statistics](#startup-statistics), and names for shared chat terminals. Rename a terminal with the pencil next to its name, then ask an agent to use it by name.

The downloads below are for the **alpha**. If you prefer a stable build, [download the latest stable release](https://github.com/JuliusNixi/YAAM/releases/latest). To move from 0.0.1 to this alpha, install the package for your system manually. The update button checks for newer stable releases only.

| System | Download | Installation |
| --- | --- | --- |
| macOS 15 or later | [Apple Silicon](https://github.com/JuliusNixi/YAAM/releases/download/v0.0.2/YAAM-0.0.2-macOS-arm64.dmg) · [Intel](https://github.com/JuliusNixi/YAAM/releases/download/v0.0.2/YAAM-0.0.2-macOS-x64.dmg) | Open the DMG and drag YAAM to Applications. |
| Windows 11 | [64-bit Intel or AMD](https://github.com/JuliusNixi/YAAM/releases/download/v0.0.2/YAAM-0.0.2-Windows-x64-Setup.exe) | Run Setup and follow the prompts. You’ll need administrator privileges. |
| Linux · Ubuntu 24.04 | [AMD64](https://github.com/JuliusNixi/YAAM/releases/download/v0.0.2/YAAM-0.0.2-Linux-amd64.deb) · [ARM64](https://github.com/JuliusNixi/YAAM/releases/download/v0.0.2/YAAM-0.0.2-Linux-arm64.deb) | In your download folder, run `sudo apt install ./YAAM-0.0.2-Linux-$(dpkg --print-architecture).deb`. |

> **Before you install**, [verify your download](docs/distribution.md#verify-your-download) against [SHA256SUMS](https://github.com/JuliusNixi/YAAM/releases/download/v0.0.2/SHA256SUMS). In this alpha, the macOS app has an ad hoc signature, with no Developer ID signature or Apple notarization. The Windows installer has no Authenticode signature from the publisher. Your operating system may warn you or block the app.

Each installer includes Electron, the app’s Node.js runtime, Python, and the engine libraries. On Linux, APT also installs the system libraries listed in the package. You can open a project before connecting a provider.

<a name="primo-progetto"></a>

## Your first project

1. Open YAAM, select **New Project**, and choose a new folder.
2. Install a provider’s CLI and sign in using the same operating system account you use for YAAM.
3. Go to **Settings → LLM Connectors** and select **Connect** next to the provider.
4. Open a chat, choose a model, and attach a file. For example, attach a specification and ask, “Read this specification and suggest three acceptance tests.”

| Provider | OpenAI Codex | Claude Code | Grok | Google Antigravity | Qwen Code |
| --- | --- | --- | --- | --- | --- |
| CLI command | `codex` | `claude` | `grok` | `agy` | `qwen` |

One provider is enough to get started. Each provider determines which models you can use, how you sign in, and what usage limits or fees apply. Provider CLIs and credentials are separate from the YAAM installer.

## Example workflow

Suppose you’re adding CSV export to an app. Give `@cases` the specification and ask how to handle empty fields, accented characters, commas, and quotation marks. Pass the approved cases to `@export` and grant it access to the files it needs to edit. Then ask `@tests` to review the changes and check that reading the CSV back restores the original values.

```mermaid
flowchart LR
  A["Specification"] --> B["Identify edge cases"]
  B --> C["Write the exporter"]
  C --> D["Test a sample CSV"]
  D --> E{"Review"}
  E -- "Needs changes" --> C
  E -- "Approved" --> F["Deliver"]
```

To share results once, mention a chat with `@` and choose its permissions. To repeat the process, save the steps in **Workflow**.

## Project files and permissions

| Location | Contents |
| --- | --- |
| `codebase/` | The project files you work on |
| `kb/` | Specifications, documentation, and other reference material |
| `YAAM-data/` | Conversations, workflows, and outputs |

YAAM stores your personal preferences in `~/.YAAM`. Review permissions before sharing files or approving commands. A CLI may send content you share with it to its provider. Audio transcription runs locally and downloads its model on first use.

You may need to install Git, a browser, a compiler, or other tools separately, depending on your project.

### Startup statistics

To help improve YAAM, **Settings → Advanced → Share startup statistics** is on by default. The information button shows the exact values for this launch and whether the server confirmed receipt. Switch sharing off to prevent future reports. To opt out before the first launch, set `YAAM_DISABLE_STARTUP_STATS=1` in the environment used to launch YAAM.

YAAM makes one HTTPS request per launch to `stats.yaam.dev`. It includes only the launch time and the creation time of `~/.YAAM` in Unix seconds, plus Windows, Linux or macOS. A missing creation time skips the report. There is no retry or offline queue.

The report contains no account or device IDs, names, chat content, files or paths. The folder timestamp estimates when YAAM was installed and can link launches of the same installation. The server sees the source IP during the connection but does not log it or store it in SQLite.

## Development and support

The [distribution guide](docs/distribution.md) explains how to run YAAM from source, verify downloads, and build native installers. For Windows, see the [step-by-step setup guide](docs/windows-installation.md).

To [report a bug](https://github.com/JuliusNixi/YAAM/issues), include your YAAM version, operating system, and steps to reproduce the issue. Remove credentials and private information from logs before sharing them.

## License

YAAM is licensed under the [GNU Affero General Public License, version 3 only](LICENSE). Dependencies and artwork retain their [respective licenses and notices](THIRD_PARTY.md).
