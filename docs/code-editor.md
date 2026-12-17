# Code

**Code** (**Codice** in Italian) is the project section under **Knowledge Base**. The main panel is a code editor; a sidebar on the right, built like the chat history, is a file explorer for the project's `codebase` folder. Nothing outside that folder is ever listed, read or changed.

## Explorer

The explorer reads one folder level at a time, so large codebases open instantly: a folder expands vertically on click and collapses on the next click. Folders come first, names sort naturally (`file2` before `file10`), and `.git`, `.svn`, `.hg`, `CVS`, `.DS_Store` and `Thumbs.db` stay hidden as in common IDEs. A folder with more than 5000 entries shows the first 5000 and a note with the number of omitted ones. Every file has an icon for its type (C, C++, C#, JavaScript, TypeScript, Python, HTML, CSS, JSON, XML, Rust, Go, Lua, YAML and other configuration files, SQL, text, Markdown, images, archives and more); open and closed folders have their own icons. All icons are Icons8 iOS glyphs drawn in the text colour, so they follow the light and dark themes.

Actions are available from the toolbar (**New file**, **New folder**, **Refresh**, **Collapse all folders**), from the context menu of a row or of the empty area, by drag and drop, and from the keyboard:

| Action | How |
| --- | --- |
| Open / Open to the side | click, `Enter`, double click (focuses the editor), menu |
| New file / New folder | toolbar, menu; `src/lib/util.js` also creates the missing folders |
| Rename | menu, `F2` |
| Cut, Copy, Paste | menu, `Ctrl/Cmd+X`, `C`, `V`; a copy pasted beside its original becomes `name copy.ext` |
| Move | drag a row onto a folder, or cut and paste |
| Delete | menu, `Delete`, `Ctrl/Cmd+Backspace`; asks first and moves the entry to the system trash. Without a trash it asks again before deleting permanently |
| Copy path / Copy relative path | menu; the relative form starts at the project root (`codebase/src/main.c`) |
| Show in file manager | menu |
| Import | drag files or folders from the operating system onto a folder: they are copied, never moved |
| Navigate | arrow keys, `Home`, `End`; `→`/`←` open and close folders |

Names must be valid on Windows, macOS and Linux alike, so projects stay portable. Moving or copying never overwrites: an existing name is reported, and a folder cannot be moved or copied into itself. Symbolic links that point outside `codebase` are not shown and are never followed.

## Editor

Jupyter `.ipynb` files open as editable notebooks with executable cells and local
kernels. See [Notebook nella sezione Code](code-notebooks.md) for controls,
dependencies, supported output formats and the isolated test command.

A click on a file opens it in the active panel. The header shows the file's icon, name and folder, a dot while it has unsaved changes, and the **X** that closes the panel. Files are edited with [Monaco](https://github.com/microsoft/monaco-editor), the editor of Visual Studio Code, restyled with YAAM's colours; its syntax colours are read from the chat's code blocks, so both always match.

- Syntax highlighting for C, C++, C#, JavaScript, TypeScript, Python, HTML, CSS, JSON, XML, Rust, Go, Lua, YAML, SQL, Markdown, plain text and about seventy more languages, chosen from the file name (or its first line).
- Numbered lines. The arrow that folds and unfolds a block (a function, a class, a loop, an `if`…) sits before the line number and is always visible; it is the Icons8 expand arrow drawn in the text colour. Regions come from the syntax and the indentation together (`code-folding.js`): every bracket pair that spans lines, found with Monaco's token-aware bracket matching so braces inside strings and comments do not count, plus the indentation regions (with the offside rule and the `#region` markers of the language, as Monaco defines them). A function with an empty body or a loop whose body is not indented folds too, and the closing bracket stays visible, as in Visual Studio Code.
- A minimap on the right renders the whole file; a click moves the view there. The mouse wheel scrolls.
- `Ctrl/Cmd+F` opens the find bar (match case, whole word, regular expression, previous/next, match count). The arrow on its left, or `Ctrl+H` (`Cmd+Alt+F` on macOS), adds the replace row: **Replace** changes the current match, **Replace all** every match in one undoable step. With regular expressions the replacement accepts `$1`, `$&`, `$$`, `\n` and `\t`. `F3`/`Shift+F3` move between matches, `Escape` closes the bar.
- `Ctrl/Cmd+click` adds a cursor; typing and deleting then happen at every cursor. A plain click returns to one cursor.
- `Ctrl/Cmd+S` writes the file to disk. Until then the header dot and the mark on the explorer row (and on its folders) show that it is modified. Undoing back to the saved text clears the mark.
- The context menu offers Cut, Copy, Paste, Select All, Find, Replace and Save.

Markdown files also have a **Show Markdown preview** button in the header.
It opens a live preview beside the source (below it in narrow panels), including
unsaved edits, tables, syntax-highlighted code, math and project-relative images.
Click it again to hide the preview. Typing, undo, replace and external file reloads
update it without saving or moving the editor's cursor. Rendering is asynchronous
and debounced; only the latest buffer is displayed. Files over 1,048,576 characters keep
the normal editor and show a size notice in place of the live preview.

Dragging a file from the explorer onto a panel previews where it will open (left, right, top or bottom) and splits the panel on drop, exactly like dragging chats from the history; both workspaces share `YAAMPaneLayout`. A file that is already open is shown instead of being opened twice, and each panel closes on its own. When another file takes the panel of a modified one, the modified file stays in memory, marked in the explorer, and reopens with its edits. Closing a modified file asks whether to **Save**, **Don't save** or **Cancel**; closing the project or quitting with unsaved code asks once for all files.

Files are read and written in their own encoding: UTF-8 with or without BOM, UTF-16 LE/BE, and legacy single-byte text (saved as UTF-8 only if a character no longer fits). Line endings and file permissions are preserved. Binary files and files larger than 50 MB are refused with a message instead of being opened. Very long files stay responsive because only the visible lines are rendered; above 20 MB or 300 000 lines Monaco also suspends highlighting and folding.

Agents often change the codebase while it is open. The explorer follows the disk, untouched open files reload in place (keeping cursor and scroll), and a file with unsaved edits is never replaced: saving it then asks before overwriting the newer version on disk. A file that is still being written is not reloaded until it is complete.

Monaco's language servers (diagnostics, hovers, IntelliSense) are deliberately off: they are heavy on huge files and English-only. Every visible string belongs to YAAM's translations; the few strings Monaco keeps for itself (such as fold tooltips) use its own translation of the app language when it has one.

## Terminals

The **New terminal** button of the **Files** toolbar (and the **+** of every terminal panel) lists the shells found on this computer: `zsh`, `bash`, `sh` and `fish` on macOS and Linux, `cmd`, PowerShell, PowerShell 7, Git Bash and WSL on Windows. The shell chosen last is marked **Default** and focused, so `Enter` reopens it. Every choice starts a new session: a real pseudo-terminal managed by the Python engine running the shell in the project's `codebase` folder, drawn by [xterm.js](https://xtermjs.org) in YAAM's colours. A login shell is used on macOS so the `PATH` matches the user's own terminal; `TERM` is `xterm-256color` and a UTF-8 locale is provided when the app has none.

- A terminal panel is a Code panel: it splits, moves and closes like an editor panel. The first terminal opens under the active panel; from then on new sessions join the terminal panel used last.
- Each session is a tab in the panel header (`bash`, `bash 2`, `sh`…). A click, `←`/`→` on the tab strip, or the arrow keys switch sessions in the same panel; each session keeps its own screen and scrollback (5000 lines). A tab's **×** ends its shell; `Delete` on the focused tab does the same.
- Dragging a tab moves the session: onto an edge of any panel it opens a new terminal panel there (*Open terminal here*); onto the middle of another terminal panel, or among its tabs, it joins that panel at the chosen position (*Move terminal here*). A panel left without sessions closes.
- When the shell exits, the tab is marked, the screen shows the exit code and the next key closes the session. Closing a panel with several running sessions asks first; closing the project or quitting ends every shell.
- `Ctrl/Cmd+S` in a terminal saves the file edited last instead of freezing the shell; `Ctrl+F` reaches the shell. On Windows and Linux `Ctrl+Shift+C` copies the selection and `Ctrl+Shift+V` pastes; on macOS `Cmd+C`/`Cmd+V` work as usual. The context menu offers Copy, Paste, Select All, Clear terminal and Close terminal. A flood of output pauses the shell until the screen has caught up, so the app never freezes.

## Git

Under the file explorer, the sidebar has a **Git** panel for the repository of the `codebase` folder, built like the Source Control view of VS Code. Every command is the `git` executable found on the computer (the `PATH`, then Homebrew, `/usr/local`, the Xcode command line tools, Git for Windows), run inside `codebase` and nowhere else: paths never leave that folder, nothing goes through a shell, and git never waits for a password (a failed credential or host key is reported instead). Without git the panel says so; without a repository it offers **Initialize repository**, which creates one in `codebase` with `main` as default branch.

- **Header**: the current branch (click it to switch or create a branch), how far it is ahead ↑ or behind ↓ of its upstream, **Refresh**, and **More actions**: Fetch, Pull, Push (a branch without upstream is published to `origin` or the only remote), Merge branch…, New branch…, Stash changes / Pop stash, Amend last commit, Abort merge.
- **Commit**: a message box (`Ctrl+Enter`, `⌘↩` on macOS) and the **Commit** button. With nothing staged the panel offers to stage everything first; an empty message is refused.
- **Merge conflicts**, **Staged changes** and **Changes**: one row per file with its type icon, folder and status letter (M modified, A added, D deleted, R renamed, U untracked, ! conflict). A click compares the file in a read-only side-by-side panel (Monaco's diff editor): the staging area against the working tree, HEAD against the staging area, or a commit against its parent. Hovering a row shows **Open file**, **Stage** / **Unstage** and **Discard changes** (asked first; untracked files are deleted); the section headers stage, unstage or discard everything. The context menu offers the same.
- **Branches**: local branches by name, the current one marked, with upstream and ↑/↓ counts, then the remote branches. A click checks the branch out (a remote branch becomes a tracking local branch); hovering shows **Merge into current branch** and **Delete branch** (a branch not fully merged asks again). While a merge has conflicts, a banner explains what to do and offers **Abort merge**.
- **Commits**: the history of the current branch, newest first, fifty at a time with **Load more**: short hash, subject, author, relative date and the refs pointing at the commit (branches, remote branches, tags, HEAD). A click expands the files it changed; a file opens its comparison. The context menu copies the hash or the message.

The panel refreshes after every action, when files change (the codebase watcher) and when the repository changes from outside (a watcher on `.git`, so commits made by an agent or from a terminal appear on their own). Errors show inline with git's own message. The panel folds with the arrow before its title, its height follows the divider above it, and each section folds on its own; all of this is remembered in `YAAM-data/editor/code-editor.json` under `git`.

## Run Python files

The header of each `.py` file has **Run Python file** and **Python interpreter
settings** buttons, using the bundled Icons8 play and settings icons. Settings
accept an absolute executable path or a file picked with **Browse…**, including
Python from a virtual environment. The selection is saved for this project in
`YAAM-data/editor/python-settings.json`; opening a project never runs a script.

Run first saves the file, respecting the existing conflict prompt. If no
interpreter is configured, it opens settings before proceeding. Python starts
directly, with separate arguments and no shell command, in the script's folder.
Its terminal supports standard output, errors, `input()` and Ctrl+C. Each run
gets its own terminal tab; completed output remains visible. Python runs are
not restored or executed again when the project reopens.

## Run JavaScript files

Open a `.js`, `.mjs` or `.cjs` file and click **Run JavaScript file**.
On the first run, enter the absolute path to the Node.js executable or select
it with **Browse…**. Use the gear beside Play to change it later. YAAM saves
the choice for this project in `YAAM-data/editor/node-settings.json`.
Play saves the current edits and starts Node.js in the file’s folder.
The interactive terminal shows output, errors and the exit status.

## Compile and run C files

The header of each `.c` file has **Compile and run C file** and **C compiler
settings**, with the same Icons8 buttons as Python. Select the absolute path of
GCC or Clang (for example `/usr/bin/clang` on macOS), or use **Browse…**. The
selection is stored per project in `YAAM-data/editor/c-settings.json`.

Run saves the current file and compiles it as C, then starts the program only
if compilation succeeds. Compiler diagnostics and program output share an
interactive terminal with standard input and Ctrl+C, using the source file's
folder as the working directory. Each run builds in a fresh temporary folder;
the executable is removed when the run ends. No source-folder binaries are
overwritten. This compiles the current single source file; project builds with
multiple source files can still use the terminal and their build system.
Reopening the project restores the compiler selection without rerunning code.

## Storage

Expanded folders, the panel layout (files and terminal panels with their session ids), the active file or terminal, the preferred shell and each file's cursor, scroll position and folded blocks are remembered in `YAAM-data/editor/code-editor.json`, written atomically. Terminal sessions are described in `YAAM-data/editor/terminal-sessions.json`: for each session its shell, name, size, the folder the shell is working in (asked from the system on macOS and Linux, relative to the project when inside it) and its last 1000 lines of output. The description is saved when sessions change, every 15 seconds while output arrives, when the section is left and before the project closes. When the Code section is shown again after a restart, the panels come back and each shell is started anew in its remembered folder, below its previous screens and a *Session restored* mark. The Python project validation accepts both editor files; a damaged or hostile file is reduced to safe values and never blocks a project or the editor. Files and sessions that can no longer be opened are skipped when the layout is restored.

## Implementation

| Part | File |
| --- | --- |
| File operations confined to `codebase` | `src/main/codebase.js` |
| IPC, trusted-page check, disk watcher | `src/main/codebase-ipc.js` |
| Workspace memory | `src/main/code-editor-state.js` |
| File type → icon and language gaps | `src/shared/code-file-types.js` |
| Monaco loading, theme, documents, find/replace | `src/renderer/js/code-editor.js` |
| Explorer (reuses the knowledge-base tree) | `src/renderer/js/code-explorer.js` |
| Panels, commands, dialogs, disk sync, terminal tabs and moves | `src/renderer/js/code-workspace.js` |
| Split layout shared with the chat workspace | `src/renderer/js/pane-layout.js` |
| Shell sessions, flow control and working folders | `engine/pty_service.py`, `src/main/pty-client.js`, `src/main/terminals.js` |
| Terminal IPC, trusted-page check, session memory with folders | `src/main/terminal-ipc.js`, `src/main/terminal-state.js` |
| xterm.js loading, theme, sessions, keyboard conventions | `src/renderer/js/code-terminal.js` |
| Git commands confined to `codebase`, porcelain parsing | `src/main/git.js` |
| Git IPC, trusted-page check, `.git` watcher | `src/main/git-ipc.js` |
| Git panel: lists, actions, menus, dialogs | `src/renderer/js/code-git.js` |
| Read-only comparison panel (Monaco diff editor) | `src/renderer/js/code-editor.js` (`createDiffEditor`), `code-workspace.js` |

The codebase and terminal channels answer only to the app's project page, as the other file-changing channels do; a session belongs to the page that started it and ends when that page goes away. Monaco is loaded from `node_modules/monaco-editor/min` the first time the section is shown, and xterm.js from `node_modules/@xterm` the first time a terminal opens, never at startup. `node-pty` is an optional dependency: where its prebuilt binary cannot be installed the rest of the app works and terminals report that they are unavailable.

## Offline verification

```sh
node --test tests/codebase.test.js tests/codebase-ipc.test.js tests/code-editor-state.test.js tests/code-file-types.test.js
node --test tests/terminals.test.js tests/terminal-ipc.test.js tests/terminal-state.test.js
node --test tests/git.test.js tests/git-ipc.test.js
engine/.venv/bin/python -m unittest tests.test_code_editor_state -v
npm run test:code
```

`npm run test:code` starts the real application (main process, preload, IPC, file system, Monaco, node-pty and xterm.js) with a hidden window, a scratch `HOME` and a scratch project; message boxes, the trash, the file manager and the clipboard are recorded instead of used, so no user file, setting or clipboard content is touched. The terminal suite starts real shells and ends every one of them. The Git suite creates a repository, a bare remote and a clone inside the scratch folder and exercises staging, commits, comparisons, branches, merges with conflicts, push, fetch and pull against them.
