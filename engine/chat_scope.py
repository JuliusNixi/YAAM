"""Derive chat file grants from user selections, without discovering chats.

Messaging contacts and model-written text are never chat read permissions. The
user can grant transcript access with a selected read mention in this request
or a saved user turn. The mailbox separately validates explicit delegations.
"""

import json
import hashlib
import re
import time
import unicodedata
from pathlib import Path
from urllib.parse import unquote, urlsplit

from engine.chat_access import timestamp


_CHAT_ID = re.compile(r"[A-Za-z0-9_-]{1,80}\Z")
_CONTROLS = re.compile(r"[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]")
_CURRENT_MESSAGE = "Current user message (JSON):\n\n"
_JSON_STRING = r'"(?:[^"\\]|\\.)*"'
_OUTPUT_CARD = re.compile(r':codex-file-citation\{path=(' + _JSON_STRING + r') purpose="output"\}')
_MARKDOWN_LINK = re.compile(r'!?\[[^\]\n]*\]\((<[^>\n]+>|[^)\n]+)\)')


def _items(value):
    return (item for item in value if isinstance(item, dict)) if isinstance(value, list) else ()


def _chat_id(value):
    return value if isinstance(value, str) and _CHAT_ID.fullmatch(value) else None


def _word_or_path(char, *, suffix=False):
    return bool(char) and (unicodedata.category(char)[0] in "LNM"
                          or char in ("_/\\@%+~=-" if suffix else "_./\\@%+~=-"))


def _has_mention(source, contact, *, read=False):
    identity = _chat_id(contact.get("id") or contact.get("chatId"))
    if not identity or not isinstance(source, str):
        return False
    aliases = {identity, "chat:" + identity}
    for key in ("name", "identifierLabel"):
        value = contact.get(key)
        if isinstance(value, str) and value.strip() and not _CONTROLS.search(value):
            aliases.add(value)
    for alias in aliases:
        # Match the renderer's complete mention boundaries, including sentence
        # punctuation but excluding email addresses and filename suffixes.
        flags = 0 if alias in (identity, "chat:" + identity) else re.IGNORECASE
        for match in re.finditer(re.escape("@" + alias), source, flags):
            if match.start() and _word_or_path(source[match.start() - 1]):
                continue
            end = match.end()
            if read:
                if source.startswith(":read", end):
                    end += len(":read")
                elif source[:match.start()].strip().casefold() not in ("leggi", "read"):
                    continue
            if end == len(source):
                return True
            if _word_or_path(source[end], suffix=True):
                continue
            if source[end] == ".":
                while end < len(source) and source[end] == ".":
                    end += 1
                if end < len(source) and _word_or_path(source[end], suffix=True):
                    continue
            return True
    return False


def first_user_message(chat):
    return next((message for message in _items(chat.get("messages")) if message.get("role") == "user"), None)


def _user_source(message):
    # A subagent continuation starts with the task its parent model wrote
    # (subagentSeed): the model's words, not the user's.
    if message.get("role") != "user" or message.get("subagentSeed") or message.get("sender") == "parent" or any(message.get(key) for key in
            ("transfer", "inReplyToTransferId", "sourceTransferId", "sourceChatId")):
        return None
    if isinstance(message.get("promptText"), str):
        return message["promptText"]
    # Old quoted turns without the unquoted source cannot prove a user tag.
    if message.get("quotes"):
        return None
    return message.get("content") if isinstance(message.get("content"), str) else None


def _safe_transcript(path):
    # A transcript symlink is not a grant to its target, even when its filename
    # looks like the current conversation or a selected contact.
    try:
        return path if path.resolve() == path else None
    except (OSError, RuntimeError):
        return None


def _transcript_path(root, identity):
    from engine.project_layout import chat_file
    return _safe_transcript(chat_file(root, identity))


def _read_chat(path, identity):
    if path is None:
        return {}
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(value, dict) or value.get("id", identity) != identity:
        return {}
    return value


def validate_live_history(scope):
    if not scope or not scope.get("root") or not scope.get("chat_id"):
        return
    identity = scope["chat_id"]
    from engine.project_layout import chat_file
    from engine.chat_catalog import deleted
    path = chat_file(Path(scope["root"]), identity)
    if deleted(path):
        from engine.errors import EngineError
        raise EngineError("The conversation was deleted.")
    own = _read_chat(_safe_transcript(path), identity)
    if own.get("rewindCleanupPending") or own.get("messageDeletionVersion", "") != scope.get("message_deletion_generation", ""):
        from engine.errors import EngineError
        raise EngineError("Conversation history changed. A fresh native session is required.")


def _subagent_conversation_id(parent_id, agent_id):
    if (not _chat_id(parent_id) or not isinstance(agent_id, str) or not agent_id
            or len(agent_id) > 200 or _CONTROLS.search(agent_id) or agent_id.rstrip("/") == "/root"):
        return None
    try:
        encoded = json.dumps([parent_id, agent_id], ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    except UnicodeError:
        return None
    return "subchat-" + hashlib.sha256(encoded).hexdigest()[:40]


def _subagent_continuations(own, root, identity):
    """Read only explicitly linked, mutually verified continuations of this chat."""
    linked = {}
    from engine.chat_rewind_permissions import exclusions
    excluded = set(exclusions(root, identity).get("children", ()))
    from itertools import chain
    detached = {"role": "assistant", "subagents": own.get("subagents")}
    for message in chain((detached,), _items(own.get("messages"))):
        if message.get("role") != "assistant":
            continue
        for agent in _items(message.get("subagents")):
            dismissed = [*(own.get("dismissedSubagents") or []), *(own.get("deletedSubagents") or [])]
            ids = {agent.get("id"), *agent.get("aliases", [])}
            if (agent.get("archived") or agent.get("archivedAt") or any(
                    value in ids if isinstance(value, str) else isinstance(value, dict) and value.get("id") in ids
                    for value in dismissed)):
                continue
            child_id = _chat_id(agent.get("continuationId")) or _subagent_conversation_id(identity, agent.get("id"))
            if not child_id or child_id == identity or child_id in linked or child_id in excluded or child_id in (own.get("deletedSubagentContinuations") or []):
                continue
            child = _read_chat(_transcript_path(root, child_id), child_id)
            if (child.get("archived") or child.get("subagentArchived") or child.get("subagentArchivedAt")
                    or (child.get("subagentOrigin") or {}).get("archived")):
                continue
            origin = child.get("subagentOrigin")
            if not isinstance(origin, dict) or origin.get("chatId") != identity:
                continue
            aliases = agent.get("aliases") if isinstance(agent.get("aliases"), list) else []
            identities = [agent.get("id"), *aliases]
            native = origin.get("id")
            if (not isinstance(native, str) or native not in identities or
                    any(isinstance(value, str) and value.rstrip("/") == "/root" for value in identities)):
                continue
            expected = _subagent_conversation_id(identity, native)
            if child_id == expected:
                linked[child_id] = child
    return linked


def _current_request(payload):
    prompt = payload.get("prompt")
    if not isinstance(prompt, str) or _CURRENT_MESSAGE not in prompt:
        return {}
    try:
        value = json.loads(prompt.rsplit(_CURRENT_MESSAGE, 1)[1])
    except ValueError:
        return {}
    return value if isinstance(value, dict) and value.get("role") == "user" else {}


def _local_path(value, base, *, resolve=True):
    if not isinstance(value, str) or not value.strip() or _CONTROLS.search(value):
        return None
    value = value.strip()
    if value.startswith("file://"):
        try:
            parsed = urlsplit(value)
        except ValueError:
            return None
        if parsed.netloc not in ("", "localhost") or parsed.query or parsed.fragment:
            return None
        value = unquote(parsed.path)
    elif value.startswith("sandbox:/") and not value.startswith("sandbox://"):
        value = value[len("sandbox:"):]
    elif re.match(r"[A-Za-z][A-Za-z0-9+.-]*:", value):
        return None
    if _CONTROLS.search(value) or value.startswith("//"):
        return None
    try:
        path = Path(value).expanduser()
        path = path if path.is_absolute() else base / path
        path = path.absolute()
        return path.resolve() if resolve else path
    except (OSError, RuntimeError, ValueError):
        return None


def _inside(path, parent):
    try:
        return path.relative_to(parent)
    except ValueError:
        return None


def _inside_named(path, root, name):
    """Check both names of a protected store, including a replaced root symlink."""
    directory = root / name
    try:
        return any(_inside(path, base) is not None for base in (directory, directory.resolve()))
    except (OSError, RuntimeError):
        return True


def _inside_kb(path, root):
    return _inside_named(path, root, "kb")


def _inside_codebase(path, root):
    return _inside_named(path, root, "codebase")


def _inside_blocked_tree(path, root):
    """These stores require a selection made by the current chat's user."""
    return _inside_kb(path, root) or _inside_codebase(path, root)


def _direct_store_reference(path, original, root):
    # A path through a link or traversal cannot select a different store.
    return (path == original or not (_inside_blocked_tree(path, root)
                                     or _inside_blocked_tree(original, root)))


def _reference_allowed(path, root, allowed_ids):
    if _provider_private_path(path, root):
        return False
    from engine.project_layout import DATA_DIR_NAME
    if any(_inside_named(path, root, str(Path(DATA_DIR_NAME) / name)) for name in (".chat-metadata", ".deleted-chats")):
        return False
    data_chats = root / DATA_DIR_NAME / "chats"
    try:
        chat_roots = {data_chats, data_chats.resolve(), root / "chats", (root / "chats").resolve()}
    except (OSError, RuntimeError):
        return False
    for parent in chat_roots:
        relative = _inside(path, parent)
        if relative is None:
            continue
        # output/, tmp/ and media/ belong to one chat. The transcript itself
        # does not become readable just because a message names its path.
        if (parent == data_chats or parent == data_chats.resolve()) and len(relative.parts) >= 2 and relative.parts[0] in allowed_ids and relative.parts[1] in ("output", "tmp", "media"):
            return True
        return False
    return not any(_inside_named(path, root, store) for store in
                   ("outputs/chats", "output/chats", "tmp/chats", ".YAAM/media/chats"))


def _visible_lines(source):
    """Skip code, quoted text and tool/reasoning logs when recovering artifacts."""
    fence = None
    block = None
    for line in source.splitlines():
        if block:
            if line in ("<<<END_YAAM_" + block + ">>>", "<<<END_BDNF_" + block + ">>>"):
                block = None
            continue
        marker = re.fullmatch(r"<<<(?:YAAM|BDNF)_(TOOL|THINK|ERROR)(?::[^\r\n]*)?>>>", line)
        if marker and not fence:
            block = marker.group(1)
            continue
        delimiter = re.match(r"^ {0,3}(`{3,}|~{3,})(.*)$", line)
        if delimiter:
            if not fence:
                fence = delimiter.group(1)
            elif (delimiter.group(1)[0] == fence[0] and len(delimiter.group(1)) >= len(fence)
                  and not delimiter.group(2).strip()):
                fence = None
            continue
        if fence or re.match(r"^(?: {4}|\t| {0,3}>)", line):
            continue
        yield line


def _generated_references(source):
    if not isinstance(source, str):
        return
    for line in _visible_lines(source):
        generated = re.fullmatch(r"(?:File|Image|Audio|Video|Document): (`+)([^`\n]+)\1[ \t]*", line)
        if generated:
            yield generated.group(2)
        # Inline code examples also cannot introduce artifact permissions.
        line = re.sub(r"(`+).*?\1", "", line)
        for match in _MARKDOWN_LINK.finditer(line):
            destination = match.group(1).strip()
            if re.search(r'\s+"yaam-source:(web|file|kb|mcp)"$', destination):
                continue
            if destination.startswith("<") and destination.endswith(">"):
                destination = destination[1:-1]
            else:
                destination = re.sub(r'''\s+["'][^"']*["']\s*$''', "", destination)
            yield destination
        for match in _OUTPUT_CARD.finditer(line):
            try:
                yield json.loads(match.group(1))
            except ValueError:
                continue
        for match in re.finditer("\ue200visualize\ue202(.*?)\ue201", line):
            try:
                value = json.loads(match.group(1))
            except ValueError:
                continue
            if isinstance(value, dict):
                yield value.get("path")


def _in_allowed_chat_folders(path, root, allowed_ids):
    """A path inside the output/tmp/media folders of a chat this request may read."""
    from engine.project_layout import DATA_DIR_NAME
    relative = _inside(path, root / DATA_DIR_NAME / "chats")
    return (relative is not None and len(relative.parts) >= 3 and relative.parts[0] in allowed_ids
            and relative.parts[1] in ("output", "tmp", "media"))


def _attachment_target(reference, root):
    """The resolved file a user attachment names, unless an alias was redirected.

    The host records realPath when the user selects an alias. Without that
    snapshot, a path that now resolves elsewhere is not the selected file.
    """
    path = _local_path(reference.get("path"), root)
    original = _local_path(reference.get("path"), root, resolve=False)
    snapshot = _local_path(reference.get("realPath"), root, resolve=False)
    if path is None or original is None:
        return None
    if (snapshot != path) if reference.get("realPath") is not None else (path != original):
        return None
    return path


def _collect_refs(record, root, allowed_ids, paths):
    # Only a user's own message can attach files; an assistant record, a
    # subagent's task or a message transferred from another chat cannot.
    authored = record.get("role", "user") == "user" and not record.get("subagentSeed") and record.get("sender") != "parent" and not any(
        record.get(key) for key in ("transfer", "inReplyToTransferId", "sourceTransferId", "sourceChatId"))
    for reference in _items(record.get("attachments")) if authored else ():
        if reference.get("kind") in ("mcp", "folder"):
            # Folders are granted separately; a private folder is never an
            # implicit grant to its contents.
            continue
        path = _attachment_target(reference, root)
        if (path is not None and not _inside_blocked_tree(path, root)
                and _reference_allowed(path, root, allowed_ids) and not path.is_dir()):
            paths.add(str(path))
    if record.get("role") == "assistant":
        # A path the model wrote is not authorization: it may only name an
        # artifact inside a chat folder this request can already read.
        for source in (record.get("content"), record.get("answerText")):
            for value in _generated_references(source):
                path = _local_path(value, root)
                if (path is not None and not _inside_blocked_tree(path, root)
                        and _reference_allowed(path, root, allowed_ids)
                        and _in_allowed_chat_folders(path, root, allowed_ids) and not path.is_dir()):
                    paths.add(str(path))


def _collect_attachment_grants(record, root, allowed_ids, files, directories):
    """Snapshot only structured user attachments, never model-written references.

    The host records realPath when the user selects an alias. Verify that
    snapshot on every use instead of granting whatever the alias now targets.
    Legacy aliases without a snapshot cannot prove their selected target.
    Folder grants do not follow child symlinks outside the selected tree. KB
    selection remains a separate capability.
    """
    from engine.chat_isolation import path_is_readable
    for reference in _items(record.get("attachments")):
        kind = reference.get("kind", "file")
        if kind not in ("file", "folder"):
            continue
        path = _attachment_target(reference, root)
        original = _local_path(reference.get("path"), root, resolve=False)
        if (path is None or original is None
                or not _direct_store_reference(path, original, root)
                or not _reference_allowed(path, root, allowed_ids)
                or not _reference_allowed(original, root, allowed_ids)
                or not path_is_readable(path, {"root": str(root), "read_paths": [str(path)],
                                                "attachment_paths": [str(path)]})):
            continue
        if kind == "folder":
            if path.is_dir():
                directories.add(str(path))
        elif not path.is_dir():
            files.add(str(path))


def attachment_path_is_authorized(path, scope=None, *, resolved_path=None):
    """Whether a file was selected by this chat's user: attached or typed as a path.

    The scope must come from the host, not from a model argument. A typed path
    counts like an attachment. Folder selections keep their store carve-outs.
    """
    from engine.chat_isolation import current_scope, path_is_readable
    scope = current_scope() if scope is None else scope
    if not isinstance(scope, dict) or not scope.get("root"):
        return False
    try:
        root = Path(scope["root"])
        original = _local_path(str(path), root, resolve=False)
        target = _local_path(str(path), root)
        if original is None or target is None:
            return False
        if resolved_path is not None and target != Path(resolved_path):
            return False
        allowed_ids = set(scope.get("read_chat_ids", []))
        if (not _reference_allowed(target, root, allowed_ids)
                or not _reference_allowed(original, root, allowed_ids)
                or not _direct_store_reference(target, original, root)
                or not path_is_readable(target, scope)):
            return False
        if str(target) in scope.get("attachment_paths", []) or str(target) in scope.get("external_files", []):
            return True
        from engine.chat_isolation import _attachment_directory_is_readable
        return _attachment_directory_is_readable(target, scope)
    except (OSError, ValueError, TypeError, KeyError, RuntimeError):
        return False


def _store_directory(root, name):
    """Reject a store whose directory is a symlink. A missing directory can still name a selection."""
    base = (root / name).absolute()
    try:
        if base.is_symlink() or base.resolve() != base:
            return None
    except (OSError, RuntimeError):
        return None
    return base


def _knowledge_selection(value, root):
    """Resolve a picker item under kb/. Old code-tree references confer no access."""
    if not isinstance(value, str) or not value.strip() or _CONTROLS.search(value):
        return None
    text = value.strip().replace("\\", "/")
    if text == "codebase" or text.startswith("codebase/"):
        return None
    store = _store_directory(root, "kb")
    if store is None:
        return None
    base = root if text == "kb" or text.startswith("kb/") else store
    path = _local_path(text, base)
    lexical = _local_path(text, base, resolve=False)
    if path is None or lexical is None or path != lexical:
        return None
    relative = _inside(path, store)
    if relative is None or not relative.parts:
        return None
    return path


def _collect_kb_refs(record, root, allowed_ids, files, directories):
    """Collect only files and folders selected inside the knowledge base."""
    for field in ("kb", "knowledgeBase"):
        for reference in _items(record.get(field)):
            kind = reference.get("kind", "file")
            if kind not in ("file", "folder"):
                continue
            location = reference.get("path") or reference.get("name")
            if kind == "folder" and location == "MCP":
                continue  # The catalog group selects tools, not a disk directory.
            path = _knowledge_selection(location, root)
            if path is None or not _reference_allowed(path, root, allowed_ids):
                continue
            if kind == "folder":
                if path.is_dir():
                    directories.add(str(path))
            elif not path.is_dir():
                files.add(str(path))


_BROAD_CITATIONS = {
    "/", "/Users", "/Volumes", "/tmp", "/private", "/private/tmp", "/var",
    "/etc", "/usr", "/opt", "/System", "/Library", "/Applications",
}
_PATH_START = r"(?:~?/|(?:\./)?(?:kb|codebase)/)"
_CITED_PATH = re.compile(
    r"file://(?:localhost)?/[^\s<>]+"
    rf"|(?P<open>[`\"'])(?P<quoted>{_PATH_START}(?:(?!(?P=open))[^\n])*)(?P=open)"
    rf"|(?:^|(?<=[\s(\[{{<]))(?P<bare>{_PATH_START}[^\s`\"'<>]*)", re.M,
)


_DENIED_BEFORE_PATH = re.compile(
    r"\b(?:non (?:leggere|aprire|toccare|accedere a|hai accesso a)|"
    r"(?:do not|don't|never) (?:read|open|access)|no access to)\s*$", re.I)
_DENIED_AFTER_PATH = re.compile(
    r"""["'\x60”»)]*\s*,?\s*(?:no(?=\s*(?:$|[.(,!]))|(?:non (?:è |e' )?(?:ammess[oa]|consentit[oa])|is forbidden)\b)""", re.I)


def cited_paths(line):
    for match in _CITED_PATH.finditer(line):
        if (_DENIED_BEFORE_PATH.search(line, max(0, match.start() - 96), match.start())
                or _DENIED_AFTER_PATH.match(line, match.end())):
            continue
        if match['quoted']:
            yield match['quoted']
        else:
            yield (match['bare'] or match.group()).rstrip('.,:;!?)]}')


def _cited_external_grants(source, root, allowed_ids):
    """A path the user typed authorizes that file or folder, like an attachment.

    Explicit project paths grant reads. Broad folders retain their store exclusions.
    """
    files, directories, readable = set(), set(), set()
    if not isinstance(source, str) or not source.strip():
        return files, directories, readable
    from engine.chat_isolation import _private_paths
    private = _private_paths()
    try:
        home = Path.home().resolve()
    except (OSError, RuntimeError):
        home = Path.home()

    def allowed(path, lexical):
        if path is None or lexical is None:
            return False
        if (not _direct_store_reference(path, lexical, root)
                or not _reference_allowed(path, root, allowed_ids)
                or not _reference_allowed(lexical, root, allowed_ids)):
            return False
        if str(path) in _BROAD_CITATIONS or path == home:
            return False
        if any(_inside(path, denied) is not None or path == denied for denied in private):
            return False
        return True

    def accept(raw):
        if not raw:
            return
        path = _local_path(raw, root)
        lexical = _local_path(raw, root, resolve=False)
        if not allowed(path, lexical):
            return
        if path.is_dir():
            directories.add(str(path))
        elif path.is_file() or (path.parent.is_dir() and not path.exists()):
            files.add(str(path))

    for line in _visible_lines(source):
        for raw in cited_paths(line):
            accept(raw)
    return files, directories, readable


def _scoped_dirs(root, identity):
    from engine.project_layout import chat_output_dir, chat_tmp_dir, media_dir
    return (chat_output_dir(root, identity), chat_tmp_dir(root, identity), media_dir(root, identity))


def _private_name(name):
    return name == "provider-session.json" or name.startswith(("native-provider-", "provider-", "YAAM-grok-home-"))


def _provider_private_path(path, root):
    """Native session state and credentials are never shared chat artifacts."""
    from engine.project_layout import DATA_DIR_NAME
    path, root = Path(path), Path(root)
    try:
        parts = path.relative_to(root / DATA_DIR_NAME / "chats").parts
    except ValueError:
        parts = ()
    if len(parts) > 2 and parts[1] == "tmp" and _private_name(parts[2]):
        return True
    try:
        parts = path.relative_to(root / "tmp" / "chats").parts
    except ValueError:
        return False
    return len(parts) > 1 and _private_name(parts[1])


def _existing_scoped_files(root, identity, only=None):
    for directory in _scoped_dirs(root, identity):
        if only is not None:
            # A preview needs one canonical file. Enumerating every build/cache
            # file in each tagged chat can exhaust the viewer's time limit.
            if (directory in only.parents and not _provider_private_path(only, root)
                    and only.resolve() == only and only.is_file()):
                yield str(only)
            continue
        try:
            safe_directory = directory.resolve() == directory and directory.is_dir()
        except (OSError, RuntimeError):
            safe_directory = False
        if not safe_directory:
            continue
        # Do not recurse into symlinked folders or add symlinked files from a
        # granted chat's namespace; they may point to a different chat.
        pending = [directory]
        while pending:
            parent = pending.pop()
            try:
                children = list(parent.iterdir())
            except OSError:
                continue
            for child in children:
                if child.is_symlink() or _provider_private_path(child, root):
                    continue
                if child.is_dir():
                    pending.append(child)
                elif child.is_file():
                    yield str(child)


class UserTexts(list):
    """Trusted user text plus host timestamps, kept out of the model prompt."""
    def __init__(self, texts, timestamps, current="", previous=""):
        super().__init__(texts)
        self.timestamps = timestamps
        self.current = current
        self.previous = previous


def user_texts(payload, root):
    """What the user wrote in this chat, as the host saved and received it.

    Only the user's own messages count: not the model's, not quoted text, not
    messages transferred from another chat, not the combined model prompt.
    """
    identity = _chat_id(payload.get("conversationId"))
    if identity is None:
        return []
    root = Path(root).resolve()
    own = _read_chat(_transcript_path(root, identity), identity)
    messages = [message for message in _items(own.get("messages")) if _user_source(message) is not None]
    texts = [_user_source(message) for message in messages]
    written_at = {}
    for message in messages:
        text = _user_source(message)
        written_at[text] = max(written_at.get(text, 0), timestamp(message.get('sentAt')))
    attachments = [item for message in messages for item in _items(message.get("attachments"))
                   if item.get("kind") != "chat"]
    source = payload.get("sourceText", payload.get("input"))
    current = ""
    if (isinstance(source, str) and payload.get("mode") != "compact"
            and payload.get("sender") != "parent" and _current_request(payload).get("sender") != "parent"):
        current = source
        texts.append(source)
        written_at[source] = time.time()
        attachments.extend(item for item in _items(payload.get("attachments")) if item.get("kind") != "chat")
    # The renderer replaces @attachment with its original path before the
    # model sees the user's words. Verify that exact same representation too,
    # using the shared matcher, never a model-supplied prompt/history.
    if attachments and any('@' in text for text in texts):
        from engine.rendering import render_content
        chat_targets = [message.get("chatTargets") or [] for message in messages]
        if len(texts) > len(messages):
            selected = payload.get("chatMentionTargets")
            selected = {value for value in selected if _chat_id(value)} if isinstance(selected, list) else set()
            chat_targets.append([contact for contact in _items(payload.get("chatTargets"))
                                 if _chat_id(contact.get("id") or contact.get("chatId")) in selected])
        rendered = render_content({'op': 'attachment_texts', 'texts': texts,
                                   'attachments': attachments, 'chatTargetsByText': chat_targets})['value']
        for original, expanded in zip(texts, rendered):
            written_at[expanded] = max(written_at.get(expanded, 0), written_at.get(original, 0))
        texts.extend(rendered)
    # The UI may already have persisted this turn. Match its queue entry before
    # looking back one user turn. Transfers and quoted legacy turns break the chain.
    user_turns = [m for m in _items(own.get("messages")) if m.get("role") == "user"]
    entry = payload.get("sourceQueueEntryId")
    if entry:
        index = next((i for i, m in enumerate(user_turns) if m.get("queueEntryId") == entry), len(user_turns))
        user_turns = user_turns[:index]
    previous = _user_source(user_turns[-1]) if current and user_turns else ""
    return UserTexts([text for text in dict.fromkeys(texts) if text.strip()], written_at, current, previous or "")


def build_chat_scope(payload, root, *, artifact_path=None):
    """Return the provider isolation contract, or None for legacy non-chat runs.

    Read saved selections and the current user request supplied by the host.
    Directory creation belongs to the isolation context manager before the
    provider process is launched.
    """
    raw_identity = payload.get("conversationId")
    if raw_identity in (None, ""):
        return None
    identity = _chat_id(raw_identity)
    if identity is None:
        raise ValueError("Invalid chat conversation ID.")
    root = Path(root).resolve()
    own_path = _transcript_path(root, identity)
    from engine.chat_rewind_permissions import permission_generation
    permission_version = permission_generation(root, identity)
    own = _read_chat(own_path, identity)
    # The renderer captures this alongside the prompt. Reading only the latest
    # on-disk version here would accept an older prompt queued before deletion.
    if own.get("rewindCleanupPending"):
        raise ValueError("Reload the conversation to finish its pending rewind.")
    if "messageDeletionVersion" in payload and payload["messageDeletionVersion"] != own.get("messageDeletionVersion", ""):
        raise ValueError("Conversation history changed. A fresh native session is required.")
    generation = payload.get("subagentDeletionVersion", own.get("subagentDeletionVersion", ""))
    if not isinstance(generation, str) or (generation and not re.fullmatch(r"[A-Za-z0-9_-]{1,200}", generation)):
        raise ValueError("Invalid provider session generation.")
    allowed_ids = {identity}
    from engine.subagent_scope import load_subagent_scope
    snapshot = load_subagent_scope(root, identity)
    parent_id = snapshot["parentChatId"] if snapshot else None
    # A child transcript records inputs. Only its host-owned snapshot records
    # capabilities, including later grants authorized through the parent.
    if not parent_id and re.fullmatch(r"subchat-[0-9a-f]{40}", identity):
        # Legacy identity only restricts this run. It never authorizes an
        # external capability or requires opening the parent's transcript.
        origin = own.get("subagentOrigin")
        if not isinstance(origin, dict) or _subagent_conversation_id(origin.get("chatId"), origin.get("id")) != identity:
            raise ValueError("The subagent has no verified creation identity.")
        parent_id = origin["chatId"]
    if snapshot:
        allowed_ids.update(snapshot["scope"].get("read_chat_ids", []))
    continuations = {} if parent_id else _subagent_continuations(own, root, identity)
    allowed_ids.update(continuations)
    known = {}
    # When each grant was given: a later removal from the chat's access list
    # voids it (engine.chat_access), a later message grants it again.
    granted_at = {}

    def stamp(keys, when):
        for key in keys:
            granted_at[key] = max(granted_at.get(key, 0.0), when)

    message_ids = set()

    def take_tag(source, target, contact, when):
        if not _has_mention(source, contact):
            return
        message_ids.add(target)
        stamp(["tag:" + target, "message:" + target], when)
        if _has_mention(source, contact, read=True):
            allowed_ids.add(target)
            stamp(["chat:" + target], when)
        return True

    creation_sources = []
    grant_messages = [] if parent_id else list(_items(own.get("messages")))
    for message in grant_messages:
        source = _user_source(message)
        if source is None:
            continue
        creation_sources.append(source)
        when = timestamp(message.get("sentAt"))
        for contact in _items(message.get("chatTargets")):
            target = _chat_id(contact.get("id") or contact.get("chatId"))
            if target:
                known[target] = contact
                take_tag(source, target, contact, when)
    for contact in _items(payload.get("chatTargets")):
        target = _chat_id(contact.get("id") or contact.get("chatId"))
        if target:
            known[target] = contact
    # Transfers omit input/sourceText. Never infer fresh permissions from the
    # combined model prompt, its summary, history, or received correspondence.
    source = payload.get("sourceText", payload.get("input"))
    current_is_user = (isinstance(source, str) and payload.get("mode") != "compact"
                       and payload.get("sender") != "parent" and _current_request(payload).get("sender") != "parent")
    if current_is_user:
        creation_sources.append(source)
    current_time = time.time()
    mentions = payload.get("chatMentionTargets")
    current_tags = set()
    if current_is_user and not parent_id and isinstance(mentions, list):
        for target in mentions:
            if _chat_id(target) and target in known:
                if take_tag(source, target, known[target], current_time):
                    current_tags.add(target)
    if parent_id:
        message_ids = {value for value in message_ids if value != parent_id and not value.startswith("subchat-")}
        allowed_ids.discard(parent_id)
        allowed_ids = {value for value in allowed_ids if value == identity or not value.startswith("subchat-")}

    paths, kb_files, kb_directories = set(), set(), set()
    selected_mcps = []
    attachment_files, attachment_directories = set(), set()
    external_files, external_dirs, external_read_dirs = set(), set(), set()

    def take_citations(source, when):
        cited_files, cited_dirs, cited_reads = _cited_external_grants(source, root, allowed_ids)
        external_files.update(cited_files)
        external_dirs.update(cited_dirs)
        external_read_dirs.update(cited_reads)
        stamp(cited_files | cited_dirs | cited_reads, when)

    from engine.kb import RDP_MCP, mcps_from_kb_refs

    def take_kb(record, when):
        selected_mcps.extend(item for item in mcps_from_kb_refs(record.get("kb", record.get("knowledgeBase", [])))
                             if item != RDP_MCP)
        files, directories = set(), set()
        _collect_kb_refs(record, root, allowed_ids, files, directories)
        kb_files.update(files)
        kb_directories.update(directories)
        stamp(files | directories, when)

    def take_attachments(record, when):
        files, directories = set(), set()
        _collect_attachment_grants(record, root, allowed_ids, files, directories)
        attachment_files.update(files)
        attachment_directories.update(directories)
        stamp(files | directories, when)

    if not parent_id:
        # Chat-wide + selections carry no time of their own.
        take_kb(own, 0.0)
        for message in grant_messages:
            if message.get("role") == "user" and not message.get("subagentSeed") and message.get("sender") != "parent" and not any(message.get(key) for key in
                    ("transfer", "inReplyToTransferId", "sourceTransferId", "sourceChatId")):
                when = timestamp(message.get("sentAt"))
                take_kb(message, when)
                take_attachments(message, when)
                take_citations(_user_source(message), when)
    references_by_chat = {}
    for target in sorted(allowed_ids):
        path = own_path if target == identity else _transcript_path(root, target)
        if path is not None:
            paths.add(str(path))
        if parent_id:
            continue
        chat = own if target == identity else _read_chat(path, target)
        references = paths if target == identity else set()
        _collect_refs(chat, root, allowed_ids, references)
        for message in _items(chat.get("messages")):
            _collect_refs(message, root, allowed_ids, references)
        if target != identity:
            for value in references:
                references_by_chat.setdefault(value, []).append(target)
            paths.update(_existing_scoped_files(root, target, artifact_path))
        # Deliberately do not inspect this chat's contacts for further grants.
    if current_is_user and not parent_id:
        # Historical MCP/file selections may be supplied for reconstruction;
        # only the current selections are new grants after a user revocation.
        selection = {**payload, "kb": payload.get("currentKb", payload.get("kb"))}
        _collect_refs(selection, root, allowed_ids, paths)
        _collect_refs(_current_request(payload), root, allowed_ids, paths)
        take_kb(selection, current_time)
        take_kb(_current_request(payload), current_time)
        take_attachments(payload, current_time)
        take_attachments(_current_request(payload), current_time)
        take_citations(source, current_time)
    if not parent_id:
        # RDP follows the current picker, even when history retains an older grant.
        active_kb = own.get("kb", own.get("knowledgeBase", []))
        if current_is_user:
            active_kb = payload.get("currentKb", payload.get("kb", active_kb))
        if RDP_MCP in mcps_from_kb_refs(active_kb):
            selected_mcps.append(RDP_MCP)
    paths.update(kb_files)
    paths.update(attachment_files)
    paths.update(external_files)
    # Revoking a read tag also withdraws exact paths obtained only through
    # that transcript. A direct selection or another live tag still applies.
    indirect = {p: ids for p, ids in references_by_chat.items() if p not in paths}
    paths.update(indirect)

    output_dir, temp_dir, media_dir = _scoped_dirs(root, identity)
    directories = [output_dir, temp_dir, media_dir]
    try:
        safe_directories = all(path.resolve() == path for path in directories)
    except (OSError, RuntimeError):
        safe_directories = False
    if not safe_directories:
        raise ValueError("Chat storage directories cannot be symbolic links.")
    from engine.chat_creation_authorization import history_creation_blocked
    scope = {"root": str(root), "chat_id": identity, "read_chat_ids": sorted(allowed_ids),
             "permission_generation": permission_version,
             "message_chat_ids": sorted(message_ids),
             "current_tagged_chat_ids": sorted(current_tags),
             "chat_tag_contacts": {target: {key: known[target][key] for key in ("id", "chatId", "identifierLabel", "name")
                                            if key in known[target]} for target in message_ids if target in known},
             "history_chat_creation_blocked": history_creation_blocked(creation_sources),
             "mcp_servers": selected_mcps,
             "subagent_policy_version": 1, "enforce_native_subagent_scope": True,
             "subagent_parent_configuration": {key: payload.get(key) for key in
                                                ("provider", "model", "effort", "permissionMode")},
             "provider_session_generation": generation,
             **({"subagent_parent_chat_id": parent_id} if parent_id else {}),
             **({"subagent_continuation_chat_ids": sorted(continuations)} if continuations else {}),
             "read_paths": sorted(paths),
             **({"read_path_sources": indirect} if indirect else {}),
             "attachment_paths": sorted(attachment_files), "attachment_dirs": sorted(attachment_directories),
             "external_files": sorted(external_files), "external_dirs": sorted(external_dirs),
             "external_read_dirs": sorted(external_read_dirs - external_dirs),
             "knowledge_base_paths": sorted(kb_files), "knowledge_base_dirs": sorted(kb_directories),
             "write_dirs": [] if payload.get("mode") == "compact" else [str(output_dir), str(temp_dir)],
             "output_dir": str(output_dir), "temp_dir": str(temp_dir), "media_dir": str(media_dir),
             "granted_at": granted_at}
    if not parent_id and not own.get("titleEdited") and not payload.get("mode") and not payload.get("typingHints"):
        first = first_user_message(own)
        entry = payload.get("sourceQueueEntryId")
        if first is None or (entry and entry == first.get("queueEntryId")):
            # An empty chat may receive its first user message on a retained session.
            scope["title_summary_entry"] = entry if current_is_user and isinstance(entry, str) else ""
    if own.get("messageDeletionVersion") and generation == own.get("subagentDeletionVersion", ""):
        from engine.provider_sessions import session_generation
        scope["provider_session_generation"] = session_generation(temp_dir) or own["messageDeletionVersion"]
    scope["message_deletion_generation"] = own.get("messageDeletionVersion", "")
    if current_is_user and not parent_id:
        from engine.subagent_capabilities import requested_selections
        selections = requested_selections(source)
        if selections:
            scope["subagent_selections"] = selections
    from engine.chat_quotes import normalize as normalize_quote
    current_request = _current_request({"prompt": payload.get("followupPrompt")}) or _current_request(payload)
    allowed_quotes = [ref for value in current_request.get("quotes", [])
                      if (ref := normalize_quote(value))] if isinstance(current_request.get("quotes"), list) else []
    if allowed_quotes:
        scope["allowedQuotes"] = allowed_quotes
        scope["quoteGeneration"] = generation
        scope["quoteHistoryGeneration"] = own.get("messageDeletionVersion", "")
    # The user's later decisions: approved requests and entries removed from the list.
    from engine.chat_access import effective_scope
    return effective_scope(scope)
