# Local engine service

The desktop client starts `python -m engine.service` from the YAAM source directory. The engine can also run independently of Electron. Use the same interpreter and dependencies as the workflow engine.

## Standard input and output

A client writes one UTF-8 JSON object per line, flushes the stream and reads one response per request. Each response includes the caller's integer or string `id` and either a `result` or an `error` string. A domain result can contain `ok: false` and a localized `errorKey`. Closing standard input stops the process.

```json
{"id":1,"method":"service.describe","params":{}}
```

`service.describe` returns the protocol version and the installed method names. For example, `project.open` takes a project root, `project.load` reads its saved workflow, and `kb.tree` lists its knowledge base. The `root` parameter for `code.*` points directly to the project's `codebase` directory. File paths passed as `rel` are relative to that directory.

## Standalone server

Run `python -m engine.service_http --port 0` with a private `YAAM_ENGINE_TOKEN` environment variable of at least 32 URL-safe ASCII characters. The server prints its selected loopback URL on standard output. A local application can send the same JSON messages to that URL using HTTP POST, content type `application/json` and the `Authorization: Bearer <token>` header. Connections can open and close independently of the server lifetime.

To attach Electron to the running daemon, start the desktop with `YAAM_ENGINE_URL` set to the printed RPC URL and `YAAM_ENGINE_TOKEN` set to the same credential. Both clients share live search tickets and engine caches. The desktop uses a persistent loopback HTTP connection with binary frames for editor contents and storage-worker traffic. It removes the connection variables from its child-process environment. Closing an attached desktop leaves the independently started daemon running.

Both transports grant trusted local application access under the operating-system account that runs YAAM. A chat integration uses the existing scoped Python MCP interfaces and their per-conversation grants. The desktop adapter uses optional length-prefixed frames for editor text and serves requests from one interpreter, which exits after one idle minute. Independent I/O queues allow a project to open while a provider or a remote Jupyter server is responding.

Independent HTTP connections dispatch concurrently. Within one daemon, codebase and knowledge-base reads can overlap. Each tree admits one mutation at a time, including checking the destination and finishing a rename or import. Other projects and RPC domains can continue working. A code editor can pass `expectedVersion` to detect a competing edit. Repeating `project.create` preserves an existing workflow.

### Project format

YAAM ignores regular files named `.DS_Store` at every level of the project. The project root otherwise contains exactly `kb/`, `codebase/` and `YAAM-data/`. Opening checks the recorded release in `YAAM-data/version.json` before creating missing entries. A missing or invalid version, or one newer than the installed release, prevents opening. The engine creates a valid empty workflow, its `runs/` directory, the six JSON files under `editor/`, and the `media/` and `chats/` directories as needed. It also requires a real `kb/SKILLS/` directory and creates it if missing. Opening fails if it cannot create the directory. The project accepts other files of any type in `kb/` and `codebase/`. Every other entry directly inside `chats/` must be a real conversation directory. The engine rejects previous project layouts.

### Workflow revisions

The engine reads and saves the workflow at `YAAM-data/workflow/workflow.json` under the project root. A successful `project.load` returns the workflow in `data.workflow` and an opaque string in `revision`. Pass that string as `expectedRevision` to `project.save` with the same `root` and the edited `workflow`. The engine validates the draft, checks the revision under the project workflow lock, and atomically replaces the file. Success returns `{ok: true, workflow, revision}`. Use this new revision for the next edit. Extra top-level settings in the document survive the save.

A changed or deleted file yields `{ok: false, conflict: true}` for a stale revision. The file stays as it was. Keep the draft and load the current document before reconciling the changes. The desktop keeps the draft open and can copy it as JSON. Closing or running a workflow that needs saving stops at the conflict. When attached to an older daemon that omits the revision, the updated desktop offers to copy the draft and requests an engine update.

Omitting `expectedRevision` retains unconditional replacement for older clients. An empty string requires the workflow file to be absent. The lower-level `project.saveSettings` keeps its original raw-document result when the revision is omitted. Supplying a revision opts into `{ok: true, data, revision}` or the same conflict result. Revisions are transport metadata and are never written into the workflow document.

An RPC can finish after the caller disconnects. Read the saved state before retrying a mutation whose receipt was lost. On graceful shutdown the daemon stops its interactive sessions and waits for admitted RPCs. A long-running RPC can therefore delay shutdown.

## Notebook sessions

A client obtains an execution profile with `notebook.load` and discovers remote kernels with `jupyter.kernels`. A remote notebook has an independent streaming process. Start `python -u -m engine.notebook_remote_kernel` and write a first JSON line containing `config` and the kernel name in `kernel`. The server address, working folder and optional access token belong in `config`. Keep this stream private.

After the `ready` event, write commands with an integer `request` and an `op` of `execute`, `input` or `interrupt`. An execution includes a unique `run` and its `code`. Input includes the same `run` and a `value`. Command acknowledgements carry the request number in `reply`. Output events carry the corresponding `run`. Send `{"op":"shutdown"}` or close standard input to release the remote session. Clients using desktop-encrypted tokens must supply an OS credential adapter to unlock those tokens before starting the session.

## Saved chats and history searches

Use `records.create` with `directory` and `spec` (title, provider, model, effort and optional avatarEmoji) to create a conversation with an identifier. `records.catalog` returns public chat and folder metadata in the requested language. `records.rename` can change the title, identifier and color together. Identifier allocation uses a project-wide lock across daemon processes. `records.remove` removes a chat and its validated continuations. Deleted IDs in a YAAM project reject delayed first saves even after a daemon restart.

`records.read` returns a `chat` and its `revision`, including authoritative child tasks. `records.save` accepts `directory`, `id`, `payload` and the `expectedRevision` returned by the read (empty string for a new chat). It merges message identities and deletion markers under the transcript lock. A conflict leaves the file untouched. A live provider host sets `nativeHost` to true. A new compaction returns `hostOperation`, the proposed `chat`, its native `context`, `revision` and `acknowledgement`. Confirm that context with the provider while delivery is paused, then repeat the save with `expectedRevision` and `acknowledged` from the proposal. Release the native checkpoint after the commit receipt. Offline clients can save inactive parent checkpoints directly. The Python engine journals deferred native child replacements. `records.clearChildTasks` clears selected completed tasks in a native continuation.

Use `records.change` with the project's chats directory, a chat `id`, an `action` and its `value`. Actions include `pin` (boolean), `avatar` (emoji), `appearance` (title and optional avatarEmoji), `selection` (provider, model and effort) and `reading` (the versioned reading position). Updates take a per-transcript lock. The desktop's staged whole-record commit checks the file revision under the same lock so a stale write fails.

The `chat.manage` method accepts the acting conversation, action, fields and the authorization verified by the MCP bridge. It returns an `outcome` containing the public result and the history change. The daemon resolves names and grants, checks folder moves against a fresh revision, and executes the operation. A desktop client can supply native hooks for an open conversation or model discovery. Resume each requested hook once with its ticket and cursor using `chat.manageReply`. These methods belong to the trusted application endpoint.

A history search starts with `history.start`. Pass `folder` (the chats directory), `query` and optionally `language` and `ignoreCase`. Use the returned `ticket` with `history.status` for incremental parent chat IDs, child targets, error counts and completion. The final status consumes the ticket. Use `history.cancel` to abandon it earlier. Search projections share a 128 MiB cache and up to eight workers across clients. An idle search pool releases its workers and projections.

When searches compete for the pool, a worker yields after a batch of four chat directories. A single file scan runs to completion. The daemon accepts up to 64 outstanding search tickets and expires tickets after 120 seconds without a status request.

## Remote desktop

Open **Connections** in the project sidebar to see the active remote desktops and their chats. Select a connection to open its live panel. To start a connection, select **Connect a chat**, choose the project chat that will share the remote desktop, then select **Continue** and enter the Windows host, port, account and password. The server must accept NLA with password authentication. By default, Python verifies the TLS certificate and hostname against its trust store. For a self-signed certificate, verify the SHA-256 fingerprint from the server console and enter it in the form. The engine checks that exact certificate on the negotiated TLS stream before NLA. The pin applies to this connection. Use the separate domain field or a `DOMAIN\user` account. The connection belongs to the project and the selected chat. Select **Disconnect** to release it. Credentials travel through private local IPC. Select **Allow this chat to reconnect automatically** to authorize the same destination after a disconnect or a YAAM restart. After a successful login, YAAM saves the connection encrypted with Electron safeStorage, bound to this project and chat. Open the disconnected panel and select **Forget saved connection** to revoke that authorization.

The normal engine requirements include the RDP dependencies. To update an existing installation, run the engine interpreter with `-m pip install -r engine/requirements-rdp.txt` from the YAAM source directory. A connection starts its own Python worker on demand. The desktop, MCP discovery and unrelated chats can start without loading the transport or its codecs.

Trusted desktop clients call `rdp.request` with `root`, `chatId` and an `op`. A `connect` takes `host`, `port`, `username`, `password` and optional `domain` and `certificateSha256`, and returns `connecting`. Use `status` to obtain the connection outcome. A `screen` request returns a PNG, original dimensions and a frame number. Framed clients receive the PNG as a binary body. JSON clients receive it as base64 in `data`. Passing the frame number as `afterFrame` skips the image payload if it is still current. The initial desktop size is 1280 × 800. Input coordinates address original framebuffer pixels.

To give a model access to its remote desktop, select **+ → MCP → YAAM_RDP_client** in that chat. The client is off by default. Removing the selection withdraws the tools on the next turn. When selected, the MCP exposes `open_desktop`, `connect_desktop`, `status`, `screen`, `input` and `disconnect`. With connection details already provided for the target, call `connect_desktop(host, username, password, port=3389, domain="", certificateSha256="")` to start a one-time login for the verified calling chat and project. The session appears in Connections under that chat while the login is in progress. A background chat can connect and use its desktop while the user works elsewhere. If the calling chat is visible, YAAM also opens its live panel. The user can open the same session from its Connections row. A `connecting` response means the login started. Wait for `status` to report `connected` before sending input. The MCP uses the same TLS validation as the form and preserves any saved profile. To open the panel without supplying credentials, call `open_desktop`. If the user authorized a saved connection, opening the panel starts it automatically. Otherwise the user enters the destination and credentials there. A screen result carries an MCP image. A model can send an ordered batch such as `[{"type":"click","button":"left","x":420,"y":240},{"type":"keys","keys":["CTRL","A"]},{"type":"text","text":"Hello"}]` in a single tool call. The engine validates the whole batch before sending it. A transport failure can interrupt a batch in progress. Inspect the desktop before retrying. An MCP caller can operate only the session authorized for its verified chat and project.

## Interactive terminals

A local client can start `python -u -m engine.pty_service` and exchange UTF-8 JSON lines over its pipes. Each session has a client-selected string `id`. Use `openProject` with the project path in `project` and an `options` object containing the shell ID, `pythonFile` or `cFile`. The engine selects the working directory, prepares the environment and runs the compiled C program after a successful build. A lower-level `open` command includes the executable `file`, argument list `args`, working directory `cwd`, environment `env`, `rows` and `cols`. The engine replies with an `open` event and the child PID. Send `write` with string `data`, `resize` with new dimensions, or `kill` to end it. Acknowledge consumed output using `ack` and the count supplied with the data event. Closing the command pipe releases the sessions owned by that client.

## Interactive streams

Chat sessions, terminal PTYs, local notebook kernels and remote Jupyter kernels share their existing Python stdio protocols with attached desktop clients. Open an authenticated HTTP/1.1 `POST /session` with the same bearer as `/rpc`, a JSON body, and the headers `Connection: Upgrade` and `Upgrade: yaam-stdio-v1`. The body names a `service` (`chat`, `terminal`, `notebook`, `jupyter`, `clock`, `archive`, `command`, `node`, `render`, `snippet` or `transcribe`) and may give a working directory in `cwd`. The local notebook also accepts its normal kernel arguments in `args`. A desktop chat may supply its local messaging and study bridge variables in `bridge`.

After status 101, each packet consists of one unsigned channel byte, four bytes of big-endian payload length and up to 65536 payload bytes. Client channel 1 writes stdin. Empty packets on channels 2 and 3 close stdin and stop the session respectively. Server channels 1 and 2 carry the original stdout and stderr bytes. Channel 3 carries a final JSON object with `code` and `signal`. Disconnecting releases the connection's engine process. The daemon validates service names and arguments before launching its own interpreter.

The daemon admits up to 32 upgraded sessions. At capacity a new session receives HTTP 503. Regular RPCs use separate connections. On systems with kqueue or POLLRDHUP the relay can detect a disconnected peer even while the child's stdin pipe is full.

## Workflow configuration, previews and dictation

Use `engine.command` with a named CLI command and its JSON `payload` for node configuration, output selectors, provider status and usage, slash commands, access grants and transcript parsing. The `command` session accepts the same command as its single argument, reads one JSON object from stdin and returns the CLI result and exit status. A `node` session accepts `["run", "--project", path, "--node", name]` and an optional `--timeout-ms` value. Its output streams until completion or cancellation.

`render.content` accepts the same `payload` as the Python renderer. Open a `render` session for repeated previews or a `transcribe` session for incremental dictation. Both use one request and response per JSON line. The dictation session keeps its model loaded across chunks. A desktop client can close a session to release its resources.

The `workflow.copy` method takes the draft `workflow`, selected node `names` and optional `selectedEdges`. Pass the returned clipboard to `workflow.paste` with the destination draft and coordinates `x` and `y`. Apply the returned agents, endpoints and edges together. Its `errors` list reports rejected items. The engine assigns names and output indices and rewrites references between copied nodes. A client can supply preamble translations in `labels`.

Use `snippet.capabilities` to discover available interpreters. Launch a `snippet` session to execute a shell code block. The session owns its process tree and releases it on cancellation. Typing hints use `hints.prepare` at session creation and `hints.predict` when requesting a prediction.

For a verified native child, `records.archiveChild` accepts `directory`, parent `id` and `agentId`. A live host requests a preview, acknowledges its native context, then commits with the returned revision and generation. `records.removeChildren` accepts archived `requestedIds` under the same parent. Its preview returns a token for the commit. If another client changes the records, obtain a fresh preview.

## Message delivery and attachments

`messaging.targets` normalizes the available chat contacts. `messaging.authorize` checks a turn's source, recipient, body and delegated grants. The host dispatches the accepted envelope and returns the durable mailbox receipt. `messaging.envelope` validates attachments and delegated chat permissions with the same rules used for delivery.

`queue.transition` takes a state of entry IDs, an action and the affected ID. It returns the next state and the provider effect to perform. A client can retain its own displayed message objects. `queue.followup` checks whether an active request can accept a particular entry. Neither operation needs the message body.

The `clock` session accepts JSON lines with `command` set to `arm`, `disarm` or `clear`. Arm an ID with `at` in Unix milliseconds or ISO 8601. On expiry the session writes a JSON line containing its ID. Re-arming an ID replaces its deadline. Closing the stream releases the client's outstanding timers.

`attachments.resolve` validates dropped files and folders and preserves their selected and resolved paths. `media.read` accepts a data image or supported image URL and returns its detected extension and original bytes (base64 on JSON transports). The framed desktop transport sends raw image bytes to the native clipboard or save dialog.


A native clipboard client supplies a decoded PNG to `media.storePng` with its absolute attachment `directory`, a fresh `id`, display `name` and base64 `data`. The engine checks the PNG, enforces the byte and pixel limits and creates an exclusive file. A cancelled operation uses `media.discardPng` with the returned revision. Electron transfers the image bytes directly to the engine and uses its native decoder for clipboard formats and orientation.

The `chat` session emits normalized `interaction` events for permission prompts and questions. Send an `interaction_response` with the matching ID and decision. The session checks the selection count and the answer to every question against the outstanding request. `interaction.request` and `interaction.reply` expose the same normalization to clients.


`study.trace` receives the study window's request `body`, its bearer `authorization`, and the host's private hex `secret`. It checks the token for that conversation, the image type and size, page numbers and document labels. A successful JSON response includes the request metadata and base64 image bytes. The desktop uses binary transport for both directions, so image parsing and decoding run outside the UI process.
