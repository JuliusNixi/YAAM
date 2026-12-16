import json
import os
import subprocess
import sys

from engine.kb import (
    ASK_TOOL,
    PRINT_TOOL,
    BROWSER_TOOL,
    KEYS_TOOL,
    MOUSE_TOOL,
    PDF_TOOL,
    AUDIO_TOOL,
    SPAWN_TOOL,
    SCREENSHOT_TOOL,
)
from engine.paths import ENGINE_ROOT, engine_python


def _label(value, fallback):
    text = str(value).strip() if isinstance(value, str) else ""
    text = " ".join(text.split())
    return text[:80] if text else fallback


def ask_user_dialog(
    question,
    options=None,
    free_reply_label=None,
    send_label=None,
):
    from engine.scope_transport import load_scope_environment
    from engine.child_permission_requests import deny_native_interaction
    denied = deny_native_interaction({"tool": "YAAM_ask_user", "detail": question}, scope=load_scope_environment())
    if denied:
        return denied["message"]
    python = engine_python()
    payload = json.dumps(
        {
            "question": question if isinstance(question, str) else str(question or ""),
            "options": options if isinstance(options, list) else [],
            "free_reply_label": _label(free_reply_label, "Free reply"),
            "send_label": _label(send_label, "Send"),
        }
    )
    try:
        result = subprocess.run(
            [python, "-m", "engine.ask_dialog"],
            input=payload,
            capture_output=True,
            text=True,
            cwd=str(ENGINE_ROOT),
            timeout=None,
        )
    except OSError as error:
        return f"Could not open the question window: {error}"
    text = (result.stdout or "").strip()
    if not text:
        err = (result.stderr or "").strip()
        return err or "The human closed the question window without answering."
    try:
        data = json.loads(text.splitlines()[-1])
    except json.JSONDecodeError:
        return "The question window returned invalid data."
    answer = data.get("answer") if isinstance(data, dict) else None
    if not isinstance(answer, str) or not answer.strip():
        return "The human closed the question window without answering."
    return answer.strip()


def _enabled_tools():
    raw = os.environ.get("YAAM_MCP_TOOLS", "")
    names = {item.strip() for item in raw.split(",") if item.strip()}
    if not names:
        return {
            ASK_TOOL,
            PRINT_TOOL,
            SCREENSHOT_TOOL,
            KEYS_TOOL,
            MOUSE_TOOL,
            BROWSER_TOOL,
            PDF_TOOL,
            AUDIO_TOOL,
            SPAWN_TOOL,
        }
    aliases = set(names)
    if "ask_user" in aliases:
        aliases.add(ASK_TOOL)
    return aliases


def create_server(enabled=None):
    try:
        from mcp.server import MCPServer
        from mcp_types import CallToolResult, ImageContent, TextContent
    except ImportError as error:
        sys.stderr.write(
            "Python package mcp is required. Install with: pip install 'mcp>=2,<3'\n"
        )
        raise SystemExit(1) from error

    import base64

    from engine.screenshot import capture_displays, save_display_images

    enabled = _enabled_tools() if enabled is None else enabled
    instructions = []
    if ASK_TOOL in enabled:
        instructions.append(
            "You MUST call YAAM_ask_user whenever the task requires asking the human "
            "a question or offering a choice. Do not only print the question. "
            "Always pass free_reply_label and send_label translated into the "
            "same language as the question: they are the UI strings for "
            "'Free reply' (free-text field) and 'Send' (submit button)."
        )
    if PRINT_TOOL in enabled:
        instructions.append(
            "Call YAAM_print to show the human a plain-text message in a YAAM window "
            "with only an OK button. It waits for acknowledgment or dismissal. "
            "Use YAAM_ask_user instead when an answer or choice is needed."
        )
    if SCREENSHOT_TOOL in enabled:
        instructions.append(
            "You MUST call YAAM_screenshot whenever you need to see the user's "
            "screens. It captures every connected display and returns one image "
            "per display. Do not claim you cannot see the screen: call the tool. "
            "Pass path to also save the PNG(s) on disk."
        )
    if KEYS_TOOL in enabled:
        instructions.append(
            "You MUST call YAAM_send_keys to type or press keys. "
            "Use plain text for typing and {enter}, {tab}, {esc}, "
            "{cmd+s}, {ctrl+c} style tokens for special keys and chords. "
            "Pass quiet=true to type into a background window without stealing "
            "the user's keyboard (set pid, or click first with YAAM_mouse quiet=true)."
        )
    if MOUSE_TOOL in enabled:
        instructions.append(
            "You MUST call YAAM_mouse to move the cursor or click. "
            "Coordinates x,y are relative to the top-left of the chosen monitor "
            "(monitor 1 is the first display returned by YAAM_screenshot). "
            "Set click to left or right to click after moving. "
            "Pass quiet=true to click without moving the user's cursor."
        )
    if BROWSER_TOOL in enabled:
        instructions.append(
            "You MUST call YAAM_browser to control Chrome/Chromium via Selenium. "
            "Chrome for Testing is downloaded automatically if needed. "
            "Use action=open|goto|click|type|text|html|screenshot|script|wait|"
            "tabs|new_tab|switch_tab|close_tab|quit. "
            "Pass url, selector (css by default), and text as needed. "
            "To start without a window, call action=open with headless=true."
        )
    if PDF_TOOL in enabled:
        instructions.append(
            "You MUST call YAAM_to_pdf to convert a file (image, document, "
            "text, spreadsheet, …) to PDF. Pass source and path."
        )
    if AUDIO_TOOL in enabled:
        instructions.append(
            "You MUST call YAAM_audio_to_text to transcribe an audio file "
            "(mp3, wav, m4a, …) to text. Pass source, optional path to save "
            "the transcript, and optional language."
        )
    if SPAWN_TOOL in enabled:
        instructions.append(
            "You MUST call YAAM_spawn_process to start a subprocess without "
            "blocking. action=start with command and args (any number). "
            "Then action=read to stream stdout/stderr, action=write to inject "
            "stdin, action=wait, action=close_stdin, action=kill, action=list."
        )
    mcp = MCPServer(
        "YAAM",
        instructions=" ".join(instructions)
        or "YAAM built-in tools for the desktop operator.",
    )

    if ASK_TOOL in enabled:

        @mcp.tool()
        def YAAM_ask_user(
            question: str,
            options: list[str] | None = None,
            free_reply_label: str | None = None,
            send_label: str | None = None,
        ) -> str:
            """Open a YAAM dialog so the human can answer. Required for any question
            or multiple-choice you need from the user. Without this call, no window appears.

            Args:
                question: The question to show in the window, in the language you are using.
                options: Suggested answers shown as buttons. Pass as many as you
                    need (one or more, not a fixed count). The list scrolls if
                    there are many. The human can also type a free-text reply.
                free_reply_label: Translation of "Free reply" into the same language
                    as the question. Label above the free-text field.
                send_label: Translation of "Send" into the same language as the question.
                    Label of the submit button.
            """
            return ask_user_dialog(question, options, free_reply_label, send_label)

    if PRINT_TOOL in enabled:

        @mcp.tool()
        def YAAM_print(message: str) -> dict:
            """Show a plain-text message in a YAAM window with an OK button.

            Waits until the human clicks OK or closes the window. Returns
            acknowledged=true only for OK, and cancelled=true on dismissal.
            This does not print to paper or ask for a free-text answer.

            Args:
                message: Text to display verbatim, including line breaks.
            """
            from engine.print_message import print_message_dialog

            return print_message_dialog(message)

    if SCREENSHOT_TOOL in enabled:

        @mcp.tool()
        def YAAM_screenshot(path: str | None = None) -> CallToolResult:
            """Capture a screenshot of every connected display on this computer
            (macOS, Windows, and Linux). Returns one image per active screen.
            Call this whenever you need to see what is on the user's monitors.
            Optionally save the PNG file(s) to disk.

            Args:
                path: Optional destination. A file path saves the first display
                    there (extra displays become name-2.png, name-3.png). A
                    directory saves display-1.png, display-2.png, and so on.
                    Relative paths are resolved from the project folder.
            """
            try:
                images = capture_displays()
            except Exception as error:
                return CallToolResult(
                    content=[
                        TextContent(
                            type="text",
                            text=f"Could not capture the screen: {error}",
                        )
                    ],
                    is_error=True,
                )
            if not images:
                return CallToolResult(
                    content=[
                        TextContent(
                            type="text",
                            text=(
                                "Could not capture any display. On macOS grant Screen "
                                "Recording permission to the terminal or YAAM. On Linux "
                                "install grim (Wayland) or maim/scrot/imagemagick (X11)."
                            ),
                        )
                    ],
                    is_error=True,
                )
            note = f"Captured {len(images)} display(s)."
            dest = str(path).strip() if isinstance(path, str) else ""
            if dest:
                try:
                    written = save_display_images(images, dest)
                except Exception as error:
                    return CallToolResult(
                        content=[
                            TextContent(
                                type="text",
                                text=f"{note} Could not save the screenshot: {error}",
                            )
                        ]
                        + [
                            ImageContent(
                                type="image",
                                data=base64.b64encode(data).decode("ascii"),
                                mime_type="image/png",
                            )
                            for data in images
                        ],
                        is_error=True,
                    )
                paths = "\n".join(str(item) for item in written)
                note = f"{note}\nSaved:\n{paths}"
            content = [TextContent(type="text", text=note)]
            for data in images:
                content.append(
                    ImageContent(
                        type="image",
                        data=base64.b64encode(data).decode("ascii"),
                        mime_type="image/png",
                    )
                )
            return CallToolResult(content=content)

    if KEYS_TOOL in enabled:

        @mcp.tool()
        def YAAM_send_keys(
            keys: str,
            quiet: bool = False,
            pid: int | None = None,
        ) -> str:
            """Type text and press keys. By default this uses the real keyboard
            focus (it will disturb the user). Set quiet=true to type into a
            background window without stealing the user's keyboard.

            Args:
                keys: Characters to type, plus special tokens in braces.
                    Examples: "hello world", "user{tab}pass{enter}",
                    "{cmd+s}", "{ctrl+c}", "{alt+f4}", "{up}{up}{enter}".
                    Special names: enter, tab, esc, backspace, delete, space,
                    up, down, left, right, home, end, pageup, pagedown, f1-f24.
                    Modifiers: ctrl, alt, shift, cmd (macOS Command / Linux Super / Windows key).
                quiet: If true, do not change the user's focused window. Requires
                    pid, or a previous YAAM_mouse call with quiet=true.
                pid: Target process id for quiet mode.
            """
            from engine.send_keys import send_keys

            try:
                return send_keys(keys, quiet=quiet, pid=pid)
            except Exception as error:
                return f"Could not send keys: {error}"

    if MOUSE_TOOL in enabled:

        @mcp.tool()
        def YAAM_mouse(
            x: int,
            y: int,
            monitor: int = 1,
            click: str | None = None,
            quiet: bool = False,
        ) -> str:
            """Move the mouse to (x, y) on a display and optionally click.
            Coordinates are pixels from the top-left of that monitor.
            Monitor 1 is the first screen captured by YAAM_screenshot.
            Set quiet=true to click the window at that point without moving
            the user's cursor or taking pointer control.

            Args:
                x: Horizontal position in pixels, relative to the monitor.
                y: Vertical position in pixels, relative to the monitor.
                monitor: 1-based display index. Default 1.
                click: Omit to only move. "left" for left click, "right" for right click.
                quiet: If true, do not move the user's cursor. Clicks are delivered
                    to the window under (x, y) in the background.
            """
            from engine.mouse import move_mouse

            try:
                return move_mouse(monitor, x, y, click, quiet=quiet)
            except Exception as error:
                return f"Could not control the mouse: {error}"

    if BROWSER_TOOL in enabled:

        @mcp.tool()
        def YAAM_browser(
            action: str,
            url: str | None = None,
            selector: str | None = None,
            by: str = "css",
            text: str | None = None,
            value: str | None = None,
            timeout: float = 10,
            tab: int | None = None,
            headless: bool = False,
            clear: bool = True,
        ) -> CallToolResult:
            """Control Chrome/Chromium through Selenium. The browser
            (Chrome for Testing) is downloaded automatically on first use.
            Pass headless=true with action=open to run without a visible window.

            Args:
                action: open, goto, click, type, clear, text, html, attr,
                    screenshot, script, wait, title, url, back, forward,
                    refresh, tabs, new_tab, switch_tab, close_tab, find, quit.
                url: Page to open (open, goto, new_tab).
                selector: CSS selector by default.
                by: css, xpath, id, name, class, tag, link, text.
                text: Text to type (type) or visible text (text/find).
                value: Attribute name (attr) or JavaScript (script).
                timeout: Seconds to wait for elements. Default 10.
                tab: 1-based tab index for switch_tab.
                headless: If true, open Chrome in headless mode (no window).
                    Applies when starting or when action is open.
                clear: If true (default), clear the field before type.
            """
            from engine.browser import run_browser

            try:
                result = run_browser(
                    action,
                    url=url,
                    selector=selector,
                    by=by,
                    text=text,
                    value=value,
                    timeout=timeout,
                    tab=tab,
                    headless=headless,
                    clear=clear,
                )
            except Exception as error:
                return CallToolResult(
                    content=[
                        TextContent(
                            type="text",
                            text=f"Could not control the browser: {error}",
                        )
                    ],
                    is_error=True,
                )
            payload = result if isinstance(result, dict) else {"text": str(result)}
            content = [
                TextContent(type="text", text=str(payload.get("text") or ""))
            ]
            for data in payload.get("images") or []:
                if not data:
                    continue
                content.append(
                    ImageContent(
                        type="image",
                        data=base64.b64encode(data).decode("ascii"),
                        mime_type="image/png",
                    )
                )
            return CallToolResult(content=content)

    if PDF_TOOL in enabled:

        @mcp.tool()
        def YAAM_to_pdf(source: str, path: str) -> str:
            """Convert a file of almost any type to PDF and save it.
            Handles images, PDF, text, Markdown, HTML, DOCX, PPTX, XLSX,
            and other office documents (LibreOffice if installed).

            Args:
                source: Path of the input file.
                path: Destination PDF path, or a directory (uses the source
                    name with a .pdf suffix). Relative paths are from the
                    project folder.
            """
            from engine.to_pdf import convert_to_pdf

            try:
                dest = convert_to_pdf(source, path)
            except Exception as error:
                return f"Could not convert to PDF: {error}"
            return f"Saved PDF: {dest}"

    if AUDIO_TOOL in enabled:

        import threading

        audio_transcription_lock = threading.Lock()

        @mcp.tool()
        def YAAM_audio_to_text(
            source: str,
            path: str | None = None,
            language: str | None = None,
            stream: dict | None = None,
        ) -> CallToolResult:
            """Transcribe a generic audio file (mp3, wav, m4a, flac, ogg, …)
            with YAAM's shared local Whisper large-v3-turbo engine, also used
            by the composer microphone. Preserve the spoken language; do not
            translate. Optionally save the transcript. The first use may
            download the model; subsequent calls reuse it.

            Args:
                source: Path of the audio file.
                path: Optional destination for a .txt transcript, or a
                    directory (uses the source name). Relative paths are
                    from the project folder.
                language: Spoken language code, preferably it (Italian) or
                    en (English) when known, to improve recognition. Other
                    supported Whisper language codes are accepted. Omit to
                    auto-detect.
                stream: Optional live PCM recording controls (streamId, sequence,
                    final or cancel). For attachments, pass only the file arguments.
            """
            from contextlib import redirect_stdout

            try:
                # Model downloads and third-party imports may print progress.
                # stdout belongs exclusively to the MCP JSON-RPC transport.
                # MCP runs synchronous tools in worker threads; serialize this
                # process-wide redirection as well as the backend's model use.
                with audio_transcription_lock, redirect_stdout(sys.stderr):
                    if stream is None:
                        from engine.audio_to_text import audio_to_text
                        options = {"dest": path} if path else {}
                        result = audio_to_text(source, language=language, **options)
                    else:
                        from engine.audio_stream import transcribe_stream
                        if path or set(stream) - {"streamId", "sequence", "final", "cancel"}:
                            raise ValueError("Invalid live recording controls.")
                        request = dict(stream)
                        if source:
                            request["source"] = source
                        if language:
                            request["language"] = language
                        result = transcribe_stream(request)
            except Exception as error:
                return CallToolResult(
                    content=[TextContent(type="text", text=f"Could not transcribe the audio: {error}")],
                    is_error=True,
                )
            text = "No speech detected." if result.get("noSpeech") else result.get("text", "")
            saved = result.get("path")
            if saved:
                text = f"{text}\n\nSaved transcript: {saved}"
            metadata = {key: value for key, value in result.items() if key != "text"}
            return CallToolResult(content=[TextContent(type="text", text=text)], structured_content=metadata)

    if SPAWN_TOOL in enabled:

        @mcp.tool()
        def YAAM_spawn_process(
            action: str = "start",
            command: str | None = None,
            args: list[str] | None = None,
            id: str | None = None,
            stdin: str | None = None,
            cwd: str | None = None,
            wait_ms: int = 0,
            close_stdin: bool = False,
        ) -> str:
            """Start and control a subprocess asynchronously. start returns
            immediately with an id. Reader threads collect stdout/stderr so
            later read calls stream new output. write injects stdin without
            waiting for the process to exit.

            Args:
                action: start, read, write, wait, close_stdin, kill, list.
                    Default start if command is set, else read if id is set.
                command: Program to run (start).
                args: Extra arguments, any number (start).
                id: Process id returned by start (read/write/wait/kill).
                stdin: Text to write to the process stdin (write).
                cwd: Working directory. Relative paths use the project folder.
                wait_ms: Optional wait before returning new output (max 60000).
                    0 never blocks the rest of the workflow.
                close_stdin: If true, close stdin after write (EOF).
            """
            from engine.spawn_process import spawn_process

            try:
                result = spawn_process(
                    action=action,
                    command=command,
                    args=args,
                    job_id=id,
                    stdin=stdin,
                    cwd=cwd,
                    wait_ms=wait_ms,
                    close_stdin=close_stdin,
                )
            except Exception as error:
                return f"Could not control the process: {error}"
            return json.dumps(result, ensure_ascii=False, indent=2)

    return mcp


def main():
    create_server().run()


if __name__ == "__main__":
    main()
