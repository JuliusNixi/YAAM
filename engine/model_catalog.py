"""Live provider/model/effort catalogs used when a Dynamic LLM agent runs."""
import json
import re
import subprocess
import math
from pathlib import Path

from engine.providers import cli_env, resolve_binary
from engine.provider_registry import SUPPORTED_PROVIDERS, adapter

_EFFORT_ORDER = ("none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra")


def match_ignore_case(value, choices):
    if not isinstance(value, str) or not value.strip():
        return None
    wanted = value.strip().lower()
    found = [item for item in choices if isinstance(item, str) and item.lower() == wanted]
    return found[0] if len(found) == 1 else None


def match_model(value, models):
    if not isinstance(value, str) or not value.strip() or not isinstance(models, list):
        return None
    wanted = value.strip().lower()
    found = []
    for model in models:
        if not isinstance(model, dict):
            continue
        ident = model.get("id")
        if not isinstance(ident, str) or not ident:
            continue
        label = model.get("label") if isinstance(model.get("label"), str) else ident
        if ident.lower() == wanted or label.lower() == wanted:
            if ident not in found:
                found.append(ident)
    return found[0] if len(found) == 1 else None


def list_provider_models(provider):
    selected = adapter(provider)
    if selected is not None:
        return selected.catalog()
    readers = {"grok": _grok_catalog, "claude": _claude_catalog, "openai": _openai_catalog}
    if provider not in readers:
        return {"ok": False, "errorKey": "Could not load models."}
    try:
        return readers[provider]()
    except (OSError, subprocess.SubprocessError, ValueError) as error:
        return {"ok": False, "errorKey": "Could not load models.", "detail": str(error)}


def _run(binary, args, timeout=20, *, diagnostic=False):
    try:
        proc = subprocess.run(
            [binary, *args],
            capture_output=True,
            text=True,
            timeout=timeout,
            env=cli_env(),
        )
    except (OSError, subprocess.TimeoutExpired):
        if diagnostic:
            return ""
        raise
    output = f"{proc.stdout or ''}\n{proc.stderr or ''}"
    if proc.returncode and not diagnostic:
        raise ValueError(output.strip() or f"CLI exited with status {proc.returncode}")
    return output


def _unique(values):
    seen, out = set(), []
    for value in values:
        if not value or value in seen:
            continue
        seen.add(value)
        out.append(value)
    return out


def _sort_efforts(values):
    def key(item):
        try:
            return (_EFFORT_ORDER.index(item), item)
        except ValueError:
            return (len(_EFFORT_ORDER), item)
    return sorted(_unique(values), key=key)


def _effort_tokens(text):
    match = (re.search(r"use one of:\s*([^\n]+)", text, re.I)
             or re.search(r"one of:\s*([^\n]+)", text, re.I)
             or re.search(r"--effort[^\n]*\n\s*\(([^)]+)\)", text, re.I)
             or re.search(r"effort[^\n]*\(([^)]+)\)", text, re.I))
    if not match:
        return []
    return _sort_efforts(
        re.sub(r"[^A-Za-z]", "", item).lower()
        for item in re.split(r"[,|/]", match.group(1))
        if re.sub(r"[^A-Za-z]", "", item).lower() not in ("", "or", "eg")
    )


def _missing(command, name):
    return {"ok": False, "errorKey": 'The "{command}" command was not found. Install the {name} CLI and try again.',
            "vars": {"command": command, "name": name}}


def _positive_window(value):
    return type(value) is int and 0 < value <= 2**53 - 1


def grok_windows(models, cachePath=None):
    if all(_positive_window(model.get("contextWindow")) for model in models):
        return models
    file = Path(cachePath) if cachePath else Path.home() / ".grok" / "models_cache.json"
    try:
        if not file.is_file() or file.stat().st_size > 4 * 1024 * 1024:
            return models
        with file.open("rb") as stream:
            data = stream.read(4 * 1024 * 1024 + 1)
        cached = json.loads(data) if len(data) <= 4 * 1024 * 1024 else None
        cached = cached.get("models") if isinstance(cached, dict) else None
    except (OSError, ValueError):
        return models
    if not isinstance(cached, dict):
        return models
    result = []
    for row in models:
        entry = cached.get(row["id"])
        info = entry.get("info") if isinstance(entry, dict) else None
        if (not _positive_window(row.get("contextWindow")) and isinstance(info, dict)
                and info.get("id") == row["id"] and _positive_window(info.get("context_window"))):
            row = dict(row, contextWindow=info["context_window"])
        result.append(row)
    return result


def _grok_catalog():
    binary = resolve_binary("grok")
    if not binary:
        return _missing("grok", "Grok")
    text = _run(binary, ["models"])
    models, default = [], ""
    for line in text.splitlines():
        named = re.search(r"Default model:\s+(\S+)", line, re.I)
        if named:
            default = named.group(1)
        item = re.match(r"\s*[*\-]\s+(\S+)", line)
        if item:
            models.append(item.group(1))
            if re.search(r"\(default\)", line, re.I):
                default = item.group(1)
    models = _unique(models)
    efforts = _effort_tokens(_run(binary, ["--effort", "__invalid_effort__", "-p", "x"], diagnostic=True))
    return {
        "ok": True,
        "models": grok_windows([{"id": ident, "label": ident, "efforts": efforts} for ident in models]),
        "defaultModel": default,
        "efforts": efforts,
    }


def _claude_catalog():
    binary = resolve_binary("claude")
    if not binary:
        return _missing("claude", "Claude")
    help_text = _run(binary, ["--help"])
    section = re.search(r"--model[\s\S]{0,500}", help_text)
    names = _unique(match.group(1) for match in re.finditer(r"'([A-Za-z0-9._-]+)'", section.group(0) if section else ""))
    efforts = _effort_tokens(help_text)
    return {
        "ok": True,
        "models": [{"id": ident, "label": ident, "efforts": efforts} for ident in names],
        "defaultModel": names[0] if names else "",
        "efforts": efforts,
    }


def _openai_catalog():
    binary = resolve_binary("codex")
    if not binary:
        return _missing("codex", "OpenAI")
    raw = _run(binary, ["debug", "models"], timeout=30).strip()
    parsed = None
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        start, end = raw.find("{"), raw.rfind("}")
        if start != -1 and end > start:
            try:
                parsed = json.loads(raw[start:end + 1])
            except json.JSONDecodeError:
                parsed = None
    items = parsed.get("models") if isinstance(parsed, dict) and isinstance(parsed.get("models"), list) else []
    models = []
    for item in items:
        if not isinstance(item, dict) or item.get("visibility") == "hide" or not item.get("slug"):
            continue
        levels = item.get("supported_reasoning_levels")
        efforts = _sort_efforts(
            level.get("effort")
            for level in levels
            if isinstance(levels, list) and isinstance(level, dict) and isinstance(level.get("effort"), str)
        ) if isinstance(levels, list) else []
        models.append({
            "id": str(item["slug"]),
            "label": str(item.get("display_name") or item["slug"]),
            "efforts": efforts,
        })
        default = item.get("default_reasoning_level")
        models[-1]["defaultEffort"] = default if isinstance(default, str) else ""
        window, percent, maximum = (item.get(key) for key in ("context_window", "effective_context_window_percent", "max_context_window"))
        if _positive_window(window):
            percent = percent if type(percent) in (int, float) and 0 < percent <= 100 else 100
            models[-1].update(contextWindow=math.floor(window * percent / 100), nominalContextWindow=window)
        else:
            models[-1]["contextWindow"] = None
        if _positive_window(maximum):
            models[-1]["maxContextWindow"] = maximum
    return {
        "ok": True,
        "models": models,
        "defaultModel": models[0]["id"] if models else "",
        "efforts": models[0]["efforts"] if models else [],
    }
