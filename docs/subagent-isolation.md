# Subagent isolation contract

`engine/subagent_scope.py` captures permissions when the host first observes a
native child. The persisted `YAAM-data/chats/<subchat-id>/subagent-scope.json`
contains the direct parent's identity, the exact native child ID, the inherited
provider/model/effort/permission selection and selected MCPs, and the child's
capability snapshot. The child ID is SHA-256 of the compact JSON pair
`[parentChatId, nativeId]`, truncated to 40 hex digits and prefixed `subchat-`.
The file is host-owned: hooks and file-reading MCPs cannot expose or modify it.

The snapshot contains the parent's authorized attachments, explicit chat tags,
KB selections and approved file permissions. It excludes the parent's transcript
and implicit sibling access. New parent turns never enter the child scope.
`delegate_subagent_access` permits explicit parent grants, verifies that the
parent owns the requested access level and targets only a direct, unarchived
child. It cannot elevate a read permission to write or expose the parent's
conversation. Child user messages can add their own attachments, KB selections
and explicit tags; `apply_child_user_grants` applies such a trusted UI message
before it is sent to an already-running native child. Parent messages are not
treated as user authorization.

File delegation distinguishes read, write and delete; chat delegation distinguishes
read and message. A message-only grant never reveals that chat's transcript.
Selected MCPs and explicit native tool grants are copied at birth and may later
be delegated only when the parent holds them. Historical review, restart and
resolution never recreate a missing or malformed creation snapshot from the
parent's current grants. Reconstructed historical KB references cannot restore
a revoked grant; only a fresh user selection can authorize it again.

Children cannot open file-access approvals, native permission dialogs or MCP
elicitation directly with the user. The host resolves trusted native caller
metadata before a callback and refuses unknown or ambiguous identities. A denied
child request records its need in the host-only `permission-needed.json`, exposes
`Necessito di ...` in its output, and presents the child as waiting. YAAM notifies
the parent, which may give different instructions or explicitly delegate held
permissions. If necessary, the parent obtains approval from the user first.
Sending an accepted parent follow-up clears the pending need. Mandatory task
bookkeeping remains available without a user prompt.

`build_chat_scope` combines the creation snapshot with the child's own user
messages. Child revocations remain independent of later parent approvals and
revocations. Provider, model, effort and permission mode are enforced again at
the Python chat entry point. Selected MCPs are the union of the snapshot and
the child's own explicit selections, including during manual compaction.

The parent can read child inputs and outputs and read or modify child-created
artifacts, including newly created files. Private provider runtime data stays
excluded. Archiving revokes access immediately even for a running parent whose
scope was captured before archival. Native aliases resolve through the host's
`subagent-index.json` and verified saved aliases, never through another chat's
unrelated metadata.

## Native process boundary and current limitation

New scopes carry `subagent_policy_version: 1` and
`enforce_native_subagent_scope: true`. Existing processes that predate these
fields retain their old hook contract until a new launch; editing a shared hook
must not silently reclassify an already-running child with no snapshot.

For a native hook identifying its caller through `agent_id`, `agentId` or
`subagent_id`, YAAM substitutes the child's saved scope. Unknown child identities
fail closed until their creation snapshot is available. Child spawn, native
peer/parent messaging and global conversation management are rejected. Codex v2
spawn calls require `fork_turns="none"` and an explicit short objective. Native v1
uses `fork_context=false` with an explicit title header in its native message. The
provider remains responsible for executing its own native spawn and controls.

Antigravity's `invoke_subagent` schema contains a `Subagents` array; every entry
must provide a specific `Role`. The hook validates every entry and recognizes
`send_message_to_agent` and `terminate_agent` as native controls. Regression
tests exercise its hook envelope and denial response. The subsequent
[complete AGY engine smoke](antigravity-followup.md) observes actual native
child hooks and per-request MCP metadata, denied parent/sibling reads,
separate tasks and parent read/resolve. CLI and MCP servers are real; the
model is a deterministic local endpoint. The hook adapter retains mandatory
customizations on dynamically defined children and checks them before launch.

### Codex v1: input originale e generazioni

Le nuove sessioni usano il catalogo pubblico della CLI con protocollo v1,
provider/modello/effort invariati nella configurazione. L'input originale
leggibile è legato all'UUID mediante il messaggio nativo di spawn completato,
senza correlazione per titolo o ordine. Lo smoke engine verifica task separati,
diniego della lettura paterna e diniego di un grant aggiunto solo al padre
dopo la creazione. Due reset e il successivo richiamo dello stesso figlio
sono verificati anche con inferenza remota: [evidenze v1](codex-v1-production.md).

Negli altri provider il ricambio mantiene l'identità logica e lo snapshot
originale. Il journal `native-child-generations.json` è riservato all'host;
gli hook e gli MCP rifiutano generazioni ritirate, anche se la CLI potrebbe
ancora riprenderne l'UUID. Lo scope del candidato non viene ricostruito dai
grant correnti del padre. [Contratto e prove](native-child-generation-replacement.md).

### Historical Codex v2 assignment visibility observed in the native smoke

In the isolated `gpt-6-astra`/`ultra` smoke, the parent rollout recorded a native
`collaboration.spawn_agent` call with a readable `task_name` and `fork_turns`,
but the `message` field already contained ciphertext. The local dispatcher log
and agent-communication log carried the same ciphertext. The child's database
fields for its first user message, title and preview were empty. Generated CLI
schemas confirm that `subAgentActivity` exposes identities and lifecycle kind,
while the older `collabAgentToolCall.prompt` is optional, "when available".

The subsequent instrumented real smoke (`scripts/smoke_codex_assignment.py`,
27 September 2026) retained the actual `PreToolUse` and `PostToolUse` requests.
Both already contained the same encrypted `message`. Enabling
`experimentalRawEvents` exposed a child `rawResponseItem/completed` of type
`agent_message`: its readable NEW_TASK header identifies sender and recipient,
but the payload is an `encrypted_content` part. `thread/read`,
`thread/turns/list` with full items and `thread/items/list` all omitted that
assignment; they returned reasoning/answer items only. No supported decryption
method appears in the generated request schema. This establishes the limitation
for the tested CLI/account, not for every possible provider version.

`engine/codex_assignment.py` now captures that exact original envelope. It
requires the parent's native spawn call ID to equal the activity event ID, an
already-observed child UUID/path, the matching direct parent, and a native
NEW_TASK header. It does not correlate concurrent children by arrival order or
task title. Disk storage keeps `originalAssignment`; the public snapshot and
normal `read_subagent` expose `inputCapture` with `availability=encrypted`.
The original envelope is readable through `original=true`, but it remains
ciphertext. If all payload parts are readable, the exact original text is
retained; that branch has synthetic regression coverage, not real plaintext
provider evidence. Mixed readable/encrypted content is never saved as a partial
original. Replays cannot overwrite the capture or reopen a resolved child.
The renderer no longer manufactures the initial message from a task summary or
title, and later user messages cannot fill an original known to be encrypted.

The final integrated smoke used PID 66385 and child UUID
`ID-01`; both parent and child reached successful
terminal results, and the provider exited 0 after 22.13 seconds. The test matched
the saved ciphertext to the actual hook payload by exact tool call ID and
verified native storage/readback. This closes the instrumentation uncertainty;
it **does not make the encrypted assignment readable**. No changes to
`file_access_hook.py` or `subagent_scope.py` are needed for this capture path.

The native dispatcher used the concatenated name `collaborationspawn_agent`.
The hook now normalizes that observed namespace form, including the corresponding
message, interrupt and wait functions, before applying hierarchy and archive
checks.

### Authenticated calls on shared MCP connections

New OpenAI, Claude and Grok launches install `native_mcp_routing.py`.
The trusted PreToolUse envelope identifies the caller; the hook obtains a
random, single-use ticket bound to server, tool, exact arguments and that
caller. Its `updatedInput` carries only this opaque ticket. The MCP server
redeems it before SDK argument validation. No identity argument is added to the
tool schema, and no shared "current child" state is used. Concurrent identical
calls from parent and children retain independent tickets and scopes.

The hook credential and MCP redemption credential are different. Only the
host-owned hook launch file contains the minting credential. Tickets expire
after ten minutes, are bounded in number, and cannot be replayed or used for
another operation. Missing/ignored hook rewrites fail closed at the MCP server.
Archive status, scope and native aliases are checked again on redemption.
Parent followups never enter an existing child's snapshot. Broad inherited
folder approvals cannot reopen parent history or untagged sibling chats.

On a shared authenticated connection, children can get their own scope, read
their authorized files, publish previews to their own output directory and
read/update their own persistent task list. Access requests use only the child's
own user quotes; explicit approval cards identify the child and grant access
only to its `access.json`. A user card currently travels through the owning
parent run's UI pipe; it is not delivered to the parent model. Native child task
state lives in native-tasks.json, independently of transcript saves. Addressed,
revisioned task events repaint the child pane immediately; Electron readers and
writers retain the authoritative list across stale saves and cached preloads.
Native/global chat management and messages to parent/siblings stay
blocked. `native_context_locked_ids` additionally denies every hook tool during
an internal native context checkpoint, including outstanding MCP tickets.

Provider details and primary evidence are in [native-mcp-routing.md](native-mcp-routing.md).
The subprocess tests demonstrate hook-to-host authentication and a real shared
MCP stdio connection, using synthetic child hook envelopes. Live installed
Codex, Claude and Grok parent calls additionally verify the actual rewrite
through native MCP against a local scripted model. The separate
[real Codex smoke](codex-native-mcp-smoke.md) also verifies native-child metadata
and ticket propagation, task separation, parent transcript denial and resolution
(19 audit assertions, exit 0). It predates the later task sidecar/UI change;
that change is covered by isolated Python, worker and Electron tests.

Qwen 0.24.1 ignores PreToolUse updatedInput but applies the PermissionRequest
rewrite. If native approval skips that hook, a denied PreToolUse issues an
opaque challenge. Only the same caller's next PreToolUse can validate it for
one MCP execution of the exact operation. This also supports yolo/plan without
changing their native tool permissions. The [follow-up](qwen-mcp-followup.md)
records the native mode coverage and limitations. Antigravity uses transport metadata rather
than rewriting tool arguments; native parent init, direct-child membership,
creation snapshot, archive state and invocation replay are checked at dispatch.
The complete AGY engine smoke verifies the shared connection with real child
identities. Neither adapter trusts an identity supplied by the model.
Messages to explicitly authorized external chats now use a host-only child
credential and the child's verified source identity in the durable mailbox.
They require the exact authorized chat ID; native children cannot use contact
labels. Parent, self and sibling-agent destinations stay forbidden.
Grok file-backed `use_tool` inputs must be supplied inline, because its rewrite
validator rejects file-backed dispatch. Legacy running launches without the new
router retain their previous hook/MCP contract until relaunched.

The selected MCP catalog is retained. Renaming a custom server does not bypass
recognized native controls or canonical chat/subagent management tool names.
Unrelated third-party tools with undisclosed management semantics remain outside
this name-based boundary; YAAM cannot claim to isolate their internal behavior.

## Verification

`tests/test_subagent_scope_snapshot.py` verifies static inheritance, direct user
attachments, explicit delegation without escalation, parent transcript denial,
independent revocation, inherited configuration and MCP selection on ordinary
and compaction runs, native alias routing, refusal of inherited parent MCP
connections, nested-spawn and peer-message denial, artifact ownership and live
archive revocation. `tests/test_subagent_conversation_scope.py` verifies legacy
identity links without reopening the parent's transcript. Both use temporary
project directories, never the user's active chat data.

`tests/test_native_mcp_routing.py` exercises authenticated HTTP, actual hook
subprocesses, a real shared MCP stdio process, concurrent identical calls,
forgery/replay/expiry, static inheritance, live revocation/archive, child task
persistence, previews, user approvals, provider injection and checkpoint denial.
`tests/native-child-state.test.js` verifies concurrent stale saves, cached task
reads and the real Python-router-to-mailbox source identity. The isolated
`tests/chat-tasks.electron.cjs` verifies immediate child task repaint and that
parent task state stays unchanged.

*Session identifiers in these testing notes have been replaced with local labels.*
