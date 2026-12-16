"""Prepare the private typing session and decide when its native context must be rebuilt."""
import json
import re
from uuid import uuid4

from engine.preferences import hints_selection

CONTEXT_DEFAULTS = {
    "typingContextPrompt": None, "attachments": [], "kb": [], "chatTargets": [],
    "chatMentionTargets": [], "subagentSummaries": [], "historyVersion": 0,
    "messageDeletionVersion": "", "subagentDeletionVersion": "", "tasks": [], "typingConversation": None,
}
CONTEXT_FIELDS = ["prompt", "input", "sourceText", *CONTEXT_DEFAULTS]
MAX_PREDICTIONS = 24
MAX_DRAFT_CHARS = 64000


def prepare(config, connectors, catalog, root, draft=None, historyVersion=0):
    checked = hints_selection(config, connectors, catalog)
    if not checked["ok"] or not checked["config"]["enabled"]:
        return {"ok": False}
    config = checked["config"]
    return dict(ok=True, contextFields=CONTEXT_FIELDS, contextDefaults=CONTEXT_DEFAULTS,
                omit=["mode", "requireExistingSession", "predictionId"],
                fields=dict(provider=config["provider"], model=config["model"],
                            effort="" if config["effort"] == "default" else config["effort"],
                            permissionMode="ask", cwd=root, typingHints=True, liveSession=True, idleTimeoutMs=0,
                            typingHintsTimeoutMinutes=config["timeoutMinutes"], draftText=draft if isinstance(draft, str) else "",
                            requestId=str(uuid4()), historyVersion=historyVersion if type(historyVersion) is int and abs(historyVersion) < 2**53 else 0))


def predict(changed, count, used, draft, predictionId=None):
    if type(changed) is not bool or type(count) is not int or type(used) is not int or min(count, used) < 0 or not isinstance(draft, str):
        raise ValueError("Unknown engine method.")
    units = len(draft.encode("utf-16-le", "surrogatepass")) // 2
    rebuild = changed or count >= MAX_PREDICTIONS or count > 0 and used + units > MAX_DRAFT_CHARS
    patch = dict(requestId=str(uuid4()), requireExistingSession=True,
                 followupPrompt=json.dumps({"draft": draft}, ensure_ascii=False, separators=(",", ":")))
    if isinstance(predictionId, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,160}", predictionId):
        patch["predictionId"] = predictionId
    return dict(rebuild=rebuild, setupId=str(uuid4()) if rebuild else None, fields=patch,
                count=1 if rebuild else count + 1, used=units if rebuild else used + units)
