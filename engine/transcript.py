"""Canonical LLM transcript parser: thinking, tools, and the visible answer.

Provider CLIs are normalized by engine.stream.Transcript into one marked
document. This module is the only reader of that protocol. Electron and the
Print window call it; they do not reimplement section splitting.

Slash-command catalogs from CLI help are parsed here too so chat autocomplete
and execution share one reader of provider text.
"""
from __future__ import annotations

import json
import re
import sys

BEGIN = [
    ("<<<YAAM_THINK>>>", "thinking"),
    ("<<<YAAM_TOOL:", "tool"),
    ("<<<BDNF_THINK>>>", "thinking"),
    ("<<<BDNF_TOOL:", "tool"),
    ("\x1eYAAM:THINK", "thinking"),
    ("\x1eYAAM:TOOL:", "tool"),
    ("\x1eBDNF:THINK", "thinking"),
    ("\x1eBDNF:TOOL:", "tool"),
    ("YAAM:THINK", "thinking"),
    ("YAAM:TOOL:", "tool"),
    ("BDNF:THINK", "thinking"),
    ("BDNF:TOOL:", "tool"),
]
END = [
    ("<<<END_YAAM_THINK>>>", "thinking"),
    ("<<<END_YAAM_TOOL>>>", "tool"),
    ("<<<END_BDNF_THINK>>>", "thinking"),
    ("<<<END_BDNF_TOOL>>>", "tool"),
    ("\x1eYAAM:/THINK", "thinking"),
    ("\x1eYAAM:/TOOL", "tool"),
    ("\x1eBDNF:/THINK", "thinking"),
    ("\x1eBDNF:/TOOL", "tool"),
    ("YAAM:/THINK", "thinking"),
    ("YAAM:/TOOL", "tool"),
    ("BDNF:/THINK", "thinking"),
    ("BDNF:/TOOL", "tool"),
]
CANONICAL = [marker for marker, _ in (*BEGIN, *END) if marker.startswith("<<<")]


def _unwrap_text_value(data):
    if isinstance(data, str):
        stripped = data.strip()
        if stripped[:1] in "{[":
            try:
                nested = _unwrap_text_value(json.loads(stripped))
            except json.JSONDecodeError:
                nested = None
            if isinstance(nested, str):
                return nested
        return data
    if isinstance(data, list):
        parts = []
        for item in data:
            piece = _unwrap_text_value(item)
            if isinstance(piece, str) and piece:
                parts.append(piece)
        return "\n".join(parts) if parts else None
    if isinstance(data, dict) and str(data.get("type") or "").strip().lower() == "text" and isinstance(data.get("text"), str):
        return _unwrap_text_value(data["text"])
    return None


def _normalize(source):
    text = str(source or "").replace("\r\n", "\n").replace("\r", "\n")
    stripped = text.strip()
    if stripped[:1] in "{[":
        try:
            unwrapped = _unwrap_text_value(json.loads(stripped))
        except json.JSONDecodeError:
            unwrapped = None
        if isinstance(unwrapped, str):
            return unwrapped.replace("\r\n", "\n").replace("\r", "\n")
    return text


def _skip_eol(text, i):
    if text.startswith("\r\n", i):
        return i + 2
    if i < len(text) and text[i] in "\r\n":
        return i + 1
    return i


def _unescaped_index(text, needle, start):
    i = start
    while i < len(text):
        if text[i] == "\\":
            if needle[:1] == "\\" and text.startswith(needle, i):
                return i
            i += 2
            continue
        if text.startswith(needle, i):
            return i
        i += 1
    return -1


def _inline_paragraph_end(text, start):
    match = re.search(r"\n[ \t]*\n", text[start:])
    return start + match.start() if match else len(text)


def literal_at(text, start):
    """Protocol-looking text inside code or math is literal, including open fences."""
    if start >= len(text):
        return None
    protected = _reference_literal_at(text, start)
    if protected:
        return protected
    ch = text[start]
    if ch in "`~":
        run = 1
        while start + run < len(text) and text[start + run] == ch:
            run += 1
        line_start = text.rfind("\n", 0, start) + 1
        prefix = text[line_start:start]
        if run >= 3 and re.fullmatch(r"[ \t]*(?:>[ \t]*)*", prefix):
            nl = text.find("\n", start + run)
            info = text[start + run: len(text) if nl < 0 else nl].strip()
            if ch != "`" or "`" not in info:
                body_start = len(text) if nl < 0 else nl + 1
                quote_depth = prefix.count(">")
                quote_prefix = rf"(?:[ \t]*>[ \t]?){{{quote_depth}}}" if quote_depth else ""
                close = re.compile(rf"^{quote_prefix}[ \t]*{re.escape(ch)}{{{run},}}[ \t]*\r?$", re.M)
                match = close.search(text, body_start)
                return {
                    "kind": "fence",
                    "end": (match.end() if match else len(text)),
                }
        if ch == "`":
            paragraph_end = _inline_paragraph_end(text, start)
            next_at = start + run
            while True:
                next_at = text.find("`", next_at, paragraph_end)
                if next_at < 0:
                    break
                count = 1
                while next_at + count < len(text) and text[next_at + count] == "`":
                    count += 1
                if count == run:
                    return {"kind": "code", "end": next_at + run}
                next_at += count
            newline = text.find("\n", start)
            return {"kind": "code", "end": newline if paragraph_end < len(text) and newline >= 0 else len(text)}
    for open_mark, close_mark in (("$$", "$$"), ("\\[", "\\]"), ("\\(", "\\)")):
        if text.startswith(open_mark, start):
            end = _unescaped_index(text, close_mark, start + len(open_mark))
            if end != -1:
                return {"kind": "math", "end": end + len(close_mark)}
    if ch == "$" and (start + 1 >= len(text) or text[start + 1] != "$") and re.match(r"[^\s$]", text[start + 1:start + 2] or ""):
        end = _unescaped_index(text, "$", start + 1)
        value = text[start + 1:end]
        after = text[end + 1:end + 2] if end >= 0 else ""
        if end > start + 1 and not re.search(r"[\s]$", value) and "\n" not in value and not re.match(r"\d", after or ""):
            return {"kind": "math", "end": end + 1}
    return None


def _reference_literal_at(text, start):
    """A file/link payload or indented example cannot introduce protocol sections."""
    if (start == 0 or text[start - 1] == "\n") and re.match(r"(?: {4}|\t)", text[start:start + 4]):
        end = start
        while end < len(text):
            nl = text.find("\n", end)
            after = len(text) if nl < 0 else nl + 1
            line = text[end:after]
            if line.strip() and not re.match(r"(?: {4}|\t)", line):
                break
            end = after
        return {"kind": "code", "end": end}
    if text.startswith("\ue200visualize\ue202", start):
        end = text.find("\ue201", start)
        return {"kind": "reference", "end": len(text) if end < 0 else end + 1}
    at = start + 1 if text.startswith("\\:", start) else start
    directive = re.match(r":codex-(?:file-citation|followup)", text[at:]) if text[at:at + 1] == ":" else None
    if directive:
        i = at + directive.end()
        if i == len(text):
            return {"kind": "reference", "end": i}
        if text[i] not in "[{":
            return None
        quote = ""
        while i < len(text):
            ch = text[i]
            if ch == "\\":
                i += 2; continue
            if quote:
                if ch == quote:
                    quote = ""
            elif ch in "\"'":
                quote = ch
            elif ch == "}":
                return {"kind": "reference", "end": i + 1}
            i += 1
        return {"kind": "reference", "end": len(text)}
    image = text.startswith("![", start)
    if image or text[start] == "[":
        i, depth = start + (2 if image else 1), 1
        while i < len(text) and depth:
            if text[i] == "\\":
                i += 2; continue
            depth += (1 if text[i] == "[" else -1 if text[i] == "]" else 0)
            i += 1
        if depth or i >= len(text) or text[i] != "(":
            return None
        i += 1
        depth, quote, angle = 1, "", False
        while i < len(text):
            ch = text[i]
            if ch == "\\":
                i += 2; continue
            if quote:
                if ch == quote:
                    quote = ""
            elif ch in "\"'" and not angle:
                quote = ch
            elif ch == "<":
                angle = True
            elif ch == ">":
                angle = False
            elif not angle:
                depth += (1 if ch == "(" else -1 if ch == ")" else 0)
                if depth == 0:
                    return {"kind": "reference", "end": i + 1}
            i += 1
        if image and "data:image/" in text[start:i]:
            return {"kind": "reference", "end": len(text)}
    return None


def protocol_at(text, i):
    if i >= len(text) or text[i] not in "<\x1eYB":
        return None
    if text[i] == "Y" and not text.startswith("YAAM:", i):
        return None
    if text[i] == "B" and not text.startswith("BDNF:", i):
        return None
    if text[i] == "<" and not text.startswith("<<<", i):
        return None
    line_start = text.rfind("\n", 0, i) + 1
    legacy_line = text[i] not in "YB" or re.fullmatch(r"[ \t]*", text[line_start:i]) is not None
    for marker, kind in END:
        if legacy_line and text.startswith(marker, i) and (marker.startswith("<<<") or not re.match(r"\w", text[i + len(marker):i + len(marker) + 1] or "")):
            return {"end": _skip_eol(text, i + len(marker)), "type": kind, "closing": True}
    for marker, kind in BEGIN:
        if not legacy_line or not text.startswith(marker, i):
            continue
        after = i + len(marker)
        if kind == "thinking" and not marker.startswith("<<<") and re.match(r"\w", text[after:after + 1] or ""):
            continue
        if kind == "thinking":
            return {"end": _skip_eol(text, after), "type": kind}
        canonical = marker.startswith("<<<")
        line_end = text.find("\n", after)
        close = text.find(">>>", after) if canonical else line_end
        if canonical and (close < 0 or (line_end >= 0 and close > line_end)):
            return {"pending": True} if line_end < 0 else None
        title_end = len(text) if close < 0 else close
        return {
            "type": kind,
            "title": text[after:title_end].strip() or "Tool",
            "end": _skip_eol(text, title_end + (3 if canonical else 0)),
        }
    if text.startswith("<<<", i):
        tail = text[i:]
        if any(marker.startswith(tail) for marker in CANONICAL):
            return {"pending": True}
    return None


def interrupted_thought_fence(text, start, literal, active):
    if active.get("type") != "thinking" or literal.get("kind") != "fence":
        return None
    match = re.match(r"^(`{3,}|~{3,})", text[start:])
    if not match:
        return None
    fence = match.group(0)
    end_marker = ""
    boundary = -1
    for candidate in ("<<<END_YAAM_THINK>>>", "<<<END_BDNF_THINK>>>"):
        found = text.find(f"\n{candidate}\n", start)
        if found >= 0 and found < literal["end"] and (boundary < 0 or found < boundary):
            boundary = found
            end_marker = candidate
    if boundary < 0:
        return None
    boundary += 1
    next_section = re.compile(
        r"^<<<(?:(?:YAAM|BDNF)_(?:THINK|TOOL:[^\n]*)|END_(?:YAAM|BDNF)_(?:THINK|TOOL))>>>\n?",
        re.M,
    )
    nxt = next_section.search(text, literal["end"])
    if nxt and nxt.group(0).strip() == end_marker:
        return None
    following = next_section.search(text, boundary + len(end_marker) + 1)
    if following and following.start() < literal["end"] and not following.group(0).startswith("<<<END_"):
        return boundary
    new_fence = re.compile(
        rf"^ {{0,3}}{re.escape(fence)}([a-z0-9_+#.-]{{1,80}})(?:[ \t]+[^\n]*)?[ \t]*$",
        re.I | re.M,
    )
    opening = new_fence.search(text, boundary + len(end_marker) + 1)
    if not opening or opening.start() >= literal["end"]:
        return None
    info = opening.group(0)[opening.group(0).find(fence) + len(fence):]
    if fence[0] == "`" and "`" in info:
        return None
    return boundary


def _without_listing_previews(chunks):
    """Hide legacy auto-images from file listings, without rewriting history.

    Older stream readers appended ![image](... "disk path") immediately after
    shell stdout. Only that exact signature, an adjacent listing command, and
    a full matching output line establish this legacy provenance. Authored
    Markdown, generated images and explicit preview results stay untouched.
    """
    shell_names = {"shell", "bash", "exec_command", "run_shell_command"}
    automatic_image = re.compile(
        r'\s*!\[image\]\((?:<[^>\n]+>|[^\s\n]+)\s+"([^"\n]+)"\)[ \t]*(?:\n|$)'
    )
    listing_command = re.compile(r"\brg\s+--files\b|(?:^|[\s;'\"])find\s|(?:^|[\s;'\"])ls(?:\s|$)")
    cleaned = []
    for index, chunk in enumerate(chunks):
        if chunk["type"] == "md" and index >= 2:
            command, result = chunks[index - 2:index]
            name = command.get("title", "").lower()
            if (command["type"] == result["type"] == "tool" and name in shell_names
                    and result.get("title", "").lower() == "result · " + name
                    and listing_command.search(command["text"])):
                lines = set(result["text"].splitlines())
                body = chunk["text"]
                while match := automatic_image.match(body):
                    if match[1] not in lines:
                        break
                    body = body[match.end():]
                chunk = {**chunk, "text": body}
        if chunk["type"] != "md" or chunk["text"].strip():
            cleaned.append(chunk)
    return cleaned


_HOOK_DENIAL = re.compile(r"^[ \t]*✗ \*\*PreToolUse blocked\*\*: (\S+) - [^\n]*(?:\n|$)", re.M)
_AUTH_RETRY_TITLE = re.compile(r"Error · (mcp__YAAM_\w+__\w+)")


def _without_hook_denials(chunks):
    """Hide the legacy copy of a denied call's error and mark auth retries.

    Qwen ACP turns once copied the native "PreToolUse blocked" notice into the
    answer, next to the tool's own "Error · <tool>" result. Only a line naming
    the tool whose error follows is hidden; saved history is not rewritten.
    A YAAM authentication challenge is a protocol step, not a failure: its
    result is marked so the renderer can describe it in the user's language.
    """
    cleaned = []
    for index, chunk in enumerate(chunks):
        if chunk["type"] == "md" and "PreToolUse blocked" in chunk["text"]:
            titles = [item.get("title", "") for item in chunks[index + 1:index + 3] if item["type"] == "tool"]

            def hidden(match):
                tool = match[1]
                return "" if titles[:1] == ["Error · " + tool] or titles == [tool, "Error · " + tool] else match[0]

            chunk = {**chunk, "text": _HOOK_DENIAL.sub(hidden, chunk["text"])}
            if not chunk["text"].strip():
                continue
        elif chunk["type"] == "tool" and _AUTH_RETRY_TITLE.fullmatch(chunk.get("title", "")):
            body = re.sub(r"^\s*(`{3,}|~{3,})[^\n]*\n", "", chunk["text"])
            if body.lstrip("`").startswith("YAAM_AUTH_CHALLENGE="):
                chunk = {**chunk, "note": "yaam-auth-retry"}
        cleaned.append(chunk)
    return cleaned


_PREVIEW = "\ue200visualize\ue202"


def _without_replaced_previews(chunks):
    """Show only the latest version of a page that show_html replaced.

    Calling show_html again with the same title in one answer replaces the
    page: its preview marker names the earlier path in "replaces". Only that
    exact earlier marker of the same transcript is hidden; saved history,
    literal examples and every other preview stay untouched.
    """
    found = []
    for index, chunk in enumerate(chunks):
        if chunk["type"] != "md" or _PREVIEW not in chunk["text"]:
            continue
        text, i = chunk["text"], 0
        while i < len(text):
            # Same reading order as parse_transcript: code, math and links are
            # literal, and a backslash escapes the next character.
            literal = literal_at(text, i)
            if not literal:
                i += 2 if text[i] == "\\" else 1
                continue
            if text.startswith(_PREVIEW, i) and text[literal["end"] - 1:literal["end"]] == "\ue201":
                try:
                    payload = json.loads(text[i + len(_PREVIEW):literal["end"] - 1])
                except ValueError:
                    payload = None
                if isinstance(payload, dict) and isinstance(payload.get("path"), str):
                    found.append((index, i, literal["end"], payload))
            i = max(literal["end"], i + 1)
    replaced = {payload["replaces"] for *_, payload in found if isinstance(payload.get("replaces"), str)}
    hidden = [(index, start, end) for index, start, end, payload in found if payload["path"] in replaced]
    if not hidden:
        return chunks
    cleaned = [dict(chunk) for chunk in chunks]
    for index, start, end in reversed(hidden):
        text = cleaned[index]["text"]
        cleaned[index]["text"] = text[:start] + text[end:]
    return [chunk for chunk in cleaned if chunk["type"] != "md" or chunk["text"].strip()]


def _without_grok_hook_copies(chunks):
    """Repair the exact legacy hook JSON copied into both answer and result.

    Only adjacent, complete, identical objects with the Grok hook schema and
    matching Result title establish this old transport bug. Standalone JSON,
    authored examples, actual tool results and incomplete streams stay intact.
    The saved transcript itself remains unchanged.
    """
    def hook_object(body):
        body = body.strip()
        if not body.startswith("{") or len(body) > 32768:
            return None
        try:
            value = json.loads(body)
        except (ValueError, RecursionError):
            return None
        if (not isinstance(value, dict)
                or set(value) - {"sessionUpdate", "event_name", "tool_name", "count", "sessionId", "type"}
                or not isinstance(value.get("type"), str)
                or not value["type"].startswith("hook_")
                or value.get("sessionUpdate") != value["type"]
                or not all(isinstance(value.get(key), str) and value[key]
                           for key in ("event_name", "tool_name", "sessionId"))):
            return None
        return value

    cleaned = []
    for chunk in chunks:
        if chunk["type"] == "tool" and chunk.get("complete") and cleaned and cleaned[-1]["type"] == "md":
            event = hook_object(cleaned[-1]["text"])
            if event and chunk.get("title") == "Result · " + event["tool_name"]:
                body = chunk["text"].strip()
                fence = re.fullmatch(r"(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n\1", body)
                if hook_object(fence[2] if fence else body) == event:
                    cleaned.pop()
                    continue
        cleaned.append(chunk)
    return cleaned


def _without_codex_collab_copies(chunks):
    """Hide a legacy wait envelope only when it duplicates the preceding report.

    Require the exact completed-single-child schema, the matching receiver UUID
    and the full, adjacent message. Literal examples, tool results, partial
    objects and other JSON remain visible. Saved transcripts are not rewritten.
    """
    decoder = json.JSONDecoder()
    cleaned = []
    for chunk in chunks:
        if chunk["type"] != "md" or '"agentsStates"' not in chunk["text"]:
            cleaned.append(chunk)
            continue
        text, i, spans = chunk["text"], 0, []
        while i < len(text):
            literal = literal_at(text, i)
            if literal:
                i = max(literal["end"], i + 1)
                continue
            if text[i] == "\\":
                i += 2
                continue
            if text[i] != "{" or i < 2 or text[i - 2:i] != "\n\n":
                i += 1
                continue
            try:
                value, end = decoder.raw_decode(text, i)
            except (ValueError, RecursionError):
                i += 1
                continue
            if not isinstance(value, dict) or set(value) != {"agentsStates", "receiverThreadIds"}:
                i = end
                continue
            states, receivers = value["agentsStates"], value["receiverThreadIds"]
            if not isinstance(states, dict) or len(states) != 1:
                i = end
                continue
            ident, state = next(iter(states.items()))
            if (not isinstance(ident, str) or not re.fullmatch(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}", ident)
                    or receivers != [ident] or not isinstance(state, dict)
                    or set(state) != {"status", "message"} or state["status"] != "completed"
                    or not isinstance(state["message"], str) or not state["message"].strip()):
                i = end
                continue
            message, before = state["message"].strip(), text[:i].rstrip()
            start = len(before) - len(message)
            if (before.endswith(message) and (start == 0 or before[start - 1] == "\n")
                    and (end == len(text) or text[end:].startswith("\n\n") or not text[end:].strip())):
                spans.append((i, end))
            i = end
        for start, end in reversed(spans):
            text = text[:start] + text[end:]
        cleaned.append({**chunk, "text": text} if spans else chunk)
    return cleaned


def _clean_transcript_chunks(chunks):
    return _without_replaced_previews(_without_listing_previews(
        _without_hook_denials(_without_codex_collab_copies(_without_grok_hook_copies(chunks)))))


def parse_transcript(source, *, source_ranges=False, timeline=False):
    """Split a marked transcript into md / thinking / tool chunks."""
    text = _normalize(source)
    chunks = []
    active = {"type": "md"}
    start = 0
    i = 0
    range_cursor = 0
    range_units = 0
    original_cursor = 0
    boundaries = []
    literal_ends = []
    plain_end = True
    # Wrapped legacy JSON has no direct source slices. Normalized CRLF/CR
    # transcripts do: count their original UTF-16 units as each chunk is read.
    locate = (source_ranges or timeline) and isinstance(source, str) and source.replace('\r\n', '\n').replace('\r', '\n') == text

    def source_offset(position):
        nonlocal range_cursor, range_units, original_cursor
        if source == text:
            range_units += len(text[range_cursor:position].encode('utf-16-le', 'surrogatepass')) // 2
            range_cursor = position
        else:
            while range_cursor < position:
                char = source[original_cursor]
                original_cursor += 1
                range_units += 2 if ord(char) > 0xffff else 1
                if char == '\r' and source[original_cursor:original_cursor+1] == '\n':
                    original_cursor += 1
                    range_units += 1
                range_cursor += 1
        return range_units

    def finish():
        if timeline:
            # Reuse the protocol/literal grammar, including open code fences,
            # rather than looking for marker-shaped strings in the renderer.
            return {'boundaries': boundaries, 'idle': active['type'] == 'md' and not text[start:].strip(),
                    'plainEnd': locate and active['type'] == 'md' and plain_end,
                    'literalEnds': literal_ends}
        cleaned = _clean_transcript_chunks(chunks)
        if locate:
            for chunk in cleaned:
                span = chunk.pop('_source_span', None)
                if span and text[span[0]:span[1]] == chunk['text']:
                    chunk['sourceRange'] = {'start': span[2], 'end': span[3]}
        return cleaned

    def flush(end, complete):
        if timeline:
            return
        body = text[start:end]
        if active["type"] != "md" or body.strip():
            item = {**active, "text": body, "complete": complete}
            if locate:
                item['_source_span'] = (start, end, source_offset(start), source_offset(end))
            chunks.append(item)

    while i < len(text):
        literal = literal_at(text, i)
        if literal:
            boundary = interrupted_thought_fence(text, i, literal, active)
            if boundary is None:
                i = literal["end"]
                if timeline and locate and active['type'] == 'md':
                    if i < len(text):
                        literal_ends.append(source_offset(i))
                    else:
                        plain_end = False
                continue
            i = boundary
        if i < len(text) and text[i] == "\\":
            i += 2
            continue
        marker = protocol_at(text, i)
        if not marker:
            i += 1
            continue
        if marker.get("pending"):
            plain_end = False
            flush(i, active["type"] == "md")
            return finish()
        if marker.get("closing"):
            if marker["type"] == active["type"]:
                flush(i, True)
                active = {"type": "md"}
                start = marker["end"]
            else:
                flush(i, active["type"] == "md")
                start = marker["end"]
            if locate:
                boundaries.append(source_offset(marker["end"]))
        else:
            flush(i, active["type"] == "md")
            if locate:
                boundaries.append(source_offset(i))
            active = {"type": "tool", "title": marker.get("title") or "Tool"} if marker["type"] == "tool" else {"type": "thinking"}
            start = marker["end"]
        i = marker["end"]
    flush(len(text), active["type"] == "md")
    return finish()


def answer_text(source):
    return "".join(chunk["text"] for chunk in parse_transcript(source) if chunk["type"] == "md").strip()


def parse_payload(payload):
    text = payload.get("text") if isinstance(payload, dict) else payload
    chunks = parse_transcript(text)
    return {"ok": True, "chunks": chunks, "answer": answer_text(text)}


def parse_command_help(text):
    """Parse CLI `--help` / `/help` listings into slash-command records."""
    from engine.slash import parse_help
    return parse_help(text)


def main(argv=None):
    arguments = list(sys.argv[1:] if argv is None else argv)
    if arguments:
        raise SystemExit("transcript parser reads one JSON object per stdin line")
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            payload = json.loads(line)
        except json.JSONDecodeError:
            payload = {"text": line}
        json.dump(parse_payload(payload), sys.stdout, ensure_ascii=False)
        sys.stdout.write("\n")
        sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
