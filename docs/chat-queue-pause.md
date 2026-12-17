# Pausing the message queue

Messages sent while a response is running wait in the queue above the composer, listed under **Queued messages · N**, and are sent one after the other as each response finishes. The heading of that panel has a pause button (the Icons8 iOS pause glyph, drawn in the text colour like the other queue actions). One click pauses the queue: the label becomes **Queue paused · N**, the icon becomes the play glyph and nothing more is sent automatically. A click on play resumes the queue and its automatic sending in the original order.

While the queue is paused:

- **Send** on a new message only adds it to the paused queue; the send button reads "Add to queue".
- **Send now** on a queued entry sends that one entry. The other entries keep waiting.
- **Edit** and **Delete** work as usual. Removing or sending the last waiting entry clears both pause flags and hides the panel. A later queue always starts active, including when created by a scheduled message.
- **Stop** interrupts only the current response. If other messages are waiting, the queue is paused exactly as with the pause button: they stay listed under **Queue paused · N**, nothing is sent until play, a new message only joins them and **Send now** sends one of them. With nothing waiting, Stop leaves the queue ready and the next message is sent normally.
- YAAM's history summary (**Summarize YAAM history**) is an explicit request and runs at once even while the queue is paused, like Send now.

The pause is saved with the chat's composer state (`queue.held` next to the older `queue.paused` safety flag): after a restart a nonempty queue is restored paused and waits for play. Stale pause flags on an empty queue (including entries already consumed) are ignored, so scheduled messages can run. The safety pause alone, shown after a crash, an uncertain delivery or a restart with waiting messages, is released by play or by sending a new message, as before.

## The provider session is held open

YAAM holds the provider CLI open while a response is being processed or saved, while messages remain queued (including a message being edited), and while a nonempty queue is explicitly paused. There is no idle deadline during that time: automatic sending, resuming the queue and **Send now** use follow-ups in the same process. Once the response is saved and the queue is empty, the ordinary five-minute idle grace period starts and the CLI can end on its own.

Stop, deleting the chat, closing the window and quitting the application terminate the CLI as before, whatever the state of the queue. A process that has crashed or been explicitly stopped cannot be reused.

## How it works

- `chat-queue.js` keeps the user's pause (`hold()`/`release()`, `state().held`) separate from the safety pause (`pause()`/`resume()`, `state().paused`): sending a message still calls `resume()`, which no longer starts anything while the queue is held, and `force()` starts a single entry directly instead of scheduling the queue. `stop()` cancels the active entry and holds the queue when entries are waiting; deleting a conversation stops with `{ hold: false }`.
- `chat.js` renders the toggle (`#chat-queue-pause`, `aria-pressed`, `data-state`) and reports session retention while the queue is active, nonempty or explicitly held through `window.YAAM.holdChatSession(conversationId, held)` (`chat:hold-session` in `chat-run-ipc.js`, trusted page only). The UI pause and its saved `queue.held` flag still represent only the user's explicit pause.
- The run pool (`chat-run.js`) remembers the paused conversations per window and project. A pause set before the conversation has a live runner is applied to the runner created for it; a window that navigates away, or the application quitting, forgets its pauses.
- The live runner (`live-chat-runner.js`) keeps the pause per conversation: its idle watchdog is not armed while the session is held, the engine receives `{"type": "hold_session", "hold": true|false}` on its stdin, and a session started while paused carries `holdSession: true` in its initial request.
- The engine (`engine/live_chat.py`) treats a held session like one with delegated work still running: `wait_followup` has no deadline while the hold is active and restarts the ordinary grace period when it is released; the idle announcement reports `idleTimeoutMs: 0` meanwhile. The provider adapters do not change: they keep reading follow-ups from the same session, so the native CLI process (Claude, Codex, Grok, Antigravity, Qwen) stays open with it.

## Tests

`tests/chat-queue.test.js` covers the hold semantics of the queue and Stop; `tests/chat-composer-state.test.js` the saved flag; `tests/live-chat-runner.test.js` the runner and the pool (hold past the deadline, follow-up in the same process, hold in the initial request, forgetting with the window); `tests/chat-run-ipc.test.js` the IPC handler; `tests/test_live_chat.py` the engine session; `tests/live-chat-stack.test.js` the real engine with a synthetic Claude CLI held past its deadline and continued as a follow-up; `tests/chat-ui.electron.cjs` the button, labels, saved state, the calls that reach the main process, and Stop with and without waiting messages; `tests/chat-queue-pause.electron.cjs` the real application (page, preload, IPC, run pool).
