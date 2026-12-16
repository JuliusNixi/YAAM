"""Vista del figlio riavvolto per i lettori della madre, anche con una scheda in cache."""
from engine.chat_rewind_children import child_id, folder, identities, optional
from engine.storage_io import atomic_json

MARKER = ".subagent-rewind.tmp"


def mark(home, parent, agent):
    tmp = home / "tmp"
    if tmp.resolve() != tmp:
        raise ValueError("Percorso della ricevuta del figlio non sicuro.")
    tmp.mkdir(mode=0o700, exist_ok=True)
    file = tmp / MARKER
    receipt = dict(version=1, parentId=parent, agentId=agent, chatId=home.name)
    if optional(file) != receipt:
        atomic_json(file, receipt)


def overrides(directory, parentId, records):
    from engine.subagent_memory import MAX_RESULT, MAX_TASK, short_text
    from engine.transcript import answer_text
    home = folder(directory, parentId)
    result, inspected = {}, {}
    for row in records:
        if not isinstance(row, dict) or not isinstance(row.get("id"), str):
            continue
        keys = identities(row)
        for key in keys:
            linked = child_id(parentId, key)
            if not linked:
                continue
            if linked not in inspected:
                target = folder(home.parent, linked)
                marker = optional(target / "tmp" / MARKER)
                inspected[linked] = None
                if marker is not None:
                    if marker != dict(version=1, chatId=linked, parentId=parentId, agentId=key):
                        raise ValueError("Ricevuta del figlio non valida.")
                    chat = optional(target / (linked + ".json")) or {}
                    origin = chat.get("subagentOrigin") or {}
                    if (chat.get("id"), origin.get("id"), origin.get("chatId")) != (linked, key, parentId):
                        raise ValueError("Il riepilogo non appartiene al figlio riavvolto.")
                    users = [m for m in chat["messages"] if m.get("role") == "user"]
                    replies = [m for m in chat["messages"] if m.get("role") == "assistant"
                               and m.get("status") != "running"]
                    last = replies[-1] if replies else {}
                    item = {k: origin[k] for k in ("id", "title", "type", "status", "nativeStatus",
                            "archived", "selection", "nativeGeneration", "nativeActiveId", "retiredNativeIds",
                            "resolution", "managedRevision") if k in origin}
                    answer = last.get("answerText")
                    if not isinstance(answer, str):
                        answer = answer_text(last.get("content", ""))
                    item.update(continuationId=linked,
                                taskSummary=short_text(users[0].get("content", "") if users else "", MAX_TASK),
                                resultSummary=short_text(answer, MAX_RESULT))
                    item["input"], item["answerText"] = item["taskSummary"], item["resultSummary"]
                    inspected[linked] = item
            if inspected[linked] is not None:
                result[row["id"]] = inspected[linked]
                break
    return result


def project(directory, identity, records):
    changed = overrides(directory, identity, records)
    return [changed.get(row.get("id"), row) if isinstance(row, dict) else row for row in records]
