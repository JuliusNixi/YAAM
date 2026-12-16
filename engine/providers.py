import os
import json
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from engine.chat_isolation import standalone_provider_runtime
from engine.chat_preview_mcp import CHAT_PREVIEW_HINT
from engine.conversation_language import RESPONSE_LANGUAGE_HINT
from engine.errors import EngineError
from engine.permission_modes import resolve_permission_mode
from engine.subagent_name_mcp import HINT as SUBAGENT_NAME_HINT, with_naming
from engine.chat_task_mcp import HINT as CHAT_TASK_HINT, current_bridge as _current_task_bridge
from engine.manage_chat_mcp import HINT as MANAGE_CHAT_HINT, current_bridge as _current_manage_bridge
from engine.provider_registry import SUPPORTED_PROVIDERS, adapter
from engine.subagent_capabilities import with_provider_identity

ASK_HINT = (
    "[YAAM] To ask the human anything (a choice, confirmation, missing info) "
    "you MUST call the tool YAAM_ask_user "
    "(also named YAAM__YAAM_ask_user / mcp__YAAM__YAAM_ask_user). "
    "Pass question, optional options (any number of suggested answers; "
    "the list scrolls), and always pass "
    "free_reply_label and send_label: translations of 'Free reply' and 'Send' "
    "into the same language as the question. "
    "Never only write the question in your reply — the GUI will not open unless you call the tool."
)
PRINT_HINT = (
    "[YAAM] Call YAAM_print(message) to display a plain-text message in a YAAM "
    "window with an OK button. The tool waits until the human acknowledges "
    "or closes the window. It does not print to paper or collect an answer."
)
SCREEN_HINT = (
    "[YAAM] To see the user's screens you MUST call the tool YAAM_screenshot "
    "(also named YAAM__YAAM_screenshot / mcp__YAAM__YAAM_screenshot). "
    "It captures every connected display and returns one image per screen. "
    "Pass path to also save the PNG(s) on disk "
    "(a file path, or a directory for display-1.png, display-2.png, …). "
    "Do not say you cannot see the desktop — call the tool."
)
KEYS_HINT = (
    "[YAAM] To type or press keys on the user's keyboard you MUST call "
    "YAAM_send_keys (also named YAAM__YAAM_send_keys / mcp__YAAM__YAAM_send_keys). "
    "Pass keys as the text to type, using tokens like {enter}, {tab}, {esc}, "
    "{cmd+s}, {ctrl+c}, {alt+f4} for special keys and chords. "
    "Pass quiet=true to type into a background window without stealing focus "
    "(pass pid, or click first with YAAM_mouse quiet=true)."
)
MOUSE_HINT = (
    "[YAAM] To move the mouse or click you MUST call YAAM_mouse "
    "(also named YAAM__YAAM_mouse / mcp__YAAM__YAAM_mouse). "
    "Pass x and y in pixels from the top-left of the chosen monitor, "
    "monitor starting at 1 (same order as YAAM_screenshot), and optional "
    "click=left or click=right. "
    "Pass quiet=true to click the window at that point without moving "
    "the user's cursor."
)
BROWSER_HINT = (
    "[YAAM] To control Chrome/Chromium you MUST call YAAM_browser "
    "(also named YAAM__YAAM_browser / mcp__YAAM__YAAM_browser). "
    "Selenium downloads Chrome for Testing automatically. "
    "Use action=open|goto|click|type|text|html|screenshot|script|wait|"
    "tabs|new_tab|switch_tab|quit with url and CSS selector as needed. "
    "Pass headless=true with action=open to start Chrome without a window."
)
PDF_HINT = (
    "[YAAM] To convert a file to PDF you MUST call YAAM_to_pdf "
    "(also named YAAM__YAAM_to_pdf / mcp__YAAM__YAAM_to_pdf). "
    "Pass source (the input file) and path (the output PDF or a directory)."
)
AUDIO_HINT = (
    "[YAAM] To transcribe audio to text you MUST call YAAM_audio_to_text "
    "(also named YAAM__YAAM_audio_to_text / mcp__YAAM__YAAM_audio_to_text). "
    "Pass source (mp3/wav/m4a/…), optional path to save a .txt transcript, "
    "and optional language (en, it, …)."
)
SPAWN_HINT = (
    "[YAAM] To run a subprocess without blocking you MUST call "
    "YAAM_spawn_process (also named YAAM__YAAM_spawn_process / "
    "mcp__YAAM__YAAM_spawn_process). action=start with command and args, "
    "then action=read for stdout/stderr, action=write for stdin, "
    "action=wait / close_stdin / kill / list. wait_ms=0 never blocks."
)
WHITEBOARD_HINT = (
    "[YAAM] This chat can open a private whiteboard, but only when the human "
    "explicitly asks to open it, draw on it, or look at it. Never call "
    "YAAM_whiteboard (mcp__YAAM_whiteboard__YAAM_whiteboard) for PDFs, files, "
    "questions, or other unrelated work. Canvas 960x640, origin top-left. "
    "Pass arrays as arrays, never as a JSON string. Draw: action=draw, "
    "points=[[20,20],[400,80],[700,200]], color=\"#111111\", width=4. "
    "A line: action=draw, x1=20, y1=20, x2=700, y2=200, color=\"#c41e3a\", width=6. "
    "The human shares that window (pen, eraser, width, color picker, undo, redo, "
    "zoom in, zoom out). "
    "action=read to see the board; action=undo / action=redo; "
    "action=zoom_in / action=zoom_out; "
    "action=close closes only this chat's window."
)

STUDY_DOCS_HINT = (
    "[YAAM] This chat has its own private Python study GUI (pywebview) for a "
    "document — other chats cannot see or control it. Use it only when the human "
    "asks to open, read, or discuss that file. "
    "You MUST call YAAM_help_studying_docs "
    "(mcp__YAAM_help_studying_docs__YAAM_help_studying_docs). "
    "Pass the attachment path as-is, even if it is outside the project "
    "(Downloads, Desktop, …). Do not copy the file or write a .txt extract to use "
    "this study tool; do not extract its text with shell or other file tools. "
    "Never use show_file / mcp__YAAM_file_preview_chat_sys__show_file for this — that only posts a "
    "chat card and does not open the study GUI. "
    "First action=open with path set to the attached file. Then action=read to "
    "ingest every page for yourself — text and a picture of each page, including "
    "slides with charts and photos (a very long document comes in parts: repeat "
    "action=read with page=nextPage while textTruncated is true). "
    "Do not paste those pictures into the chat; "
    "the human already has the study window and a long chat will lag. "
    "action=read with path also opens the window. "
    "When the human asks about the page they are looking at, call action=current; "
    "do not guess. action=goto with page jumps the window. "
    "action=close closes only this chat's study window. "
    "The window has a laser trace tool: when the human traces part of the page, "
    "this chat receives a message with a picture of that page and the red trace "
    "attached. Explain what the trace marks (underlined, circled or crossed), "
    "reading the attached picture; call action=current for the page text when useful. "
    "Do not claim the Python window is open unless this tool returned ok."
)



def _mcp_tool_names(mcps):
    names = set()
    if not isinstance(mcps, list):
        return names
    for item in mcps:
        if not isinstance(item, dict):
            continue
        if str(item.get("server") or "").strip() not in ("", "YAAM"):
            continue
        name = str(item.get("name") or "").strip()
        if name == "ask_user":
            name = "YAAM_ask_user"
        if name:
            names.add(name)
    return names


def _has_named_mcp(mcps, server, name=None):
    if not isinstance(mcps, list):
        return False
    wanted = name or server
    for item in mcps:
        if not isinstance(item, dict):
            continue
        if str(item.get("server") or "").strip() == server:
            return True
        if str(item.get("name") or "").strip() == wanted:
            return True
    return False


def _has_whiteboard(mcps=None):
    return _has_named_mcp(mcps, "YAAM_whiteboard")


def _has_study_docs(mcps=None):
    return _has_named_mcp(mcps, "YAAM_help_studying_docs")


def _mcp_hints(mcps=None, *, system=True, preview=False):
    from engine.chat_isolation import current_scope
    child = bool((current_scope() or {}).get("subagent_parent_chat_id"))
    names = _mcp_tool_names(mcps)
    parts = []
    if system and preview:
        parts.append(CHAT_PREVIEW_HINT)
    if system:
        from engine.references_mcp import HINT as references_hint
        parts.append(references_hint)
        if child:
            from engine.subagent_scope import CHILD_RULES
            parts.append(CHILD_RULES)
        else:
            parts.append(SUBAGENT_NAME_HINT)
            from engine.subagent_capabilities import delegation_hint
            native_hint = delegation_hint()
            if native_hint:
                parts.append(native_hint)
        if _current_task_bridge() is not None:
            parts.append(CHAT_TASK_HINT)
        if not child and _current_manage_bridge() is not None:
            parts.append(MANAGE_CHAT_HINT)
        if _current_manage_bridge() is not None and current_scope():
            from engine.chat_terminal_mcp import HINT as terminal_hint
            parts.append(terminal_hint)
        from engine.notification_mcp import HINT as NOTIFICATION_HINT, current_bridge as notification_bridge
        if notification_bridge() is not None:
            parts.append(NOTIFICATION_HINT)
        from engine import rdp_client_mcp
        if rdp_client_mcp.current_bridge() is not None and rdp_client_mcp.RDP_MCP in (mcps or []):
            parts.append(rdp_client_mcp.HINT)
        parts.append(RESPONSE_LANGUAGE_HINT)
    if system and _has_whiteboard(mcps):
        parts.append(WHITEBOARD_HINT)
    if system and _has_study_docs(mcps):
        parts.append(STUDY_DOCS_HINT)
    if "YAAM_ask_user" in names and not child:
        parts.append(ASK_HINT)
    if "YAAM_print" in names:
        parts.append(PRINT_HINT)
    if "YAAM_screenshot" in names:
        parts.append(SCREEN_HINT)
    if "YAAM_send_keys" in names:
        parts.append(KEYS_HINT)
    if "YAAM_mouse" in names:
        parts.append(MOUSE_HINT)
    if "YAAM_browser" in names:
        parts.append(BROWSER_HINT)
    if "YAAM_to_pdf" in names:
        parts.append(PDF_HINT)
    if "YAAM_audio_to_text" in names:
        parts.append(AUDIO_HINT)
    if "YAAM_spawn_process" in names:
        parts.append(SPAWN_HINT)
    return "\n\n".join(parts)


def _claude_system_hints(mcps):
    hints = _mcp_hints(mcps, preview=True)
    bridge = _current_manage_bridge()
    if bridge is not None and bridge.update_message is not None:
        from engine.post_message_editing_mcp import CLAUDE_EDIT_HINT
        hints += "\n\n" + CLAUDE_EDIT_HINT
    return hints


def _session_label(value, limit):
    text = str(value or "")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in text):
        return ""
    return " ".join(text.split())[:limit]


def session_identity(model="", effort=""):
    """The exact model and reasoning effort selected for this chat.

    Provider CLIs apply these as launch flags. The model itself cannot read
    that selection, so a direct question otherwise gets a product name or a search.
    """
    selected_model = _session_label(model, 120)
    selected_effort = _session_label(effort, 40)
    details = []
    if selected_model:
        details.append("model " + selected_model)
    if selected_effort:
        details.append("reasoning effort " + selected_effort)
    if not details:
        return ""
    return ("[YAAM session] This chat is configured with " + " and ".join(details) + ". "
            "When asked which model or reasoning effort this session uses, answer with these "
            "exact configured values. Do not guess a product name, search the web, or read "
            "skills or configuration files to discover them.")


def _with_ask_hint(message, mcps=None, *, system=True, preview=False, model="", effort="", rules=True):
    # Claude and Grok install session rules separately. Keep turn-specific
    # guidance with the request on every provider.
    hint = _mcp_hints(mcps, system=system, preview=preview) if rules else ""
    identity = session_identity(model, effort) if system else ""
    text = message if isinstance(message, str) else ""
    edit_hint = ""
    bridge = _current_manage_bridge() if system else None
    if bridge is not None and bridge.update_message is not None:
        from engine.post_message_editing_mcp import HINT as edit_hint
    prefix = "\n\n".join(part for part in (hint, identity, edit_hint) if part)
    if not prefix:
        return text
    if prefix in text:
        return text if text.strip() else prefix
    if text.strip():
        return f"{prefix}\n\n{text}"
    return prefix


def cli_env():
    home = Path.home()
    extra = [
        home / ".local" / "bin",
        home / ".grok" / "bin",
        Path("/opt/homebrew/bin"),
        Path("/usr/local/bin"),
    ]
    parts = [str(path) for path in extra if path.is_dir()]
    current = os.environ.get("PATH", "")
    if current:
        parts.append(current)
    env = os.environ.copy()
    env["PATH"] = os.pathsep.join(parts)
    env["HOME"] = str(home)
    return env


def resolve_binary(name):
    env = cli_env()
    found = shutil.which(name, path=env.get("PATH"))
    if found:
        return found
    home = Path.home()
    for candidate in (
        home / ".local" / "bin" / name,
        home / ".grok" / "bin" / name,
    ):
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return str(candidate)
    return None


def _kill_process(proc):
    from engine.runtime import kill_process

    kill_process(proc)


def run_command(argv, cwd, timeout_ms=0):
    from engine.chat_isolation import prepare_provider_launch
    env = cli_env()
    argv, env = prepare_provider_launch(argv, env)
    timeout_sec = timeout_ms / 1000.0 if timeout_ms and timeout_ms > 0 else None
    kwargs = {
        "cwd": str(cwd),
        "env": env,
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
        "text": True,
    }
    if os.name == "posix":
        kwargs["start_new_session"] = True
    proc = subprocess.Popen(argv, **kwargs)
    from engine.runtime import is_halted, register_proc, unregister_proc

    register_proc(proc)
    try:
        deadline = time.monotonic() + timeout_sec if timeout_sec else None
        while proc.poll() is None:
            if is_halted():
                _kill_process(proc)
                break
            if deadline is not None and time.monotonic() >= deadline:
                _kill_process(proc)
                proc.communicate()
                raise EngineError("Execution timed out.")
            time.sleep(0.05)
        stdout, stderr = proc.communicate()
    finally:
        unregister_proc(proc)
    return {
        "code": proc.returncode,
        "stdout": stdout or "",
        "stderr": stderr or "",
    }


def _strip_permission_warnings(text):
    cleaned = []
    skipping = False
    for line in text.splitlines(keepends=True):
        if line.startswith("Permission allow rule"):
            skipping = True
            continue
        if skipping:
            if line.strip() == "":
                skipping = False
            continue
        cleaned.append(line)
    return "".join(cleaned)


def run_shell_command(command, cwd, timeout_ms=0, shell=None):
    from engine.shells import argv_for
    from engine.stream import run_streaming_process

    command = command if isinstance(command, str) else ""
    if not command.strip():
        raise EngineError("No command configured.")
    argv = argv_for(shell, command)

    def on_stdout(line):
        sys.stdout.write(line)
        sys.stdout.flush()

    def on_stderr(line):
        sys.stderr.write(line)
        sys.stderr.flush()

    result = run_streaming_process(
        argv,
        cwd,
        timeout_ms,
        on_stdout=on_stdout,
        on_stderr=on_stderr,
    )
    result["streamed"] = True
    result["output"] = result.get("stdout") or ""
    return result


@standalone_provider_runtime()
@with_provider_identity
@with_naming
def run_llm_cli(provider, model, effort, message, cwd, timeout_ms=0, on_context=None, mcps=None, on_context_snapshot=None, permission_mode=None, on_interaction=None, chat_messages=False, compaction=False, on_subagent=None, live_session=None, typing_hints=False, native_prompt=None):
    from engine.prompt_media import normalize_prompt_media
    from engine.runtime import is_halted

    if provider not in SUPPORTED_PROVIDERS:
        raise EngineError("Unknown provider: {provider}".format(provider=provider))
    if is_halted():
        return {"code": -1, "stdout": "", "stderr": "", "output": "", "cancelled": True}
    selected = adapter(provider)
    if selected is not None:
        if compaction:
            from engine.compaction import COMPACTION_TIMEOUT_MS
            timeout_ms = min(timeout_ms or COMPACTION_TIMEOUT_MS, COMPACTION_TIMEOUT_MS)
        else:
            message = normalize_prompt_media(message, cwd)
        if typing_hints:
            from engine.typing_hints import setup_prompt
            message = setup_prompt(message, native_policy=live_session is not None and provider == "qwen")
        # Workflow execution has always used unattended CLI tools. Chat callers
        # pass their explicit native policy; text-only operations disable tools.
        native_permission = permission_mode if permission_mode is not None else (
            "auto" if live_session is None and not typing_hints and not compaction else "ask")
        runner = getattr(selected, "run_" + provider + "_interactive")
        return runner(model, effort, message, cwd, timeout_ms, on_context,
                      [] if typing_hints or compaction else mcps, on_context_snapshot,
                      native_permission, on_interaction,
                      chat_messages=chat_messages, compaction=compaction,
                      on_subagent=on_subagent, live_session=live_session, typing_hints=typing_hints)
    if compaction:
        from engine.compaction import COMPACTION_TIMEOUT_MS
        timeout_ms = min(timeout_ms or COMPACTION_TIMEOUT_MS, COMPACTION_TIMEOUT_MS)
        if provider == "grok":
            from engine.grok_compaction import run_grok_compaction
            return run_grok_compaction(model, effort, message, cwd, timeout_ms, on_context, on_context_snapshot)
        if provider == "claude":
            from engine.permission_clis import run_claude_interactive
            compact = run_claude_interactive
        else:
            from engine.codex_permissions import run_codex_interactive
            compact = run_codex_interactive
        return compact(model, effort, message, cwd, timeout_ms, on_context,
                       mcps=[], on_context_snapshot=on_context_snapshot,
                       permission_mode="ask", on_interaction=None, chat_messages=False, compaction=True)
    message = normalize_prompt_media(message, cwd)
    if typing_hints:
        from engine.typing_hints import setup_prompt
        message = setup_prompt(message, native_policy=live_session is not None and provider in ("claude", "openai", "grok"))
    if is_halted():
        return {"code": -1, "stdout": "", "stderr": "", "output": "", "cancelled": True}
    if provider in ("openai", "claude", "grok"):
        # A one-shot CLI can exit before its children. Use the existing native
        # interactive transport for unattended workflows too, retaining their
        # historical auto permission policy and host-only review notifications.
        permission_mode = permission_mode or ("auto" if live_session is None and not typing_hints else "ask")
        resolve_permission_mode(provider, permission_mode)
        if provider == "openai":
            from engine.codex_permissions import run_codex_interactive
            interactive = run_codex_interactive
        else:
            from engine.permission_clis import run_claude_interactive, run_grok_interactive
            interactive = run_claude_interactive if provider == "claude" else run_grok_interactive
        return interactive(model, effort, message, cwd, timeout_ms, on_context, [] if typing_hints else mcps,
                           on_context_snapshot, permission_mode, on_interaction, chat_messages=chat_messages,
                           **({"native_prompt": native_prompt} if provider == "claude" and native_prompt else {}),
                           on_subagent=on_subagent, **({"typing_hints": True} if typing_hints else {}), **({"live_session": live_session} if live_session is not None else {}))
    if provider == "grok":
        return _run_grok(model, effort, message, cwd, timeout_ms, on_context, mcps, on_context_snapshot, on_subagent=on_subagent)
    if provider == "claude":
        return _run_claude(model, effort, message, cwd, timeout_ms, on_context, mcps, on_context_snapshot, on_subagent=on_subagent)
    if provider == "openai":
        return _run_codex(model, effort, message, cwd, timeout_ms, on_context, mcps, on_context_snapshot, on_subagent=on_subagent)


def _run_streamed(
    argv,
    cwd,
    timeout_ms,
    apply_event,
    provider="",
    model="",
    on_context=None,
    extra_argv=None,
    extra_env=None,
    on_done=None,
    stdin_text=None,
    on_context_snapshot=None,
):
    from engine.context import ContextTracker
    from engine.stream import Transcript, parse_json_line, run_jsonl, _flush_write

    command = list(argv)
    if extra_argv:
        command.extend(extra_argv)
    transcript = Transcript(writer=_flush_write)
    tracker = ContextTracker(provider, model, on_context, on_context_snapshot)

    def on_line(line):
        event = parse_json_line(line)
        if event is None:
            text = line.strip()
            if text:
                transcript.log(text)
            return
        tracker.feed(event)
        apply_event(transcript, event)

    try:
        result = run_jsonl(command, cwd, timeout_ms, on_line, extra_env=extra_env, stdin_text=stdin_text)
        if on_done:
            on_done(transcript)
    finally:
        transcript.close()
    return {
        "code": result["code"],
        "stdout": transcript.text(),
        "stderr": _strip_permission_warnings(result["stderr"]),
        "output": transcript.answer_text(),
        "contextAnswer": transcript.context_answer_text(),
        "context": tracker.snapshot(),
    }


def _run_grok(model, effort, message, cwd, timeout_ms=0, on_context=None, mcps=None, on_context_snapshot=None, on_subagent=None):
    from engine.mcp_inject import llm_mcp
    from engine.stream import apply_grok_event, attach_generated_media

    binary = resolve_binary("grok")
    if not binary:
        raise EngineError("The grok CLI was not found.")
    argv = [
        binary,
        "--output-format",
        "streaming-json",
        "--always-approve",
        "--disallowed-tools",
        "ask_user_question",
    ]
    if _mcp_hints(mcps, preview=True):
        argv.extend(["--rules", _mcp_hints(mcps, preview=True)])
    if model:
        argv.extend(["-m", model])
    if effort:
        argv.extend(["--effort", effort])
    state = {"since": time.time()}
    from engine.subagents import bind_hub
    bind_hub(state, on_subagent)

    # Grok's explicit prompt-file mode avoids ARG_MAX for long conversations.
    with tempfile.TemporaryDirectory(prefix="YAAM-grok-prompt-", dir=os.environ.get("YAAM_CHAT_TEMP_DIR")) as prompt_dir, llm_mcp("grok", mcps, chat_preview_root=cwd) as (extra_argv, extra_env):
        prompt_file = Path(prompt_dir) / "prompt.txt"
        prompt_file.write_text(_with_ask_hint(message, mcps, preview=True, model=model, effort=effort, rules=False), encoding="utf-8")
        argv.extend(["--prompt-file", str(prompt_file)])
        def apply(transcript, event):
            apply_grok_event(
                transcript, event, cwd=cwd, extra_env=extra_env, state=state
            )

        def on_done(transcript):
            from engine.subagents import finish_hub
            finish_hub(state)
            attach_generated_media(
                transcript, cwd=cwd, extra_env=extra_env, state=state
            )

        return _run_streamed(
            argv,
            cwd,
            timeout_ms,
            apply,
            "grok",
            model,
            on_context,
            extra_argv,
            extra_env,
            on_done,
            on_context_snapshot=on_context_snapshot,
        )


def _run_claude(model, effort, message, cwd, timeout_ms=0, on_context=None, mcps=None, on_context_snapshot=None, on_subagent=None):
    from engine.mcp_inject import llm_mcp
    from engine.chat_isolation import current_scope
    from engine.stream import apply_claude_event

    binary = resolve_binary("claude")
    if not binary:
        raise EngineError("The claude CLI was not found.")
    argv = [
        binary,
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--permission-mode",
        "dontAsk",
        "--setting-sources",
        "project",
    ]
    if current_scope():
        from engine.chat_isolation import access_scope_file
        from engine.file_access_hook import claude_settings
        scope_file = access_scope_file()
        argv.extend(["--no-session-persistence", "--settings", json.dumps({
            "autoMemoryEnabled": False, "env": {"CLAUDE_CODE_DISABLE_AUTO_MEMORY": "1"},
            **({"hooks": claude_settings(scope_file)} if scope_file is not None else {}),
        })])
    argv.extend(["--append-system-prompt", _claude_system_hints(mcps)])
    if model:
        argv.extend(["--model", model])
    if effort:
        argv.extend(["--effort", effort])
    state = {"since": time.time()}
    from engine.subagents import bind_hub
    bind_hub(state, on_subagent)

    with llm_mcp("claude", mcps, chat_preview_root=cwd) as (extra_argv, extra_env):
        def apply(transcript, event):
            apply_claude_event(
                transcript, event, state, cwd=cwd, extra_env=extra_env
            )

        def on_done(transcript):
            from engine.stream import attach_generated_media
            from engine.subagents import finish_hub

            finish_hub(state)
            attach_generated_media(
                transcript, cwd=cwd, extra_env=extra_env, state=state
            )

        return _run_streamed(
            argv,
            cwd,
            timeout_ms,
            apply,
            "claude",
            model,
            on_context,
            extra_argv,
            extra_env,
            on_done,
            stdin_text=_with_ask_hint(message, mcps, preview=True, model=model, effort=effort, rules=False),
            on_context_snapshot=on_context_snapshot,
        )


def _run_codex(model, effort, message, cwd, timeout_ms=0, on_context=None, mcps=None, on_context_snapshot=None, on_subagent=None):
    from engine.mcp_inject import llm_mcp
    from engine.chat_isolation import current_scope
    from engine.stream import apply_codex_event

    binary = resolve_binary("codex")
    if not binary:
        raise EngineError("The codex CLI was not found.")
    argv = [
        binary,
        "exec",
        "--skip-git-repo-check",
        "--ephemeral",
        "--color",
        "never",
        "--approve-for-me",
        "--json",
    ]
    if current_scope():
        for setting in ("features.memories=false", "memories.use_memories=false", "memories.generate_memories=false"):
            argv.extend(["-c", setting])
    if model:
        argv.extend(["-m", model])
    if effort:
        argv.extend(["-c", f"model_reasoning_effort={effort}"])
    argv.append("-")
    state = {"started": set(), "since": time.time()}
    from engine.subagents import bind_hub
    bind_hub(state, on_subagent)

    with llm_mcp("openai", mcps, chat_preview_root=cwd) as (extra_argv, extra_env):
        def apply(transcript, event):
            apply_codex_event(
                transcript, event, state, cwd=cwd, extra_env=extra_env
            )

        def on_done(transcript):
            from engine.stream import attach_generated_media
            from engine.subagents import finish_hub

            finish_hub(state)
            attach_generated_media(
                transcript, cwd=cwd, extra_env=extra_env, state=state
            )

        return _run_streamed(
            argv,
            cwd,
            timeout_ms,
            apply,
            "openai",
            model,
            on_context,
            extra_argv,
            extra_env,
            on_done,
            stdin_text=_with_ask_hint(message, mcps, preview=True, model=model, effort=effort),
            on_context_snapshot=on_context_snapshot,
        )
