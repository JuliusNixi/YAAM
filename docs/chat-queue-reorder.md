# Reordering the message queue

The messages waiting in the queue above the composer are sent in the order they are listed. Each row starts with a handle (the Icons8 iOS "drag reorder" glyph, drawn in the text colour like the other queue actions). Dragging the handle moves the message: while it is dragged the row fades, a thin line above or below the row under the pointer shows where the message would land (upper half of a row: above it; lower half: below it; below the last row: at the end), and dropping it there puts it in that position. The new order is applied at once, saved with the chat like the rest of the queue, and followed by the automatic sending: the first row is the next message sent.

The handle can also be focused: the up and down arrow keys move the message one position and keep the focus on it. Its tooltip and accessible name read "Drag to reorder". With a single message in the queue the handle is inactive, and the message being delivered by **Send now** keeps its place until the provider has acknowledged it.

**Edit** brings a message into the textarea while retaining its visible place in the queue. Earlier entries can finish, but automatic sending waits when it reaches the entry being edited, so later entries cannot overtake it. Saving or cancelling the edit keeps its current position, including any changes made by dragging. **Delete** removes the edited entry and restores the previous draft; **Send now** saves and sends its current text immediately. Both saving and cancelling restore the unrelated draft, attachments and quotations that were in the composer before editing.

The saved edit index is recalculated after preceding entries finish or the list is reordered. Recovery restores that same slot and leaves the queue paused until the user resumes it.

## How it works

- `chat-queue.js` gains `move(id, index)`: the entry leaves its position and is inserted at `index` of the remaining list (a larger index means last); the entry being delivered cannot move, and an unknown id or the same position changes nothing.
- `chat.js` renders the handle (`.chat-queue-handle`, `draggable`) and the drop targets on each row: `dragstart` remembers the dragged entry and its conversation, `dragover` marks the row (`is-drop-before`/`is-drop-after`) and accepts the drop, `drop` computes the target index from the rows and calls `move`, `dragend` clears the marks. A drop on the list below the last row moves the entry to the end. Drags from another conversation's pane are ignored.
- The arrow keys on the handle call the same `move` and restore the focus to the handle of the moved entry after the panel is redrawn.

## Tests

`tests/chat-queue.test.js` covers `move` (positions, clamping, the active and delivering entries, unknown ids); `tests/chat-ui.electron.cjs` drags a message above another and another below the last one, checks the drop marks, the arrow keys with focus, the saved order and the order in which the messages are then sent.

The queue and renderer suites also cover edits during response completion, moving or deleting an edited entry, immediate delivery of its saved text and recovery of its updated position. `tests/chat-queue-live.electron.cjs` boots a separate YAAM with real preload, IPC, storage, run pool and Python engine, then checks A–G against a synthetic Claude stdio peer. It verifies that edits and a freeze hold the session beyond its idle deadline and that all four inputs use one engine PID and one native CLI PID. No provider account or running application is touched.
