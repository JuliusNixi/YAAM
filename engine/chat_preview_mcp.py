"""The two chat preview MCPs injected into every YAAM chat session.

YAAM_file_preview_chat_sys (show_file) shows an existing file inline.
YAAM_html_chat_render_sys (show_html) renders a new self-contained HTML page.
Both publish references only: YAAM's shared output parser turns the result
into the chat preview. They never evaluate HTML or read file contents into the
model's context.
"""

import html as html_module
import json
import os
import re
import stat
import sys
import tempfile
from pathlib import Path
from engine.chat_isolation import chat_isolation, current_scope, path_is_readable
from engine.chat_scope import attachment_path_is_authorized

PROJECT_ROOT_ENV = "YAAM_CHAT_PROJECT_ROOT"
MAX_HTML_BYTES = 2 * 1024 * 1024
FILE_PREVIEW_SERVER = "YAAM_file_preview_chat_sys"
HTML_RENDER_SERVER = "YAAM_html_chat_render_sys"

# Each hint is the complete rule set of its MCP, sent once in the prompt of
# every provider. Models otherwise rebuild documents as HTML or screenshots.
FILE_PREVIEW_HINT = (
    "[YAAM file preview] show_file(path) shows a file inline in this chat. Images, SVG, PDF, "
    "Word, Excel, CSV/TSV, PowerPoint, text and code, Markdown, LaTeX (.tex), Mermaid (.mmd), HTML, audio and "
    "video get their native preview; TTF and OTF show a type specimen. Other types get a file card with Open and Save. "
    "Show files you created or modified when the user asks. Also show images, documents, charts or "
    "media when seeing them helps. Show source code, data and configuration files on request. "
    "Pass the original path. Do not convert, re-render or screenshot a file to preview it, "
    "unless the user explicitly authorizes that conversion. Show each file once: the call "
    "itself displays it, so do not repeat it as a link or image. Reading or attaching a file "
    "is not a request to show it. A Mermaid diagram written as a fenced ```mermaid block in "
    "your answer is rendered directly."
)
HTML_RENDER_HINT = (
    "[YAAM HTML render] show_html(html, title) renders a self-contained HTML page in this chat, "
    "for a visualization, chart, animation or interactive page you were asked to create. "
    "Inline all CSS and JavaScript (at most 2 MiB). The page runs offline in an isolated frame: "
    "scripts, canvas, WebGL, workers, WebAssembly, forms and in-memory storage work; network "
    "requests, remote scripts, styles and fonts, local files, pop-ups and navigation do not. "
    "The d3 global is available, and Mermaid loaded from a CDN is provided offline. "
    "To show an existing file, use show_file instead. Show each page once, finished: check it "
    "before the call, since every call adds a page to the chat. To correct a page already shown "
    "in this answer, call show_html again with its exact title: the new version replaces it."
)
# A later show_html of the same answer with the same explicit title replaces
# the earlier page (engine.transcript hides it); untitled pages never do.
HTML_DEFAULT_TITLE = "HTML preview"
# The prompt carries both rule sets; each server also announces its own.
CHAT_PREVIEW_HINT = FILE_PREVIEW_HINT + "\n\n" + HTML_RENDER_HINT


class PreviewError(ValueError):
    """A preview cannot be published within this chat's authorization boundary."""


def project_root_from_env():
    """Capture the host-selected project once; tools cannot change its scope."""
    raw = os.environ.get(PROJECT_ROOT_ENV)
    if not raw or not raw.strip():
        raise PreviewError(f"{PROJECT_ROOT_ENV} must identify the current project.")
    root = Path(raw)
    if not root.is_absolute():
        raise PreviewError("The chat project root must be an absolute path.")
    try:
        root = root.resolve(strict=True)
    except (OSError, RuntimeError, ValueError) as error:
        raise PreviewError("The chat project root is unavailable.") from error
    if not root.is_dir():
        raise PreviewError("The chat project root must be a directory.")
    return root


def _within_project(root, path, *, strict=True):
    try:
        resolved = path.resolve(strict=strict)
    except (OSError, RuntimeError, ValueError) as error:
        raise PreviewError("The preview path is unavailable.") from error
    if not resolved.is_relative_to(root):
        raise PreviewError("Preview files must be inside the current project.")
    return resolved


def _title(value, fallback):
    if value is not None and not isinstance(value, str):
        raise PreviewError("The preview title must be text.")
    return " ".join((value or "").split())[:160] or fallback


def rendering_note(path, kind, replaceable=False):
    """Describe how YAAM will display a publication, so the model never guesses.

    The note sits beside the reserved metadata: the stream parser reads only
    the versioned "YAAM_chat_preview" block, while the model sees both.
    """
    if kind == "html":
        source = Path(str(path))
        if not (source.parent.name == "YAAM-previews" and source.name.startswith("preview-")):
            return ("Shown in the chat as an isolated Chromium page, preserving its HTML, CSS and JavaScript. "
                    "Authorized local dependencies and remote web resources can load; YAAM APIs and Node.js are not exposed.")
        return ("Shown in the chat as an interactive page in an isolated, offline frame "
                "(no network, remote scripts, styles or fonts)."
                + (" Calling show_html again with this title replaces this page instead of adding another."
                   if replaceable else ""))
    from engine.rendering.artifacts import MERMAID, SUPPORTED
    extension = Path(str(path)).suffix.lower()[1:]
    if extension in MERMAID:
        return "Shown in the chat as a rendered diagram above its copyable source."
    if extension in SUPPORTED:
        return f"Shown in the chat with the native .{extension} preview."
    return (f"Shown in the chat as a file card with Open and Save: there is no inline preview for "
            f".{extension or 'unknown'} files, so do not describe the content as displayed.")


def _metadata(path, kind, title, replaceable=False):
    return {"YAAM_chat_preview": {
        "version": 1,
        "path": str(path),
        "kind": kind,
        "title": title,
    }, "rendering": rendering_note(path, kind, replaceable)}


def publish_html(root, html, title=None):
    """Write a new bounded HTML document and return its explicit publication."""
    if not isinstance(html, str) or not html.strip():
        raise PreviewError("HTML must be non-empty text.")
    if "\0" in html:
        raise PreviewError("HTML cannot contain null characters.")
    label = _title(title, HTML_DEFAULT_TITLE)
    # Fragments get their own complete UTF-8 document; full documents are kept
    # intact so scripts, SVG, canvas and existing layout continue to work.
    if not re.search(r"<!doctype\s+html\b|<html\b", html, re.IGNORECASE):
        html = (
            '<!doctype html>\n<html><head><meta charset="utf-8">'
            '<meta name="viewport" content="width=device-width, initial-scale=1">'
            f"<title>{html_module.escape(label)}</title></head><body>"
            f"{html}</body></html>"
        )
    try:
        encoded = html.encode("utf-8")
    except UnicodeError as error:
        raise PreviewError("HTML must be valid UTF-8 text.") from error
    if len(encoded) > MAX_HTML_BYTES:
        raise PreviewError("HTML previews are limited to 2 MiB of UTF-8 content.")

    # Resolve each directory before creation, so an existing directory symlink
    # cannot redirect writes outside the project. Parents that already exist
    # are not rewritten: the provider sandbox may forbid writes above the
    # chat output directory. mkstemp prevents overwrites.
    from engine.project_layout import CHAT_ID
    directory = root
    scope = current_scope()
    chat_id = str(scope.get("chat_id") or "") if scope else ""
    if scope and not CHAT_ID.fullmatch(chat_id):
        raise PreviewError("The chat preview directory is outside its authorized context.")
    components = (("YAAM-data", "chats", chat_id, "output", "YAAM-previews")
                  if chat_id else ("YAAM-data", "media", "YAAM-previews"))
    for component in components:
        candidate = directory / component
        directory = _within_project(root, candidate, strict=False)
        if not directory.exists():
            try:
                directory.mkdir()
            except FileExistsError:
                pass
        directory = _within_project(root, directory)
        if not directory.is_dir():
            raise PreviewError("The preview output directory is unavailable.")
    descriptor, name = tempfile.mkstemp(prefix="preview-", suffix=".html", dir=directory)
    destination = Path(name)
    try:
        with os.fdopen(descriptor, "wb") as output:
            output.write(encoded)
    except BaseException:
        destination.unlink(missing_ok=True)
        raise
    return _metadata(destination, "html", label, replaceable=label != HTML_DEFAULT_TITLE)


def publish_file(root, path, title=None):
    """Publish a readable file of this chat without reading its bytes."""
    if (not isinstance(path, str) or not path.strip() or len(path) > 32768
            or re.search(r"[\x00-\x1f\x7f-\x9f]", path)):
        raise PreviewError("Pass a valid local file path.")
    if path.startswith(("//", "\\\\")) or os.name == "nt" and ":" in os.path.splitdrive(path)[1]:
        raise PreviewError("Network paths and alternate file streams cannot be previewed.")
    candidate = Path(path)
    if not candidate.is_absolute():
        candidate = root / candidate
    try:
        resolved = candidate.resolve(strict=True)
    except (OSError, RuntimeError, ValueError) as error:
        raise PreviewError("The preview path is unavailable; the file may have been deleted, renamed or moved.") from error
    scope = current_scope()
    if scope is None and not resolved.is_relative_to(root):
        raise PreviewError("Preview files must be inside the current project.")
    if scope is not None and not path_is_readable(resolved, scope):
        raise PreviewError("This file is outside the chat's authorized context: the user must attach it, "
                           "type its path, add it with + (knowledge base) or tag its chat with @.")
    attachment = scope is not None and attachment_path_is_authorized(candidate, scope, resolved_path=resolved)
    info = resolved.stat()
    if not stat.S_ISREG(info.st_mode):
        raise PreviewError("Only regular files can be published as previews.")
    kind = "html" if resolved.suffix.lower() in (".html", ".htm") else "file"
    if kind == "html" and not 0 < info.st_size <= MAX_HTML_BYTES:
        raise PreviewError("HTML previews must be non-empty and at most 2 MiB.")
    # Keep the path selected by the user (including an authorized alias).
    # The resolved target is used only for validation, never copied/imported.
    published = candidate.absolute() if attachment else resolved
    return _metadata(published, kind, _title(title, published.name))


def create_server(kind="file"):
    """The file preview server (show_file) or the HTML render server (show_html)."""
    if kind not in ("file", "html"):
        raise PreviewError("Choose the file or html preview server.")
    # Keep SDK imports out of the pure publication helpers and bind project
    # scope at startup, never from model-controlled tool arguments or cwd.
    root = project_root_from_env()
    from mcp.server import MCPServer
    from mcp_types import CallToolResult, TextContent, ToolAnnotations

    # The rules are in every prompt; the servers only state their purpose.
    server = (MCPServer(FILE_PREVIEW_SERVER, instructions=(
                  "Shows an existing file inline in this chat: see [YAAM file preview] in the prompt."))
              if kind == "file" else MCPServer(HTML_RENDER_SERVER, instructions=(
                  "Renders a self-contained HTML page in this chat: see [YAAM HTML render] in the prompt.")))

    def result(operation, *args):
        try:
            from engine.live_scope import URL_ENV, request_live_scope
            if os.environ.get(URL_ENV):
                kind = "html" if operation is publish_html else "file"
                payload = request_live_scope("/preview", {"operation": kind,
                    "html" if kind == "html" else "path": args[0],
                    "title": args[1] if len(args) > 1 else None})
            else:
                payload = operation(root, *args)
        except (PreviewError, OSError, RuntimeError, ValueError) as error:
            return CallToolResult(
                content=[TextContent(type="text", text=f"Could not publish the preview: {error}")],
                is_error=True,
            )
        # Claude CLI versions may preserve only the content blocks of MCP
        # results. The exact same JSON in both fields keeps publication reliable.
        return CallToolResult(
            content=[TextContent(type="text", text=json.dumps(payload, ensure_ascii=False))],
            structured_content=payload,
        )

    if kind == "html":
        @server.tool(annotations=ToolAnnotations(
            read_only_hint=False, destructive_hint=False, idempotent_hint=False, open_world_hint=False,
        ))
        def show_html(html: str, title: str | None = None) -> CallToolResult:
            """Render a self-contained HTML page (inline CSS and JavaScript) in this YAAM chat.

            Show each page once, finished. A later call with the same title
            replaces the page shown earlier in this answer.

            Args:
                html: Complete HTML document or fragment, at most 2 MiB of UTF-8.
                title: Short title; reuse it exactly to replace a page of this answer.
            """
            return result(publish_html, html, title)
    else:
        @server.tool(annotations=ToolAnnotations(
            read_only_hint=True, destructive_hint=False, idempotent_hint=True, open_world_hint=False,
        ))
        def show_file(path: str, title: str | None = None) -> CallToolResult:
            """Show a file inline in this YAAM chat, with its native preview or a file card.

            Args:
                path: Original path of a file this chat can read: its own files,
                    an attachment (or a file inside an attached folder) or a
                    typed path. Absolute, or relative to the project.
                title: Optional short title; defaults to the file name.
            """
            return result(publish_file, path, title)

    from engine.native_mcp_routing import guard_server
    return guard_server(server)


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    kind = argv[0] if argv else "file"
    try:
        from engine.scope_transport import load_scope_environment
        scope = load_scope_environment()
        with chat_isolation(scope):
            server = create_server(kind)
            server.run()
    except (PreviewError, ImportError, OSError, ValueError) as error:
        sys.stderr.write(f"YAAM chat preview server could not start: {error}\n")
        raise SystemExit(1) from error


if __name__ == "__main__":
    main()
