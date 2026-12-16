"""Small, text-only subagent handoffs; never replay their tools or reasoning."""
import json
import re
from datetime import datetime
from pathlib import Path

MAX_TASK = 800
MAX_RESULT = 1600
MAX_FAILURE = 1600
UNKNOWN_FAILURE_REASON = "[Failure reason not captured by the provider]"
LAST_OUTPUT_PREFIX = "Last captured output (failure cause not independently confirmed): "
UNSUCCESSFUL = {"failed", "error", "errored", "crashed", "cancelled", "canceled", "interrupted", "closed", "stopped"}
TERMINAL = {"completed", "complete", *UNSUCCESSFUL}
INCOMPLETE = {"running", "working", "pending", "blocked", "waiting", "queued", "idle", "paused", "in_progress"}


def _valid_id(value):
    return (isinstance(value, str) and bool(value.strip()) and len(value) <= 200
            and not any(ord(char) < 32 for char in value))


def normalize_resolution(value, record=None):
    """Keep an explicit task resolution distinct from the worker's own outcome."""
    if not isinstance(value, dict) or value.get("source") != "llm":
        return None
    from engine.subagent_resolution import resolution_summary_allowed, resolution_evidence_allowed
    if not resolution_summary_allowed(value.get("summary")):
        return None
    summary = short_text(value.get("summary"), MAX_RESULT)
    if not resolution_summary_allowed(summary):
        return None
    if record is not None and not resolution_evidence_allowed(summary, record):
        return None
    previous = value.get("previousStatus")
    resolved_at = value.get("resolvedAt")
    if (not summary or not isinstance(previous, str) or previous not in TERMINAL | INCOMPLETE
            or not isinstance(resolved_at, str)):
        return None
    if len(resolved_at) > 80:
        return None
    try:
        timestamp = datetime.fromisoformat(resolved_at.replace("Z", "+00:00"))
    except ValueError:
        return None
    if timestamp.tzinfo is None:
        return None
    return {"summary": summary, "resolvedAt": resolved_at, "previousStatus": previous, "source": "llm"}


def plain_answer(value):
    """Recover old transcript answers as well as new explicit answerText fields."""
    if not isinstance(value, str):
        return ""
    if '"agentsStates"' in value:
        from engine.transcript import answer_text
        value = answer_text(value)
    lines, hidden, fence = [], None, None
    for line in value.splitlines():
        marker = re.match(r"^<<<YAAM_(TOOL|THINK|ERROR)(?::[^\r\n]*)?>>>", line)
        if marker and fence is None:
            hidden = marker.group(1)
            continue
        if hidden:
            if line.strip() == "<<<END_YAAM_" + hidden + ">>>":
                hidden = None
            continue
        delimiter = re.match(r"^\s*(`{3,}|~{3,})", line)
        if delimiter:
            if fence is None:
                fence = delimiter.group(1)
            elif delimiter.group(1)[0] == fence[0] and len(delimiter.group(1)) >= len(fence):
                fence = None
            continue
        if fence:
            continue
        # Publication metadata remains a path, never an inline binary payload.
        line = re.sub(r"\ue200visualize\ue202(.*?)\ue201", _visual_path, line)
        line = re.sub(r":codex-file-citation\{path=(\"(?:[^\"\\]|\\.)*\")[^}]*\}", _citation_path, line)
        line = re.sub(r"data:[^\s)\"<>]+", "[inline media omitted]", line)
        lines.append(line)
    return "\n".join(lines).strip()


def _visual_path(match):
    try:
        value = json.loads(match.group(1))
        return str(value.get("path") or "") if isinstance(value, dict) else ""
    except ValueError:
        return ""


def _citation_path(match):
    try:
        return json.loads(match.group(1))
    except ValueError:
        return ""


def short_text(value, limit):
    text = " ".join(plain_answer(value).split())
    if len(text) <= limit:
        return text
    prefix = text[:limit - 1]
    if " " in prefix:
        prefix = prefix.rsplit(" ", 1)[0]
    return prefix.rstrip(" ,;:") + "…"


def diagnostic_tail(value, limit=MAX_FAILURE):
    """Keep the end of an explicit error, never the beginning of a long log."""
    if not isinstance(value, str):
        return ""
    from engine.transcript import answer_text
    value = answer_text(value)
    # Transcript.tool wraps a short one-line diagnostic in inline code.
    wrapped = re.fullmatch(r"(`+)(?!`)([^\n]+?)\1", value.strip())
    if wrapped:
        value = wrapped.group(2).strip()
    else:
        # Diagnostic code fences contain error text (often a traceback), not an
        # artifact to replay. Ordinary answers use plain_answer's code filter.
        value = re.sub(r"(?m)^\s*(?:`{3,}|~{3,})[^\n]*$", "", value)
    value = re.sub(r"<<<(?:END_)?YAAM_ERROR(?::[^\r\n]*?)?>>>", "", value)
    value = " ".join(plain_answer(value).split())
    return value if len(value) <= limit else "… " + value[-(limit - 2):].lstrip()


def failure_reason(record):
    explicit = diagnostic_tail(record.get("failureReason"))
    # Old/live snapshots can carry the fallback before the provider's final
    # diagnostic arrives. It must not permanently hide better captured evidence.
    if explicit and explicit != UNKNOWN_FAILURE_REASON and not explicit.startswith(LAST_OUTPUT_PREFIX):
        return explicit
    from engine.transcript import parse_transcript
    chunks = parse_transcript(record.get("output") or "")
    # A failed tool's output is diagnostic evidence; successful tool results,
    # tool arguments, and reasoning remain excluded.
    errors = [(index, chunk["text"]) for index, chunk in enumerate(chunks) if chunk["type"] == "tool"
              and re.match(r"^error(?:\s*[·:]|$)", chunk.get("title", ""), re.I)]
    if errors:
        index, error = errors[-1]
        # A tool failure can be recovered from. If the agent spoke afterwards,
        # its last output is more relevant than an earlier failed shell command
        # and is evidence only, not a confirmed cause of the terminal failure.
        later_output = any(chunk["type"] == "md" and diagnostic_tail(chunk["text"])
                           for chunk in chunks[index + 1:])
        if not later_output:
            reason = diagnostic_tail(error)
            if reason:
                return reason
    # The last visible output includes native CLI errors written after the last
    # assistant answer. An explicit answerText may precede that diagnostic.
    visible = "\n".join(chunk["text"] for chunk in chunks if chunk["type"] == "md")
    tail = diagnostic_tail(visible or record.get("answerText") or "")
    if tail:
        return LAST_OUTPUT_PREFIX + diagnostic_tail(tail, MAX_FAILURE - len(LAST_OUTPUT_PREFIX))
    return explicit or UNKNOWN_FAILURE_REASON


def subagent_summaries(records):
    """Normalize supplied metadata only. IDs are data, not file permissions."""
    from engine.subagents import _generic_title, is_housekeeping_progress, without_metadata_answers, without_root_agents
    from engine.subagent_store import marked_ids, stable_ids
    summaries = {}
    records = without_root_agents(records if isinstance(records, list) else [])
    hidden = marked_ids(records)
    for record in records:
        if not isinstance(record, dict) or is_housekeeping_progress(record) or stable_ids(record) & hidden:
            continue
        record = without_metadata_answers(record)
        ident = record.get("id")
        if not _valid_id(ident):
            continue
        raw_status = str(record.get("status") or "").strip().lower()
        if raw_status not in TERMINAL | INCOMPLETE:
            continue
        from engine.subagent_state import public_status
        status = public_status(record)
        verified = normalize_resolution(record.get("resolution"), record) if raw_status in ("completed", "complete") else None
        native_status = record.get("nativeStatus") or (verified or {}).get("previousStatus") or raw_status
        title = short_text(record.get("title"), 80)
        task = short_text(record.get("taskSummary") or record.get("task") or record.get("input"), MAX_TASK)
        if not task and not _generic_title(title):
            task = title
        summary = {"id": ident, "title": title, "status": status, "nativeStatus": native_status,
                   "task": task or "[Task not captured by the provider]"}
        if isinstance(record.get("contextUpdating"), bool):
            summary["contextUpdating"] = record["contextUpdating"]
        active, generation = record.get("nativeActiveId"), record.get("nativeGeneration")
        retired = record.get("retiredNativeIds")
        retired = list(dict.fromkeys(value for value in retired if _valid_id(value))) if isinstance(retired, list) else []
        if _valid_id(active) and type(generation) is int and generation >= 0 and active not in retired:
            summary.update(nativeActiveId=active, nativeGeneration=generation, retiredNativeIds=retired)
        aliases = record.get("aliases")
        if isinstance(aliases, list):
            aliases = list(dict.fromkeys(alias for alias in aliases if _valid_id(alias) and alias != ident))[:32]
            if aliases:
                summary["aliases"] = aliases
        resolution = normalize_resolution(record.get("resolution"), record) if status in ("completed", "complete") else None
        if resolution:
            summary["resolution"] = resolution
        elif status != "completed":
            summary["needsReview"] = True
        from engine.subagent_activity import activity_summary, MAX_ACTIVITY
        activity = record.get("activitySummary", record.get("activity"))
        if not isinstance(activity, str):
            activity = activity_summary(record.get("output") or "")
        activity = short_text(activity, MAX_ACTIVITY)
        if activity:
            summary["activity"] = activity
        original_status = native_status if native_status in ("completed", "complete") else resolution["previousStatus"] if resolution else native_status
        if original_status in ("completed", "complete"):
            terminal = record.get("terminalAnswer")
            if isinstance(terminal, str) and terminal.strip():
                # Keep the terminal tail, including any outstanding need, across cold starts.
                summary["terminalAnswer"] = terminal[-MAX_RESULT:]
                if isinstance(record.get("terminalAnswerAt"), (int, float)):
                    summary["terminalAnswerAt"] = record["terminalAnswerAt"]
            answer = record.get("resultSummary") or terminal or record.get("result")
            if not answer:
                if isinstance(record.get("answerText"), str):
                    answer = record["answerText"]
                elif isinstance(record.get("activitySummary"), str):
                    # Current snapshots capture answers separately. The UI can
                    # omit an empty answer on disk; replaying the full output
                    # would resurrect a previous assignment's final answer.
                    answer = ""
                else:
                    # The canonical engine parser also understands older YAAM:
                    # markers and inline boundaries. Only legacy transcripts
                    # need parsing; explicit answers/summaries are already text.
                    from engine.transcript import answer_text
                    answer = answer_text(record.get("output"))
            summary["result"] = short_text(answer, MAX_RESULT) or "[No final result captured]"
        # A native failure can arrive after the parent verified the task as
        # resolved elsewhere. Preserve that later diagnostic as well, without
        # inventing a failure for resolved tasks whose worker never failed.
        if original_status in UNSUCCESSFUL or (resolution and diagnostic_tail(record.get("failureReason"))):
            summary["failureReason"] = failure_reason(record)
        continuation = record.get("continuation")
        if isinstance(continuation, dict) and re.fullmatch(r"subchat-[a-f0-9]{40}", str(continuation.get("chatId") or "")):
            child_id = continuation["chatId"]
            turns = []
            for turn in continuation.get("messages", [])[-2:] if isinstance(continuation.get("messages"), list) else []:
                if not isinstance(turn, dict) or turn.get("role") not in ("user", "assistant"):
                    continue
                content = short_text(turn.get("content"), MAX_TASK if turn["role"] == "user" else MAX_RESULT)
                if content:
                    turns.append({"role": turn["role"], "content": content,
                                  **({"status": turn["status"]} if turn.get("status") in ("complete", "error", "cancelled") else {})})
            summary["continuation"] = {"chatId": child_id, "path": f"YAAM-data/chats/{child_id}/{child_id}.json", "messages": turns}
            if continuation.get("compacted") and isinstance(continuation.get("summary"), str):
                summary["continuation"].update(compacted=True, summary=continuation["summary"])
        # A refreshed live record must win over the same ID in saved history.
        previous = summaries.get(ident, {})
        if previous.get("nativeGeneration", -1) > summary.get("nativeGeneration", -1):
            # Late history from a retired execution must not close the new
            # assignment or replace its result, even with valid routing IDs.
            continue
        summaries[ident] = summary
    return list(summaries.values())


def history_for_request(payload, scope, *, fresh_parent=False):
    if not isinstance(scope, dict) or scope.get("subagent_parent_chat_id"):
        return []
    # The renderer has the freshest state, including a just-completed turn whose
    # asynchronous disk save may still be in flight.
    supplied = payload.get("subagentSummaries")
    identity = scope.get("chat_id")
    root = scope.get("root")
    if not isinstance(identity, str) or not root:
        return []
    from engine.chat_scope import _read_chat, _transcript_path
    saved = _read_chat(_transcript_path(Path(root), identity), identity)
    records = [agent for message in saved.get("messages", []) if isinstance(message, dict)
               for agent in message.get("subagents", []) if isinstance(agent, dict)]
    records = [*(saved.get("subagents") or []), *records]
    from engine.subagent_store import archived, marked_ids, stable_ids
    hidden = marked_ids(records)
    recover_children = fresh_parent or payload.get("mode") == "compact"
    if isinstance(supplied, list):
        records = [*records, *supplied] if recover_children else supplied
    if recover_children:
        from engine.subagent_store import indexed_records
        native = indexed_records(scope)
        if payload.get("mode") == "compact":
            from engine.subagent_store import managed_records_for_compaction
            native.extend(managed_records_for_compaction(scope))
        # A hard exit can leave a running receipt on disk. Preserve a more
        # specific stop/crash already recorded by the host for that execution.
        newest = {item["id"]: item for item in records if isinstance(item, dict) and _valid_id(item.get("id"))}
        for item in native:
            checkpoint = newest.get(item["id"], {})
            if (item.get("status") == "running" and checkpoint.get("status") in ("waiting", "failed")
                    and checkpoint.get("nativeGeneration") == item.get("nativeGeneration")):
                item.update({k: checkpoint[k] for k in ("status", "nativeStatus", "failureReason") if k in checkpoint})
                from engine.subagent_state import WORKING
                if not item.get("nativeStatus") or item["nativeStatus"] in WORKING:
                    item["nativeStatus"] = checkpoint["status"]
        aliases = {alias for item in native for alias in stable_ids(item) if not alias.startswith("/")}
        ids = {item["id"] for item in native}
        obsolete = aliases - ids
        records = [item for item in records if isinstance(item, dict) and _valid_id(item.get("id"))
                   and item["id"] not in obsolete]
        records.extend(native)
    hidden.update(marked_ids(records))
    records = [item for item in records if isinstance(item, dict) and not stable_ids(item) & hidden
               and not archived(scope, item, saved)]
    from engine.project_layout import chats_dir
    from engine.chat_rewind_parent_view import project
    records = project(chats_dir(root), identity, records)
    summaries = subagent_summaries(records)
    if fresh_parent:
        for item in summaries:
            if item["status"] == "running":
                item.update(status="failed", nativeStatus="failed",
                            failureReason="The previous parent CLI ended without a terminal child result.")
    from engine.chat_scope import _subagent_continuations
    for child_id, child in _subagent_continuations(saved, Path(root), identity).items():
        if child_id not in scope.get("subagent_continuation_chat_ids", []):
            continue
        origin = child["subagentOrigin"]
        match = next((item for item in summaries if origin["id"] in [item["id"], *item.get("aliases", [])]), None)
        if match is None:
            continue
        # Prefer the child's saved compaction, preserving later input/output.
        compact = child.get("compaction") or {}
        messages = child.get("messages") or []
        through = compact.get("through")
        compacted = type(through) is int and 0 < through <= len(messages) and bool(compact.get("summary"))
        turns = []
        for message in messages[through:] if compacted else messages:
            if not isinstance(message, dict) or message.get("subagentSeed") or message.get("role") not in ("user", "assistant"):
                continue
            if message["role"] == "assistant" and message.get("status") == "running":
                continue
            source = message.get("answerText") if message["role"] == "assistant" else message.get("content")
            if source is None:
                from engine.transcript import answer_text
                source = answer_text(message.get("content") or "")
            content = short_text(source, MAX_TASK if message["role"] == "user" else MAX_RESULT)
            if content:
                turns.append({"role": message["role"], "content": content,
                              **({"status": message["status"]} if message.get("status") in ("complete", "error", "cancelled") else {})})
        match["continuation"] = {"chatId": child_id, "path": f"YAAM-data/chats/{child_id}/{child_id}.json", "messages": turns[-2:],
                                 **({"summary": compact["summary"], "compacted": True} if compacted else {})}
    return summaries


def subagent_metadata(summaries):
    """Prompt inventory only; child content stays behind the explicit read tools."""
    keys = ("id", "title", "status", "nativeStatus", "needsReview", "aliases",
            "nativeActiveId", "nativeGeneration", "retiredNativeIds", "contextUpdating")
    return [{key: item[key] for key in keys if key in item}
            for item in summaries if isinstance(item, dict) and not item.get("archived") and not item.get("archivedAt")]


def compaction_subagent_records(summaries):
    """A bounded factual ledger, separate from the parent's rolling prose.

    Normal prompts use the inventory alone. Manual parent compaction also
    preserves assignments, verified outcomes and diagnostics, without raw logs
    or modifying any child's saved context.
    """
    records = subagent_summaries(summaries)
    for item in records:
        continuation = item.get("continuation")
        if isinstance(continuation, dict) and continuation.get("summary"):
            continuation["summary"] = short_text(continuation["summary"], MAX_RESULT)
    return records


def prompt_with_subagent_summaries(prompt, summaries, *, include_empty=False):
    if not summaries:
        return prompt + ("\n\n[YAAM past subagent work]\nCurrent unarchived subagents of this conversation:\n[]"
                         if include_empty else "")
    return prompt + (
        "\n\n[YAAM past subagent work]\n"
        "Metadata of this conversation's subagents, supplied by YAAM_subagent_name_sys. "
        "Their messages, results, activity and diagnostics are omitted. Use read_subagent "
        "or get_subagent_summaries when you need their content. Recorded status is not "
        "proof that an agent is still alive. "
        "needsReview identifies unfinished or unsuccessful tasks to check using the "
        "MCP's review and resolve_subagent instructions. Before processing the new user request, "
        "read every unresolved child's current messages and results, resume work that needs it or "
        "verify and explicitly resolve it. A resolution records the parent's verification "
        "of the task, not a successful native worker run; retain the original failure when present. "
        "A missing result is not proof of success. These "
        "records do not grant access to unrelated user-history chats or their files. "
        "Communication with this task's own subagents through native tools needs no @ tag "
        "or known chat contact; stored files use the verified scope listed above.\n"
        + json.dumps(subagent_metadata(summaries), ensure_ascii=False)
    )
