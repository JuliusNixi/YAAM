"""Deliver large text checkpoints as ordered native messages in one AGY child."""
import hashlib
import json
import re

from engine.agy_parent_history import HistoryUnavailable, read_native, validate_rows

MAX_SCOPED_BYTES = 512 * 1024
BLOCK_BYTES = 24 * 1024
SINGLE_BYTES = 47 * 1024


def capacity(prompt):
    if len(prompt.encode()) > MAX_SCOPED_BYTES:
        raise HistoryUnavailable("import-limit", f"scoped child checkpoint exceeds {MAX_SCOPED_BYTES} bytes")


def split(prompt, nonce):
    capacity(prompt)
    data = prompt.encode()
    if len(data) <= SINGLE_BYTES:
        return [prompt]
    pieces = []
    start = 0
    while start < len(data):
        end = min(start + BLOCK_BYTES, len(data))
        while end < len(data) and data[end] & 0xc0 == 0x80:
            end -= 1
        pieces.append(data[start:end].decode())
        start = end
    checksum = hashlib.sha256(data).hexdigest()
    return [f"[YAAM native checkpoint {nonce} block {i}/{len(pieces)} sha256={checksum}]\n" + piece
            for i, piece in enumerate(pieces, 1)]


def received(rows, parent, blocks):
    """Compare whole native sender envelopes in order, preserving every payload byte."""
    count = 0
    for row in rows:
        if row.get("type") == "USER_INPUT":
            raise ValueError("Unexpected user input in a staged Antigravity child checkpoint.")
        if row.get("type") != "SYSTEM_MESSAGE":
            continue
        match = re.fullmatch(r"[^\n]*\n\n<SYSTEM_MESSAGE>\n\[Message\] timestamp=\S+ sender=([^ ]+) "
            r"priority=\S+ content=(.*)\n</SYSTEM_MESSAGE>", row.get("content", ""), re.S)
        if (not match or row.get("source") != "SYSTEM" or row.get("status") != "DONE"
                or match[1] != parent or count >= len(blocks) or match[2] != blocks[count]):
            raise ValueError("Antigravity checkpoint block has a different sender, order or content.")
        count += 1
    return count


def confirmed(process, native_id, blocks):
    parent = process.native_id
    origin = process.origins.get(native_id, {})
    stop = process.latest.get(native_id, {})
    if origin.get("parentId") != parent or origin.get("specification", {}).get("Prompt") != blocks[0]:
        raise ValueError("The Antigravity checkpoint origin changed.")
    if (stop.get("stage") != "Stop" or stop.get("fullyIdle") is not True or stop.get("error")
            or stop.get("terminationReason", "").lower() not in ("model_stop", "no_tool_call", "terminal_custom_hook")):
        return 0
    _, raw, rows = read_native(process._home, native_id)
    if hashlib.sha256(raw).hexdigest() != stop.get("transcriptSha256"):
        return 0  # A new native invocation can already have advanced the file.
    validate_rows(rows)
    first_hash = hashlib.sha256(json.dumps(rows[0], sort_keys=True, ensure_ascii=False).encode()).hexdigest()
    if first_hash != origin.get("firstRowSha256"):
        raise ValueError("Antigravity checkpoint first row changed after native creation.")
    return received(rows, parent, blocks)


def advance(replacement, entry, native_id):
    from engine import native_child_generations as generations
    state, owner = replacement.current, replacement.owner
    blocks = state["agyBlocks"]
    count = confirmed(owner.process, native_id, blocks)
    sent = state.get("agyBlocksSent", 1)
    if count > sent:
        raise ValueError("An unexpected checkpoint block appeared in the native child.")
    if count < sent:
        return False
    if count == len(blocks):
        return True
    arguments = {"Recipient": native_id, "Message": blocks[count]}
    token = state["item"]["controlId"]
    def stage(value):
        if value["phase"] != "pending" or value["transaction"]["token"] != token:
            raise ValueError("Antigravity checkpoint block transaction changed.")
        value["transaction"]["agyBlock"] = {"arguments": arguments, "parent": owner.process.native_id}
        return value
    generations.update(replacement.scope, entry["logicalId"], stage)
    state["agyBlocksSent"] = count + 1
    if getattr(replacement.context, "agy_parent", None):
        from engine.agy_parent_context import _maintenance
        _maintenance(replacement.context, "send_message", arguments)
    else:
        message = "[YAAM native child context replacement]\n" + json.dumps({
            "transaction": token, "nativeCreation": {"tool": "send_message", "arguments": arguments}},
            ensure_ascii=False) + "\nSend exactly this checkpoint block once, then finish the control turn."
        session = owner.session
        session.queue_context_followup({"requestId": session.request_id, "payload": session.payload,
            "scope": session.scope, "automatic": True, "message": message}, token)
    return False


def authorize(scope, event):
    """Bind exactly one staged send to its native root caller, candidate and step."""
    from engine import native_child_generations as generations
    from engine.subagent_scope import archived_native_ids
    caller = event.get("conversationId")
    if ((event.get("toolCall") or {}).get("name") != "send_message"
            or not caller or caller != scope.get("native_parent_agent_id") or event.get("agent_id") != caller
            or scope.get("subagent_parent_chat_id") or type(event.get("stepIdx")) is not int):
        return False
    args = event["toolCall"].get("args") or {}
    target = args.get("Recipient")
    if not isinstance(target, str) or not target:
        return False
    entry = generations.find(scope, target)
    if not entry or entry["provider"] != "antigravity" or entry["phase"] != "pending":
        return False
    tx = entry.get("transaction") or {}
    block = tx.get("agyBlock") or {}
    if (not tx.get("authorizedCallId") or target not in tx["candidateIds"] or block.get("parent") != caller
            or block.get("arguments") != args or archived_native_ids(scope).intersection((target, entry["logicalId"]))):
        return False
    step = event["stepIdx"]
    def bind(journal):
        value = journal["children"].get(entry["logicalId"])
        reset = journal.get("parentReset")
        if reset:
            maintenance = reset.get("maintenance") or {}
            call_key = caller + ":" + str(step)
            if (reset.get("phase") != "restoring" or reset.get("newParentId") != caller
                    or maintenance.get("tool") != "send_message" or maintenance.get("arguments") != args
                    or maintenance.get("callKey") not in (None, call_key)):
                raise ValueError("The active parent reset did not authorize this Antigravity checkpoint block.")
            maintenance["callKey"] = call_key
        if value != entry or block.get("step", step) != step:
            raise ValueError("This Antigravity checkpoint block was already sent or changed.")
        value["transaction"]["agyBlock"]["step"] = step
    generations.update_journal(scope, bind)
    return True
