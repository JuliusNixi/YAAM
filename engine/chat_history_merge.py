"""Reconcile authoritative message identities, sealed mentions and deletion tombstones."""
from collections import Counter, defaultdict
import hashlib
import json
import re


FIELDS = ("role", "content", "answerText", "contextAnswer", "promptText", "sentAt", "queueEntryId")


def fingerprint(message):
    raw = json.dumps([message.get(k) for k in FIELDS], separators=(",", ":"), ensure_ascii=False)
    # JSON.stringify escapes individual surrogate code units in legacy snapshots.
    raw = re.sub(r"[\ud800-\udfff]", lambda m: "\\u%04x" % ord(m[0]), raw)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def projection(message):
    if not isinstance(message, dict):
        return {}
    return {key: message[key] for key in ("role", "status", "id", "queueEntryId", "chatMentionRefs", "subagentSeed") if key in message}


def queue_key(message):
    entry = message.get("queueEntryId")
    return "queue:" + str(message.get("role", "undefined")) + ":" + entry if isinstance(entry, str) and entry else ""


def mentions(previous, incoming):
    refs = {}
    for rows, overlay in ((previous, False), (incoming, True)):
        for row in rows if isinstance(rows, list) else ():
            if isinstance(row, dict) and isinstance(row.get("id"), str):
                key = row["id"]
                old = refs.get(key) if overlay else None
                if old is not None:
                    merged = {**row, **old}
                    if row.get("deleted") or old.get("deleted"):
                        merged["deleted"] = True
                    refs[key] = merged
                else:
                    refs[key] = row
    return list(refs.values())


def merge_index(previous, incoming, tombstones=None, invalidated=False):
    tombstones = tombstones or {}
    ids = dict.fromkeys(v for v in tombstones.get("deletedMessageIds") or () if isinstance(v, str))
    keys = dict.fromkeys(v for v in tombstones.get("deletedMessageKeys") or () if isinstance(v, str))
    counts = {k: n for k, n in (tombstones.get("deletedMessageCounts") or {}).items()
              if re.fullmatch("[0-9a-f]{64}", k) and type(n) is int and 0 <= n <= 2**53 - 1}
    need_old, need_new = set(), set()
    def digest(rows, i, missing):
        key = rows[i].get("fingerprint")
        if key is None:
            missing.add(i)
        return key

    kept, excluded, patches = [], [], {}
    legacy = any(not key.startswith(("queue:", "seed:")) for key in keys)
    occurrences = Counter()
    for i, row in enumerate(incoming):
        id = row.get("id")
        exclude = isinstance(id, str) and id in ids or queue_key(row) in keys
        if row.get("subagentSeed") in ("assignment", "result") and "seed:" + row["subagentSeed"] in keys:
            exclude = True
        if not exclude and not id and legacy:
            key = digest(incoming, i, need_new)
            if key in keys:
                occurrences[key] += 1
                exclude = occurrences[key] > counts.get(key, 0)
        (excluded if exclude else kept).append(i)

    remaining = {i: None for i, row in enumerate(previous) if row.get("role") in ("user", "assistant")}
    by_id = {incoming[i]["id"]: i for i in kept if isinstance(incoming[i].get("id"), str) and incoming[i]["id"]}
    paired = set()

    def pair(old_index, new_index):
        old, new = previous[old_index], incoming[new_index]
        remaining.pop(old_index, None)
        paired.add(new_index)
        patch = {}
        if old.get("id") and not new.get("id"):
            patch["id"] = old["id"]
        if old.get("chatMentionRefs") or new.get("chatMentionRefs"):
            value = mentions(old.get("chatMentionRefs"), new.get("chatMentionRefs"))
            if value and new.get("chatMentionRefs") != value:
                patch["chatMentionRefs"] = value
        if patch:
            patches[new_index] = patch

    for i in list(remaining):
        id = previous[i].get("id")
        j = by_id.get(id) if isinstance(id, str) else None
        if j is not None and j not in paired:
            pair(i, j)

    if remaining:
        groups = defaultdict(lambda: ([], []))
        for i in remaining:
            key = queue_key(previous[i]) or digest(previous, i, need_old)
            groups[key][0].append(i)
        for j in kept:
            if j not in paired:
                key = queue_key(incoming[j]) or digest(incoming, j, need_new)
                if key in groups:
                    groups[key][1].append(j)
        if not need_old and not need_new:
            for before, after in groups.values():
                if len(before) != len(after):
                    before = [i for i in before if not previous[i].get("id")]
                for i, j in zip(before, after):
                    if not previous[i].get("id") or not incoming[j].get("id"):
                        pair(i, j)

    changed = bool(remaining and (invalidated is True or any(previous[i].get("id") for i in remaining)))
    if changed:
        removed_keys = set()
        for i in remaining:
            row = previous[i]
            if isinstance(row.get("id"), str) and row["id"]:
                ids[row["id"]] = None
            key = queue_key(row)
            if key:
                keys[key] = None
            elif row.get("status") != "running":
                key = digest(previous, i, need_old)
                if key is not None:
                    keys[key] = None
                    removed_keys.add(key)
        if removed_keys:
            survivors = Counter(digest(incoming, j, need_new) for j in kept
                                if not (patches.get(j, {}).get("id") or incoming[j].get("id")))
            counts.update({key: survivors[key] for key in removed_keys})
    if need_old or need_new:
        return {"needed": {"previous": sorted(need_old), "incoming": sorted(need_new)}}
    return dict(excluded=excluded, patches=patches, removed=list(remaining), historyChanged=changed,
                deletedMessageIds=list(ids), deletedMessageKeys=list(keys), deletedMessageCounts=counts)


def merge(previous, incoming, tombstones=None, invalidated=False):
    """Direct Python API. Compute a legacy digest only for an unmatched message."""
    before = [projection(m) for m in previous]
    after = [projection(m) for m in incoming]
    while True:
        result = merge_index(before, after, tombstones, invalidated)
        if "needed" not in result:
            break
        for key, projected, source in (("previous", before, previous), ("incoming", after, incoming)):
            for i in result["needed"][key]:
                projected[i]["fingerprint"] = fingerprint(source[i] if isinstance(source[i], dict) else {})
    excluded = set(result.pop("excluded"))
    patches = result.pop("patches")
    result["messages"] = [dict(message, **patches[i]) if i in patches else message for i, message in enumerate(incoming) if i not in excluded]
    result["staleDeletedHistory"] = bool(excluded)
    return result
