# Closing the project from the sidebar

The sidebar of the project page ends with **Close project**: the Icons8 iOS home glyph, drawn in the text colour like the section entries above it, with its label (hidden when the sidebar is collapsed, where the tooltip and accessible name remain). A click closes the open project and returns to the home page, exactly as **File › Close project** does:

1. If the workflow has unsaved changes, YAAM asks *The project has unsaved changes. Save before closing?* **Yes** saves the project first (a failed save keeps the project open); **No** closes without saving.
2. If code files edited in the Code section are unsaved, YAAM asks whether to save them; **Cancel** keeps the project open.
3. Pending chat state is flushed, running chats and their code executions are stopped, the terminals and previews are closed, and the home page with the recent projects is shown.

While a close is in progress, or while the application is quitting, further clicks do nothing.

## How it works

- `project.html` holds the entry (`#nav-close-project`) in a second menu list pushed to the bottom of the sidebar; `workflow.js` wires its click to `window.YAAM.closeProject()`.
- `preload.js` exposes `closeProject`, which invokes `project:close`. The handler in `main.js` accepts the call only from the main frame of the project page and only while a project is open, then runs the same `closeProject` routine as the menu, bound to the window that asked, and answers `{ ok, closed }`.
- The main process serializes project changes. It holds the project lock through the final saves and releases it after returning to the home page. Canceling keeps the lock. Other YAAM instances can open different projects throughout.

## Tests

`tests/close-project.electron.cjs` runs the real application in a hidden window: the entry's position, icon, label and accessible name; the unsaved-changes question with **Yes** (saved before leaving) and **No**; a clean project closing without a question; and the refusal from the home page. `tests/code-editor.electron.cjs` and `tests/code-terminal.electron.cjs` keep covering the menu path with unsaved code files and open terminals.
