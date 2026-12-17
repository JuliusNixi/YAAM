# Message timestamps

Every chat message records when it was sent, and every response records when each of its reasoning and tool blocks began. The values live in the chat transcript, `chats/<chat-id>.json`, and the thread shows them only while the pointer rests on the message or on the block.

## Data

- `sentAt` on every message, an ISO 8601 instant in UTC. A user message takes it when it enters the conversation, which is the moment it is sent to the model (for a queued or scheduled message, when its turn starts). A response takes it when the turn finishes, also when it failed or was stopped.
- `blocks` on a response: `[{ kind: "thinking" | "tool", index, at }]`, one entry per reasoning or tool block in the order they appeared. `index` counts each kind separately, exactly like the keys the rendering module gives its folds (`thinking:0`, `tool:0`, `tool:1`…), so a block and its timestamp meet by key even when the answer text is interleaved with them.

The renderer records the instants: the user message when it is created, the response at the end of `finishEntry`, and the blocks while the transcript streams in (`chat-timestamps.js`). The block scanner reads the same markers as the transcript parser and follows its rules: a marker inside a fenced code block or escaped with a backslash is text, not a block; a marker split across two chunks is found when its tail arrives; a final pass at the end of the turn consumes the last characters. The host stores messages as the renderer hands them, so both fields survive reopening the chat. Messages saved before this change have no timestamp and show nothing.

## Interface

- A user message shows its time under the bubble, right-aligned, in a small muted line that occupies no space and appears while the bubble is hovered.
- A response shows its time in the label line next to the provider name, while its body is hovered.
- A reasoning or tool fold shows its time at the right end of its summary while the summary is hovered.

The text is the date and the time to the minute in the interface language (`23 set 2026, 14:05` in Italian); the `<time>` element carries the ISO instant in `datetime` and a localized tooltip (*Inviato …*, *Iniziato …* for a block). Nothing is shown for invalid or missing values.

## Tests

`tests/chat-timestamps.test.js` covers the scanner (split markers, fences, escapes, resumed numbering) and the formatting. `tests/chat-ui.electron.cjs` sends a message in the real chat pane, streams a response with a reasoning and a tool block split across chunks, checks the saved `sentAt` and `blocks`, the `<time>` elements of the user message, the response label and the folds, the hidden state and the reveal on a real pointer move, and a stopped response.
