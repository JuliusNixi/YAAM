# Study window: trace and explain

The optional MCP `YAAM_help_studying_docs` opens a private pywebview window with the pages of a document (`engine/study_docs.py`, `engine/study_docs_mcp.py`). The window now has a **laser trace** tool (Icons8 *laser beam* glyph next to the page arrows).

## What the human sees

- Press the laser button (or press it again, or `Esc`, to leave the mode) and draw freehand on the page with the mouse, a pen or a finger. The stroke is a glowing red laser line on a transparent canvas laid over the page picture.
- The trace is never part of the document: nothing is written to the PDF, to the converted copy or to the session state. Strokes live only in the window's memory, one set per page.
- A trace stays visible for 60 seconds after it is finished, then fades out over 1.5 seconds and disappears (`TIMING` in the page script; tests shorten it through `window.__YAAMTraceTiming`).
- When drawing stops for 1.2 seconds the trace is finished: the window composes a JPEG of the page raster with the red strokes and asks the chat to explain it. The status text next to the tools reports *Asking the chat to explain the trace…*, then *The chat is explaining the traced part.* or the reason it could not (chat not connected, project window closed).

## How the request reaches the chat

1. The main process runs one **study bridge** per application (`src/main/study-docs-bridge.js`): a loopback HTTP endpoint, `POST /explain`, with a token per chat (HMAC of the chat id with a random secret). Every engine turn receives `YAAM_STUDY_DOCS_URL` and `YAAM_STUDY_DOCS_TOKEN` for its own chat (`chat-run.js`, `live-chat-runner.js` through `chat-run-ipc.js`), and `engine/paths.py` forwards them to the MCP server.
2. On `open` and whenever the window is reused, the MCP server records the capability in the session folder as `bridge.json` (mode 600). A later turn, or a restarted application, refreshes it, so a trace drawn between turns still reaches the right conversation.
3. The window's `pywebview` API `explain(page, jpegBase64, meta)` (`engine/study_docs.py`, `explain_trace`) validates the picture (JPEG or PNG, at most 12 MiB) and posts it with the page number, page count, document name and path. Only the host's loopback endpoint is trusted.
4. The main process checks the token for that chat, stores the picture through the pasted-image store as `YAAM-data/.attachments/<id>.png` (name `trace-page-N.png`), allows its preview and sends `study:explain` to the project page.
5. The renderer (`chat-workspace.js` → `chat.js` `acceptStudyExplain`) brings that chat up and sends a user message with the picture attached: *Explain the part of the document I traced in red on the attached picture (page N of M of “name”).* (Italian: *Spiegami la parte del documento che ho tracciato in rosso nell'immagine allegata…*). The chat's current knowledge-base selection is kept and the study MCP is added if missing, so the model can still call `action=current` for the page text. The message follows the ordinary queue rules: it starts at once when the chat is idle, waits behind a running response, and stays queued while the queue is paused.
6. The provider hint (`STUDY_DOCS_HINT`) and the MCP instructions tell the model that such a message comes from the study window and that the attached picture is the page with the trace to explain.

## Tests

- `tests/test_study_docs_trace.py`: bridge file round trip and permissions, the request against a fake loopback host (headers, body, unchanged session), invalid pictures, missing bridge, unreachable host, host refusals, the MCP publishing the capability on open and reuse, the page markup and the hints.
- `tests/study-docs-bridge.test.js`: the loopback endpoint: per-chat tokens, rejected cross-chat tokens, methods, paths, browser origins, invalid or oversized pictures, refusals and failures, closing.
- `tests/study-docs-trace.electron.cjs`: the real window page driven in a hidden Electron window with a fake `pywebview` API (drawing, composed picture, fade after the visible time, status texts, no document change) and the whole flow in the real application: a POST to the live bridge becomes a queued chat message with the attachment and the study MCP.
