"""Search the current parent's archived children with the history index and worker pool."""
import sys
from collections import defaultdict
from concurrent.futures import CancelledError

from engine import chat_subagent_history as history, history_index as index
from engine.chat_archive_paths import is_project_store
from engine.chat_rewind_parent_view import overrides
from engine.chat_scope import _subagent_conversation_id
from engine.subagent_archive import archive_rows, archived_completed, keys, recover_rows
from engine.subagents import without_metadata_answers

ARCHIVE_ERROR = "Could not search the subagent archive."


def public_parts(row):
    return index.texts(without_metadata_answers(row), conversation=True)


def entry_for(row):
    return dict(id=row["id"], aliases=keys(row), completed=archived_completed(row))


def memory(parts):
    return sum(sys.getsizeof(text) + 32 for text in parts)


def manifest(parent, parent_id, stopped):
    if parent.get("subagentOrigin") or parent.get("id", parent_id) != parent_id:
        raise ValueError("Archive parent is unavailable.")
    dismissed = set(v for v in parent.get("dismissedSubagents") or [] if isinstance(v, str))
    rows = list(parent.get("subagents") or [])
    for turn in parent.get("messages") or []:
        if isinstance(turn, dict) and turn.get("role") == "assistant":
            rows.extend(turn.get("subagents") or [])
    by_id = defaultdict(list)
    for row in rows:
        if stopped():
            raise CancelledError
        if isinstance(row, dict):
            for key in history.aliases(row):
                by_id[key].append(row)

    entries = []
    size = 512
    for item in (archive_rows(parent) if dismissed else ()):
        if stopped():
            raise CancelledError
        aliases = history.aliases(item)
        if not history.stable(aliases) & dismissed:
            continue
        # The merged chip only contains the latest output. Old projects can keep
        # previous inputs and full replies exclusively on their original turns.
        seen, parts = set(), set()
        for key in aliases:
            for row in by_id[key]:
                if id(row) not in seen and history.same(aliases, history.aliases(row)):
                    seen.add(id(row))
                    parts.update(public_parts(row))
        entry = entry_for(item)
        entries.append((entry, tuple(parts)))
        size += 512 + memory(entry["aliases"]) + memory(parts)
    hints = None
    assigned = {task["agentId"] for task in parent.get("tasks") or [] if isinstance(task, dict)
                and isinstance(task.get("agentId"), str)} - by_id.keys()
    if parent.get("messageDeletionVersion") or assigned:
        hints = dict(knownIds=list(by_id), assignedIds=list(assigned),
                     deletedIds=parent.get("deletedSubagents") or [], deletedContinuations=parent.get("deletedSubagentContinuations") or [])
        size += sum(memory(values) for values in hints.values())
    return (entries, dismissed, hints), size + memory(dismissed)


class ArchiveSearch(index.Search):
    detail = ""

    def snapshot(self):
        state = super().snapshot()
        if state["done"] and self.errors:
            state.update(ok=False, errorKey=ARCHIVE_ERROR, detail=self.detail)
        return state

    def prepare(self, parent_id, threads):
        try:
            if self.stopped.is_set():
                return
            self.parent_id = parent_id
            path = self.directory / parent_id / (parent_id + ".json")
            entries, dismissed, hints = index._cache.get(path, "archive-manifest", lambda data: manifest(data, parent_id, self.stopped.is_set))
            self.project_store = is_project_store(self.directory)
            if self.project_store and hints and not self.stopped.is_set():
                entries = list(entries)
                for row in recover_rows(self.directory, parent_id, **hints):
                    if row.get("archived") or history.stable(history.aliases(row)) & dismissed:
                        # Recovery returns a bounded preview, which can include a
                        # seed appendix. Read prose from its original child record.
                        entries.append((entry_for(row), public_parts({"id": row["id"], "title": row.get("title")})))
            with index._guard:
                if not self.stopped.is_set():
                    self.schedule(entries, threads)
        except CancelledError:
            pass
        except Exception as error:
            self.record_error(error)
        finally:
            with index._guard:
                self.finish_worker()

    def record_error(self, error):
        with index._guard:
            self.errors += 1
            self.detail = str(error)

    def scan_item(self, entry):
        item, parts = entry
        # A rewind need not touch the parent. Read its receipt alongside each
        # child so other results can already be published.
        if self.project_store:
            try:
                changed = overrides(self.directory, self.parent_id, [item]).get(item["id"])
            except (ValueError, OSError, TypeError, KeyError, AttributeError) as error:
                self.record_error(error)
                return
            if changed:
                item, parts = dict(item, completed=archived_completed(changed)), public_parts(changed)
        if item["completed"] and (not self.query or self.matches(parts) or self.matches_child(item)):
            with index._guard:
                self.ids.add(item["id"])

    def matches_child(self, item):
        aliases = set(item["aliases"])
        for alias in item["aliases"]:
            child = _subagent_conversation_id(self.parent_id, alias)
            if not child:
                continue
            for name in (child + ".json", "native.json"):
                if self.stopped.is_set():
                    return False
                path = self.directory / child / name
                try:
                    owners, parts = index._cache.get(path, "archive-messages",
                        lambda data: self.child_projection(data, alias, name == "native.json"))
                except FileNotFoundError:
                    continue
                except (ValueError, OSError, TypeError, KeyError, AttributeError, RecursionError) as error:
                    self.record_error(error)
                    continue
                if history.same(aliases, owners, weak=True) and self.matches(parts):
                    return True
        return False

    def child_projection(self, data, alias, native):
        # Older files have no ownership fields. Their address is
        # derived solely from the archived parent's verified list.
        origin = data if native else data.get("subagentOrigin") or {}
        parent = origin.get("parentChatId" if native else "chatId", self.parent_id)
        owners = history.aliases(origin) if origin.get("id") else {alias}
        if parent != self.parent_id or alias not in owners:
            raise ValueError("Archive source ownership mismatch.")
        parts = public_parts(data if native else {"messages": data.get("messages")})
        return (owners, parts), 256 + memory(parts) + memory(owners)
