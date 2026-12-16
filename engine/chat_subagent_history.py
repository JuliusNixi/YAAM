"""Native child identity and transcript cleanup shared by live and offline clients."""
import json
import re

from engine.subagents import is_root_agent, is_housekeeping_progress

TOOL = re.compile(r"<<<(?:YAAM|BDNF)_TOOL(?::[^\r\n]*)?>>>.*?<<<END_(?:YAAM|BDNF)_TOOL>>>",re.S)
FENCE = re.compile(r"\x60{3}(?:json)?[ \t]*\r?\n(.*?)\r?\n\x60{3}",re.S)
OMIT = object()


def aliases(item):
    result = [item.get("id"), *(item["aliases"] if isinstance(item.get("aliases"),list) else [])]
    output = item.get("output")
    if item.get("type") != "managed" and isinstance(output,str) and "subagent_id" in output:
        match = re.search(r"(?:^|[^A-Za-z0-9_])subagent_id\s*:\s*([A-Za-z0-9_-]{6,200})",output,re.I)
        if match:
            result.append(match[1])
    return {v for v in result if isinstance(v,str) and v}


def stable(keys):
    return {v for v in keys if not v.startswith("/")} or keys


def same(a, b, weak=False):
    common = a & b
    if not common:
        return False
    strong_a, strong_b = any(not v.startswith("/") for v in a), any(not v.startswith("/") for v in b)
    return any(not v.startswith("/") for v in common) or (not strong_a and not strong_b) or (weak and not (strong_a and strong_b))


def groups(records):
    found = []
    for item in records:
        if not isinstance(item,dict) or is_root_agent(item) or is_housekeeping_progress(item):
            continue
        keys = aliases(item)
        if not keys:
            continue
        matches = [group for group in found if same(group,keys,True)]
        if matches:
            for group in matches:
                keys |= group
                found.remove(group)
        found.append(keys)
    return found


def purge(messages, tombstones, dismissed=None):
    removed = {v for v in tombstones if isinstance(v,str) and v}
    turns = [groups(m.get("subagents") or []) if isinstance(m,dict) and m.get("role")=="assistant" else []
             for m in messages]
    retained = [g for group in turns for g in group if not (stable(g) & removed)]
    surviving_ids = set().union(*(stable(g) for g in retained)) if retained else set()
    def scrub(value):
        if isinstance(value,list):
            return [v for item in value if (v:=scrub(item)) is not OMIT]
        if isinstance(value,dict):
            key = next((value[k] for k in ("id","agent_id","agentId","thread_id","session_id","subagent_id") if value.get(k)),None)
            if isinstance(key,str):
                keys = aliases({"id":key,"aliases":value.get("aliases")})
                if stable(keys) & removed and not any(same(g,keys,True) for g in retained):
                    return OMIT
            result = {k:v for k,item in value.items() if (v:=scrub(item)) is not OMIT}
            if isinstance(value.get("summaries"),list) and type(value.get("total")) is int:
                result["total"] = max(0,value["total"] - len(value["summaries"]) + len(result.get("summaries",[])))
            return result
        if isinstance(value,str) and value.lstrip().startswith(("[","{")):
            try:
                result = scrub(json.loads(value))
                return "" if result is OMIT else json.dumps(result,ensure_ascii=False,separators=(",",":"))
            except (ValueError,RecursionError):
                pass
        return value
    def block(match):
        text = match[0]
        if not any(k in text for k in removed):
            return text
        if not any(k in text for k in surviving_ids):
            return ""
        def fenced(m):
            try:
                body = scrub(json.loads(m[1]))
                return "" if body is OMIT else "\x60\x60\x60json\n"+json.dumps(body,ensure_ascii=False,indent=2)+"\n\x60\x60\x60"
            except (ValueError,RecursionError):
                return m[0]
        return FENCE.sub(fenced,text)
    result = []
    for i,m in enumerate(messages):
        if not isinstance(m,dict):
            continue
        patch = {}
        if isinstance(m.get("subagents"),list):
            kept = []
            for j,r in enumerate(m["subagents"]):
                keys = aliases(r) if isinstance(r,dict) else set()
                if any(not v.startswith("/") for v in keys):
                    keep = not (stable(keys) & removed)
                else:
                    related = [g for g in turns[i] if same(g,keys,True)]
                    keep = any(not (stable(g)&removed) for g in related) or not related and not (keys&removed)
                if keep:
                    kept.append(j)
            if len(kept)!=len(m["subagents"]) or not kept:
                patch["keep"] = kept
        if m.get("role")=="assistant" and isinstance(m.get("content"),str) and any(k in m["content"] for k in removed):
            cleaned = TOOL.sub(block,m["content"])
            if cleaned!=m["content"]:
                patch["content"] = cleaned
        if patch:
            result.append({"i":i,**patch})
    return dict(patches=result,dismissed=[v for v in dismissed or [] if not isinstance(v,str) or v not in removed])


def clean(chat, tombstones):
    removed = list(dict.fromkeys([*(chat.get("deletedSubagents") or []),*tombstones]))
    chat["deletedSubagents"] = removed
    if chat.get("subagents"):
        detached = [r for r in chat["subagents"] if not stable(aliases(r)).intersection(removed)]
        if detached:
            chat["subagents"] = detached
        else:
            del chat["subagents"]
    messages = chat.get("messages") or []
    result = purge(messages, removed, chat.get("dismissedSubagents"))
    for patch in result["patches"]:
        row = messages[patch["i"]]
        if "keep" in patch:
            kept = [row["subagents"][i] for i in patch["keep"]]
            if kept:
                row["subagents"] = kept
            else:
                row.pop("subagents",None)
        if "content" in patch:
            row["content"] = patch["content"]
    if isinstance(chat.get("dismissedSubagents"),list):
        chat["dismissedSubagents"] = result["dismissed"]
    return chat


def origin(value, child, *, fallback_title=None):
    from engine.chat_scope import _subagent_conversation_id
    from engine.subagent_memory import normalize_resolution
    from engine.subagents import without_metadata_answers
    if not isinstance(value,dict) or is_root_agent(value) or _subagent_conversation_id(value.get("chatId"),value.get("id")) != child:
        return None
    row = without_metadata_answers(value)
    def text(key,limit):
        value = row.get(key)
        return value.encode("utf-16-le","surrogatepass")[:limit*2].decode("utf-16-le","surrogatepass") if isinstance(value,str) else ""
    status = row.get("status") if row.get("status") in ("running","completed","failed","waiting") else "running"
    if row.get("type") == "managed" and not text("title",80).strip() and isinstance(fallback_title, str):
        row = {**row, "title": fallback_title}
    result = dict(chatId=row["chatId"],id=row["id"],title=" ".join(text("title",80).split()) or text("type",80) or "Subagent",
                  type=" ".join(text("type",80).split()),status="waiting" if status=="completed" else status)
    if isinstance(row.get("nativeStatus"),str) or status=="completed":
        result["nativeStatus"] = text("nativeStatus",40) if isinstance(row.get("nativeStatus"),str) else status
    if row.get("archived") is True or row.get("hidden") is True:
        result["archived"] = True
    if isinstance(row.get("selection"),dict):
        result["selection"] = row["selection"]
    if row.get("type") == "managed" and type(row.get("managedRevision")) is int and row["managedRevision"] >= 0:
        result.update(managedRevision=row["managedRevision"], activeMessageId=text("activeMessageId",200))
    if row.get("titleSource") in ("reported","task","prompt","nickname","role","generic"):
        result["titleSource"] = row["titleSource"]
    other = aliases(row) - {row["id"]}
    if other:
        listed = [v for v in row.get("aliases") or [] if isinstance(v,str) and v in other]
        result["aliases"] = list(dict.fromkeys([*listed,*sorted(other-set(listed))]))
    capture = row.get("inputCapture")
    if isinstance(capture,dict) and capture.get("availability") in ("available","encrypted","unsupported"):
        result["inputCapture"] = {k:v[:200] for k,v in capture.items() if isinstance(v,str) and
                                 k in ("availability","source","nativeAgentId","parentThreadId","itemId","toolCallId","recipient")}
    for key in ("taskSummary","resultSummary","activitySummary","failureReason"):
        value = text(key,2000) if key!="failureReason" else (row.get(key) or "")[-1600:]
        if isinstance(value,str) and (value.strip() or key=="activitySummary" and isinstance(row.get(key),str)):
            result[key] = value
    if isinstance(row.get("contextUpdating"),bool):
        result["contextUpdating"] = row["contextUpdating"]
    active = row.get("nativeActiveId")
    retired = list(dict.fromkeys(v for v in row.get("retiredNativeIds") or [] if isinstance(v,str) and 0<len(v)<=200))
    generation = row.get("nativeGeneration")
    if isinstance(active,str) and 0<len(active)<=200 and active not in retired and type(generation) is int and generation>=0:
        result.update(nativeActiveId=active,retiredNativeIds=retired,nativeGeneration=generation)
    resolution = normalize_resolution(row.get("resolution"),row)
    if resolution:
        result.update(resolution=resolution,status="completed")
    elif "resolution" in row:
        result["resolution"] = None
        if status=="completed" and row.get("nativeStatus") in ("failed","error"):
            result["status"]="failed"
    return result
