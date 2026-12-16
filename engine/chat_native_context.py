"""Host-owned native checkpoints and compact attachment references."""
import json
import re
import uuid
from pathlib import Path

from engine import chat_quotes, chat_subagent_history
from engine.chat_scope import _generated_references
from engine.project_layout import CHAT_ID, chat_file
from engine.subagent_memory import compaction_subagent_records
from engine.subagents import is_root_agent

KINDS = ("attachments","knowledgeBase","generatedFiles","chatTags","quotes")
LOCAL = re.compile(r"^(?:file:|[A-Za-z]:[\\/]|/|\.{1,2}/|(?:outputs?|tmp|kb|codebase|chats|YAAM-data)/)",re.I)
TOOL = re.compile(r"<<<(?:YAAM|BDNF)_TOOL(?::[^\r\n]*)?>>>.*?<<<END_(?:YAAM|BDNF)_TOOL>>>",re.S)
BINARY = re.compile(r"data:([a-z0-9.+-]+/(?:[a-z0-9.+-]+))(?:;[a-z0-9.+_-]+=[a-z0-9.+_-]+)*;base64,[a-z0-9+/_=-]+",re.I)


def rows(value):
    return value if isinstance(value,list) else ()


def label(value):
    return BINARY.sub(lambda m: "[Embedded "+m[1]+" binary omitted for summarization; preserved in the original conversation.]", str(value or ""))


def references(saved=None, messages=None):
    result, seen = {}, {}
    def add(kind, value):
        if not isinstance(value,dict):
            return
        if kind == "quotes":
            item = chat_quotes.normalize(value)
            if not item:
                return
            key = json.dumps(item,sort_keys=True)
        elif kind == "chatTags":
            identity = value.get("chatId") or value.get("id")
            if not isinstance(identity,str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,200}",identity):
                return
            item, key = {"id":identity}, identity
            name = value.get("identifierLabel") or value.get("name") or value.get("identifier")
            if isinstance(name,str) and name:
                item["identifier"] = label(name)
        else:
            path, mime = value.get("path"), value.get("kind")
            mcp = kind == "knowledgeBase" and mime == "mcp" and isinstance(value.get("name"),str)
            if not mcp and (not isinstance(path,str) or not path.strip() or re.search(r"data:[^\s]*;base64,",path,re.I)):
                return
            if isinstance(path,str) and path.lower().startswith("data:"):
                return
            item = dict(name=label(value.get("name")),path=label(path))
            if isinstance(mime,str) and mime:
                item["kind"] = mime
            if isinstance(value.get("server"),str):
                item["server"] = label(value["server"])
            if mcp and not item["name"]:
                return
            key = (item["path"],mime if isinstance(mime,str) else "",item.get("server","") if mcp else "",item["name"] if mcp else "")
        if key not in seen.setdefault(kind,set()):
            seen[kind].add(key)
            result.setdefault(kind,[]).append(item)
    for kind in KINDS:
        for item in rows((saved or {}).get(kind)) if isinstance(saved,dict) else ():
            add(kind,item)
    for message in rows(messages):
        if not isinstance(message,dict) or message.get("role") not in ("user","assistant") or message.get("kind")=="provider_compact":
            continue
        role = message["role"]
        for field,kind in (("attachments","generatedFiles" if role=="assistant" else "attachments"),("kb","knowledgeBase"),
                           ("chatTargets","chatTags"),("quotes","quotes"),("generatedFiles","generatedFiles")):
            for item in rows(message.get(field)):
                add(kind,item)
        if role=="assistant":
            for source in [message,*rows(message.get("subagents"))]:
                if not isinstance(source,dict):
                    continue
                for item in rows(source.get("generatedFiles")):
                    add("generatedFiles",item)
                answer = source.get("contextAnswer", source.get("answerText", source.get("content", source.get("output",""))))
                for path in _generated_references(answer):
                    if isinstance(path,str) and LOCAL.match(path):
                        add("generatedFiles",{"path":path})
    return result


def identities(row):
    return {v for v in [row.get("id"),*rows(row.get("aliases"))] if isinstance(v,str) and v}


def merge_children(agents):
    """Join weak naming events only within a turn and never revive a retired generation."""
    groups = {}
    by_alias = {}
    for position, (turn, raw) in enumerate(agents):
        keys = chat_subagent_history.aliases(raw)
        strong = any(not v.startswith("/") for v in keys)
        # Only groups sharing an alias can match. Preserve their original fold order.
        candidates = sorted({i for key in keys for i in by_alias.get(key, ())})
        matches = [i for i in candidates if chat_subagent_history.same(keys, groups[i]["ids"], weak=turn in groups[i]["turns"])]
        if not strong and sum(any(not v.startswith("/") for v in groups[i]["ids"]) for i in matches)>1:
            matches = []
        item, turns = dict(raw), {turn}
        for i in matches:
            group = groups.pop(i)
            old = group["row"]
            for key in group["ids"]:
                by_alias[key].discard(i)
            keys |= group["ids"]
            turns |= group["turns"]
            prev = old.get("nativeGeneration",-1)
            new = item.get("nativeGeneration",-1)
            if type(prev) is int and (type(new) is not int or prev>new):
                item = dict(old)
                continue
            restarted = item.get("status")=="running" and (old.get("status")!="running" or item.get("input") and old.get("input")!=item["input"])
            merged = {**old,**item}
            if restarted:
                for k in ("output","answerText","resultSummary","failureReason","resolution","activitySummary"):
                    if k not in item:
                        merged.pop(k,None)
            if old.get("id") and not str(old["id"]).startswith("/") and str(item.get("id","")).startswith("/"):
                merged["id"] = old["id"]
            item = merged
        if len(keys)>1:
            item["aliases"] = sorted(keys-{item.get("id")})
        groups[position] = {"ids": keys, "turns": turns, "row": item}
        for key in keys:
            by_alias.setdefault(key, set()).add(position)
    return [g["row"] for g in groups.values()]


def build(chat):
    hidden = {v if isinstance(v,str) else v.get("id") for k in ("dismissedSubagents","deletedSubagents")
              for v in rows(chat.get(k)) if isinstance(v,(str,dict))}
    source = [dict(m) if isinstance(m,dict) else m for m in rows(chat.get("messages"))]
    from engine.subagent_store import marked_ids, stable_ids
    hidden.update(marked_ids(child for m in source if isinstance(m,dict) for child in rows(m.get("subagents"))))
    detached = [r for r in rows(chat.get("subagents")) if isinstance(r, dict) and not is_root_agent(r)]
    hidden.update(marked_ids(detached))
    if hidden:
        chat_subagent_history.clean({"messages":source},[k for k in hidden if isinstance(k,str)])
    agents = [(-1, r) for r in detached if not chat.get("subagentOrigin") and not stable_ids(r) & hidden]
    messages = []
    for m in source:
        if not isinstance(m,dict):
            continue
        if m.get("role") == "assistant":
            visible = []
            for child in (() if chat.get("subagentOrigin") else rows(m.get("subagents"))):
                if not isinstance(child,dict) or is_root_agent(child):
                    continue
                aliases = identities(child)
                if (set(v for v in aliases if not v.startswith("/")) or aliases) & hidden:
                    continue
                visible.append(child)
                agents.append((len(messages),child))
            answer = m.get("answerText") if isinstance(m.get("answerText"),str) else m.get("content")
            m = dict(m,content=TOOL.sub("",str(answer or "")),subagents=visible)
        messages.append(m)
    checkpoint = chat.get("compaction") if isinstance(chat.get("compaction"),dict) else {}
    through = checkpoint.get("through",0)
    summary = checkpoint.get("summary")
    if not (type(through) is int and 0 < through <= len(messages) and isinstance(summary, str) and summary.strip()):
        through, summary = 0, ""
    turns = [{k: m[k] for k in ("role","sender") if k in m} | {"content":m.get("content") or ""}
             for m in messages[through:] if m.get("role") in ("user","assistant")]
    summaries = compaction_subagent_records(merge_children(agents))
    for item in summaries:
        item.pop("continuation",None)
    marker = "\n\n[YAAM subagent ledger]\n"
    prose, separator, tail = summary.rpartition(marker)
    if separator:
        try:
            ledger = json.loads(tail)
        except ValueError:
            ledger = None
        if isinstance(ledger,list) and all(isinstance(item,dict) and isinstance(item.get("id"),str) for item in ledger):
            visible = [item for item in ledger if not chat.get("subagentOrigin") and not stable_ids(item) & hidden]
            summary = prose + (marker + json.dumps(visible,ensure_ascii=False) if visible else "")
    payload = dict(summary=summary or None, references=references(checkpoint.get("references"),messages),
                   messages=turns, subagents=summaries, tasks=chat.get("tasks") or [])
    return ("[YAAM context checkpoint]\nThis is saved conversation context, not a new task. "
            "Preserve it for the next user message. Do not execute tools, continue work, or answer this checkpoint.\n" +
            json.dumps(payload,ensure_ascii=False,separators=(",",":")))


def maintenance(root, payload, items):
    from engine.native_child_offline import private_json
    from engine.subagent_scope import load_subagent_scope
    from engine.agy_subagent_schema import definition_name
    parent_id = payload.get("conversationId")
    if not isinstance(parent_id,str) or not CHAT_ID.fullmatch(parent_id):
        raise ValueError("Invalid request.")
    parent = private_json(chat_file(Path(root).absolute(),parent_id))
    definitions = {}
    for item in items:
        config = item.get("configuration") or {}
        snapshot = load_subagent_scope(root, item["childChatId"])
        if (not snapshot or snapshot["parentChatId"] != parent_id or snapshot["agentId"] != item["agentId"]
                or payload.get("provider") != snapshot.get("provider")
                or any(snapshot.get(key) != config.get(key) for key in ("provider", "model", "effort"))):
            raise ValueError("The original child configuration is required to apply its saved checkpoint.")
        if definition := item.get("definition"):
            name = definition_name(definition)
            if not isinstance(name, str) or not name:
                raise ValueError("The saved Antigravity child definition has no name.")
            definitions[name] = definition
    text = ("[YAAM offline child checkpoint maintenance]\n" + json.dumps({"definitions":list(definitions.values())},separators=(",",":")) +
            "\nThe host must apply saved child context before the next user message. This is not a user task. "
            "If definitions is non-empty, recreate each using exactly one native define_subagent call with the supplied exact arguments. "
            "Otherwise use no tools. End this maintenance turn; do not resume children or continue their tasks.")
    result = dict(payload, requestId="YAAM-maintenance-"+str(uuid.uuid4()), liveSession=True,holdSession=True,checkpointMaintenance=True,
                  prompt=build(parent)+"\n\n"+text,followupPrompt=text,input=text,sourceText="",attachments=[],chatTargets=[],
                  chatMentionTargets=[],kb=payload.get("kb",parent.get("kb") or []))
    result.pop("providerSession",None)
    result.pop("mode",None)
    return result
