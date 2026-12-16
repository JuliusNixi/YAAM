"""Recognize explicit write consent in trusted user text, never in tool output.

The model can still quote any whole user sentence for other formulations.
This conservative fallback covers ordinary declarations when a CLI omits the
optional user_quote argument. Paths named in a declaration constrain it.
"""
import re
import unicodedata
from pathlib import Path


_START = re.compile(
    r"^(?:(?:ora|adesso|now|per favore|please)\s*[, :]?\s*)?"
    r"(?:ti (?:autorizzo|consento|permetto)|(?:vi |ti )?do (?:il permesso|accesso)|"
    r"hai (?:il permesso|accesso)|puoi|potete|siete autorizzati|sei autorizzato|"
    r"you (?:may|can|are allowed to|have permission to)|i (?:authorize|allow|permit) you)\b", re.I)
_WRITE = re.compile(r"\b(?:in[ -]?place|modific\w*|scriv\w*|edit\w*|modify|write|writing|change)\b", re.I)
_NEGATIVE = re.compile(r"\b(?:non|not|never|don't|dont|cannot|can't|senza|without|viet\w*)\b", re.I)
_CONDITION = re.compile(r"\b(?:se|if|unless|quando|when|dopo|after|prima|before|solo|only|except|eccetto|tranne)\b", re.I)
_EXAMPLE = re.compile(r"\b(?:esempio|example|ipotetic\w*|hypothetic\w*|dices\w*|dicess\w*)\b", re.I)
_PATH = re.compile(r"(?:`([^`]+)`|\"([^\"]+)\"|'([^']+)'|[“«]([^”»]+)[”»]|(?<!\w)((?:~/|/)[^\s,;!?`\"<>”»]+))")


def sentences(text):
    # A dot within a filename is not a sentence boundary. Keep newlines and
    # punctuation inside a quoted path (which may contain spaces) together.
    text = re.sub(r'(?ms)^\s*(`{3,}|~{3,}).*?^\s*\1[^\n]*(?:\n|$)', '', text)
    text = re.sub(r'(?m)^\s*>[^\n]*', '', text)
    return re.findall(r'(?:`[^`]*`|"[^"]*"|[“«][^”»]*[”»]|[^.!?;\n]|[.](?=\S))+[.!?;]?', text)


def normalized(text):
    source = unicodedata.normalize('NFC', ' '.join(str(text).split()))
    # Unwrap only a quote around the whole sentence, not the closing delimiter
    # of its final pathname ("... `/a folder`" without a final period).
    pairs = {'"': '"', "'": "'", '`': '`', '“': '”', '«': '»'}
    while len(source) > 1 and source[0] in pairs and source[-1] == pairs[source[0]]:
        source = source[1:-1].strip()
    return source


def explicit_write(text):
    source = normalized(text).lstrip('*-• ').casefold()
    source = _PATH.sub(lambda match: ' PATH ' if next(
        (part for part in match.groups() if part), '').startswith(('/', '~/')) else match.group(), source)
    # A trailing prohibition on a different operation does not negate the
    # preceding write permission: "..., ma non cancellare nulla".
    positive = re.split(r',?\s+\b(?:ma|but)\s+(?:non|do not|don\'t)\s+(?:cancell\w*|elimin\w*|rinomin\w*|delete|remove|rename)\b', source)[0]
    # "Without having to edit copies" explains an in-place grant. Strip only
    # that phrase so conditions or prohibitions elsewhere still take effect.
    positive = re.sub(r"\bsenza (?:dover |dovere )?(?:modificare|creare|fare) (?:le |delle )?copie\b"
                      r"|\bwithout (?:having to )?(?:edit(?:ing)?|mak(?:e|ing)) copies\b", "", positive)
    if re.search(r"\b(?:modific\w*|edit\w*|change|modify)\s+(?:(?:solo|only|the|a|la|le|una|delle)\s+)*"
                 r"(?:copi[ae]|cop(?:y|ies))\b", positive):
        return False
    return bool(_START.search(positive) and _WRITE.search(positive)
                and not (_NEGATIVE.search(positive) or _CONDITION.search(positive)
                         or _EXAMPLE.search(source) or '?' in source))


def contradicts_write(text):
    """A verbatim prohibition is still not permission to write."""
    source = normalized(text).casefold()
    source = _PATH.sub(lambda match: ' PATH ' if next(
        (part for part in match.groups() if part), '').startswith(('/', '~/')) else match.group(), source)
    return bool(re.search(r"\b(?:non|not|never|don't|cannot|can't)\b[^.!?;]{0,50}\b"
                          r"(?:modific\w*|scriv\w*|edit\w*|modify|write|change)\b", source)
                or re.search(r'\b(?:sola lettura|read[ -]only)\b', source))


def covers_paths(text, paths, scope, current=""):
    """An explicit pathname in the sentence cannot authorize another folder."""
    from engine.file_access import canonical, within
    # Only the rendered form of an attachment mention binds it to a path.
    # Treating an unresolved @name as a blanket declaration would grant the
    # wrong folder when several attachments are present.
    if re.search(r'(?<![\w/])@[^\s]+', text):
        return False
    named = []
    for match in _PATH.finditer(text):
        value = next((part for part in match.groups() if part), '')
        if match.groups()[-1] is not None:
            value = value.rstrip('.')
        if value.startswith(('/', '~/')):
            named.append(canonical(value, scope['root']))
    from engine.chat_scope import _CITED_PATH, cited_paths, _local_path
    root = Path(scope['root'])
    named.extend(str(path) for raw in cited_paths(text) if (path := _local_path(raw, root)) is not None)
    for store in (root / 'kb', root / 'codebase'):
        scoped = [path for path in paths if within(path, store)]
        if not scoped:
            continue
        # The default edit is on a copy. General edit instructions or a grant
        # on an ancestor of the project do not authorize editing its originals.
        words = _CITED_PATH.sub(' PATH ', text)
        if not re.search(r'\b(?:in[ -]?place|direttamente|directly|originali|originale|originals?|write access|accesso in scrittura)\b', words, re.I):
            return False
        if not named:
            # A pathless declaration can refer to the current selection. Never
            # replay it against a new or ambiguous selection in a later turn.
            selected = {p for field in ("attachment_paths", "attachment_dirs", "external_files", "external_dirs",
                                         "knowledge_base_paths", "knowledge_base_dirs")
                        for p in scope.get(field, []) if within(p, store)}
            if normalized(text) not in normalized(current) or len(selected) != 1:
                return False
            named.extend(selected)
        if not all(any(within(name, store) and within(path, name) for name in named) for path in scoped):
            return False
    return not named or all(any(within(path, name) for name in named) for path in paths)


def find_write_declaration(texts, paths, scope, current=""):
    for text in reversed(texts):
        if not isinstance(text, str):
            continue
        for sentence in sentences(text):
            if explicit_write(sentence) and covers_paths(sentence, paths, scope, current):
                return normalized(sentence)
    return ''
