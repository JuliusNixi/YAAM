# Chat state persistence and crash recovery

Every chat keeps its state on disk while the user works, so that quitting, a
restart or a crash (even `SIGKILL` in the middle of a response) loses at most a
few seconds of streamed text. Opening a project lists every chat at once with
the work still waiting in it, and each chat reopens where it was left.

## What is saved, and when

Everything lives in the chat's folder, `YAAM-data/chats/<chat-id>/`. Chat files
are written atomically (a temporary file renamed over the old one), so a crash
leaves either the previous or the new version of `<chat-id>.json`, never a
partial one.

| State | Where | Written |
| --- | --- | --- |
| Draft text, quotes and attachments of the textarea | `composerState.draft` | On change, with pending writes coalesced by `chat-composer-persistence.js` |
| Knowledge-base links added with **+** | `composerState.draft.kb` | as above |
| Provider, model, effort and the permission selector next to the microphone | `composerState.draft` (the selection of the next message), and the chat itself at every full save | as above |
| Title and emoji avatar | `title`, `titleEdited`, `avatarEmoji` | at once (`chat:rename`, `chat:set-avatar`) |
| Queued messages, in their order, with the pause, the entry being edited, and scheduled messages | `composerState.queue`, `composerState.edit`, `composerState.scheduled` | as the draft |
| Task list and the state of each task | `tasks` (`native-tasks.json` for a subagent's own chat) | at every change made through the task MCP |
| [Shared terminals](chat-terminals.md), including model input, visible shell output and screen state | `chat-terminals.sqlite3` | on each operation, with output batched while the chat is visible or hidden |
| Subagents and their state | `subagents` of the assistant message that started them, `dismissedSubagents` | within one second of a new subagent or a change of its state, even while the turn runs |
| The answer being streamed | the running assistant message | within 5 s of new text while the turn runs (15 s from 1 MB of transcript, 45 s from 8 MB), and at the end of the turn |
| File access the user approved or removed | `access.json` (engine `chat_access.py`); grants derived from attachments and typed paths come from the saved messages | at once |

A checkpoint of a running turn (`persist(owner, null, { quiet: true })` in
`chat.js`) saves the transcript without retitling the chat or moving it in the
history; the final save of the turn does both, as before. Streamed output of a
subagent alone does not trigger a checkpoint; its arrival, its end and any
other change of state do.

## Chat folders and project portability

The history's folder tree lives in the project file
`YAAM-data/.chat-metadata/YAAM-chat-folders.index.json`. It stores folder IDs, names,
emoji avatars, parent folders, expanded/collapsed states, creation dates and
the chat-to-folder assignments. Empty folders are saved too. Assignments use
chat IDs, not absolute paths, so moving the project to another computer or
another location preserves the structure without copying any user profile.
The transcripts and their content stay in `YAAM-data/chats/<chat-id>/`.

Folder changes are saved immediately with an atomic write. Copy the entire
project, including hidden entries in `YAAM-data/`, to preserve folder assignments,
shared metadata and pasted attachments. The `chats/` directory holds only
conversation directories.

## Reopening after a crash

A chat read from disk has no live run in the window, so `normalizeLoadedChat`
(`chat-workspace.js`) settles what the crash interrupted:

- a message still marked running becomes cancelled and keeps the partial answer
  of its last checkpoint;
- a subagent still marked running, in any message (a background subagent
  outlives its parent's turn), becomes failed with the reason
  "Interrupted: YAAM closed or crashed before this subagent finished." (shown
  translated, and passed to the parent's next turn like any failure reason);
- the queue is restored paused, in its order, and waits for play; nothing is
  sent by itself;
- scheduled messages keep their time: when the project opens, a chat holding
  one is loaded in the background (`armScheduledChats`), which arms its
  schedule even if the chat is never opened, and its pane is not unloaded
  while a message waits;
- the draft, its attachments, knowledge-base links, provider, model, effort,
  permissions, tasks and subagents are restored as saved.

## Erasing an unsent draft

The first unsent content creates a draft-only chat. Clearing the last text,
quote, attachment or knowledge-base link removes that draft from history
silently. Whitespace alone counts as empty. The pane keeps its focus, model
selection and undo stack. Typing again or undoing the edit saves a fresh
draft in the same pane.

The composer waits for earlier saves before requesting removal. The engine
checks the saved chat under the transcript lock. It preserves sent messages,
pending or scheduled work, customized or filed chats and separate records
such as terminal history. The automatic cleanup removes only the draft
record and empty directories. It leaves attached files alone.

## A draft sent to several chats

In selection mode the draft is saved like any other (typed in a new chat, it
creates a draft-only chat), so a crash or a send never confirmed keeps it.
Sending leaves selection mode at once; the draft stays locked in its composer
until every selected chat has loaded and accepted it, so Enter cannot send it
twice. The draft is then cleared, and a draft-only chat that held nothing else
is deleted, its pane showing a new chat (`discardSentDraft` in
`chat-workspace.js`); one the person renamed, pinned, gave an avatar or put in
a folder stays. Chats that refuse the message are selected again, with the
draft, to send it to them once more.

## Opening a project

The history is loaded as soon as the project page opens, not only when the
Chat section is shown (`refreshHistory()` at the end of `chat-workspace.js`),
and the most recent chats are warmed for their first opening as before.

`chat:list` (`main.js`) reads every chat concurrently: up to 16 files are in
flight (`mapConcurrent` in `chat-storage.js`, which keeps the order and stops at
the first real filesystem error). The same bounded scan checks the chat
identifiers before listing. Both scans are read-only and run on up to four
extra worker threads (`chat-storage-worker.js`, one fewer than the available
cores), while writes, loads and prefetches keep the primary storage thread. A
file always goes to the same scan thread, whose per-version description serves
both scans of one file version with a single parse; a changed file (a new
`dev:ino:size:mtime:ctime` identity) is described again. The main process also
keeps each history row by file version, so an unchanged chat is not read again.

## History indicators

Each history row shows, under the provider, model and effort, the work waiting
in the chat (`chat-history-state`):

- an unsent draft, with the number of its attachments;
- the queued messages, marked paused when they wait for play;
- the scheduled messages;
- the tasks, as completed / total, while some are still open;
- the subagents completed successfully out of all the chat's subagents, including archived ones.

The same labels are part of the row's accessible name and tooltip. A chat open
in the window reports its live state (`stateSummary` of its pane); any other
chat reports the counts listed with the history, where nothing can be running:
its running subagents are shown as interrupted and its queue as paused
(`settled` in `src/shared/chat-state-summary.js`). Only counts leave the chat
file: the history never carries draft, queue, task or subagent text.

## Tests

`tests/chat-state-summary.test.js` covers the counts, their sanitizing and the
settled state; `tests/chat-storage-scan.test.js` the bounded concurrent scan
and identifier allocation over many chats; `tests/chat-storage-cache.test.js`
the versioned reads; `tests/chat-storage-worker.test.js` the history metadata of
the scan threads; `tests/chat-composer-bootstrap.test.js` the real main/preload
`chat:list` over forty chats. `tests/chat-state-crash.electron.cjs` runs two
real YAAM instances on one isolated HOME and project: the first builds every
kind of state through the UI and is killed with `SIGKILL` while two responses
are running; the second must list the history before Chat is opened, load the
chat with a scheduled message in the background, restore each chat, continue
the queue in order and keep the user's file-access decisions.
`tests/chat-history-actions.electron.cjs` covers a draft sent to several chats:
selection mode ends while a chat still loads, the draft is sent once, a draft
chat leaves the history after a send or schedule that every chat accepts, and
stays after a refusal, a crash, or when the person pinned it.
