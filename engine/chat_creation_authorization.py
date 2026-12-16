"""Fail closed when a history-chat tool is mistaken for child delegation.

The caller verifies that the quote is an actual whole user sentence. This
additional check requires a creation request for a chat, rather than merely
mentioning chats in a subagent assignment, a diagnosis or a prohibition.
"""
import re
import unicodedata


CREATION_ERROR = (
    "create_chat creates an independent global history chat, never a subagent. "
    "Neither write_chat_message nor send_chat_message can replace failed, "
    "cancelled or unavailable native delegation. "
    "Use the provider's native subagent tools; if they cannot continue, stop and "
    "explain the limitation to the user. To create a global chat, pass the user's "
    "whole sentence explicitly requesting that chat as user_quote. A later request "
    "for subagents cannot reuse an earlier global-chat creation request."
)

# Only explicit commands/requests count. A report such as 'the agent created a
# chat' is not authorization. Keep negatives and child terminology fail closed;
# mixed instructions can quote the separate sentence requesting a history chat.
_PREFIX = (
    r"^(?:(?:please|per favore)\s*[, :]?\s*)?"
    r"(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?|"
    r"(?:puoi|potresti|vorrei che tu)\s+|"
    r"(?:i want you to|i would like you to|i'd like you to)\s+)?"
)
_REQUEST = re.compile(
    _PREFIX + r"(?:create|make|crea|creare)\b"
    r"[^.!?;\n]{0,160}?\b(?:chats?|conversazion[ei]|conversations?)\b"
)
_NEW_REQUEST = re.compile(
    _PREFIX + r"(?:open|add|start|apri|aprire|aggiungi|avvia)\b"
    r"[^.!?;\n]{0,80}?\b(?:new|another|nuov[aeoi]|altr[aeoi])\b"
    r"[^.!?;\n]{0,80}?\b(?:chats?|conversazion[ei]|conversations?)\b"
)
_CHILD = re.compile(
    r"\b(?:sub[\s_-]*agents?|sub[\s_-]*agent[ei]|subchats?|spawn_agent|"
    r"child\s+agents?|agent[ei]\s+figli[oaie]|fork\s+agents?)\b"
)
_NEGATIVE = re.compile(r"\b(?:non|not|never|no|don't|dont|avoid|evita|senza|without|existing|esistente|corrente)\b")


def explicit_history_creation(quote):
    if not isinstance(quote, str) or not quote.strip():
        return False
    source = unicodedata.normalize("NFKC", quote).casefold().replace("’", "'").strip(" \t\r\n\"'`“”«»")
    return bool((_REQUEST.search(source) or _NEW_REQUEST.search(source))
                and not _CHILD.search(source) and not _NEGATIVE.search(source))


def history_creation_blocked(user_sources):
    """A delegation request supersedes older creation intent, not existing grants.

    Inputs are authenticated user sources in chronological order. Neutral
    continuations retain the distinction; a later explicit creation sentence
    enables this separate feature again. Only a boolean enters the scope.
    """
    blocked = False
    for source in user_sources:
        if not isinstance(source, str):
            continue
        normalized = unicodedata.normalize('NFKC', source).casefold()
        sentences = re.split(r'[.!?;\n]+', source)
        if any(explicit_history_creation(sentence.lstrip(' \t-*•–—')) for sentence in sentences):
            blocked = False
        elif _CHILD.search(normalized):
            blocked = True
    return blocked
