"""Chat identifier vocabulary, allocation shared by local UI clients."""
import os
import re
import secrets
import tempfile
import unicodedata
from functools import lru_cache
from pathlib import Path

from engine.paths import ENGINE_ROOT
from engine.storage_io import exclusive_lock

LANGUAGE_FILE = re.compile(r"chat-words\.([A-Za-z][A-Za-z0-9_-]*)\.txt\Z")
WORD = re.compile("[a-z]+")
SUFFIX = re.compile("[1-9][0-9]*")
CUSTOM = re.compile("[A-Za-z0-9]{1,50}")
EXHAUSTED = "All chat identifiers are in use. Delete some chats before creating a new one."
INVALID_EN = 'Invalid word on line {line}: "{word}". Use lowercase English letters a–z only; no spaces, digits or control characters.'
INVALID_TRANSLATED = 'Invalid word on line {line}: "{word}". Use lowercase letters, with optional hyphens or apostrophes; no spaces, digits or control characters.'


class IdentifierExhausted(ValueError):
    def __init__(self):
        super().__init__(EXHAUSTED)


def upgrade_bundled(directory, installed):
    """Upgrade only untouched standard packs; recover a partially written upgrade."""
    standard = bundled()
    if set(installed) - {"chat-words.en.txt", "chat-words.it.txt"}:
        return
    previous = {}
    for language in standard:
        file = directory / ("chat-words." + language + ".txt")
        if not file.exists():
            continue
        parsed = words_in(file, language)
        words = parsed.get("words", [])
        if len(words) not in (512, 812, len(standard[language])) or words != standard[language][:len(words)]:
            return
        previous[language] = words
    for language, words in previous.items():
        if words == standard[language]:
            continue
        file = directory / ("chat-words." + language + ".txt")
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(dir=directory, delete=False) as stream:
                temporary = Path(stream.name)
                stream.write(("\n".join(standard[language]) + "\n").encode("utf-8"))
                stream.flush()
                os.fsync(stream.fileno())
            temporary.replace(file)
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)


def fold(value):
    return "".join(c for c in unicodedata.normalize("NFKD", value) if not unicodedata.category(c).startswith("M")).upper().lower()


def issue(key, **variables):
    return {"reason": key, "variables": variables}


def parse_words(text, language):
    words = re.split(r"\r?\n", text.removeprefix("\ufeff"))
    if words[-1] == "":
        words.pop()
    if not words:
        return issue("The word list must contain at least one word.")
    seen = set()
    for line, word in enumerate(words, 1):
        if not word:
            return issue("Line {line} is empty. Keep one word on every line.", line=line)
        key = fold(word).replace("’", "'")
        if key in seen:
            return issue('Duplicate word on line {line}: "{word}" (ignoring case and accents).', line=line, word=word)
        if language == "en":
            valid = WORD.fullmatch(word)
        else:
            valid = all(part and unicodedata.category(part[0]).startswith("L") and
                        all(unicodedata.category(c)[0] in "LM" for c in part) for part in re.split("[-'’]", word))
        if not valid or word.lower() != word or len(word.encode("utf-16-le")) > 100:
            return issue(INVALID_EN if language == "en" else INVALID_TRANSLATED, line=line, word=word)
        seen.add(key)
    return {"words": words}


def words_in(path, language):
    return parse_words(path.read_bytes().decode("utf-8"), language)


@lru_cache(maxsize=1)
def bundled():
    folder = ENGINE_ROOT / "src" / "i18n"
    packs = {}
    for language in ("en", "it"):
        data = words_in(folder / ("chat-words." + language + ".txt"), language)
        if "reason" in data:
            raise ValueError(data["reason"].format(**data["variables"]))
        packs[language] = data["words"]
    if len(packs["it"]) != len(packs["en"]):
        raise ValueError("The bundled word lists must be aligned.")
    return packs


def load(home=None):
    base = Path(home) if home else Path.home()
    directory = base / ".YAAM" / "lang"
    file = directory
    try:
        directory.mkdir(parents=True, exist_ok=True)
        with exclusive_lock(base / ".YAAM-wordlists.lock"):
            installed = sorted(file.name for file in directory.iterdir() if LANGUAGE_FILE.fullmatch(file.name))
            upgrade_bundled(directory, installed)
            missing = [lang for lang in ("en", "it") if "chat-words." + lang + ".txt" not in installed]
            count = None
            if missing and installed:
                file = directory / installed[0]
                result = words_in(file, LANGUAGE_FILE.fullmatch(file.name)[1])
                if "reason" in result:
                    return dict(result, ok=False, file=str(file))
                if len(result["words"]) in (512, 812):
                    count = len(result["words"])
            for language in missing:
                file = directory / ("chat-words." + language + ".txt")
                content = "\n".join(bundled()[language][:count]) + "\n"
                try:
                    stream = file.open("xb")
                except FileExistsError:
                    continue
                try:
                    with stream:
                        stream.write(content.encode())
                except OSError:
                    file.unlink(missing_ok=True)
                    raise
            packs = {}
            for name in ["chat-words.en.txt", *sorted(item.name for item in directory.iterdir()
                                                     if LANGUAGE_FILE.fullmatch(item.name) and item.name != "chat-words.en.txt")]:
                file = directory / name
                language = LANGUAGE_FILE.fullmatch(name)[1]
                result = words_in(file, language)
                if "reason" in result:
                    return dict(result, ok=False, file=str(file))
                words = result["words"]
                if packs and len(words) != len(packs["en"]):
                    error = issue("Expected {expected} words, matching chat-words.en.txt line by line; found {actual}.",
                                  expected=len(packs["en"]), actual=len(words))
                    return dict(error, ok=False, file=str(file))
                packs[language] = words
            return dict(ok=True, words=packs["en"], lists=packs)
    except (ValueError, OSError) as error:
        return dict(ok=False, file=str(file), reason=str(error), variables={})


def normalized(value):
    if not isinstance(value, dict):
        return None
    if "custom" in value:
        label = value["custom"]
        return {"custom": label} if isinstance(label, str) and CUSTOM.fullmatch(label) else None
    word, suffix = value.get("word"), value.get("suffix")
    if isinstance(word, str) and WORD.fullmatch(word) and isinstance(suffix, str) and SUFFIX.fullmatch(suffix):
        return {"word": word, "suffix": suffix}


def identifier_key(value):
    if not value:
        return ""
    return "custom:" + fold(value["custom"]) if "custom" in value else value["suffix"] + ":" + value["word"]


def aliases(lists):
    english = lists.get("en", [])
    return {word: {word, *(pack[i] for pack in lists.values() if isinstance(pack, list) and i < len(pack)
                           and isinstance(pack[i], str) and pack[i])} for i, word in enumerate(english)}


def labels(value, words):
    if "custom" in value:
        return {fold(value["custom"])}
    suffix = "" if value["suffix"] == "1" else value["suffix"]
    return {fold(label + suffix) for label in words.get(value["word"], (value["word"],))}


def conflicts(identifier, identifiers, lists):
    target = normalized(identifier)
    if not target:
        return False
    words = aliases(lists)
    target_labels = labels(target, words)
    for item in map(normalized, identifiers):
        if item and (item == target or ("custom" in item or "custom" in target) and labels(item, words) & target_labels):
            return True
    return False


def allocation_levels(words, identifiers, lists):
    if not isinstance(words, list) or not words or not all(isinstance(w, str) and WORD.fullmatch(w) for w in words):
        raise ValueError("Invalid chat identifier word list")
    vocabulary = list(dict.fromkeys(words))
    used = [item for item in map(normalized, identifiers) if item]
    reserved = {identifier_key(item) for item in used}
    custom = {fold(item["custom"]) for item in used if "custom" in item}
    translated = aliases(lists) if custom else {}
    available = [word for word in vocabulary if len(word) <= 50 and "1:" + word not in reserved and
                 not (custom and labels({"word": word, "suffix": "1"}, translated) & custom)]
    if available:
        yield "1", available
    raise IdentifierExhausted()


def allocate(words, identifiers, lists, choices=False):
    suffix, available = next(allocation_levels(words, identifiers, lists))
    return {"words": available, "suffix": suffix} if choices else {"word": secrets.choice(available), "suffix": suffix}


METHODS = {"identifiers.loadWords": load, "identifiers.bundled": bundled, "identifiers.allocate": allocate,
           "identifiers.conflict": conflicts}
