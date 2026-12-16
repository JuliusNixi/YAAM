"""Search catalog conversations as units, including their native continuations."""
import os
import threading
from collections import defaultdict
from functools import partial

from engine import history_index as index
from engine.chat_scope import _subagent_conversation_id
from engine.chat_archive_paths import metadata_dir
from engine.subagents import without_metadata_answers

PUBLIC = frozenset("""title id identifier identifierLabel provider model effort content text output answerText
parts messages originalAssignment input taskSummary resultSummary kb knowledgeBase generatedFiles attachments
chatReferences chatTargets quotes tasks composerState correspondence""".split())
READ_ERRORS = (ValueError, OSError, TypeError, KeyError, AttributeError, RecursionError)


def ids(values):
    if not isinstance(values, list) or not all(isinstance(v, str) and index.CHAT_ID.fullmatch(v) for v in values):
        raise ValueError("Invalid history target")
    return list(dict.fromkeys(values))


def unchanged(value):
    return value


def fingerprint(value):
    # Saved JSON snapshots can also be edited/imported. Validate each old slot
    # before reusing its hit so an edit or rewind never leaves a stale match.
    if isinstance(value, dict):
        return hash(tuple((key, fingerprint(item)) for key, item in value.items()))
    if isinstance(value, list):
        return hash(tuple(map(fingerprint, value)))
    return hash(value)


class SidebarSearch(index.Search):
    def __init__(self, directory, query, ignore_case, idle_ms, language, roots, running, sources):
        self.roots = ids(roots)
        super().__init__(directory, query, ignore_case, len(self.roots), idle_ms)
        self.language = language
        self.late = set(ids(running or []))
        self.known = defaultdict(set)
        self.discover = sources is None
        if sources is not None:
            for parent, children in sources:
                if isinstance(parent, str) and index.CHAT_ID.fullmatch(parent):
                    self.known[parent].update(ids(children))
        self.phases = []
        self.mail_lock = threading.Lock()
        self.mail = None
        self.ready = 0

    def snapshot(self):
        state = super().snapshot()
        state.update(total=len(self.roots), scanned=self.ready)
        if state["done"]:
            state["childSources"] = [(k, sorted(v)) for k, v in self.known.items() if v]
        return state

    def prepare(self):
        early = [v for v in self.roots if v not in self.late]
        late = [v for v in self.roots if v in self.late]
        if self.discover:
            with os.scandir(self.directory) as entries:
                children = [v.name for v in entries if v.name.startswith("subchat-")
                            and index.CHAT_ID.fullmatch(v.name) and v.is_dir(follow_symlinks=False)]
            if children:
                self.phases.append(("discover", children))
        self.phases.extend((phase, items) for phase, items in (("saved", early), ("live", late)) if items)

    def begin(self, threads):
        self.threads = threads
        self.next_phase()

    def next_phase(self):
        self.phase, items = self.phases.pop(0)
        self.schedule(items, self.threads, ledger=False)

    def finish_worker(self):
        if self.remaining == 1 and self.phases and not self.stopped.is_set():
            self.next_phase()
        super().finish_worker()

    def public_match(self, row):
        if index.hidden(row):
            return False
        public = {key: value for key, value in row.items() if key in PUBLIC or key in ("role", "subagentSeed")}
        return self.matches(index.texts(public, True, transform=unchanged))

    def children(self, data):
        if index.hidden(data):
            return
        values = [*(data.get("subagents") or []), *(data.get("dismissedSubagents") or [])]
        for row in values:
            if isinstance(row, dict) and isinstance(row.get("id"), str):
                clean = without_metadata_answers(row)
                nested = [clean]
                hit = False
                while nested and not hit:
                    item = nested.pop()
                    if index.hidden(item):
                        continue
                    hit = self.public_match(item)
                    nested.extend(x for x in (item.get("subagents") or []) if isinstance(x, dict))
                    for message in item.get("messages") or ():
                        if isinstance(message, dict) and not index.hidden(message):
                            nested.extend(x for x in message.get("subagents") or [] if isinstance(x, dict))
                yield row["id"], hit

    def message_slot(self, row, old):
        body = row.get("content")
        meta = {k: v for k, v in row.items() if k != "content"}
        key = fingerprint(meta)
        stamp = fingerprint(body)
        if old and key == old[0] and stamp == old[1]:
            return old
        # The file is an atomically rewritten JSON snapshot. Keep only the
        # length and fingerprint of the previous body, never a second transcript.
        length = len(body) if isinstance(body, str) else 0
        if old and old[5] and key == old[0] and length > old[4] and body[:5].lower() != "data:" and hash(body[:old[4]]) == old[1]:
            if not index.PROTOCOL.search(body, max(0, old[4] - 32)):
                overlap = max(0, old[4] - 2 * len(self.query))
                return key, stamp, old[2] or self.matches([body[overlap:]]), old[3], length, True
        plain = isinstance(body, str) and not index.hidden(row) and body[:5].lower() != "data:" and not index.PROTOCOL.search(body)
        return key, stamp, self.public_match(row), tuple(self.children(row)), length, plain

    def project(self, identity, data, previous):
        origin = data.get("subagentOrigin") or {}
        parent = origin.get("chatId") or data.get("parentChatId")
        agent = origin.get("id") or data.get("agentId") or data.get("id")
        owner = parent if parent and _subagent_conversation_id(parent, agent) == identity else identity if not parent else None
        meta = {k: v for k, v in data.items() if k != "messages"}
        if parent:
            meta = without_metadata_answers(meta)
        label = index.identifier_label(meta.get("identifier"), self.language)
        direct = self.public_match(meta) or bool(label and self.matches(["@" + label]))
        children = dict(self.children(meta))
        cursor = []
        old = previous[-1] if previous else ()
        size = 512
        for n, row in enumerate(data.get("messages") or []):
            if not isinstance(row, dict):
                continue
            slot = self.message_slot(row, old[n] if n < len(old) else None)
            cursor.append(slot)
            direct |= slot[2]
            for key, hit in slot[3]:
                children[key] = children.get(key, False) or hit
            size += 320 + 192 * len(slot[3])
        return (owner, agent, direct, children, cursor), size + len(children) * 192

    def read(self, identity, name):
        return index._cache.get(self.directory / identity / name, ("sidebar", self.language, self.query, self.ignore_case),
                                partial(self.project, identity), incremental=True)

    def discover_parent(self, identity):
        for name in ("native-tasks.json", "native.json", identity + ".json"):
            path = self.directory / identity / name
            try:
                def ownership(data):
                    origin = data.get("subagentOrigin") or {}
                    parent = origin.get("chatId") or data.get("parentChatId")
                    agent = origin.get("id") or data.get("agentId") or data.get("id")
                    valid = parent and _subagent_conversation_id(parent, agent) == identity
                    return parent if valid else None, 256
                parent = index._cache.get(path, "sidebar-owner", ownership)
            except FileNotFoundError:
                continue
            if parent:
                with index._guard:
                    self.known[parent].add(identity)
                return

    def scan_item(self, root):
        try:
            if self.phase == "discover":
                self.discover_parent(root)
                return
            self.scan_root(root)
        except READ_ERRORS:
            with index._guard:
                self.errors += 1
        finally:
            if self.phase != "discover":
                with index._guard:
                    self.ready += 1

    def scan_root(self, root):
        pending = [(root, root, None)]
        visited = set()
        best = None
        while pending and not self.stopped.is_set():
            identity, parent, branch = pending.pop()
            if identity in visited:
                continue
            visited.add(identity)
            for name in (identity + ".json", "native.json", "native-tasks.json"):
                try:
                    owner, agent, hit, children, _ = self.read(identity, name)
                except FileNotFoundError:
                    continue
                except READ_ERRORS:
                    with index._guard:
                        self.errors += 1
                    continue
                if owner != parent:
                    continue
                target = branch or ((1, identity, agent) if identity != root else (0, root, ""))
                for child in self.known.get(identity, ()):
                    pending.append((child, identity, target if identity != root else None))
                if not hit and name == identity + ".json" and (best is None or target < best):
                    hit = self.output_matches(identity)
                if hit and (best is None or target < best):
                    best = target
                for key, matched in children.items():
                    child = _subagent_conversation_id(identity, key)
                    if child:
                        first = branch or (target if identity != root else (2, child, key))
                        if matched and (best is None or first < best):
                            best = first
                        pending.append((child, identity, first if identity != root else None))
        # One cached mailbox projection per revision/query, shared by every root.
        if self.mail is None:
            with self.mail_lock:
                if self.mail is None:
                    try:
                        self.mail = index._cache.get(metadata_dir(self.directory) / ".chat-messages.json",
                            ("sidebar-mail", self.query, self.ignore_case), self.mail_hits)
                    except FileNotFoundError:
                        self.mail = ()
        with index._guard:
            if best or root in self.mail:
                self.ids.add(root)
            if best:
                priority, chat, agent = best
                self.targets[root] = dict(chatId=chat, priority=priority)
                if agent:
                    self.targets[root]["agentId"] = agent

    def output_matches(self, identity):
        directory = self.directory / identity / "output"
        if directory.is_symlink() or not directory.is_dir():
            return False
        for parent, directories, files in os.walk(directory, followlinks=False):
            if self.stopped.is_set():
                break
            directories[:] = [d for d in directories if not os.path.islink(os.path.join(parent, d))]
            if any(name != ".DS_Store" and self.matches((name,)) and not os.path.islink(os.path.join(parent, name)) for name in files):
                return True
        return False

    def mail_hits(self, data):
        hits = {row.get(key) for row in data.get("transfers", []) if self.public_match(row)
                for key in ("sourceId", "targetId")}
        return hits, 512 + 192 * len(hits)
