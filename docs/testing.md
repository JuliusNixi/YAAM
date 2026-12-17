# Testing YAAM

Start with the [development setup](distribution.md#run-from-source) or the [Windows setup guide](windows-installation.md). Work in a separate checkout with a disposable profile and project. The installed app and the development checkout use separate Python environments.

## Local checks

- Run `npm test` for the JavaScript and Python development suites. Set up `engine/.venv` first. Some integration tests launch that interpreter directly.
- Run `npm run test:i18n` to check translations and language changes.
- Run `npm run test:electron -- chat-terminal settings-general settings-reset` for the shared terminal and settings checks. These tests use separate Electron profiles and need a graphical desktop.
- See [Test the installers](distribution.md#test-the-installers) for the five native packages. The release workflow exports just the files needed for building and testing those packages.

The local Antigravity tests cover slash commands, aliases, arguments, empty replies, and provider errors such as HTTP 503. They do not enable online checks when they detect an installed CLI. Some local catalog tests compare the help output of installed Claude, Codex and Grok CLIs. Saved fixtures exercise older command formats.

Historical development notes refer to local reports by filename. Those reports can contain machine paths and session details and are excluded from Git.

## Optional online check

Run `npm run test:antigravity-live` to check the Antigravity command catalog and aliases against the live service. This requires an installed, authenticated CLI and a reachable Google service. The check uses the Python interpreter and warning filters from the development suite. Service errors, including HTTP 503, fail this check.

Set `YAAM_RUN_ANTIGRAVITY_SLASH_LIVE=1` to include the check in `npm test`. Otherwise the Python summary lists it as skipped. Set `YAAM_ANTIGRAVITY_SLASH_AUDIT_PATH` to save a local JSON report.
