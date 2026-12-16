"""Bounded, factual activity notes without replaying tools or private reasoning.

Tool requests and returned results are evidence of activity, not proof that the
subagent accomplished its task. Only allowlisted metadata is retained. In
particular, command output, file contents and code never become a summary.
"""
from __future__ import annotations

import json
import re
import shlex
from collections import Counter

from engine.transcript import parse_transcript

MAX_ACTIVITY = 1800
_PATH_KEYS = ("path", "file_path", "filePath", "filename", "file_name")
_READ = {"read", "read_file", "read_text_file", "read_multiple_files", "view_image",
         "get_file_contents", "open_file", "view", "view image"}
_WRITE = {"write", "write_file", "edit", "edit_file", "multiedit", "multi_edit",
          "apply_patch", "file_change", "files", "create_file", "replace_in_file"}
_SHELL = {"shell", "bash", "powershell", "terminal", "execute", "exec_command", "exec",
          "run_command", "run_shell_command", "shell_command", "command_execution"}
_SEARCH = {"glob", "grep", "rg", "search", "web_search", "web search", "search_query", "find_files"}
_LABELS = {"read": "File reads", "write": "File changes", "test": "Verification commands",
           "shell": "Commands", "search": "Searches", "other": "Other tools"}


def _body(value):
    text = str(value or "").strip()
    fence = re.fullmatch(r"(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n\1", text)
    inline = re.fullmatch(r"(`+)([^\n]*?)\1", text)
    return fence[2] if fence else inline[2].strip() if inline else text


def _object(value):
    if isinstance(value, dict):
        return value
    if isinstance(value, str) and len(value) <= 65536:
        try:
            parsed = json.loads(value)
            return parsed if isinstance(parsed, dict) else {}
        except (ValueError, RecursionError):
            pass
    return {}


def _name(value):
    # Known namespace components are stripped; unrecognized names are never
    # copied into the summary (a CLI can use a command as a display title).
    return re.split(r"__|[·.]", str(value or "").lower())[-1].strip().replace("-", "_")


def _category(name, data):
    if name in _READ:
        return "read"
    if name in _WRITE:
        return "write"
    if name in _SEARCH:
        return "search"
    if name in {"run_tests", "test", "pytest", "unittest"}:
        return "test"
    if name not in _SHELL:
        return "other"
    obj = _object(data)
    command = obj.get("cmd") or obj.get("command") or (data if isinstance(data, str) else "")
    if not isinstance(command, str):
        return "shell"
    try:
        words = shlex.split(command[:8192])
    except (ValueError, TypeError):
        words = []
    # Classify only an actual command prefix, never a string inside shell output
    # or embedded source. The command itself is discarded.
    binary = words[0].rsplit("/", 1)[-1] if words else ""
    if (binary in {"pytest", "jest", "vitest"}
            or binary.startswith("python") and words[1:3] in (["-m", "pytest"], ["-m", "unittest"])
            or binary in {"npm", "pnpm", "yarn"} and words[1:2] == ["test"]
            or binary == "node" and words[1:2] == ["--test"]):
        return "test"
    return "shell"


def _path(value):
    if not isinstance(value, str) or not value or len(value) > 400:
        return ""
    if any(ord(char) < 32 for char in value) or value.startswith(("data:", "http:", "https:")):
        return ""
    return value


def _paths(name, data):
    if name not in _READ | _WRITE:
        return []
    obj = _object(data)
    paths = []
    if obj:
        paths.extend(obj.get(key) for key in _PATH_KEYS)
        if isinstance(obj.get("paths"), list):
            paths.extend(obj["paths"][:40])
        for key in ("changes", "fileChanges", "file_changes"):
            changes = obj.get(key)
            if isinstance(changes, list):
                paths.extend(change.get("path") for change in changes[:40] if isinstance(change, dict))
    elif isinstance(data, str):
        if name == "apply_patch":
            # Only patch headers are metadata; no code/diff lines survive.
            paths.extend(re.findall(r"^\*\*\* (?:Add|Update|Delete) File: (.+)$", data, re.M))
            paths.extend(re.findall(r"^\*\*\* Move to: (.+)$", data, re.M))
        elif name == "files":
            # Canonical stream.py emits these lines from Codex file_change.
            paths.extend(match[1] for line in data.splitlines()[:40]
                         if (match := re.fullmatch(r"(?:add|update|delete|create|modify|remove|added|modified|deleted) (.+)", line, re.I)))
        else:
            # _tool_detail places a file argument first, then optional JSON.
            first, _, rest = data.partition("\n")
            looks_like_path = (first.startswith(("/", "./", "../", "~/"))
                               or re.match(r"^[A-Za-z]:[\\/]", first)
                               or re.fullmatch(r"[^{}\[\]\"<>]+\.[A-Za-z0-9_-]{1,16}", first))
            if looks_like_path and (not rest or _object(rest)):
                paths.append(first)
    return list(dict.fromkeys(path for value in paths if (path := _path(value))))


def _transcript_records(output):
    pending = {}
    for chunk in parse_transcript(output):
        if chunk["type"] != "tool":
            continue
        title = chunk.get("title") or ""
        match = re.match(r"^(Result|Error)\s*[·:]\s*(.*)$", title, re.I)
        phase = match[1].lower() if match else "request"
        name = _name(match[2] if match else title)
        data = _body(chunk["text"])
        category = pending.get(name, _category(name, "")) if match else _category(name, data)
        if phase == "request":
            pending[name] = category
        yield {"category": category, "phase": "reported" if name == "files" and not match else phase,
               "paths": _paths(name, data) if phase == "request" else []}


def _event_records(events):
    """Read provider event metadata, never their stdout/content/result bodies."""
    calls, seen = {}, set()
    for event in events:
        if not isinstance(event, dict):
            continue
        kind = event.get("type") or event.get("sessionUpdate") or ""
        item = event.get("item") if isinstance(event.get("item"), dict) else event
        typ = item.get("type") or kind
        if typ in {"assistant", "user"}:
            message = item.get("message") or item
            content = message.get("content") if isinstance(message, dict) else None
            if isinstance(content, list):
                yield from _event_records_with_calls(content, calls, seen)
        else:
            yield from _event_records_with_calls([{**item, "_event_kind": kind}], calls, seen)


def _event_records_with_calls(items, calls, seen):
    for item in items:
        if not isinstance(item, dict):
            continue
        kind = item.get("type") or item.get("sessionUpdate") or ""
        supported = {"command_execution", "file_change", "tool_use", "tool_result", "tool_call",
                     "tool_call_update", "function_call", "custom_tool_call", "dynamic_tool_call", "mcp_tool_call"}
        if kind not in supported:
            continue
        ident = str(item.get("id") or item.get("toolCallId") or item.get("tool_use_id") or "")
        name = _name(item.get("name") or item.get("toolName") or item.get("tool_name")
                     or item.get("tool") or ("Shell" if kind == "command_execution" else kind))
        data = item.get("input", item.get("arguments", item.get("rawInput", item)))
        is_result = kind in {"tool_result", "tool_call_update"}
        category = calls.get(ident, _category(name, "")) if is_result else _category(name, data)
        if not is_result:
            calls[ident] = category
            phases = ["request"]
        else:
            phases = []
        completed = item.get("_event_kind") == "item.completed" or item.get("status") in {"completed", "failed", "cancelled", "canceled"}
        if is_result and item.get("status") not in {"running", "pending", "in_progress"} or completed:
            code = item.get("exit_code", item.get("exitCode"))
            phase = "error" if (item.get("is_error") or item.get("status") in {"failed", "cancelled", "canceled"}
                                or type(code) is int and code != 0) else "result"
            phases.append(phase)
        for phase in phases:
            signature = (ident, phase)
            if ident and signature in seen:
                continue
            if ident:
                seen.add(signature)
            code = item.get("exit_code", item.get("exitCode"))
            # bool is an int in Python; it is not an exit code.
            code = code if type(code) is int and phase != "request" else None
            yield {"category": category, "phase": phase,
                   "paths": _paths(name, data) if phase == "request" else [], "exit_code": code}


def activity_summary(output, *, events=None, limit=MAX_ACTIVITY):
    """Describe captured operations; no final answer or task success is inferred.

    Structured events, when supplied, replace the transcript as the evidence
    source to avoid counting the same operation twice. Legacy YAAM transcripts
    use the canonical parser, including its protection for literal markers.
    """
    if not isinstance(limit, int) or limit < 160:
        return ""
    limit = min(limit, MAX_ACTIVITY)
    counts, paths, exits = {}, {}, Counter()
    records = _event_records(events) if isinstance(events, (list, tuple)) and events else _transcript_records(output)
    for record in records:
        category = record["category"]
        counts.setdefault(category, Counter())[record["phase"]] += 1
        target = paths.setdefault(category, [])
        for path in record.get("paths", []):
            if path not in target and len(target) < 12:
                target.append(path)
        code = record.get("exit_code")
        if code is not None:
            exits["zero" if code == 0 else "nonzero"] += 1
    if not counts:
        return ""
    parts = ["Recorded activity; task completion is not established by these operations."]
    for category, label in _LABELS.items():
        count = counts.get(category)
        if not count:
            continue
        facts = [f"{value} {phase}{'s' if value != 1 else ''}" for phase, value in count.items()]
        parts.append(f"{label}: {', '.join(facts)}.")
    if exits:
        parts.append("Reported command exits: " + ", ".join(f"{value} {key}" for key, value in exits.items()) + ".")
    summary = " ".join(parts)
    if len(summary) > limit:
        return "Recorded tool activity; task outcome not established. " + f"Requests: {sum(c['request'] for c in counts.values())}; results: {sum(c['result'] for c in counts.values())}; errors: {sum(c['error'] for c in counts.values())}."
    omitted = False
    for category in _LABELS:
        for path in paths.get(category, []):
            piece = f" {_LABELS[category]} path: {json.dumps(path, ensure_ascii=False)}."
            if len(summary) + len(piece) + 32 <= limit:
                summary += piece
            else:
                omitted = True
    if omitted and len(summary) + 27 <= limit:
        summary += " Further paths omitted."
    return summary
