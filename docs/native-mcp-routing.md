# Shared native MCP routing: protocol evidence

Audit date: 27 September 2026. The adapter uses hook-provided caller metadata
and a one-call opaque capability. It never trusts identities in tool arguments.

| Adapter | Trusted hook metadata | Hook rewrite | Implementation evidence |
| --- | --- | --- | --- |
| Codex | `agent_id`, with `session_id` also used for checkpoint locks | `hookSpecificOutput.updatedInput`, with required `permissionDecision: allow` | Official contract plus real native-child smoke: 13 MCP calls correlated, 19 audit assertions |
| Claude | `agent_id` on child tool events; absent on root events | `hookSpecificOutput.updatedInput` without overriding the native permission decision | Official hooks reference plus real native-child smoke: 19 audit assertions |
| Qwen | `agent_id` on `PermissionRequest` and `PreToolUse` | `PermissionRequest.decision.updatedInput`, or a caller-bound challenge validated at the retry's `PreToolUse` | Native modes remain unchanged; [follow-up evidence and mode coverage](qwen-mcp-followup.md) |
| Grok | `subagentType` marks a child; `sessionId` is that session's native ID | `hookSpecificOutput.updatedInput`; preserve `use_tool` wrapper and insert ticket into its `tool_input` | Upstream contract plus real native-child smoke: 19 audit assertions |
| Antigravity | Native MCP metadata `antigravity.google/conversation_id` and `antigravity.google/parent_conversation_id`, bound to native parent init | No rewrite needed: the SDK request context carries caller identity | Verified through engine.chat, real MCP servers and two native children; 22 audit checks in [the AGY report](antigravity-followup.md) |

Primary references:

- [Codex hook contract](https://developers.openai.com/codex/hooks)
  and [PreToolUse source](https://github.com/openai/codex/blob/main/codex-rs/hooks/src/events/pre_tool_use.rs).
- [Claude hook reference](https://code.claude.com/docs/en/hooks).
- [Qwen hook reference](https://qwenlm.github.io/qwen-code-docs/en/users/features/hooks/)
  and [PreToolUse execution source](https://github.com/QwenLM/qwen-code/blob/main/packages/core/src/core/toolHookTriggers.ts).
- [Grok hook guide](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/10-hooks.md),
  [hook envelope](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-hooks/src/event.rs),
  [child attribution](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-shell/src/session/acp_session_impl/hook_dispatch.rs)
  and [rewrite validation](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-shell/src/session/acp_session_impl/tool_calls.rs).
- [Antigravity PreToolUse contract](https://antigravity.google/docs/hooks?tab=cli).

The live fixture runs all five installed CLIs against a scripted local model
and temporary homes/projects. Codex, Claude and Grok successfully carry the
hook's ticket through actual native MCP calls and exercise file-access grants.
Qwen 0.24.1 was captured returning updatedInput from the hook while sending
unchanged MCP arguments, with only progressToken in request metadata. That
original adapter therefore kept the previous parent transport and denied
inherited child MCP calls. The [Qwen follow-up](qwen-mcp-followup.md) now uses
the supported PermissionRequest rewrite, with a native caller check in
PreToolUse. When native permission handling skips that callback, the first
PreToolUse denies the call and returns an opaque challenge. The model retries
the exact operation with the reserved authentication field. Only that caller's
trusted PreToolUse can arm the challenge; the MCP server cannot redeem it
beforehand, even with its own server credential. Caller, session, native mode,
operation and arguments remain bound to a single use. Neither route guesses
identity from argument/order matching.

The challenge route rechecks creation scope, current grants, archive status
and checkpoint locks at issue, validation and redemption. Capability expiry
does not erase the outstanding retry obligation: a native success terminal
with an unfulfilled challenge becomes an explicit failure. A retry that passes
through PermissionRequest retains its original challenge; it is still armed
only by the subsequent PreToolUse. Host credentials never enter model output.

The separate [real Codex smoke](codex-native-mcp-smoke.md) verified one native
child, its actual hook agent_id and MCP ticket, separate task lists, denial of
the parent transcript, and parent read/resolve; the provider exited 0. Its
recorded report predates the native-task sidecar below. The audit/report was not
rewritten to claim later storage or UI coverage. The smoke script now reads
native-tasks.json when present and falls back to the transcript for old runs.
The [real Claude/Grok smokes](native-mcp-claude-grok-smoke.md) subsequently
verified child attribution, separate canonical task storage, denial of the
parent transcript and parent read/resolve, with 19 audit checks per provider.
Claude exited 0. Grok produced native end_turn and engine success; its CLI was
closed by the engine with -9 afterwards. The first Grok timeout and the initial
Claude collector false negative are preserved in the evidence. Concurrent and
replayed calls are additionally covered by the real stdio/HTTP test transport.
No existing YAAM was stopped.

Native child tasks are authoritative in native-tasks.json, with revisions and
scoped task events. Electron's reader, writer and preload version include this
state, so a stale or concurrent transcript save cannot resurrect/delete tasks.
An isolated Electron test verifies immediate repaint in the open child pane,
old-event rejection and unchanged parent tasks. Worker tests cover cached reads,
empty task lists and a native update deliberately interleaved with a stale save.

External chat delivery uses the existing durable mailbox with the child as
source. A separate host-only credential never reaches provider/MCP environments;
the router derives source and authorization from the verified child scope, and
Electron rechecks child identity and archive status. Parent/sibling/self targets
stay denied. Native children must use an exact authorized chat ID from
get_conversation_scope, not the human contact label. The integration test runs
the actual Python router, authenticated HTTP bridge, IPC callback and mailbox
on a temporary project and verifies the ledger's source identity.

Antigravity's shared MCP server now reads transport-owned identity and parent
metadata, validates the saved child scope and rejects replayed invocation
tokens. The complete engine smoke checks separate child tasks, denied parent
and sibling reads, and parent read/resolve using the actual MCP SDK. Its model
is deterministic and local; native CLI processes and transports are real.

Qwen's challenge route also covers `yolo`/`plan` without translating native
permission modes. It authenticates only YAAM system MCP calls that have reached
the native pre-execution hook; it does not approve ordinary native or third-party
tools. Authorized system chat messages use the same authenticated route.
In native `plan`, external messages from both parent and children are denied
as non-read-only tools before any router call, even for an explicitly tagged
recipient. The production engine smoke verifies three such denials and zero
deliveries; this integration preserves that selected native permission rule.
File-access user approval cards currently
appear through the parent run's user interaction channel and explicitly name
the child receiving the permission; parent model output is not involved.

### Qwen SDK permission alternative

The public [PermissionController source](https://github.com/QwenLM/qwen-code/blob/main/packages/cli/src/nonInteractive/control/controllers/permissionController.ts)
applies can_use_tool allow.updatedInput. This is not an unconditional per-call
transport: it runs for waiting permission confirmations, while PreToolUse runs
later, immediately before execution. Its tool_use_id is the model callId, not
the independently generated hook tool_use_id; the request has no agent_id.
Neither an ambiguous argument match nor a shared latest-caller slot is used to
bridge those envelopes. A further installed-CLI fixture (Qwen 0.24.1, selected
yolo mode, two system MCP requests) observed **zero can_use_tool/control
requests**. Thus the SDK channel cannot authenticate those calls without changing
the user's approval behavior or patching the provider. This SDK route stays
unsupported. The separate [PermissionRequest and challenge hook solutions](qwen-mcp-followup.md)
use native agent identity instead. The host-authorized YAAM system messaging capability is
included after its scope/recipient checks; ordinary third-party MCP permission
prompts are not globally approved.
