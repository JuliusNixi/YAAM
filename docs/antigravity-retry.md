# Antigravity: transient failures are retried or resumed

The Antigravity CLI (`agy`) settles an account-eligibility verdict before its first send, and it ends its run whenever a model request fails: after its own in-process retries of the errors it considers retryable (502, 503, 504, per-minute 429, broken connections), or at once for the others, such as an `INTERNAL (code 500)`. Both cases used to reach the chat as *Execution failed*, although sending again, or asking the model to continue, succeeded:

```
failed to send message: send failed; already reported to the user: Eligibility check failed: UNAVAILABLE (code 503): The service is currently unavailable.
API error (attempt 1): INTERNAL (code 500): Internal error encountered.
There was a network issue connecting to the server, please try again.
```

`engine/antigravity.py` now recovers on its own.

## What counts as transient

`engine/transient.py` recognizes the wording of a failure that a later attempt can overcome: `UNAVAILABLE`, `DEADLINE_EXCEEDED`, `RESOURCE_EXHAUSTED`, the gRPC `INTERNAL` status, HTTP 429/500/502/503/504, bad gateway, rate limits, overload, *please try again*, *network issue*, connection refused/reset, DNS, TLS and I/O timeouts, a closed transport, and *Unable to verify account eligibility*. Anything that names a credential, a permission, an invalid request, a quota, billing or an ineligible account is settled and reaches the user at once, even next to transient wording.

When a run ends on a model API failure the CLI also prints one structured line on stderr and exits with code 3:

```
AGY_ERROR: {"short_error":"... request failed: Post \"https://.../v1internal:streamGenerateContent?alt=sse\": unexpected EOF","status":"UNKNOWN","error_code":2,"code_kind":"grpc","retryable":true,"error_id":"..."}
```

`native_error_report()` reads it; `retryable: true` makes a failure transient even when its wording is unknown to the classifier (settled wording still wins). `retryable: false` only means the CLI did not retry it itself: the 500 above is such a case, and the wording decides.

## A failure that showed nothing is repeated

- **The first message of a process is repeated in a fresh process.** The eligibility verdict is settled per process, so the adapter ends the CLI, waits, and starts a new one (new private home, MCP configuration and message), exactly what a manual resend did. A CLI that exits before any result with a transient diagnostic on stderr is handled the same way.
- **A follow-up is repeated in its own native conversation**: in the same process when it is still running, otherwise in a fresh process started with `--conversation <id>` in the same private home, where the CLI keeps every conversation with its completed steps.

## A failure after output is resumed where it stopped

A model request can fail after the turn has already shown text, thinking, tool calls or files, typically right after a tool result (the failure in the field came after a `view_file` call). Nothing shown is repeated; instead the same native conversation goes on:

- After the pause, the adapter sends a **continuation notice** as the next user message of that conversation (`CONTINUE_AFTER_FAILURE`): it names the failure, says the turn was interrupted after the last completed step, and asks the model to resume from exactly that point without repeating text or completed tool calls, and without mentioning the interruption. The model sees its own completed steps and their results, so it carries on.
- The notice goes to the running CLI, or, since the CLI exits after a model API failure, to a **fresh CLI started with `--conversation <id>`** in the same private home. The resumed CLI announces the same conversation id and continues the step numbering; the chat transcript simply continues, in the same assistant message, with the same tool blocks kept open or closed as they were.
- A CLI that ends without any result (a crash, only a transient diagnostic on stderr) is resumed the same way.
- Native children still running, text-only operations (compaction, typing hints) and a closed session keep the ordinary outcome.

**The stale verdict.** A resumed conversation keeps the failure that interrupted it: the CLI ends the resumed turn, and every later turn of that conversation, with `status: ERROR` and the old error text even though the reply is complete and the process exits 0 (observed with the real CLI). After a recovery, an ERROR result that follows a completed `agent_response` step with no `error_message` step of that CLI since the recovery (the CLI emits one per API attempt, including a first and only attempt) is that stale verdict and counts as a completed turn; a real failure of the resumed turn always shows its own error step or an unfinished reply.

## Pace and what the user sees

- Up to three attempts per turn, 2, 5 and 10 seconds apart (`TRANSIENT_RETRY_DELAYS`); a follow-up gets its own three. The CLI's own retries come first: with a broken connection it retries for about two and a half minutes before giving up.
- During a pause the engine keeps answering Stop (the turn ends as cancelled, no new process), the paused/queued messages of the chat (kept queued, as during any turn) and a closed session (the failure is reported, nothing is resumed).
- A recovery that succeeds is invisible: the failed attempt streams nothing and is never announced to the host; a repeated message simply arrives, a resumed turn simply continues. When every attempt fails, the partial output stays and the error box shows *Google Antigravity reported a temporary failure. YAAM retried 3 times without success.* (Italian: *Google Antigravity ha segnalato un errore temporaneo. YAAM ha ritentato 3 volte senza successo.*) above the CLI's own diagnostic.

## Tests

- `tests/test_antigravity_retry.py` drives the adapter against real stdio peers for every scenario: restart with the CLI dead or alive, stderr-only exit, settled failures before and after output, mid-turn failures with the CLI alive, exited with the structured report (the 500 the CLI does not retry, the network failure after its own error steps) or crashed without a result, exhausted resumes, the stale verdict on the resumed turn and on later follow-ups, follow-ups repeated in the same or a resumed process, a follow-up interrupted after output, per-turn attempts, Stop and a closed session during the pause, text-only turns, the notice text and the classifier.
- `tests/antigravity-retry-stack.test.js` runs the real host runner and `engine.chat` transport over the same peers: the resumed turn reaches the host as one continuous answer without the failure, exhausted resumes keep the partial output and carry no transcript text in `detail`/`stderr`, and the stale verdict is a completed turn on the resumed and on later follow-ups.
- The behaviour of the real CLI (exit 3 with `AGY_ERROR`, `--conversation` resume of an interrupted conversation, the stale verdict on later turns) was established with a local proxy that cuts the connection after the first tool call.
