# HTML file previews

Saved `.html`/`.htm` files use Chromium documents at `yaam-preview://<ticket>/...`,
both inline and in the document dialog. The protocol is registered before Electron
is ready (`standard`, `secure`, `supportFetchAPI`, `corsEnabled`, `stream`), as
described in the [Electron protocol API](https://www.electronjs.org/docs/latest/api/protocol).
No local HTTP server or extra browser window is required for each preview.

The renderer preserves the page's head/body, styles and attributes rather than
wrapping a complete document inside a themed body. Relative stylesheets, CSS
imports/images/fonts, classic scripts, module graphs/import maps, workers, fetch
and streamed media are resolved by Chromium. HTTP(S) resources can load under
the browser's normal CSP/CORS rules; remote assets still require connectivity.

Each mount owns an unpredictable origin. The page has no app preload, Node.js or
parent DOM access. Every local request passes through the existing conversation
authorization, checks real paths and opens a regular file without following a
final symlink. The root is the chat output directory, the project for workflow
files, or the HTML directory for an external attachment. Files outside that root
or outside the chat's grants are unavailable. Tickets and their browser storage
are released when the preview closes; preview storage is not a durable database.
Missing assets produce a notice while leaving the page usable.

`show_html` publications in `YAAM-previews/preview-*.html` keep the existing opaque,
offline frame and bundled visualization libraries. Saved file previews do not
inherit YAAM's theme, padding, fonts, table rules or button styles.

## Validation

Run `npm run test:html-previews` in an isolated source checkout. Each Electron
harness creates its own project, profile and session directories. The tests cover
the native protocol, resource loading, interaction, isolation, lifecycle and the
actual main/preload/renderer wiring. The optional `YAAM_TEST_SITE` environment
variable for `html-site-preview.electron.cjs` points to the Fideuram example's
directory: it copies `index.html`, `style.css` and `app.js` into its scratch project,
compares layout and the 432 rows against a standalone Chromium window, and tests
the search filter. Private data is never committed as a fixture.

Existing preview, lifecycle, sizing, document, replacement and deletion harnesses
continue to cover the offline and non-HTML paths. Restart YAAM after updating the
main process/preload; reloading a chat alone does not register a new protocol.
