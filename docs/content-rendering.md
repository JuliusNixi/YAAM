# Shared content rendering

`engine.rendering` owns content parsing and HTML generation for Electron Chat,
workflow output, Markdown previews and the Python `print` window. The browser
receives rendered HTML and handles DOM insertion, clicks, scrolling and interactive
HTML frames. It does not carry a second Markdown or transcript parser.

The existing Markdown grammar, KaTeX and syntax highlighter run inside a private
QuickJS context hosted by Python. They are preserved in `engine/rendering` rather
than reimplemented in a different language. QuickJS has no browser, filesystem,
network or subprocess access. Transcript boundaries are parsed by
`engine.transcript`; SVG validation uses Python's XML parser. The QuickJS runtime
is declared in `engine/requirements.txt`.

`engine.rendering.artifacts.preview_file(root, source, options)` validates the
source, recognizes its format and returns an inline preview. Explicit file
citations and local Markdown file links use this path, including saved historical
messages. There is no automatic directory scan or publication of incidental paths
in tool output. Files mentioned inside reasoning and tool logs remain inert.

PDF pages are rasterized by the same MuPDF binding used by the Python study
window. If neither `pymupdf` nor its legacy `fitz` import is available in the
application's Python environment, the byte-only codec adapter uses the bundled
PDF.js and `@napi-rs/canvas` instead. The canvas package is a direct application
dependency, not just PDF.js's optional dependency. Both paths render only the
requested page, keep the 1600-pixel bound and reject invalid or password-protected
PDFs; no interpreter changes, downloads or user file conversions are needed.
The existing iframe and pagination protocol are unchanged. Markdown uses the common
renderer, CSV/TSV become tables, images remain images (including GIF/WebP
animation), and audio/video use players. HTML retains the existing isolated
frame and bundled D3; references to the public Mermaid library (jsDelivr, unpkg,
cdnjs, esm.sh script tags, ES module imports and import maps) are rewritten to
the bundled `mermaid.min.js`, which the frame receives inline, so generated
diagram pages render without network access. Mermaid sources (`.mmd`,
`.mermaid`) render through the same figure as fenced ```mermaid blocks, with the
copyable source below the diagram; files above the text chunk size page as
text. Office formats reuse the existing bounded codecs, moved to
`engine/rendering/document-content.cjs` and called through Python's byte-only
codec adapter. This preserves legacy DOC/XLS support without duplicating or
rewriting their parsers. PPTX uses the already bundled `python-pptx` for a content
preview; it does not promise PowerPoint's exact layout.

Unknown formats receive the file-card fallback. Invalid, missing or forbidden
paths produce an explicit preview error and are not silently read elsewhere.
Every file preview keeps a visible, selectable source-path footer during loading,
after rendering, and on errors or fallback. Ordinary inline images use that same
footer: generated images show their recorded file provenance and remote images
show their source URL. Embedded image bytes without provenance have no file path
to display. This formatting belongs to the shared Python-owned grammar.
Project boundaries, real paths, regular-file checks, file-change checks and size
limits are enforced before delivering bytes. Office conversion retains archive,
memory and time limits. Preview frames have no app API, local-file or network
access. Opening and saving remain explicit user actions.

Electron uses the bounded Python JSON-lines service in
`src/main/content-renderer.js`. Render requests share a process; file conversions
are isolated and limited to two simultaneous requests. The Print GUI imports the
same Python functions, receives the workflow's project root and includes the
same preview interaction code. Presentation CSS is reused as well.

The service also exposes `normalize_subagents` for saved chat records. It calls
the same Python naming rules as the Codex, Claude and Grok stream adapters: an
explicit task name takes precedence over a concise task prompt, then a provider
nickname. Generic titles can be recovered from saved task input without reading
other conversations. Electron only displays the normalized name and maintains
the controls' state; completed subagents can be hidden with the adjacent ×.
That dismissal is saved per chat and does not delete the transcript.

Regression checks:

- `engine/.venv/bin/python -m unittest discover -s tests -p 'test_content_rendering.py'`
- `node --test tests/renderer-output.test.js tests/output-preview.test.js tests/document-content.test.js tests/document-worker.test.js`
- `electron tests/inline-artifacts.electron.cjs` (isolated synthetic fixtures;
  nested macOS sandboxes may require `--no-sandbox` for this test process).
- `node --test tests/pdf-preview.test.js` (PDF codec, bounds, malformed input
  and JSON-only subprocess output).
- `electron tests/pdf-preview-fallback.electron.cjs` (real Python service and
  renderer with both MuPDF imports blocked, pagination and chat remount).
- `electron tests/output-previews.electron.cjs` (real Python service: `.mmd`
  file previews and CDN-referenced Mermaid pages drawn offline).
- `electron tests/mermaid-publication.electron.cjs` (real `publish_file` /
  `publish_html` results through the Claude, Codex and Grok stream adapters,
  then the real preload, renderer and preview frames).

This change includes Electron main-process IPC. An already running YAAM instance
must be restarted after active work finishes to load the complete integration;
reloading only the renderer window is insufficient.
