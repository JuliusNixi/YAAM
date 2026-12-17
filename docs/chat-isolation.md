# Conversation confidentiality

Each identified YAAM conversation derives a trusted scope before building its
prompt or launching a provider. By default a chat reads its own folder,
`YAAM-data/chats/<chat-id>` (transcript, `output`, `tmp`, `media`), and writes
in its `output` and `tmp`. The host maintains `media`. Text-only runs such as compaction get only
their provider runtime. The rest of the project, other chats, `kb`,
`codebase` and every other file of the user are closed. Only the user widens
that, for the chat that received it:

- an attachment (file or folder; a folder at any depth), passed to the model
  at its original path. An `@name` tag in the user's text is sent to the model
  as that attachment's full path. `@` suggests only this chat's attachments
  and the identifiers of other chats;
- a path the user typed (for example `~/Desktop`), which counts as an
  attachment; a folder named only in prose (Downloads, Scrivania…) grants
  nothing until the user supplies its path or approves access;
- a chat selected for reading with `@name:read` or a direct `Read @name` request (its transcript and the files in its chat folders). An ordinary tag authorizes messaging;
- knowledge-base items added with **+** for reading;
- a request of the model the user approved (see *Access requests*).

A path written by a model or a tool, a quoted tag or a messaging contact grants
nothing: an assistant's file reference counts only inside the folders of a chat
the request can already read. Attachments of assistant records or of messages
transferred from another chat are not grants. Provider prose and tool approval
replies cannot add access to the scope. Older calls without a conversation ID
retain the unscoped execution path used by non-chat engine operations.

A broad selection never opens a store: typing `~/Desktop` around the project
makes `~/Desktop` readable, but other chats, the shared `.attachments` store,
`kb`, `codebase`, launch snapshots and provider histories stay closed unless the
user selects the specific file or folder. Chat reads use `@name:read`. The user
can cite or attach paths inside `kb` and `codebase`. The **+** picker also
selects KB files, folders and optional MCP tools. Selecting an MCP enables its
tools for the chat. To change KB or codebase files,
edit a copy in the chat's `tmp` or `output`. In-place changes and new files
require explicit write authorization for the selected path.
A file-access approval, even one naming a protected file
exactly, does not replace that selection. Host reads and CLI tool paths use
the same store boundaries. Recursive searches and copies spanning an excluded
store are rejected; search or copy the authorized source folders instead. The
check compares boundaries without walking every file in a large project. An exact attachment or approved folder
replaced by a symlink after the user selected it is void.

## What the model may do

The following permissions apply in the chat's own `output` and `tmp` and
in external folders that permit creation under the rules above.

- **read** everything inside. Files elsewhere, including system locations,
  need an explicit grant too; installed programs may still load their own
  runtime dependencies as part of execution;
- **create** new files and folders, and **move** files between those folders
  keeping their names;
- **change in place, rename, delete** only its own files: those in its chat
  folders and those it created itself (`access-created.txt` in the chat folder
  records them). Anything else needs the user's approval: an attached file is
  read at its original path without duplication, and changed on a copy in `tmp` unless the user approves the change in place (or
  allowed it in their own words, see *Access requests*), and a rename, a
  deletion or a move into or out of a folder the chat may not write needs an
  approved `delete` request.

Commands, scripts and programs run as the permission mode selected for the CLI
allows: YAAM does not confine them. What a program reads or writes by itself
(its configuration, caches, libraries, temporary files) is not the model's
access. The model must not use programs to reach files it may not access; the
rules it receives say so.

Two exceptions keep the check itself in place. The CLIs' private homes in the
chat's runtime (`provider-*`, `native-provider-*`, `YAAM-grok-home-*`) hold
their logins, copies of the user's own settings (a Qwen `settings.json` may
carry API keys) and the files that install YAAM's hook (`hooks.json`, `hooks/`,
`settings.json`, `config.toml`): the model neither reads nor changes them, and
may not delete or move the homes or their folders, while the CLI's other files
there (tool results, task outputs) stay readable. The CLI settings the project
holds, which the CLIs read from their working folder (`.claude`, `.codex`,
`.grok`, `.qwen`, `.gemini`, `.mcp.json`), never change, whatever the chat was
granted.

## File-access hook

Every chat CLI runs a PreToolUse hook, `engine/file_access_hook.py`, before
each tool call of the model, whatever the permission mode. The hook reads the
tool call from stdin, finds the paths it names and checks them with the chat's
rules (`engine/file_access.py`):

- file tools of every CLI (Read, Write, Edit, `read_file`, `write_to_file`,
  `search_replace`, `view_file`, `list_dir`, `grep`, Codex's `apply_patch`,
  image and MCP tools that take a path…); an unknown tool's path arguments count
  as reads. An MCP tool called through a CLI's own wrapper (Grok's `use_tool`,
  with its arguments inline or in a JSON file it reads, and Antigravity's
  `call_mcp_tool`) is checked as the tool it calls. YAAM's system MCP tools are
  left to the host, which checks their paths itself: `request_file_access`
  must reach the user precisely for paths the chat may not use yet;
- shell commands (`engine/shell_access.py`): sequences, pipes, subshells,
  command and process substitution, redirections, quoting, variables it can
  resolve, `~`, globs, here-documents, `cd`, `sh -c` and `eval`; what common
  programs do with their operands (cat reads, rm deletes, mv moves, cp copies,
  `>` writes, `sed -i` changes, `ln -s` opens its target…); other programs'
  operands count as reads when they are paths (`/`, `~`, `./`, a `file://`
  URL) or existing names: a pattern, a setting or a name that does not exist
  reads nothing. `-o` names an output only for programs that write there
  (`sort`, compilers, `pandoc`…): elsewhere it is a setting (`ps -o pid`,
  `ssh -o …`) or a switch (`grep -o`, `ls -o`); the literal paths and
  `file://` URLs in code given inline to an interpreter (`python -c`,
  `node -e`…) count too.

Paths are compared as the file system resolves them: symlinks, `..`,
`/System/Volumes/Data` and the case-insensitive names of macOS all lead to the
same file. The CLIs start in the project folder: the model may list its entry
names, not its files.

A permitted call gets no answer, so the CLI decides as usual under the selected
permission mode; the hook never approves anything. A denied call gets the CLI's
own denial, with a reason that tells the model what to do (copy into `tmp`, save
in `output`, or ask with `request_file_access`). A failure of the check itself
denies the call.

This is a check of what the model names, not a sandbox. A path computed at run
time, or read by a script, is not seen: the rules forbid it, but YAAM cannot
block it. A local server that runs commands on request is outside it too.

| CLI | Where YAAM installs the hook |
| --- | --- |
| Claude Code | `hooks` of the launch `--settings` |
| Codex | `hooks.json` in the chat's private `CODEX_HOME`; the session trusts that file's hash through the app server (`hooks/list`, `config/batchWrite`) before its thread starts, and no other hook |
| Grok | `hooks/yaam-file-access.json` in the chat's private `GROK_HOME`, next to copies of the user's own global hooks (under a sandbox profile Grok refuses a hook reached through a symbolic link) |
| Qwen Code | `hooks` of the private `settings.json`; a chat turn therefore runs without `--safe-mode`, which disables every hook (its private home holds only the login and model settings) |
| Antigravity | `YAAM-file-access` in the private home's `hooks.json`, next to YAAM's lifecycle hook |

The hook receives the chat's scope through a launch file under
`YAAM-data/.provider-launch`, which the model may neither read nor write, so the
scope never consumes argv or environment space. A follow-up message of a live
session rewrites that file. The user's later decisions are read from the chat's
`access.json` at every call.

## Access requests

`request_file_access(paths, access, reason, user_quote)` of
`YAAM_conversation_isolation_sys` asks the user for more: `read`, `write` (also
create, and change in place) or `delete` (also rename and move). A folder covers
everything inside it. The chat shows an approval card with the paths, the access
and the model's reason only for access it does not already have; an approval is stored in
`YAAM-data/chats/<chat-id>/access.json` and lasts for the whole chat.

A user may allow changes in place in their own words ("you may edit the attached
folder in place"). The model then requests `write` access with that sentence as
`user_quote`, and the host grants it without a card when both hold:

- the quote is one or more whole sentences, of two words or more, of one of
  the user's own messages of this chat, word for word (spaces and case aside):
  part of a sentence could leave out a "not". The user's own messages are not
  the model's, not quoted text, not a subagent's task written by its parent
  model, not a message transferred from another chat, not the combined model
  prompt;
- every path belongs to an attachment, a typed path or a KB item selected with
  **+**. Editing KB and codebase originals requires consent to edit the selected
  path in place.

The host verifies the full sentence and checks that it expresses affirmative,
unconditional write consent before shortening it for display. A neutral reading
request or conditional permission cannot be quoted to obtain write access. It also
accepts the renderer's expansion of `@attachment` to its original path, using
the same mention matcher. Explicit write declarations in trusted user text
are recovered when the model omits or miscopies `user_quote`; unrecognized wordings
use the approval card rather than treating arbitrary quoted text as consent. A named path limits
the declaration to that path and its contents. For a request containing several
paths, each may have its own declaration and the card contains only paths whose
consent is still missing. Existing grants return immediately without changing
their level, including on later messages and after restarting the CLI.

Removing a write grant also records its revocation time. Neither the model nor
the automatic recovery can replay an older declaration to restore it. A fresh
user declaration after that removal can authorize it again.

The grant records the quote, which the access list shows. A quote never grants
`read` or `delete`: reading a path the user did not attach or type, renaming,
deleting and moving into or out of folders the chat may not write always need
the card.

## The chat's access list

The Permissions menu of the composer lists the chat's access besides its own
folder: attachments, typed paths, **+** selections, tagged
chats, approved requests and grants declared in the chat (with the user's
quoted words), each with its source and access and an **x** to remove it
(`engine/chat_access.py`, `chat-access` engine command). A path the chat uses
without its grant (its own folder) is
left out, since removing it would change nothing, and a path both attached and
typed is one entry. A removal is recorded in `access.json`: it voids a grant
given before it, while attaching or typing the same path in a later message
grants it again; an approved or declared grant is removed at once. The engine applies these decisions when it builds the scope, and
a running session sees them at its next tool call.

## Rules and system MCPs

`YAAM_conversation_isolation_sys` is a mandatory system MCP, locked in the chat
knowledge-base picker. Its Python implementation lives alongside the other MCP
servers in `engine/conversation_isolation_mcp.py`. It owns the file-access rules
(`[YAAM file access]`), prepended with this chat's folders and grants to every
chat prompt for every provider, model and effort, even with an empty KB. The
server itself only points to them, so they reach the model once. Its tools are
`get_conversation_scope` (the rules and the current grants), `read_authorized_file`
(bounded host reads of a granted path a tool of the CLI cannot open) and
`request_file_access`. None of them can widen a grant without the user.

Two more system MCPs show content in the chat, each with its own rules in the
prompt: `YAAM_file_preview_chat_sys` (`show_file`: native previews, or a file
card for other types, of files the model created or modified when the user asks
or when seeing them helps; never a conversion unless the user authorizes it)
and `YAAM_html_chat_render_sys` (`show_html`: self-contained pages with inline
CSS and JavaScript in an isolated offline frame). Claude receives these static
rules in its system prompt and Grok as session rules; the other providers
receive them in the message. None of them is repeated in the MCP server
instructions.

Normal chat executions retain their native CLI for five seconds after a response.
Queued messages and immediate follow-ups reuse the same process and native
session while it is alive; only the new message is appended. The first input
after process expiry reconstructs the YAAM history as before. Provider/model,
permission and MCP configuration changes require a new execution; an immediate
message with incompatible settings remains queued, without interrupting the
current CLI. YAAM summary requests retain their separate execution path.

Every chat turn has an authenticated loopback bridge to the Python host: the
isolation and preview MCPs read and publish granted files through it, and it
shows access requests to the user. Reads are bounded to 64 KiB (or 200 directory
entries) with pagination; `show_file` uses the same host checks for
publication. The bridge closes with the owning process; each conversation has
its own token.

Current and historical attachments in this chat need no `@` tag. Explicit user
tags are required for other conversations; quoted mentions and messaging contacts
do not grant access. A document mentioned without an attachment and without a
location does not authorize a search of the disk. KB access is limited to files
selected with **+** in this conversation, or the contents of a specifically
selected KB folder. A selection does not authorize browsing the KB root or
unrelated branches. Only the isolation MCP owns these filesystem instructions;
the conversation wrapper describes the serialized messages, and the two preview
MCPs own publication rules.

New artifacts belong in `YAAM-data/chats/<chat-id>/output`, temporary work in
`YAAM-data/chats/<chat-id>/tmp`: `TMPDIR` (and zsh's `TMPPREFIX`) point there,
so Python's `tempfile`, Node's `os.tmpdir()`, `mktemp -p "$TMPDIR"` and shell
heredocs keep the model's temporary files in its chat. Codex creates no helper
commands (`apply_patch`) when `CODEX_HOME`, in the runtime, is inside `TMPDIR`:
the Codex process gets the runtime's `codex-tmp`, and
`-c shell_environment_policy.set.TMPDIR/TMPPREFIX`, placed after the subcommand
where Codex applies it, keeps the chat's values for its commands.
`YAAM-data/chats/<chat-id>/media` is an internal engine cache, not an
alternative working directory assigned to the LLM. Besides prompt media, that
cache receives the engine's durable copy of media a provider generated inside a
directory that does not outlive the turn: the per-turn Codex and Grok homes
under `YAAM-data/chats/<chat-id>/tmp`, Antigravity's isolated home inside that
same provider runtime (its `generate_image` step reports no path; the file is
read from the conversation's own `brain/<id>` folder), and other temporary
locations. The saved message references the copy, named after the original file
plus a content hash, so it still loads after the provider's directory is
deleted. Files already inside the project (outside `tmp`) and user attachments
are referenced where they are, never copied. External attachments must not be
copied into the project solely to publish them through `show_file`.

## Provider sandboxes

The permissions menu reaches the CLI unchanged, including the sandboxes of the
CLIs themselves: Codex's `read-only`, `workspace-write` and
`danger-full-access`, Grok's `--sandbox` profiles (`configured`, `off`,
`workspace`, `devbox`, `read-only`, `strict`) and Antigravity's
`proceed-in-sandbox` (`--sandbox`). YAAM's rules only add to them: the hook runs
in every mode, and YAAM's host reads follow a sandbox that restricts reads (Grok's
`strict`, Antigravity's `proceed-in-sandbox`): there `read_authorized_file`
reads only the working directory, as the CLI would.

YAAM never swaps a selected sandbox for a weaker one. Grok's `read-only` and
`strict` mask container sockets and refuse to start on one that is a symbolic
link, which is how Docker Desktop and OrbStack publish `/var/run/docker.sock`
(the same happens in a Terminal). The chat then says so ("Grok could not apply
the sandbox selected for this chat…"), with Grok's reason in the failure
details, and suggests another sandbox or a profile of the user's own: a chat's
private Grok home keeps the user's `~/.grok/sandbox.toml`, so **CLI
configuration** can select one of its profiles. Grok also refuses a hook reached
through a symbolic link under any sandbox profile, so that home copies the
user's global hooks instead of linking them.

## Provider state

Each chat session starts with private provider homes (folders `0700`, files
`0600`) and the login and configuration the CLI needs. While the session is
open, a follow-up uses the same CLI process and its existing conversation.
After five idle minutes with the queue empty, YAAM closes the CLI and removes
its temporary homes. The next message starts a new process with the context
rebuilt from YAAM’s saved conversation.

A login renewal replaces a single-use refresh token: a chat that renewed a copy
of the login, or kept a copy another process had renewed, could not renew any
more (Claude: "OAuth session expired and could not be refreshed", typically
when the user answers a question after a long wait). So every CLI renews the
user's own login:

- Claude reads and renews it in the user's store (the Keychain entry, or
  `.credentials.json`, that Claude names after `CLAUDE_SECURESTORAGE_CONFIG_DIR`:
  empty for the default `~/.claude`, never a chat's private home); no chat home
  and no saved session keeps a copy;
- Codex's `auth.json` in the private `CODEX_HOME` is a link to the user's file:
  Codex re-reads it before a renewal and writes the renewal through the link;
- Grok gets `GROK_AUTH_PATH`, the user's `auth.json` with its lock;
- Qwen renews by renaming a new file over its login, so its home starts from a
  copy; at the end of the session a renewal goes back to the user's file, unless
  something else changed that file meanwhile or a Qwen process holds its lock;
- Antigravity finds its login in the user's keychain through its private home,
  and its private `settings.json` carries the user's `modelProvider` (API-key
  sign-in).

If Claude still reports that it could not renew its login, YAAM does not show
the failure: after a short wait it starts a new CLI that resumes the same native
session (`--resume`) with a notice to go on where it stopped, at most twice.
Only a login that stays expired reaches the user, with what to do (sign in again
with `/login`). The model can never read or change the logins left in the
chat's runtime (`auth.json`, `.credentials.json`, `oauth_creds.json`…), even
though they are in its chat folder.

A provider that runs with a private `HOME` (Antigravity) gets
`GIT_CONFIG_GLOBAL`, so git keeps the user's identity.

A chat's MCP servers are YAAM's system servers for isolation, file preview,
HTML rendering, subagent titles, tasks, chat management, notifications, RDP,
first-message titles and chat messaging, plus the entries the user
selected with **+** in the knowledge base. The messaging server uses the mandatory management bridge even with no initial
contacts; the old `YAAM_chat_messages` name is no longer injected. Legacy routing
identities remain recognized for existing native sessions. Nothing else is loaded: Claude runs
with `--strict-mcp-config`, Qwen with `--allowed-mcp-server-names` limited to
the injected names, Antigravity reads only the generated `mcp_config.json` of
its isolated home, and the `mcp_servers` tables of the user's Codex and Grok
configuration files are removed from the private copies a chat starts from.

The system servers must run under every permission mode. Claude, Codex, Grok and
Qwen receive an explicit allow rule for the `*_sys` servers so their
bookkeeping, preview and access-request tools work even in the strictest native
mode. Antigravity runs headless and its stream protocol cannot answer an
approval prompt, so in `request-review` it auto-denies any tool it cannot ask
about. Its generated `settings.json` includes the system servers as
`mcp(<server>/*)` and the chat's selected KB tools as `mcp(<server>/<tool>)`.
Commands, file writes and URL reads keep the mode's review:
the person decides each denied call in YAAM's approval card, and an approved call
is retried by a fresh CLI resuming the conversation with the matching rule (see
`docs/antigravity-review.md`).

Claude automatic memory is disabled for scoped calls using its documented
`CLAUDE_CODE_DISABLE_AUTO_MEMORY` control and session settings. Session data
stays in the conversation's isolated provider home. Codex gets temporary state
with only its configuration, authentication and installed assets carried over;
its memory features are disabled. Grok gets a temporary home without shared
session/history symlinks. The model may not read shared provider histories and
memories (the hook denies them like other user files). Existing histories and
memories are not deleted or modified by this feature.

Official native controls: [Claude environment variables](https://code.claude.com/docs/en/env-vars),
[Claude hooks](https://code.claude.com/docs/en/hooks) and
[Claude memory](https://code.claude.com/docs/en/memory).

## Tests

`tests/test_file_access.py` covers the rules, the shell analysis, the hook of
every CLI format, the access list and the access requests (the card, and the
user's own words); `tests/test_conversation_isolation_mcp.py` and
`tests/test_live_chat.py` run those requests through the real MCP server and a
live follow-up, and `tests/chat-native-permissions.electron.cjs` the access list
and the request card in the chat UI. `tests/test_file_access_live.py` runs
each installed CLI (Claude Code, Codex, Grok, Qwen Code, Antigravity) through
YAAM's chat transport against `tests/fake_model_server.py`, offline: the hook
must block a read of a file the chat was not granted and let a read of the
attached folder run; and `request_file_access`, called the way each CLI offers
MCP tools (by name, in a Codex namespace, after Qwen's `tool_search`, through
Grok's `use_tool` or Antigravity's `call_mcp_tool`), must reach YAAM for a
folder the chat may not read yet, and a grant from the user's own words must
let the next command change the attached file in place. The same test runs
Codex (`read-only`, `workspace-write`), Grok (`workspace`, `read-only`,
`strict`) and Antigravity (`proceed-in-sandbox`) under their own sandboxes, in
a project outside the temporary folders and with a global Grok hook of the
user: each must start and keep its limits; only Grok's refusal of a container
socket that is a symbolic link may stop it, with the chat's clear message.
`tests/test_engine_telemetry.py` checks that engine processes keep ONNX
Runtime's telemetry off (`ORT_DISABLE_TELEMETRY`, set in `engine/__init__.py`):
Silero VAD would otherwise leave a device ID under
`~/Library/Application Support/Microsoft`, or `:memory:.ses` in the working
folder. `tests/test_chat_default_access.py` covers the default of
one chat folder, typed ancestor folders that must not open stores, exact
attachment and typed-path grants, model-written paths and the hook process
itself; `tests/test_attachment_directory_isolation.py` checks that the host and
the hook agree on folder grants; `tests/test_provider_launch_size.py` and
`tests/test_scope_transport.py` cover scopes larger than ARG_MAX, launch-file
isolation and cleanup, live scope updates and full host reads for large
selections. `tests/test_claude_login_renewal.py` covers the resumed session
after a lost login; `tests/test_chat_isolation.py` and `tests/test_qwen.py` the
shared logins of Claude, Codex and Qwen.

`tests/test_isolation_contract.py` verifies protected stores under broad and exact
approvals, recursive read/copy boundaries, original-file preservation, reading
without copies, and persistent project-wide in-place consent. All its fixtures
are temporary projects. `tests/test_mcp_selection.py` verifies the exact eight
system servers for all five providers with an empty knowledge base.
