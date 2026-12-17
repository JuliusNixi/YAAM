# Antigravity review modes in headless YAAM

YAAM runs the Antigravity CLI (`agy`) headless, with the stream-json protocol.
In `request-review`, `proceed-in-sandbox`, `strict` and `plan` the CLI has to
ask a person before some tool calls (commands, file writes, MCP tools, URL
reads, unsandboxed commands in the sandbox mode). In a chat,
`proceed-in-sandbox` starts the CLI with `--sandbox`: its commands run in its
own terminal sandbox (chat-isolation.md, *Provider sandboxes*); what it still
has to ask about is reviewed as below. Headless it cannot ask, so it
soft-denies the call and ends the turn with no output: the tool step carries a
`permission check failed` error naming the allow-rule it would have needed, the
result carries `denied_actions`, and stderr gets a "headless mode cannot prompt"
notice. Left alone, every review mode failed on the first such call.

## What the installed CLI honors

Measured against the installed CLI, not inferred from its documentation:

| mechanism | effect on a headless soft-deny |
| --- | --- |
| `PreToolUse` hook returning `allow`, with or without `permissionOverrides` | ignored, the call stays denied |
| `PreToolUse` hook returning `deny` with a reason | denied with that reason; the model goes on and answers |
| `permissions.allow` rule added to `settings.json` while the CLI runs | ignored, even for a later message of the same process |
| `permissions.allow` rule present when the CLI starts | the call runs |
| new CLI started with `--conversation <id>` | resumes the conversation with every completed step |

Rules are read once, at startup. `command(<command line>)`, `write_file(<path>)`,
`read_url(<host>)` and `mcp(<server>/<tool>)` are the targets the CLI itself
names in its denial message.

## The bridge

`engine/antigravity.py` turns each soft-deny into YAAM's ordinary approval card
(the same interaction the other providers use):

1. The denied step is recorded with the rule extracted from the CLI's message
   (`_review_rule`); the transcript shows the step as waiting for review, not as
   an error.
2. When the result with `denied_actions` arrives, the person decides through
   `on_interaction`.
3. **Approved**: the rule is appended to `permissions.allow` of the private
   `settings.json`, the running CLI is finished and a fresh one resumes the same
   conversation (`--conversation`), receiving a host notice that asks the model
   to retry exactly that call. The rule stays for the rest of the session, so
   the identical call is not reviewed twice.
4. **Declined**: the running CLI receives a host notice telling the model the
   call was declined, not to work around it, and to go on without it.

`always-proceed` and text-only sessions never review; without a reviewer the
block stays an explicit failure (`PERMISSION_UNAVAILABLE`), as before. A CLI
that denies an approved rule again, or an approval for a call whose rule YAAM
cannot name, ends the turn with that failure rather than looping; at most 25
reviews are handled per turn. The four `*_sys` servers stay pre-authorized by
`settings.json`, so bookkeeping never reaches the card.

Once a session had a review, the CLI's stderr notices about headless denials are
filtered out of failure detection: the structured step and result events are
the signal, and the notice may arrive after the decision was already taken.
