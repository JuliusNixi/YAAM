"""Target names in a verified user sentence for chat-management actions."""
import re
import unicodedata


def fold(value):
    return unicodedata.normalize("NFKC", value or "").lower()


def name_key(value):
    return "".join(ch for ch in unicodedata.normalize("NFKD", fold(value)) if not unicodedata.category(ch).startswith("M"))


def reference(text, name, replacement=None):
    def word(ch):
        return ch in "_-" or unicodedata.category(ch)[0] in "LMN"

    hits = []
    name = fold(name)
    if name:
        for match in re.finditer(re.escape(name), text):
            a, b = match.span()
            if a and (word(text[a - 1]) or text[a - 1] == "@") or b < len(text) and word(text[b]):
                continue
            hits.append((a, b))
    if replacement is None:
        return bool(hits)
    for a, b in reversed(hits):
        text = text[:a] + replacement + text[b:]
    return text


VERBS = {
    "rename_chat_folder": r"rinomina(?:re)?|cambia(?:re)?|modifica(?:re)?|imposta(?:re)?|rimuovi|rimuovere|rename|change|set|remove|update",
    "set_chat_folder_pinned": r"pinna(?:re)?|spinna(?:re)?|fissa(?:re)?|sfissa(?:re)?|togli|rimuovi|modifica(?:re)?|pin|unpin|change|set|remove",
    "create_chat_folder": r"crea|creare|aggiungi|create|add|make",
    "move_chat_item": r"sposta|spostare|muovi|trasferisci|metti|move|transfer|put",
}
PURPOSES = {
    "rename_chat_folder": r"modific\w*|rinomin\w*|cambi\w*|changes?|renam\w*|avatar|emoji",
    "set_chat_folder_pinned": r"modific\w*|changes?|pin\w*|unpin\w*|fiss\w*",
    "create_chat_folder": r"modific\w*|crea\w*|aggiun\w*|changes?|add\w*",
    "move_chat_item": r"spost\w*|trasfer\w*|mov\w*|transfer\w*",
}


def folder_targets(folders, quote, action, clarifiedId=""):
    request = re.sub(r"^(?:(?:per favore|please)[,\s]+)?(?:(?:puoi|potresti|vorrei|ti chiedo di|can you|could you|would you|you may)\s+)?(?:please\s+)?", "", fold(quote).strip())
    if not request:
        return []
    verb = action in VERBS and re.match(r"(?:" + VERBS[action] + r")\b", request)
    grant = not verb and re.match(r"(?:(?:ti )?autorizzo|consento|i authorize|i allow|you have permission)\s+", request)
    if action in VERBS and not (verb or grant):
        return []
    prefix = verb or grant
    references = request[prefix.end():] if prefix else request
    names = [(row["id"], row["name"], name_key(row["name"])) for row in folders]
    targets = []
    for identity, name, key in names:
        if not (reference(references, name) or reference(references, identity)):
            continue
        instruction = re.sub(r'"[^"]*"|“[^”]*”|«[^»]*»|\x60[^\x60]*\x60', " ", reference(references, name, " # "))
        if action != "delete_chat_folder" and re.search(r"\b(?:non|not|never|unless|except|tranne|eccetto|example|esempio|vietato)\b", instruction):
            continue
        if grant and action in PURPOSES and not re.search(r"\b(?:" + PURPOSES[action] + r")\b", instruction):
            if not re.fullmatch(r"(?:la|the) (?:cartella|folder) #\s*[.!]?", re.sub(r"\s+", " ", instruction)):
                continue
        if not reference(references, identity):
            if identity != clarifiedId and any(other != identity and other_key == key for other, _, other_key in names):
                continue
            remaining = references
            for _, longer, other_key in names:
                if len(longer) > len(name) and key in other_key:
                    remaining = reference(remaining, longer, " ")
            if not reference(remaining, name):
                continue
        targets.append(identity)
    return targets


DIRECT = re.compile(r"^(?:(?:ora|adesso|now|please|per favore)[,\s]+)?(?:(?:can|could|would|will) you |(?:puoi|potresti|vorrei|vorrei che tu|ti chiedo di|ti autorizzo a|you may|i authorize you to|i would like you to) )?(?:(?:please|per favore|gentilmente)\s+)?(?:delete|remove|erase|elimina(?:re)?|cancella(?:re)?|rimuovi|rimuovere)\s+", re.I)
GRANT = re.compile(r"^(?:autorizzo|confermo|i authorize|i confirm)\s+(?:(?:modifiche|messaggi|spostamenti|changes|messages|moves)(?:,\s*|\s+(?:and|e)\s+))*(?:(?:la|the)\s+)?(?:cancellazione|eliminazione|rimozione|deletion|removal)\s+", re.I)
ARTICLE = r"^(?:(?:the|la|le|della|delle)\s+)?"
CHAT = r"chats?|conversazion[ei]|conversations?"
FOLDER = r"cartell[ae]|folders?"


def deletion_objects(quote, kind, folders, chats):
    sentence = re.sub(r"[.!?]$", "", quote.strip()).strip()
    start = DIRECT.match(sentence) or GRANT.match(sentence)
    if not start:
        return []
    objects = re.sub(r"^(?:di|of)\s+", "", sentence[start.end():], flags=re.I)
    label = re.compile(ARTICLE + "(?:" + (CHAT if kind == "chat" else FOLDER) + r")\s+", re.I)
    either = re.compile(ARTICLE + "(?:" + CHAT + "|" + FOLDER + r")\s+", re.I)
    known = {value for row in folders for value in (fold(row["name"]), row["id"])}
    for chat in chats:
        for alias in (chat.get("identifier"), chat.get("title"), chat.get("id"), "chat:" + chat["id"]):
            if alias:
                known.add("@" + fold(alias))

    def trim(value):
        value = value.strip()
        if len(value) >= 2 and (value[0], value[-1]) in (('"', '"'), ("'", "'"), ("“", "”"), ("«", "»"), ("\x60", "\x60")):
            return value[1:-1]
        return value

    def literal(part):
        value = fold(trim(either.sub("", part.strip())))
        return value in known or value.startswith("@") and value.removesuffix(":read") in known

    parts = [objects] if literal(objects) else re.split(r"(?:\s*,\s*|\s+(?:and|e)\s+)(?=@|(?:the |la |le |della |delle )?(?:chats?|cartell[ae]|folders?)\s+)", objects, flags=re.I)
    if not literal(parts[-1]):
        parts[-1] = re.sub(r",?\s+(?:per favore|per piacere|grazie|please|thanks)$", "", parts[-1], flags=re.I).strip()
    if any(not literal(part) and re.search(r"\b(?:non|not|never|unless|if|except|se|tranne|eccetto|quando|when|dopo|after)\b", part, re.I) for part in parts):
        return []
    return [trim(label.sub("", part.strip())) for part in parts]
