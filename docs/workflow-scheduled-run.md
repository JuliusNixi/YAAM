# Scheduled workflow runs

The **Run workflow** dialog (play icon on the workflow canvas) has a third field after **Execution ID** and **Label color**: **Start time** (**Ora di avvio** in Italian). It is a native date-and-time picker with seconds (`<input type="datetime-local" step="1">`, the same calendar control the Chat uses for scheduled messages). **Clear** (**Azzera**) empties the field.

An empty field keeps the existing behaviour: the workflow starts immediately. A filled field defers the start to that moment of the system clock.

## Validation

The designer refuses a start time that is not later than the current second and shows **The start time must be in the future.** under the field; nothing is spawned. The native picker also gets a `min` equal to the moment the dialog was opened. An unparsable value shows **Choose a valid start time.** These checks use the local system clock of the machine running YAAM.

The Python engine is the authority. `python -m engine run --project DIR --run-id ID [--color HEX] --start-at ISO` accepts ISO 8601 text (`2026-09-22T15:00:00Z`, explicit offsets, optional fractional seconds; a naive value is read as local time). The engine rejects a start time older than the spawn grace of `START_AT_GRACE_SECONDS` (5 s, in `engine/schedule.py`) with **The start time is in the past.** and an invalid value with **Choose a valid start time.**; both leave an `error` record, which the Executions dialog shows as a failure with those details. A time inside the grace window starts at once. `--start-at` is only accepted together with `--run-id`.

## How the engine waits

The desktop calls `runs.start`, which launches a detached CLI worker with the saved project root and `--start-at`. The worker reads `YAAM-data/workflow/workflow.json`. It stores the execution record at `YAAM-data/workflow/runs/<id>.json` and node outputs under `YAAM-data/workflow/runs/<id>/`. The engine validates the saved workflow immediately, writes the run record with `status: "scheduled"` and `start_at` (canonical UTC, second precision), then sleeps on `time.time()` in one-second steps until the moment arrives. The wall clock is re-read on every step, so a suspended machine or a clock adjustment is honoured. Only then does the ordinary execution begin (`status: "running"`, node lights, outputs, `ok` / `error` / `stopped`). No timer lives in Electron.

The workflow that runs is the one saved when the run was scheduled: the project is saved by the dialog before the engine starts and later edits do not affect a pending run.

While waiting the run is listed in **Executions** as **Scheduled for <local date and time>** (**Programmata per …**) with the usual Stop button, and its colored light sits on the **Start** node (tooltip: id and start time). Stop rewrites the record as `stopped` and terminates the process tree; a waiting engine that sees its record turn `stopped`, or disappear, also ends on its own within a second. **Clean** keeps scheduled runs like running ones. If the engine process dies while waiting (machine reboot, kill), the next listing marks the record `error` with **Process ended unexpectedly.**, exactly as for a running workflow.

## Files

- `engine/schedule.py`: parsing, canonical formatting, past check with grace, clock wait.
- `engine/interpreter.py` (`execute_workflow(project, run_id, color, start_at)`), `engine/cli.py` (`--start-at`), `engine/runs.py` and `engine/schema.py` (`scheduled` status, `start_at` field, dead-process reconciliation, project validation).
- `src/main/engine.js` (`spawnWorkflow`, `workflowRunArgs`, `normalizeStartAt`, run listing and Clean), `src/main/main.js`, `src/main/preload.js` (`runWorkflow(id, color, startAt)`).
- `src/renderer/project.html`, `src/renderer/js/workflow.js`, `src/renderer/app.css`; `src/renderer/js/chat-schedule.js` gained `toLocalValue(date, { seconds: true })`.
- Translations: `Start time`, `Clear`, `Leave empty to start immediately.`, `Choose a valid start time.`, `The start time must be in the future.`, `Scheduled for {time}` in `src/i18n` and `~/.YAAM/lang`.

## Offline validation

```sh
python3 -m unittest tests.test_scheduled_run
node --test tests/workflow-run-schedule.test.js tests/chat-schedule.test.js
npm run build:css && node_modules/.bin/electron tests/workflow-run-schedule.electron.cjs
```

The Electron test drives the real `project.html` and `workflow.js` with memory-only host APIs: empty field → immediate start, past and current-second values refused, future value sent as UTC ISO text with seconds, Clear, Enter, refreshed minimum, Executions list with the localized start time and Stop, Start-node light, language switch, dark/light layout including the visibility of the native calendar icon.
