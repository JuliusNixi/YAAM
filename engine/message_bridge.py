"""Verify a trusted host's per-turn chat delivery before committing it to the mailbox."""
import hashlib
import hmac
import json
import re
import unicodedata

from engine import mailbox
from engine.project_layout import CHAT_ID

SELF = ("This is the owning chat, not an external chat contact. "
        "For parent/subagent communication use the provider's native tools; no @ tag or contact is required. "
        "A child's ordinary final response appears in its subagent view. send_chat_message cannot deliver it.")
UNKNOWN = ("Choose a known user-history chat contact for send_chat_message. "
           "For your own subagents, use native messaging/result tools or their final response; no @ tag or contact is required.")


def targets(items=None, sourceId=None):
    found = {}
    for row in items if isinstance(items, list) else ():
        if not isinstance(row, dict):
            continue
        identity = row.get("id")
        if not isinstance(identity, str) or not CHAT_ID.fullmatch(identity) or identity == sourceId or identity in found:
            continue
        def limit(key, default):
            value = row.get(key)
            return value.encode("utf-16-le", "surrogatepass")[:320].decode("utf-16-le", "surrogatepass") if isinstance(value, str) else default
        found[identity] = dict(id=identity, identifierLabel=limit("identifierLabel", identity), title=limit("title", ""))
    return list(found.values())


def fold(value):
    return "".join(c for c in unicodedata.normalize("NFKD", value) if not unicodedata.category(c).startswith("M")).lower()


def authorize(sourceId, items, body, secret, tag=None, childCapability=None, requireHostAuthorization=False):
    def refused(status, error):
        return dict(ok=False, status=status, error=error)
    if not isinstance(body, dict):
        return refused(400, "Pass a valid target and message.")
    try:
        envelope = mailbox.envelope(body)
    except (ValueError, TypeError) as error:
        return refused(400, str(error))
    requested, content = body.get("targetId"), body.get("content")
    if not isinstance(requested, str):
        requested = ""
    native = body.get("nativeSource")
    signed = False
    if isinstance(tag, str) and re.fullmatch("[0-9a-f]{64}", tag):
        try:
            value = json.dumps([requested, content, envelope], ensure_ascii=False, separators=(",", ":")).encode()
            signed = hmac.compare_digest(hmac.new(secret.encode(), value, hashlib.sha256).hexdigest(), tag)
        except UnicodeError:
            return refused(400, "The message must contain valid UTF-8 text.")
    if "nativeSource" in body and (not isinstance(native, dict) or not isinstance(childCapability, str)
            or not re.fullmatch("[0-9a-f]{64}", childCapability) or not hmac.compare_digest(childCapability, secret)
            or native.get("parentChatId") != sourceId or not isinstance(native.get("chatId"), str)
            or not re.fullmatch("subchat-[0-9a-f]{40}", native["chatId"]) or native.get("authorizedTargetId") != requested):
        return refused(403, "The native child sender is not authenticated.")
    if requested and requested == sourceId:
        return refused(400, SELF)
    delegated = any(envelope.values())
    if not native and not signed and (requireHostAuthorization or delegated):
        return refused(403, "The message and delegated permissions require host authorization.")
    allowed = targets(items, sourceId)
    ids = {row["id"] for row in allowed}
    target = requested
    if not native and not signed and requested not in ids:
        matches = {row["id"] for row in allowed if row["identifierLabel"] and fold(row["identifierLabel"]) == fold(requested)}
        target = matches.pop() if len(matches) == 1 else ""
    if (not CHAT_ID.fullmatch(target) or target.startswith("subchat-") or native and target == native["chatId"]
            or not native and not signed and target not in ids):
        return refused(400, UNKNOWN)
    if not mailbox._content(content):
        return refused(400, "Use non-empty text of at most 64 KiB.")
    delivery = dict(targetId=target, content=content)
    if signed or delegated:
        delivery.update(envelope)
    if signed:
        delivery["hostAuthorized"] = True
    if native:
        delivery["nativeSource"] = native
    fingerprint = hashlib.sha256(json.dumps([content, envelope], separators=(",", ":")).encode()).hexdigest()
    return dict(ok=True, delivery=delivery, checkOwner=not native and not signed, fingerprint=fingerprint,
                key=native["chatId"] + ":" + target if native else target)
