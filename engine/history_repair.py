"""Repair preview markers and spurious file rows in old assistant transcripts."""
from collections import Counter
import json
import re
from urllib.parse import unquote, urlsplit

from engine.chat_folders import units

BLOCK = re.compile(r"^<<<(?:YAAM|BDNF)_(TOOL|THINK|ERROR)(?::([^\r\n]*))?>>>$")
FENCE = re.compile(r"^ {0,3}(\x60{3,}|~{3,})(.*)$")
REF = re.compile(r'\ue200visualize\ue202([^\ue201]*)\ue201|:codex-file-citation\{path=("(?:\\.|[^"\\])*")[^}]*\}')
RESULT = re.compile(r"^Result(?: · |: )?(.*)$", re.I)
WRAPPER_FIELDS = ("rawInput", "arguments", "input", "tool_input", "params")
RESULT_FIELDS = ("structuredContent", "structured_content", "content", "text", "result", "tool_result", "output", "OkayOutput")


def lines(text):
    return re.findall(r"[^\n]*\n|[^\n]+$", text)


def scan(rows, *, shell=False):
    visible, blocks = set(), []
    fence, block = None, None
    for i, raw in enumerate(rows):
        line = re.sub(r"\r?\n$", "", raw)
        delim = FENCE.match(line)
        if delim and (shell or block is None):
            if fence is None:
                fence = delim[1]
            elif fence[0] == delim[1][0] and len(delim[1]) >= len(fence) and not delim[2].strip():
                fence = None
            continue
        if fence is not None:
            continue
        if block is not None:
            kind, title, start = block
            if line in ("<<<END_YAAM_" + kind + ">>>", "<<<END_BDNF_" + kind + ">>>"):
                blocks.append((kind, title, i, "".join(rows[start + 1:i])))
                block = None
            continue
        m = BLOCK.match(line)
        if m:
            block = (m[1], (m[2] or "").strip(), i)
        else:
            visible.add(i)
    return visible, blocks


def runtime_file(line):
    found = re.fullmatch(r"File: \x60(file://[^\x60\r\n]+)\x60[ \t]*(?:\r?\n)?", line)
    if not found:
        return None
    try:
        url = urlsplit(found[1])
        if url.netloc.lower() not in ("", "localhost") or re.search(r"%2f", url.path, flags=re.I):
            return None
        path = unquote(url.path, errors="strict")
    except (ValueError, UnicodeError):
        return None
    return path if re.search(r"/\.cache/codex-runtimes/[^/]+/dependencies/node/node_modules/.+\.json$", path) else None


def shell_files(message):
    if "File: \x60file://" not in message["content"] or "/.cache/codex-runtimes/" not in message["content"]:
        return message
    rows = lines(message["content"])
    visible, blocks = scan(rows, shell=True)
    omitted, refs = set(), Counter()
    for kind, title, end, text in blocks:
        if kind != "TOOL" or title != "Result · Shell":
            continue
        listing = set(re.split(r"\r?\n", text))
        batch = []
        for i in range(end + 1, len(rows)):
            if i not in visible:
                break
            if not rows[i].strip():
                continue
            if runtime_file(rows[i]) not in listing:
                break
            batch.append(i)
        if len(batch) < 2:
            continue
        for i in batch:
            omitted.add(i)
            if i + 1 < len(rows) and not rows[i+1].strip():
                omitted.add(i+1)
            refs[rows[i].strip()] += 1
    if not omitted:
        return message
    result = dict(message, content="".join(line for i, line in enumerate(rows) if i not in omitted))
    if isinstance(message.get("answerText"), str):
        rows = lines(message["answerText"])
        visible, _ = scan(rows, shell=True)
        omitted = set()
        for i in sorted(visible):
            ref = rows[i].strip()
            if refs[ref]:
                refs[ref] -= 1
                omitted.add(i)
                if i + 1 < len(rows) and not rows[i+1].strip():
                    omitted.add(i+1)
        result["answerText"] = "".join(line for i, line in enumerate(rows) if i not in omitted)
    return result


def body(text):
    raw = re.sub(r"^\x60{3}[a-zA-Z0-9_+-]*\r?\n?", "", text.strip())
    raw = re.sub(r"\r?\n?\x60{3}$", "", raw).strip()
    try:
        return json.loads(raw) if raw.startswith(("{", "[")) else None
    except (ValueError, RecursionError):
        return None


def objects(value, keys, depth=0):
    if depth > 8:
        return
    if isinstance(value, str):
        if len(value) <= 262144:
            yield from objects(body(value), keys, depth + 1)
    elif isinstance(value, list):
        for item in value[:128]:
            yield from objects(item, keys, depth + 1)
    elif isinstance(value, dict) and not (value.get("is_error") or value.get("isError")):
        yield value
        for key in keys:
            if key in value:
                yield from objects(value[key], keys, depth + 1)


def references(text):
    for match in REF.finditer(text):
        try:
            path = json.loads(match[1]).get("path") if match[1] is not None else json.loads(match[2])
        except (ValueError, AttributeError, RecursionError):
            continue
        if isinstance(path, str) and path:
            yield (("html" if match[1] is not None else "file", path), match)


def marker(kind, path):
    # Match the exact former desktop serialization, including its whitespace.
    if kind not in ("html", "file") or not isinstance(path, str) or not path or units(path) > 32768:
        return ""
    if path != path.strip() or path.startswith(("/" * 2, "\\" * 2)) or re.search(r"[\x00-\x1f\x7f-\x9f]", path):
        return ""
    encoded = json.dumps(path, ensure_ascii=False)
    if kind == "html":
        return '\ue200visualize\ue202{"path":' + encoded + '}\ue201'
    return ':codex-file-citation{path=' + encoded + ' purpose="output"}'


def without_copies(text):
    refs = list(references(text))
    forms = {}
    for key, match in refs:
        forms.setdefault(key, set()).add(match[0])
    for key, match in reversed(refs):
        if len(forms[key]) > 1 and match[0] == marker(*key):
            end = match.end()
            text = text[:match.start()] + text[end + (2 if text.startswith("\n\n", end) else 0):]
    return text


def previews(content):
    from engine.stream import _chat_preview_action, _is_grok_mcp_wrapper
    rows = lines(content)
    _, blocks = scan(rows)
    pending, found = "", []
    for kind, title, end, raw in blocks:
        if kind != "TOOL":
            continue
        result = RESULT.match(title)
        if not result:
            if _is_grok_mcp_wrapper(title):
                pending = next((v.strip() for obj in objects(body(raw), WRAPPER_FIELDS) for key in ("tool_name", "toolName")
                                if isinstance(v := obj.get(key), str) and v.strip() and not _is_grok_mcp_wrapper(v)), "")
            elif _chat_preview_action(title):
                pending = title
            continue
        tool = result[1].strip() or title
        action = _chat_preview_action(tool) or (_chat_preview_action(pending) if _is_grok_mcp_wrapper(tool) else "")
        if action or _is_grok_mcp_wrapper(tool):
            pending = ""
        if not action:
            continue
        for obj in objects(body(raw), RESULT_FIELDS):
            meta = obj.get("YAAM_chat_preview") or obj.get("bdnf_chat_preview")
            if isinstance(meta, dict) and type(meta.get("version")) is int and meta["version"] == 1:
                kind, path = meta.get("kind"), meta.get("path")
                text = marker(kind, path)
                if text and (action != "show_html" or kind == "html"):
                    found.append((end, (kind, path), text))
                break
    return rows, found


def repair(message):
    if not isinstance(message, dict) or message.get("role") != "assistant" or not isinstance(message.get("content"), str):
        return message
    message = shell_files(message)
    content = message["content"]
    if "YAAM_chat_preview" not in content and "bdnf_chat_preview" not in content:
        return message
    content = without_copies(content)
    rows, found = previews(content)
    shown = {key for key, _ in references(content)}
    missing = [item for item in found if item[1] not in shown]
    newline = "\r\n" if "\r\n" in content else "\n"
    for end, _, text in reversed(missing):
        rows.insert(end + 1, newline + text + newline * 2)
    new = dict(message, content="".join(rows))
    answer = message.get("answerText")
    if isinstance(answer, str):
        answer = without_copies(answer)
        shown = {key for key, _ in references(answer)}
        block = "\n\n".join(text for _, key, text in missing or found if key not in shown)
        if block:
            parts = re.split(r"\n\n+", answer.rstrip())
            if len(parts) == 1:
                answer = block + "\n\n" + (parts[0] + "\n" if parts[0] else "")
            else:
                answer = "\n\n".join([*parts[:-1], block, parts[-1]]) + "\n"
        new["answerText"] = answer
    return new


def patches(messages):
    changes = []
    for i, message in enumerate(messages):
        result = repair(message)
        if isinstance(result, dict):
            fields = {k: v for k, v in result.items() if message.get(k) != v}
            if fields:
                changes.append(dict(index=i, fields=fields))
    return changes
