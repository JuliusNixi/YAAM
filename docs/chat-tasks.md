# Chat tasks (`YAAM_task_chat_sys`)

Every chat has its own task list. It is a mandatory system MCP, implemented in
Python with the other engine MCPs (`engine/chat_task_mcp.py`), listed as a locked
"System MCP" in the knowledge base (its checkbox is selected and disabled: the
user cannot deselect it), and injected automatically into every chat turn on
every provider (OpenAI, Claude, Grok, Qwen, Antigravity) next to the isolation
and subagent-naming servers. It does not depend on the knowledge-base selection.
It is not injected into workflows, context compaction or typing hints, which
have no conversation of their own.

Antigravity's native terminal can show an input prompt before its MCP catalog
has loaded. Before sending each user turn, the TUI adapter waits for the exact
tool schemas of all injected system servers to appear in the native private
profile (`.gemini/antigravity-cli/mcp`). The injector supplies the expected
names from the same tool declarations used for permissions. Stale schemas
from an earlier process do not count. This observation does not run `/mcp`,
which reloads connections and can break a subsequent turn. A missing server causes
an explicit startup error after 30 seconds; the model is not started without
the mandatory tools. This is a readiness check, not a fixed startup sleep.
The first file-access hook also allows up to two seconds for the host to bind
the root identity from its native receipt; an unbound identity still fails
closed and is never inferred from the model's arguments.

## Tools

| Tool | Effect |
|---|---|
| `create_task(text, parent_id?)` | Adds a task; the engine assigns the `task-…` ID. With `parent_id` the task becomes a subtask of that group. An open task with the same text under the same group is refused as a duplicate. |
| `update_task(task_id, text?, parent_id?)` | Rewrites the text, moves the task into the group `parent_id`, or back to the top level with `parent_id: ""`; a task moves with its own subtasks. |
| `complete_task(task_id)` | Marks the task done (`done: true`, `completedAt`). Refused while one of its subtasks is open, and while an earlier task left open by a previous message is still open (FIFO, below). |
| `reopen_task(task_id)` | Marks a completed task not done again, and reopens the groups that contain it (`reopened` lists them). |
| `list_tasks()` | Returns the current list with exact IDs, in outline order. |
| `suspend_task(task_id)` / `resume_task(task_id)` | Sets an open task aside (`suspended: true`, `suspendedAt`) when the user explicitly says so, and brings it back. A suspended group sets its subtasks aside too. Completing a suspended task clears the suspension. |
| `assign_task(task_ids, agent_id)` | Links one or more tasks to a subagent the chat spawned (`agentId`, `agentTitle`, `assignedAt`). A task has at most one subagent: assigning it to another one moves it (`moved` lists the previous subagent). |
| `unassign_task(task_ids)` | Removes the subagent assignment (`unassigned` lists the tasks that had one). |
| `wait_for_user(reason)` | The model stops for the user: the current message may end with open tasks (principle 8). |

When the user asks only to edit/test the list, the requested list state is the
result. For example, creating five named tasks and a group and completing only
the third task must leave the other tasks and the group open. The model records
that it awaits further instructions with `wait_for_user`, without asking an
unnecessary question, adding wrapper tasks, or completing/suspending the open
entries. This wait resets at the next user message like any other wait.

Each change returns the affected task(s) and the complete updated list. Texts
are single lines of at most 500 characters; a chat holds at most 200 tasks.
Unknown IDs, empty texts and requests from another turn's session are
rejected, and a refused call changes nothing.

## Protocol imposed at every message

The provider instructions carry the `[YAAM chat tasks]` hint with the whole
protocol, and every prompt of a chat turn ends with a `[YAAM chat tasks]`
section holding the current list and the mandatory steps for that message:

1. At every new message, read the list first, then extract the tasks needed to
   reach the whole goal of the message. When the user lists the tasks
   explicitly (letters, numbers, bullets), take exactly those. A message that
   asks for no work (a question, an acknowledgement) creates none.
2. Register them with `create_task` before starting the work: one short
   imperative sentence per task, in the user's language.
   - 2bis. When the new message changes or extends tasks already in the list,
     rewrite them with `update_task` instead of creating new ones; YAAM refuses
     an open duplicate.
   - 2tris. While working, whenever a task turns out wrong, incomplete or
     missing, update or add tasks at once, without waiting for a new
     message.
3. Mark each task with `complete_task` as soon as its work is actually done and
   verified; `reopen_task` it if that turns out to be wrong.
4. At every new message, also re-check the tasks already present: complete
   those already done or made done by the message, update those it changes,
   suspend work it explicitly cancels and continue earlier open work.
5. Finish the open tasks left by earlier messages first, oldest first (FIFO, in
   list order), and only then start the new ones. Only an explicit instruction
   of the user changes this. Use `suspend_task` for work the user drops or sets aside.
6. Organize related tasks in groups whenever possible (below).
7. A group can be completed only after every one of its subtasks.
8. Do not end the work on a message while tasks are open. Only when the user's
   intervention or answer is needed, call `wait_for_user(reason)` and ask in
   the answer; otherwise YAAM makes the model continue automatically.
9. When useful, and only then, assign delegated tasks to a spawned subagent
   with `assign_task`; the parent still verifies and completes them.

The tools never need the user's permission (below). The `[YAAM chat tasks]`
section also states that the list is authoritative: a task missing from it was
deleted, or cleared by the user once completed, even if earlier messages of the
native session still mention it.

## What the engine enforces

The model follows the protocol; the engine enforces what it can observe:

- **Duplicates (2bis).** `create_task` refuses an open task whose text equals,
  ignoring case and spacing, an open task of the same group, and names the
  existing ID to update instead. The same check applies to renaming, moving
  and reopening a task, including groups that would reopen with it. A completed twin is history and is accepted.
- **Groups (7).** `complete_task` refuses a group with an open subtask; a new or
  reopened subtask reopens its groups. A saved file where a done group has an
  open subtask is read with the group reopened, identically in the engine
  (`normalize_tasks`) and in the host (`chat-tasks.js`).
- **FIFO (5).** When a user message arrives (the first turn of an engine, a live
  follow-up, an immediate steering message), every open task becomes "earlier
  work" (`TaskBridge.begin_message`). The open work of the list is its open
  leaves and its open groups whose subtasks are all done, excluding suspended
  tasks and the tasks inside a suspended group (`actionable_tasks`).
  The engine records their order at message start, with each group's steps
  ahead of the group. Moving a task preserves its priority. A new prerequisite
  inherits its earlier group's place. Independent new tasks follow the previous
  message's open work, including after regrouping. Suspending a task on the
  user's instruction releases its place.
- **Continuation (8).** At the end of each native turn of a live chat session
  (`engine.live_provider.next_idle`, shared by all five providers),
  `LiveChatSession.task_continuation` checks the list. While open work remains,
  the same user message continues in the same native session with an automatic
  host notice (`[YAAM open tasks]`) listing the open work oldest first. The turn
  is not completed for the host: the streamed answer continues in the same
  assistant message, and the final result joins the output of every part
  (`merge_turn_results`). There is no continuation when the model called
  `wait_for_user` during this message, the turn failed or was stopped, or a new
  user message is waiting. While native children or commands are running, an
  unfinished task list keeps the same request open for their notifications.
  Work that advances can span any number of continuations.
  Three consecutive retries returning the same output and the same open work
  surface a provider error and preserve the tasks for retry. A new user message
  resets the wait and the retry state.

## Groups

A group is an ordinary task that other tasks point to through `parentId`:

```
Fare la torta            (group, task-1)
  Cuocere le mele        (parentId: task-1)
  Preparare l'impasto    (parentId: task-1)
```

Groups nest at most three levels deep. The rules, enforced by the engine on
every operation: a group can be completed only after every one of its subtasks
is completed; reopening a subtask, or adding an open subtask to a completed
group, reopens the group and the groups above it. A task cannot be moved inside
itself or one of its subtasks. The list
is always kept in outline order, a group followed by its subtasks, both in the
saved file and in the prompt. Saved links that point to a missing task, close a
cycle or nest too deep are dropped when the list is read, and the task becomes
top-level, identically in the engine and in the host.

## Subagents

`assign_task(task_ids, agent_id)` accepts the exact ID of a subagent of this
chat as the subagent-naming bridge knows it (`engine.subagent_name_mcp`): a
native record or one of its aliases. A title reported before the native record
appears is retained for the matching spawn. Assignment becomes available when
the child appears in `list_subagents`. The canonical ID and
the subagent's title are stored on each task. Because a task stores a single
`agentId`, it can never belong to two subagents; assigning it again moves it.
Assigning a group does not assign its subtasks. A subagent cannot assign
tasks: its own task list refuses `assign_task`, and its `wait_for_user` only
reminds it to report what it needs in its final output.

The interface shows a robot (the Icons8 "bot" icon of the chat's subagents) on
every assigned task. Hovering or focusing the robot shows a tooltip with the
subagent's current title, which follows a later rename; when the chat no longer
lists the subagent, the saved `agentTitle` is shown. The tooltip is a single
fixed element on the page, so the scrolling task panel never clips it.

## Permissions

Keeping the list never waits for the user, in every permission mode:

- Claude and Qwen receive every tool of the server by name in their allow list
  (`--allowedTools`, `--allowed-tools`); Claude's permission callback also
  allows them if the CLI asks anyway.
- Codex approves the server's tools automatically
  (`default_tools_approval_mode="auto"`).
- Antigravity pre-authorizes every `*_sys` server.
- Grok's native permission request for a task tool, named `<server>__<tool>`
  directly or inside its `use_tool` envelope, is answered with its allow-once
  option without showing a card (`permission_clis._chat_task_tool`). Every other
  tool keeps the review of the selected mode.

## Data and context

Tasks are stored in the chat transcript, `chats/<chat-id>/<chat-id>.json`, as the
top-level `tasks` array:
`{id, text, done, parentId?, suspended?, agentId?, agentTitle?, createdAt, updatedAt, completedAt?, suspendedAt?, assignedAt?}`.
Only the host writes the file. During a turn the engine keeps the list in an
authenticated loopback bridge (like subagent naming); after every accepted
change it emits a `tasks` event with the full list, the main process forwards it
to the renderer, and the renderer updates the chat and saves it. The renderer
also sends its current list with every request, and the engine falls back to
the saved file when the request carries none. A subagent conversation keeps its
authoritative list in its own `native-tasks.json` (revisioned, written by the
engine under the chat lock).

Live follow-ups in the same native session receive the list from the running
bridge.

## Emptying completed tasks

The task panel has a trash button (the Icons8 trash icon used across YAAM),
enabled while some task is completed. This user action is the sole removal
operation. It empties only the completed tasks: a
completed task goes with its subtasks, which are then all completed; an open
group keeps its open subtasks and loses only its completed ones. The renderer
removes them from the chat and saves the chat file at once, so the next message
no longer carries them. When an engine is still running for that chat (an
active turn, or an idle live session), the main process writes a
`tasks_control` message on its stdin (`chat:clear-completed-tasks`); the engine
drops the same IDs from its own copy of the list before any later message on
that pipe, and a task reopened in the meantime stays. A follow-up receives the
updated task list from the live bridge. After idle expiry, YAAM rebuilds the
next prompt from the saved conversation and its current tasks.
For a subagent conversation the engine rewrites `native-tasks.json` and the
host synchronizes the transcript through its save queue. The panel applies the
returned task revision and preserves any newer event already displayed. An
archived subagent conversation shows no trash button.

## Interface

The list appears above the message box, before the attachment and quote strips,
in a bordered panel: the list scrolls in its own bounded area, and the trash
button stays beside it, in place while the list scrolls. Each row shows an
empty circle for an open task, a check inside the circle with strikethrough
text for a completed one, and a pause inside the circle with muted italic text
for a suspended one (a suspended group's subtasks included). A group is set in
a heavier weight and shows how many of its direct subtasks are done (`1/2`);
its subtasks follow it, indented one step per level with a thin guide line, and
the accessible label of a row carries the state, the group count and the
assigned subagent. The panel is hidden while broadcasting to several chats,
because the list belongs to one conversation.

## Tests

- `engine/.venv/bin/python -m unittest tests.test_antigravity_mcp_readiness`:
  delayed/missing MCP catalogs, no early input, repeated readiness checks,
  cancellation, and delayed root identity publication without relaxing access.
- `engine/.venv/bin/python scripts/probe_antigravity_tasks.py --output <new-directory> --startup-delay 2`:
  isolated installed Antigravity CLI, production engine and real MCP servers;
  a scripted loopback model replays the nuvola request and a follow-up. It checks
  actual native tool declarations, all six persisted entries, exact nesting,
  only the requested completion, no approvals, and no unwanted continuation.
  `--real --model gemini-3.8-flash-high --effort high` uses the logged-in provider
  instead of the scripted endpoint. It never changes an existing chat.

- `python3 -m unittest tests.test_chat_task_mcp`: bridge operations and limits,
  duplicates, FIFO, suspension, subagent assignment, waiting for the user,
  emptying completed tasks, normalization, token isolation between turns,
  provider injection (all five providers, only inside a chat turn), prompt
  section and hint, automatic continuation of a live session, the host pipe and
  the real MCP stdio protocol (run with `engine/.venv/bin/python`, which has
  the MCP client).
- `python3 -m unittest tests.test_native_mcp_routing tests.test_permission_clis`:
  a native child's own list with the new tools, refused assignment, the host's
  emptying entry point; task tools never waiting for the user with Grok and
  Claude while other tools still ask.
- `node --test tests/chat-tasks.test.js tests/kb-catalog.test.js`: shared record
  validation (checked against the engine's own normalizer), emptying, panel
  rendering with robot, tooltip, suspension and trash, chat-file persistence and
  the locked catalog entry.
- `electron tests/chat-tasks.electron.cjs`: the real chat pane in a hidden,
  isolated instance: rendering from a saved chat, live updates from a turn,
  robot tooltips (live title, rename, move), the trash (saved chat, next
  request, running turn, subagent conversation), suspended rows, scrolling
  with many tasks and a fixed trash button, coexistence with attachments and
  quotes, broadcast mode and chat switching. `electron
  tests/kb-system-picker.electron.cjs` covers the locked knowledge-base row.
