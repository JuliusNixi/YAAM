"""Optional MCP: open a study window and read the document the human is viewing."""
from __future__ import annotations

import base64
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

from engine.study_docs import (
    MAX_READ_IMAGES,
    MAX_TEXT_CHARS,
    open_document,
    StudyDocsBusy,
    StudyDocsError,
    default_session_folder,
    ensure_page_image,
    page_payload,
    pid_alive,
    prepare_document,
    put_commands,
    read_pid,
    start_study_docs_process,
    stop_pid,
    window_alive,
    window_title,
    write_bridge,
)

READY_TIMEOUT = 25
COMMAND_TIMEOUT = 8


class StudyDocs:
    def __init__(self, folder=None):
        self.folder = Path(folder) if folder else None
        self.process = None
        self._id = 0

    def _session(self):
        if self.folder is None:
            self.folder = default_session_folder()
        self.folder.mkdir(parents=True, exist_ok=True)
        return self.folder

    def _alive(self):
        if self.process is not None:
            poll = getattr(self.process, "poll", None)
            if callable(poll):
                return poll() is None
        return window_alive(self.folder) if self.folder else False

    def close(self):
        process = self.process
        self.process = None
        folder = self.folder
        pid = read_pid(folder) if folder else None
        if process is not None:
            try:
                if process.poll() is None:
                    process.terminate()
                    try:
                        process.wait(timeout=1.5)
                    except Exception:
                        kill = getattr(process, "kill", None)
                        if callable(kill):
                            kill()
                            try:
                                process.wait(timeout=1)
                            except Exception:
                                pass
            except OSError:
                pass
        if pid and process is None:
            stop_pid(pid)
        if folder:
            shutil.rmtree(folder, ignore_errors=True)
        self.folder = None

    def _publish_bridge(self):
        """Hand the window this chat's host capability for trace explanations.

        The host issues one token per chat and per application session; the
        window keeps the latest so a trace drawn between turns, or after the
        application restarted, still reaches this conversation.
        """
        url = str(os.environ.get("YAAM_STUDY_DOCS_URL") or "").strip()
        token = str(os.environ.get("YAAM_STUDY_DOCS_TOKEN") or "").strip()
        if not url or not token or not self.folder:
            return
        try:
            write_bridge(self.folder, url, token, os.environ.get("YAAM_STUDY_DOCS_ID") or "")
        except OSError:
            pass

    def _reset_ready(self, folder):
        folder = Path(folder)
        for name in ("status.json", "ack.json"):
            try:
                (folder / name).unlink(missing_ok=True)
            except OSError:
                pass
        pid = read_pid(folder)
        if pid and not pid_alive(pid):
            try:
                (folder / "window.pid").unlink(missing_ok=True)
            except OSError:
                pass

    def _wait_ready(self, heading):
        folder = self._session()
        deadline = time.time() + READY_TIMEOUT
        while time.time() < deadline:
            if self.process is not None and self.process.poll() is not None and not window_alive(folder):
                self.close()
                raise StudyDocsError("The study window closed.")
            try:
                status = json.loads((folder / "status.json").read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                status = {}
            if isinstance(status, dict) and status.get("error"):
                detail = str(status.get("error"))
                self.close()
                raise StudyDocsError(detail)
            if isinstance(status, dict) and status.get("ok") is True and self._alive():
                return {"ok": True, "open": True, "title": heading}
            time.sleep(0.05)
        self.close()
        raise StudyDocsError("The study window did not become ready.")

    def open(self, path, title=None):
        heading = window_title(path, title)
        folder = self._session()
        self._publish_bridge()
        state = prepare_document(path, folder)
        launched = False
        if not self._alive():
            self._reset_ready(folder)
            try:
                handle = start_study_docs_process(folder, heading)
            except (OSError, subprocess.SubprocessError) as error:
                self.close()
                raise StudyDocsError(f"Could not open the study window: {error}") from error
            if handle is not None:
                self.process = handle
            self._wait_ready(heading)
            launched = True
        if not launched:
            try:
                self._command("title", title=heading)
            except StudyDocsError:
                pass
            self._command("show", page=int(state.get("current") or 1))
        return {
            "ok": True,
            "open": True,
            "path": state.get("path"),
            "name": state.get("name"),
            "pages": state.get("pages"),
            "current": state.get("current") or 1,
            "converted": bool(state.get("converted")),
            "title": heading,
        }

    def ensure_open(self, path=None, title=None):
        text = str(path or "").strip()
        if text:
            return self.open(text, title)
        if self.folder is None:
            candidate = default_session_folder()
            if window_alive(candidate) or (candidate / "state.json").is_file():
                self.folder = candidate
        if self._alive():
            self._publish_bridge()
            return None
        previous = ""
        if self.folder:
            try:
                previous = str(json.loads((self.folder / "state.json").read_text(encoding="utf-8")).get("path") or "").strip()
            except (OSError, json.JSONDecodeError, TypeError, AttributeError):
                previous = ""
        if previous:
            return self.open(previous, title)
        raise StudyDocsError("Open a document first with action=open and a file path.")

    def _command(self, op, **payload):
        if not self._alive() or not self.folder:
            raise StudyDocsError("Open a document first with action=open and a file path.")
        self._id += 1
        command = {"id": self._id, "op": op, **payload}
        ack = self.folder / "ack.json"
        try:
            ack.unlink(missing_ok=True)
        except OSError:
            pass
        try:
            put_commands(self.folder, [command])
        except StudyDocsBusy as error:
            raise StudyDocsError(str(error)) from error
        deadline = time.time() + COMMAND_TIMEOUT
        while time.time() < deadline:
            if not self._alive():
                raise StudyDocsError("The study window was closed.")
            try:
                data = json.loads(ack.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                data = None
            if isinstance(data, dict) and data.get("id") == self._id:
                return True
            time.sleep(0.04)
        raise StudyDocsError("The study window did not apply the command.")

    def goto(self, page):
        if not self.folder:
            raise StudyDocsError("Open a document first with action=open and a file path.")
        payload = page_payload(self.folder, page, persist=True, with_bytes=True)
        if self._alive():
            self._command("goto", page=payload["page"])
        return payload

    def current(self):
        if not self.folder:
            raise StudyDocsError("Open a document first with action=open and a file path.")
        state = {}
        try:
            state = json.loads((self.folder / "state.json").read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            state = {}
        return page_payload(self.folder, state.get("current") or 1, persist=False, with_bytes=True)

    def read_all(self, start=1):
        """Text of every page from *start* on, with pictures of the first ones.

        One answer carries at most MAX_TEXT_CHARS characters of text: a very
        long document comes in parts, and the answer says where the next part
        begins (nextPage). No page of the document is ever left out.
        """
        if not self.folder:
            raise StudyDocsError("Open a document first with action=open and a file path.")
        state = {}
        try:
            state = json.loads((self.folder / "state.json").read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            state = {}
        pages = int(state.get("pages") or 0)
        current = int(state.get("current") or 1)
        try:
            first = max(1, min(int(start or 1), pages or 1))
        except (TypeError, ValueError):
            first = 1
        items = []
        images = []
        remaining = MAX_TEXT_CHARS
        next_page = 0
        with open_document(self.folder) as pdf:
            for number in range(first, pages + 1):
                want_image = len(images) < MAX_READ_IMAGES
                page, image, text, _, _ = ensure_page_image(self.folder, number, want_image=want_image, pdf=pdf)
                if items and len(text) > remaining:
                    next_page = page
                    break
                remaining = max(0, remaining - len(text))
                items.append({"page": page, "text": text})
                if want_image:
                    images.append((page, image.read_bytes()))
        last = items[-1]["page"] if items else first
        result = {
            "ok": True,
            "open": self._alive(),
            "path": state.get("path"),
            "name": state.get("name"),
            "pages": pages,
            "current": current,
            "converted": bool(state.get("converted")),
            "firstPage": first,
            "lastPage": last,
            "content": items,
            "images": images,
            "imagesIncluded": len(images),
            "imagesOmitted": max(0, last - first + 1 - len(images)),
            "textTruncated": bool(next_page),
        }
        if next_page:
            result["nextPage"] = next_page
            result["note"] = (f"This part covers pages {first}-{last} of {pages}. "
                              f"Call action=read again with page={next_page} for the rest.")
        return result


INSTRUCTIONS = (
        "This tool opens a private Python pywebview study GUI for this chat only. "
        "Other chats have their own window. It is not show_file. "
        "Use it only when the human asks to open, read, or discuss a document in that "
        "window. Pass the original attachment path, including paths outside the "
        "project; do not make copies or text extracts to use this study tool. "
        "Do not extract text with other tools. action=open with the file path shows the "
        "GUI. action=read with path opens it if needed and ingests every page for you: "
        "text plus a raster of each page (charts, photos, slide layouts). Do not paste "
        "those pictures into the chat. The window shows every page of the document; a "
        "very long document comes in parts: when the answer has textTruncated true, "
        "call action=read again with page set to its nextPage until it is false. "
        "When the human asks about "
        "the page or slide they are looking at, call action=current — do not guess. "
        "action=goto jumps the shared window to a page number. action=close closes it. "
        "The window has a laser trace tool: when the human traces part of a page, "
        "this chat receives a message with a picture of that page and the red trace "
        "attached; explain what the trace marks, using action=current for the page "
        "text when useful. "
        "Do not claim the window is open unless this tool returned ok."
)


DOCS = StudyDocs()


def _requested_action(action):
    return str(action or "").strip().lower()


def perform(action, path=None, page=None, title=None, docs=None):
    host = DOCS if docs is None else docs
    op = _requested_action(action)
    if not op:
        raise StudyDocsError(
            "Use this tool only when the human asks to study a document. "
            "Pass action=open with path, or action=read, current, goto or close."
        )
    if op in ("open", "show"):
        if not str(path or "").strip():
            raise StudyDocsError("action=open requires path set to the document file.")
        return host.open(path, title)
    if op == "close":
        host.close()
        return {"ok": True, "open": False}
    if op in ("goto", "page"):
        host.ensure_open(path, title)
        return host.goto(page or 1)
    if op in ("current", "visible", "view"):
        host.ensure_open(path, title)
        return host.current()
    if op in ("read", "read_all", "all"):
        host.ensure_open(path, title)
        return host.read_all(page or 1)
    raise StudyDocsError("Unknown action. Use open, read, current, goto or close.")


def _result(payload, images=None, error=False):
    from mcp_types import CallToolResult, ImageContent, TextContent

    body = dict(payload)
    body.pop("jpeg", None)
    body.pop("image", None)
    body.pop("images", None)
    content = [TextContent(type="text", text=json.dumps(body, ensure_ascii=False))]
    blobs = images or []
    jpeg = payload.get("jpeg")
    if jpeg and not blobs:
        blobs = [(payload.get("page") or 1, jpeg)]
    for _page, data in blobs:
        if not data:
            continue
        content.append(ImageContent(
            type="image",
            data=base64.b64encode(data).decode("ascii"),
            mime_type="image/jpeg",
        ))
    return CallToolResult(content=content, is_error=error, structured_content=body)


def create_server():
    from mcp.server import MCPServer
    from mcp_types import ToolAnnotations

    server = MCPServer("YAAM_help_studying_docs", instructions=INSTRUCTIONS)

    @server.tool(annotations=ToolAnnotations(
        read_only_hint=False, destructive_hint=False, idempotent_hint=False, open_world_hint=False,
    ))
    def YAAM_help_studying_docs(
        action: str | None = None,
        path: str | None = None,
        page: int | None = None,
        title: str | None = None,
    ):
        """Open a Python study GUI and read the document, including images.

        Use only when the human asks to study a file with this tool. Do not use
        show_file and do not copy the file. Page pictures are for you and the
        study window — do not paste them into the chat. The human sees the same
        window and can change pages; action=current is the page they are looking at.
        A message carrying a picture of a page with a red laser trace comes from
        that window: explain the part the trace marks.

        Args:
            action: open, read, current, goto or close. Required. Never defaults to open.
            path: Local file to open (PDF, Word, PowerPoint, Excel, images, text, …).
                Required for action=open. Also opens the window for action=read.
                Relative paths are from the project folder. Use the attachment path.
            page: 1-based page number for action=goto, or the first page to read for
                action=read (a long document comes in parts: follow nextPage).
            title: Optional window title for action=open.
        """
        try:
            result = perform(action, path, page, title)
            return _result(result, images=result.get("images") if isinstance(result, dict) else None)
        except StudyDocsError as error:
            return _result({"ok": False, "error": str(error)}, error=True)


    return server


def main():
    try:
        server = create_server()
    except ImportError as error:
        sys.stderr.write(f"YAAM study docs server could not start: {error}\n")
        raise SystemExit(1) from error
    server.run()


if __name__ == "__main__":
    main()
