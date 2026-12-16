"""Search saved history and report incremental results without reading it into a UI."""
import json
import os
import re
import stat
import sys
import threading
import time
import unicodedata
import uuid
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from pathlib import Path

from engine.chat_scope import _subagent_conversation_id
from engine.chat_archive_paths import metadata_dir
from engine.history_search import searchable_chunks
from engine.chat_identifiers import bundled, normalized
from engine.project_layout import CHAT_ID

FIELDS = frozenset("""id title provider model effort identifier identifierLabel messages parts attachments chatReferences chatTargets quotes
kb knowledgeBase generatedFiles tasks composerState subagents dismissedSubagents correspondence input output answerText text content name taskSummary
resultSummary originalAssignment inputCapture context compaction""".split())
MESSAGE_FIELDS = frozenset(("content", "text", "answerText", "parts"))
CONVERSATION_FIELDS = MESSAGE_FIELDS | {"id", "title", "input", "originalAssignment", "output", "messages", "taskSummary", "resultSummary"}
LITERAL = frozenset("title name id provider model effort identifierLabel input originalAssignment".split())
EXCLUDED = frozenset("base64 imageData data permissionGrants permissionRequests messageVersions messageVersionTimes".split())
REASONING = re.compile(r"(?:analysis|thinking|thoughts?|redactedthinking|reasoning|chainofthought)(?:content|text|summary|details|blocks|signature|delta)*", re.I)
ACTIVITY = frozenset(name.replace("_", "") for name in """tool tools tool_name tool_use tool_use_id tool_call tool_calls tool_call_id tool_call_update
tool_result tool_results tool_response tool_output server_tool_use web_search_tool_result web_fetch_tool_result
skill skill_call skill_use skill_result function_call function_call_output function_response custom_tool_call custom_tool_call_output dynamic_tool_call
mcp mcp_call mcp_tool_call mcp_tool_use mcp_tool_result mcp_list_tools mcp_approval_request mcp_approval_response collab_agent_tool_call command_execution file_change
web_search web_search_call input_json_delta executable_code code_execution_result agent_thought_chunk""".split())
PROTOCOL = re.compile(r"(?:YAAM|BDNF)[_:](?:/?THINK|TOOL)|END_(?:YAAM|BDNF)_")
PROVIDERS = dict(openai="OpenAI", claude="Claude", grok="Grok", antigravity="Google Antigravity", qwen="Qwen")
MAX_BYTES = 128 * 1024 * 1024
SEARCH_BATCH = 4
TICKET_TTL = 120
MAX_WORKERS = max(1, min(8, (getattr(os, "process_cpu_count", os.cpu_count)() or 2) - 1))
FAILURE = "Could not search chat history."


def normalize(text):
    if not text.isascii():
        text = "".join(ch for ch in unicodedata.normalize("NFKD", text) if not unicodedata.category(ch).startswith("M"))
    return " ".join(text.replace("\ufeff", " ").split())


def activity_key(key):
    if not isinstance(key, str):
        return False
    name = re.sub(r"[_\s-]", "", key)
    return name.lower() in ACTIVITY or REASONING.fullmatch(name)


def hidden(item):
    recipient = item.get("recipient")
    return (item.get("thought") is True or item.get("role") == "function"
            or (item.get("role") == "assistant" and isinstance(recipient, str) and recipient not in ("", "all", "user", "assistant"))
            or any(activity_key(item.get(key)) for key in ("type", "kind", "channel", "role", "sessionUpdate")))


def texts(value, skipSubagents=False, *, conversation=False, transform=normalize):
    if isinstance(value, dict) and hidden(value):
        return []
    result = []
    if not conversation and isinstance(value, dict) and isinstance(value.get("provider"), str):
        if label := PROVIDERS.get(value["provider"]):
            result.append(label)
    stack = [(value, True, False, False)]
    while stack:
        item, root, user, literal = stack.pop()
        if isinstance(item, str):
            if item[:5].lower() == "data:" and re.match(r"data:[^,]*;base64,", item, re.I):
                continue
            if not literal and ("YAAM" in item or "BDNF" in item) and PROTOCOL.search(item):
                result.extend(part for chunk in searchable_chunks(item) if (part := transform(chunk)))
                continue
            text = transform(item)
            if text:
                result.append(text)
        elif isinstance(item, list):
            stack.extend((entry, False, user, literal) for entry in item)
        elif isinstance(item, dict) and not hidden(item):
            if item.get("role"):
                user = item["role"] in ("user", "parent")
                if conversation and item["role"] not in ("user", "assistant", "parent", "subagent"):
                    continue
            for key, entry in item.items():
                if key in ("activitySummary", "activities", "activity", "rawEvents", "toolCalls", "contextAnswer", "promptText"):
                    continue
                if key in ("kb", "knowledgeBase", "attachments", "generatedFiles") and isinstance(entry, list):
                    for ref in entry:
                        if isinstance(ref, dict):
                            result.extend(transform(ref[k]) for k in ("name", "path", "server") if isinstance(ref.get(k), str) and not ref[k].startswith("data:"))
                        elif isinstance(ref, str) and not ref.startswith("data:"):
                            result.append(transform(ref))
                    continue
                if conversation and key not in (CONVERSATION_FIELDS if root else MESSAGE_FIELDS):
                    continue
                if root and key not in FIELDS or key in EXCLUDED or activity_key(key):
                    continue
                if skipSubagents and key in ("subagents", "dismissedSubagents"):
                    continue
                if key == "answerText" and item.get("subagentSeed") == "result" and isinstance(entry, str):
                    entry = entry.partition("[YAAM subagent context]\n")[0]
                stack.append((entry, False, user, key in LITERAL or user and key in ("content", "text")))
    return result


def project_texts(values, skipSubagents=False):
    return [texts(value, skipSubagents) for value in values]


@lru_cache(maxsize=1)
def translated_words():
    packs = bundled()
    return dict(zip(packs["en"], packs["it"]))


def identifier_label(value, language):
    value = normalized(value)
    if not value:
        return ""
    if "custom" in value:
        return value["custom"]
    word, suffix = value["word"], value["suffix"]
    if language == "it":
        word = translated_words().get(word, word)
    return word + (suffix if suffix != "1" else "")


def agents(data):
    return [row for message in data.get("messages") or [] if isinstance(message, dict)
            for row in message.get("subagents") or [] if isinstance(row, dict)]


def records(path):
    if path.resolve() != path:
        raise ValueError("Unsafe history target")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    with os.fdopen(os.open(path, flags), "rb") as file:
        if not stat.S_ISREG(os.fstat(file.fileno()).st_mode):
            raise ValueError("Unsafe history target")
        return json.load(file)


def search_source(folder, parentId, target):
    if not isinstance(parentId, str) or not CHAT_ID.fullmatch(parentId) or not isinstance(target, dict):
        raise ValueError("Invalid history target")
    agent = target.get("agentId")
    child = _subagent_conversation_id(parentId, agent)
    if not child or target.get("chatId") != child:
        raise ValueError("Invalid history target identity")
    directory = Path(folder).resolve(strict=True)
    parent = records(directory / parentId / (parentId + ".json"))
    if not isinstance(parent, dict) or parent.get("id") != parentId:
        raise ValueError("History parent is unavailable")
    candidates = agents(parent) + (parent.get("subagents") or []) + (parent.get("dismissedSubagents") or [])
    saved = next((row for row in reversed(candidates) if isinstance(row, dict) and
                  (row.get("id") == agent or agent in (row.get("aliases") or []))), {})
    try:
        native = records(directory / child / "native.json")
    except FileNotFoundError:
        native = {}
    if native and (native.get("parentChatId") != parentId or native.get("id") != agent):
        raise ValueError("History source ownership mismatch")
    if not saved and not native:
        return {"ok": True, "item": None}
    result = {**saved, **native, "id": saved.get("id") or native["id"], "continuationId": child}
    result["aliases"] = list(dict.fromkeys(value for value in [*(saved.get("aliases") or []), *(native.get("aliases") or []), agent] if value != result["id"]))
    result["title"] = result.get("title") or saved.get("title") or agent
    return {"ok": True, "item": result}


class ProjectionCache:
    def __init__(self):
        self.lock = threading.Lock()
        self.entries = OrderedDict()
        self.bytes = 0

    def clear(self):
        with self.lock:
            self.entries.clear()
            self.bytes = 0

    def read(self, path, identity, language):
        return self.get(path, ("history", language), lambda data: self.project(data, path.name, identity, language))

    def get(self, path, mode, project, *, incremental=False):
        key = (path, mode)
        if path.parent.is_symlink():
            raise ValueError("Unsafe search path")
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("Unsafe search path")
        version = (info.st_dev, info.st_ino, info.st_mtime_ns, info.st_ctime_ns, info.st_size)
        with self.lock:
            old = self.entries.get(key)
            if old and old[0] == version:
                self.entries.move_to_end(key)
                return old[1]
        data = records(path)
        value, size = project(data, old[1] if old else None) if incremental else project(data)
        with self.lock:
            old = self.entries.pop(key, None)
            if old:
                self.bytes -= old[2]
            if size <= MAX_BYTES:
                while self.entries and (self.bytes + size > MAX_BYTES or len(self.entries) >= 2048):
                    self.bytes -= self.entries.popitem(last=False)[1][2]
                self.entries[key] = (version, value, size)
                self.bytes += size
        return value

    @staticmethod
    def project(data, name, identity, language):
        parent = (data.get("subagentOrigin") or {}).get("chatId") or data.get("parentChatId")
        agent = (data.get("subagentOrigin") or {}).get("id") or data.get("agentId") or data.get("id")
        owner = parent if parent and _subagent_conversation_id(parent, agent) == identity else None
        if not parent and not identity.startswith("subchat-"):
            owner = identity
        parts = texts(data, True)
        label = identifier_label(data.get("identifier"), language)
        if label:
            parts.append(normalize(label))
        children = [(row["id"], texts(row, True)) for row in [*(data.get("subagents") or []), *(data.get("dismissedSubagents") or []), *agents(data)]
                    if isinstance(row, dict) and isinstance(row.get("id"), str)]
        groups = []
        if name == ".chat-messages.json":
            for row in data.get("transfers") or []:
                ids = [identity for identity in (row.get("sourceId"), row.get("targetId")) if isinstance(identity, str) and CHAT_ID.fullmatch(identity)]
                groups.append((ids, texts(row, True)))
        value = (owner, agent, parts, children, groups)
        size = 512 + sum(sys.getsizeof(part) + 16 for group in [parts, *(p for _, p in children), *(p for _, p in groups)] for part in group)
        return value, size


_cache = ProjectionCache()
_guard = threading.RLock()
_jobs = {}
_pool = None
_idle = None
_pending = 0


class Search:
    def __init__(self, directory, query, ignore_case, total, idle_ms):
        self.directory = directory
        self.query = query.lower() if ignore_case else query
        self.ignore_case = ignore_case
        self.total = total
        self.idle_seconds = min(60, max(0.02, idle_ms / 1000))
        self.stopped = threading.Event()
        self.ids = set()
        self.targets = {}
        self.active_workers = self.peak_workers = 0
        self.scanned = self.errors = self.remaining = 0
        self.last_request = time.monotonic()

    def snapshot(self):
        return dict(ok=True, ids=sorted(self.ids), targets=sorted(self.targets.items()), scanned=self.scanned,
                    total=self.total, errors=self.errors, threads=self.peak_workers, done=not self.remaining)

    def matches(self, parts):
        return any(self.query in (text.lower() if self.ignore_case else text) for text in parts)

    def scan(self, path, identity):
        try:
            owner, agent, parts, children, groups = _cache.read(path, identity, self.language)
        except FileNotFoundError:
            return
        hits = []
        if owner and self.matches(parts):
            hits.append((owner, dict(chatId=identity, priority=0) if owner == identity else dict(chatId=identity, agentId=agent, priority=1)))
        if owner:
            for child, projected in children:
                if self.matches(projected):
                    child_id = _subagent_conversation_id(owner, child)
                    if child_id:
                        hits.append((owner, dict(chatId=child_id, agentId=child, priority=2)))
        ledger = {chat for ids, projected in groups if self.matches(projected) for chat in ids}
        with _guard:
            self.ids.update(ledger)
            for chat, target in hits:
                self.ids.add(chat)
                old = self.targets.get(chat)
                if not old or (target["priority"], target["chatId"]) < (old["priority"], old["chatId"]):
                    self.targets[chat] = target

    def scan_item(self, identity):
        for name in (identity + ".json", "native.json", "native-tasks.json"):
            if self.stopped.is_set():
                return
            try:
                self.scan(self.directory / identity / name, identity)
            except (ValueError, OSError, TypeError, KeyError, AttributeError, RecursionError):
                with _guard:
                    self.errors += 1

    def run(self, ids, ledger):
        reschedule = False
        with _guard:
            self.active_workers += 1
            self.peak_workers = max(self.peak_workers, self.active_workers)
        try:
            for index, identity in enumerate(ids, 1):
                if self.stopped.is_set() or time.monotonic() - self.last_request > TICKET_TTL:
                    return
                self.scan_item(identity)
                with _guard:
                    self.scanned += 1
                    if index % SEARCH_BATCH == 0 and _pending > self.remaining:
                        # Put this iterator behind other clients' queued work.
                        reschedule = True
                        return
            if ledger and not self.stopped.is_set():
                try:
                    self.scan(metadata_dir(self.directory) / ".chat-messages.json", "")
                except (ValueError, OSError, TypeError, KeyError, AttributeError, RecursionError):
                    with _guard:
                        self.errors += 1
        finally:
            with _guard:
                self.active_workers -= 1
                if reschedule:
                    _pool.submit(self.run, ids, ledger)
                else:
                    self.finish_worker()

    def finish_worker(self):
        global _pending
        self.remaining -= 1
        _pending -= 1
        if not _pending:
            _schedule_release(self.idle_seconds)

    def schedule(self, items, threads, *, ledger=False):
        global _pending
        self.total = len(items)
        count = min(len(items), threads)
        self.remaining += count
        _pending += count
        for index in range(count):
            _pool.submit(self.run, iter(items[index::count]), ledger and index == 0)


def _schedule_release(delay):
    global _idle
    _idle = threading.Timer(delay, _release)
    _idle.daemon = True
    _idle.start()


def _release():
    global _pool, _idle
    with _guard:
        if _idle is not threading.current_thread():
            return
        _idle = None
        if not _pending and _pool:
            _pool.shutdown(wait=False)
            _pool = None
            _cache.clear()
        _expire()
        if _jobs and not _pending:
            deadline = min(job.last_request for job in _jobs.values()) + TICKET_TTL
            _schedule_release(max(0, deadline - time.monotonic()))


def _expire():
    cutoff = time.monotonic() - TICKET_TTL
    for ticket in [key for key, job in _jobs.items() if job.last_request < cutoff]:
        _jobs.pop(ticket).stopped.set()


def start(folder, query, language="en", ignoreCase=False, threads=8, idleMs=60000, parentId=None,
          chatIds=None, runningIds=None, childSources=None):
    global _pool, _pending, _idle
    from engine.archive_search import ArchiveSearch, ARCHIVE_ERROR
    archive = parentId is not None
    failure = ARCHIVE_ERROR if archive else FAILURE
    if (not isinstance(query, str) or len(query.encode("utf-16-le", "surrogatepass")) > 2000 or not folder
            or archive and (not isinstance(parentId, str) or not CHAT_ID.fullmatch(parentId))):
        return dict(ok=False, done=True, errorKey=failure)
    scoped = not archive and chatIds is not None
    if not scoped:
        query = normalize(query)
    if not query and not archive:
        return dict(ok=True, done=True, ids=[], scanned=0, total=0)
    try:
        threads = max(1, min(MAX_WORKERS, int(threads)))
        directory = Path(folder).resolve(strict=True)
        if archive:
            job = ArchiveSearch(directory, query, True, 0, idleMs)
        elif scoped:
            from engine.sidebar_search import SidebarSearch
            job = SidebarSearch(directory, query, ignoreCase, idleMs, language, chatIds, runningIds, childSources)
            if not job.total:
                return job.snapshot()
            job.prepare()
        else:
            with os.scandir(directory) as entries:
                ids = [item.name for item in entries if item.is_dir(follow_symlinks=False) and CHAT_ID.fullmatch(item.name)]
            if not ids:
                return dict(ok=True, done=True, ids=[], scanned=0, total=0)
            job = Search(directory, query, ignoreCase, len(ids), idleMs)
            job.language = language
    except (TypeError, ValueError, OverflowError, OSError) as error:
        return dict(ok=False, done=True, errorKey=failure, detail=str(error))
    ticket = uuid.uuid4().hex
    with _guard:
        _expire()
        if len(_jobs) >= 64:
            return dict(ok=False, done=True, errorKey=failure)
        if _idle:
            _idle.cancel()
            _idle = None
        if _pool is None:
            _pool = ThreadPoolExecutor(max_workers=MAX_WORKERS, thread_name_prefix="history-search")
        _jobs[ticket] = job
        if archive:
            # Even reading a large parent must not stall ticket status or cancellation.
            job.remaining = 1
            _pending += 1
            _pool.submit(job.prepare, parentId, min(2, threads))
        elif scoped:
            job.begin(threads)
        else:
            job.schedule(ids, threads, ledger=True)
        return dict(job.snapshot(), ticket=ticket)


def status(ticket):
    with _guard:
        _expire()
        job = _jobs.get(ticket)
        if job is None:
            return dict(ok=False, done=True, errorKey=FAILURE)
        job.last_request = time.monotonic()
        result = job.snapshot()
        if result["done"]:
            del _jobs[ticket]
        return result


def cancel(ticket):
    with _guard:
        job = _jobs.pop(ticket, None)
        if job:
            job.stopped.set()
    return {"ok": True, "cancelled": True}


METHODS = {"history.start": start, "history.status": status, "history.cancel": cancel,
           "history.source": search_source, "history.texts": project_texts}
