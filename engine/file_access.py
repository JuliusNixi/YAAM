"""What the model itself may read and write: the rules the file-access hook applies.

YAAM does not confine the provider CLI: its commands, scripts and programs run
as in the user's Terminal, under the permission mode selected for the CLI.
Before each tool call, a hook (engine.file_access_hook) checks the files the
model names: the path of a file tool and the paths written in a shell command.
What a program reads or writes by itself is not the model's access.

For a chat, by default:

- read: the chat's own folder and what the user granted (attachments, typed
  paths, + selections, @ tagged chats, approved requests);
- create: in the chat's output and tmp, and inside granted external folders;
- change in place: own working files and results, or paths approved for writing;
- rename and delete: temporary files in this chat's tmp, or paths approved
  for deletion. Same-name moves between granted directories need no approval.

A broad grant (for example ~/Desktop around the project) never opens the
project's private stores: other chats, kb, codebase, launch files. In the
chat's runtime, the CLIs' private homes keep their logins, the copies of the
user's settings and the files of YAAM's hook out of the model's reach, and the
homes stay in place; the CLI settings the project holds (.claude, .codex...)
never change.
"""
import os
from pathlib import Path
import sys
import unicodedata

# Legacy classification for metadata callers. This is not an authorization
# boundary: every file read, including system locations, requires a grant.
USER_DATA_ROOTS = ("/Users", "/Volumes", "/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp",
                   "/var/folders", "/private/var/folders", "/var/root", "/private/var/root",
                   "/home", "/root", "/mnt", "/media", "/run/user")
# Firmlinks show the data volume at the root (/Users, /private, ...): the same
# files under /System/Volumes/Data are the same user data.
DATA_VOLUME = "/System/Volumes/Data"
DEVICES = ("/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty", "/dev/zero", "/dev/random", "/dev/urandom")
# Stores inside the project that a broad folder grant never opens.
STORES = ("kb", "codebase", "YAAM-data/chats", "YAAM-data/.attachments", "YAAM-data/.deleted-chats", "YAAM-data/.chat-metadata", "YAAM-data/media", "YAAM-data/.provider-launch",
          "chats", "outputs/chats", "output/chats", "tmp/chats", ".YAAM/media")
CASE_INSENSITIVE = sys.platform == "darwin" or os.name == "nt"
# The CLIs' private homes in the chat's runtime and in its saved sessions.
RUNTIME_HOMES = ("provider-", "native-provider-", "YAAM-grok-home-")
# What a CLI keeps there that the model never reads or changes, although it is
# in its chat folder: logins, copies of the user's own settings (API keys
# included) and the files, or hooks folders, that install YAAM's file-access hook.
LOGIN_FILES = ("auth.json", ".credentials.json", "oauth_creds.json", "google_accounts.json",
               "mcp-oauth-tokens.json", "auth.json.lock", "oauth_creds.lock")
RUNTIME_SETTINGS = ("config.toml", "settings.json", "settings.local.json", "hooks.json", "sandbox.toml",
                    ".claude.json")
# Native control receipts are host authority, not ordinary saved tool results.
RUNTIME_CONTROL_DIRS = ("native-stops", "yaam-tui")
RUNTIME_CONTROL_FILES = ("lifecycle.py", "lifecycle.jsonl")
# The CLIs read their project settings from their working folder, the project:
# the model never changes them, whatever it was granted.
PROJECT_CLI_SETTINGS = (".claude", ".codex", ".grok", ".qwen", ".gemini", ".mcp.json")


def canonical(path, cwd=None, *, home=None):
    """The absolute, symlink-resolved form of *path* as the file system sees it."""
    text = str(path)
    if text.startswith("~"):
        head, _sep, tail = text.partition("/")
        if head == "~":
            text = os.path.join(home or os.path.expanduser("~"), tail)
        else:
            text = os.path.expanduser(text)
    if not os.path.isabs(text):
        text = os.path.join(cwd or os.getcwd(), text)
    resolved = os.path.realpath(os.path.normpath(text))
    if resolved == DATA_VOLUME or resolved.startswith(DATA_VOLUME + "/"):
        resolved = resolved[len(DATA_VOLUME):] or "/"
    return unicodedata.normalize("NFC", resolved)


def key(path):
    """Normalize separators and the default case rules for path comparisons."""
    text = unicodedata.normalize("NFC", str(path))
    if os.sep != "/":
        text = text.replace(os.sep, "/")
    return text.casefold() if CASE_INSENSITIVE else text


def within(path, root):
    path_key, root_key = key(path), key(root)
    return path_key == root_key or path_key.startswith(root_key.rstrip("/") + "/")


def native_generation_metadata(path, root):
    """Host journals, atomic drafts and native control receipts stay private."""
    from engine.project_layout import DATA_DIR_NAME, TERMINAL_FILES
    store = key(os.path.join(str(root), DATA_DIR_NAME, "chats"))
    candidate = key(path)
    if not candidate.startswith(store + "/"):
        return False
    parts = candidate[len(store) + 1:].split("/")
    if len(parts) >= 2:
        name = parts[1]
        if name.startswith('.subagent-') and name.endswith('.tmp'):
            return True
    if len(parts) == 2:
        name = parts[-1]
        return name in TERMINAL_FILES or name in ("native-child-generations.json", "subagent-index.json", "subagent-index.lock",
                        "subagent-managed-owner.lock")
    if len(parts) >= 3 and parts[1] == "tmp" and (parts[2] == "transcript.lock"
            or parts[2].startswith(".subagent-") and parts[2].endswith(".tmp")):
        return True
    # A runtime can contain another provider's private home. Match each
    # boundary, rather than treating arbitrary output paths with these names
    # as metadata. This check also applies to selected-file MCP reads.
    for index, part in enumerate(parts[1:], 1):
        if part.startswith(tuple(key(name) for name in RUNTIME_HOMES)) and index + 1 < len(parts):
            relative = parts[index + 1:]
            if relative[0] in RUNTIME_CONTROL_DIRS or len(relative) == 1 and relative[0] in RUNTIME_CONTROL_FILES:
                return True
    return False


def _forms(path):
    """Host grants name resolved paths; replacing one with a link voids it."""
    lexical = unicodedata.normalize("NFC", os.path.normpath(str(path)))
    if lexical == DATA_VOLUME or lexical.startswith(DATA_VOLUME + "/"):
        lexical = lexical[len(DATA_VOLUME):] or "/"
    try:
        resolved = canonical(lexical)
    except (OSError, ValueError, RuntimeError):
        return ()
    if key(lexical) != key(resolved):
        return ()
    return tuple(dict.fromkeys((lexical, resolved)))


class Policy:
    """The file-access rules of one chat, from its effective scope (engine.chat_access)."""

    def __init__(self, scope, created=(), *, home=None):
        from engine.project_layout import chat_dir, chat_file
        from engine.chat_rewind_permissions import require_generation
        require_generation(scope["root"], scope["chat_id"], scope.get("permission_generation", ""))
        self.scope = scope
        self.home = home or os.path.expanduser("~")
        self.root = canonical(scope["root"])
        self.chat_id = str(scope["chat_id"])
        self.chat_folder = canonical(chat_dir(self.root, self.chat_id))
        self.archive = str(Path(self.chat_folder).parent)
        allowed = {key(os.path.join(self.chat_folder, name)) for name in ("output", "tmp")}
        self.own = [form for value in scope.get("write_dirs", []) for form in _forms(value) if key(form) in allowed]
        from engine.chat_access import ACCESS_FILE, CREATED_FILE
        from engine.subagent_scope import SNAPSHOT_FILE, archived_child_folders
        self.host_metadata = os.path.join(self.chat_folder, SNAPSHOT_FILE)
        self.archived_children = [str(value) for value in archived_child_folders(scope)]
        self.protected = [canonical(chat_file(self.root, self.chat_id)),
                          canonical(Path(self.root) / "YAAM-data" / ".chat-metadata" / ".chat-management.json"),
                          canonical(Path(self.root) / "YAAM-data" / ".chat-metadata" / ".chat-messages.json"),
                          *(os.path.join(self.chat_folder, name)
                            for name in (ACCESS_FILE, ACCESS_FILE + ".lock", CREATED_FILE, SNAPSHOT_FILE,
                                         "subagent-index.json", "native-tasks.json", "permission-needed.json"))]
        self.deleted_chats = canonical(Path(self.root) / "YAAM-data" / ".deleted-chats")
        self.chat_metadata = canonical(Path(self.root) / "YAAM-data" / ".chat-metadata")
        self.launch = canonical(Path(self.root) / "YAAM-data" / ".provider-launch")
        self.stores = [canonical(Path(self.root) / name) for name in STORES]
        self.cli_settings = [canonical(Path(self.root) / name) for name in PROJECT_CLI_SETTINGS]
        from engine.chat_isolation import _private_paths
        self.private = [str(path) for path in _private_paths()]
        self.user_roots = list(USER_DATA_ROOTS) + [self.root, canonical(self.home)]
        read_ids = [identity for identity in scope.get("read_chat_ids", []) if identity != self.chat_id]
        self.tagged = [canonical(chat_dir(self.root, identity)) for identity in read_ids]
        exact = []
        for name in ("read_paths", "attachment_paths", "external_files", "knowledge_base_paths"):
            exact.extend(form for value in scope.get(name, []) for form in _forms(value))
        self.exact_reads = set(key(value) for value in exact)
        self.selected_files = {key(form) for name in ("attachment_paths", "external_files")
                               for value in scope.get(name, []) for form in _forms(value)}
        # Attached, typed and named folders, validated like the host's own reads
        # (engine.chat_isolation): a folder replaced by a link or placed in a
        # private store grants nothing, and a broad one keeps the stores out.
        from engine.chat_isolation import _attachment_directory_grants
        self.folders = [(str(directory), [str(path) for path in excluded], writable)
                        for directory, excluded, writable in _attachment_directory_grants(scope)]
        self.knowledge = [form for value in scope.get("knowledge_base_dirs", []) for form in _forms(value)]
        self.mail_paths = [form for path in scope.get("mail_paths", []) for form in _forms(path)]
        self.kb = canonical(Path(self.root) / "kb")
        self.codebase = canonical(Path(self.root) / "codebase")
        self.knowledge_files = {key(form) for value in scope.get("knowledge_base_paths", []) for form in _forms(value)}
        self.approved = {level: [form for item in scope.get("approved", []) if item.get("access") in levels
                                 for form in _forms(item.get("path", ""))]
                         for level, levels in (("read", ("read", "create", "write", "delete")),
                                               ("create", ("create", "write", "delete")),
                                               ("write", ("write", "delete")), ("delete", ("delete",)))}
        # A host-attested delegation to a direct child may share an artifact
        # without granting the parent's conversation. This is not an approval
        # requested by the child, and never opens the parent's chat folder.
        parent_id = scope.get("subagent_parent_chat_id")
        parent_artifacts = [canonical(chat_dir(self.root, parent_id) / name)
                            for name in ("output", "tmp", "media")] if parent_id else []
        self.delegated_artifacts = [form for item in scope.get("approved", [])
                                    for form in _forms(item.get("path", ""))
                                    if any(within(form, folder) for folder in parent_artifacts)]
        child_created = []
        self.child_artifacts = []
        self.child_transcripts = set()
        if not scope.get("subagent_parent_chat_id"):
            from engine.subagent_scope import indexed_child_ids
            from engine.chat_rewind_permissions import child_owned_paths, exclusions
            hidden = set(exclusions(self.root, self.chat_id).get("childOwned", ()))
            for identity in set(scope.get("subagent_continuation_chat_ids", [])) | indexed_child_ids(scope):
                if canonical(chat_dir(self.root, identity)) in self.archived_children:
                    continue
                child_created.extend(child_owned_paths(self.root, identity, hidden))
                self.child_transcripts.add(canonical(chat_file(self.root, identity)))
                self.child_artifacts.extend(canonical(chat_dir(self.root, identity) / part)
                                            for part in ("output", "tmp", "media"))
        self.created = [form for value in [*created, *child_created, *scope.get("inherited_owned_paths", [])]
                        if isinstance(value, str) and value.startswith("/") for form in _forms(value)]

    # -- building blocks

    def project_store_alias(self, path, resolved):
        """A link inside a protected store cannot borrow the target's permissions."""
        return (within(path, self.kb) or within(path, self.codebase)) and key(path) != key(resolved)

    def _in_store(self, path, grant):
        """True when *grant* is a broad folder around a private store holding *path*."""
        for store in self.stores + self.private + [self.launch]:
            if within(path, store) and not within(grant, store):
                return True
        return False

    def _tree(self, path, trees):
        return any(within(path, tree) and not self._in_store(path, tree) for tree in trees)

    def _store_selected(self, path):
        """An approval never substitutes for a KB selection or a chat tag.

        Keep this check independent of approval level: read, write and delete
        grants must all respect the same store boundaries.
        """
        if within(path, self.chat_metadata) or within(path, self.deleted_chats):
            return False
        if within(path, self.kb) or within(path, self.codebase):
            if key(path) in self.selected_files or self._folder(path, create=True):
                return True
            return within(path, self.kb) and (key(path) in self.knowledge_files or self._tree(path, self.knowledge))
        if self.mail_paths and self._tree(path, self.mail_paths):
            from engine.chat_scope import _provider_private_path
            return not _provider_private_path(path, self.root)
        for store in self.stores:
            if within(path, store):
                return (within(path, self.chat_folder) or self._own(path) or self._tagged(path)
                        or key(path) in self.exact_reads or self._folder(path)
                        or any(within(path, grant) for grant in self.delegated_artifacts))
        return True

    def _folder(self, path, *, create=False):
        """Inside a granted folder, out of the stores it contains; *create* needs one the model may add to."""
        return any(within(path, directory) and not any(within(path, store) for store in excluded)
                   and (writable or not create) for directory, excluded, writable in self.folders)

    def _own(self, path):
        return any(within(path, tree) for tree in self.own)

    def _created(self, path):
        return any(within(path, value) for value in self.created)

    def _runtime(self, path):
        """The parts of *path* from a CLI's private home of this chat on, or ()."""
        if not within(path, self.chat_folder):
            return ()
        parts = os.path.relpath(path, self.chat_folder).split(os.sep)
        for index, part in enumerate(parts):
            if part.startswith(RUNTIME_HOMES):
                return tuple(parts[index:])
        return ()

    def _private_runtime(self, path):
        """A login, a settings copy or a hook of YAAM in a CLI's private home (RUNTIME_SETTINGS)."""
        below = [key(part) for part in self._runtime(path)[1:]]
        return bool(below) and (below[-1] in {key(name) for name in LOGIN_FILES + RUNTIME_SETTINGS}
                                or "hooks" in below)

    def _tagged(self, path):
        from engine.chat_scope import _provider_private_path
        if path in self.child_transcripts or any(within(path, folder) for folder in self.child_artifacts):
            return not _provider_private_path(path, self.root)
        for folder in self.tagged:
            if not within(path, folder):
                continue
            relative = os.path.relpath(path, folder)
            parts = relative.split(os.sep)
            if relative == "." or parts[0] in ("output", "tmp", "media") or len(parts) == 1 and parts[0].endswith(".json"):
                return not _provider_private_path(path, self.root)
        return False

    def is_user_data(self, path):
        return any(within(path, root) for root in self.user_roots)

    def is_device(self, path):
        return path in DEVICES or within(path, "/dev/fd")

    # -- the rules

    def can_read(self, path):
        """Reading a file, or listing a folder."""
        if not self._store_selected(path):
            return False
        if key(Path(path).name) == "permission-needed.json" and key(Path(path).parent.parent) == key(self.archive):
            return False
        from engine.subagent_scope import forbidden_child_conversation_path
        from engine.native_archive_access import archived_native_path
        if forbidden_child_conversation_path(self.scope, path):
            return False
        if (native_generation_metadata(path, self.root) or archived_native_path(path, self.scope)
                or within(path, self.launch) or self._private_runtime(path) or key(path) == key(self.host_metadata)
                or any(within(path, folder) for folder in self.archived_children)):
            return False
        # The chat's own folder includes its CLI's runtime, such as saved tool results.
        if key(path) in self.exact_reads or within(path, self.chat_folder) or self._own(path) or self._created(path):
            return True
        if any(within(path, value) for value in self.private):
            return False
        if self._tagged(path):
            return True
        if self._folder(path) or self._tree(path, self.knowledge) or self._tree(path, self.approved["read"]):
            return True
        # The absence of user-data markers is not authorization. In particular
        # files in /etc, /opt or another user's home need explicit grants too.
        # Executing installed programs remains governed by the provider mode.
        return self.is_device(path)

    def can_read_tree(self, path):
        """Recursive reads cannot include stores excluded from a broad grant.

        Check boundaries, not every file in a potentially large project.
        Callers can search/copy the specifically granted source directories.
        """
        from engine.native_archive_access import contains_archived_native_history
        if not self.can_read(path):
            return False
        # Whole-conversation copies include host metadata. A scratch directory
        # can also contain a private recovery snapshot during native cleanup.
        folder = Path(path)
        if key(folder.parent) == key(self.archive):
            return False
        if key(folder.name) == "tmp" and key(folder.parent.parent) == key(self.archive):
            try:
                with os.scandir(folder) as entries:
                    if any(native_generation_metadata(entry.path, self.root) for entry in entries):
                        return False
            except OSError:
                return False
        boundaries = [*self.stores, *self.private, self.launch, self.host_metadata,
                      os.path.join(self.chat_folder, "permission-needed.json"),
                      os.path.join(self.chat_folder, "native-child-generations.json"),
                      os.path.join(self.chat_folder, "subagent-index.json")]
        if any(within(boundary, path) and not self.can_read(boundary) for boundary in boundaries):
            return False
        return not contains_archived_native_history(path, self.scope)

    def _writable_target(self, path):
        from engine.chat_scope import _provider_private_path
        from engine.subagent_scope import forbidden_child_conversation_path
        from engine.native_archive_access import archived_native_path
        if forbidden_child_conversation_path(self.scope, path) or not self._store_selected(path):
            return False
        runtime = self._runtime(path)
        schema_root = (".gemini", "antigravity-cli", "mcp")
        native_schemas = any(runtime[index:index + 3] == schema_root for index in range(len(runtime)))
        return not (native_schemas or native_generation_metadata(path, self.root) or archived_native_path(path, self.scope)
                    or _provider_private_path(Path(path), Path(self.root)) and not within(path, self.chat_folder)
                    or any(within(path, folder) for folder in self.archived_children)
                    or path in self.protected or any(key(path) == key(value) for value in self.protected)
                    or within(path, self.launch) or self._private_runtime(path)
                    or any(within(path, value) for value in self.private + self.cli_settings))

    def can_create(self, path):
        """Creating a file or folder that does not exist yet."""
        if self.is_device(path):
            return True
        if within(path, self.archive) and not self._own(path):
            return False
        if not self._writable_target(path):
            return False
        if within(path, self.kb) or within(path, self.codebase):
            return self._tree(path, self.approved["write"])
        return self._own(path) or self._created(path) or self._folder(path, create=True) or self._tree(path, self.approved["create"])

    def is_external_folder(self, path):
        return os.path.isdir(path) and not any(within(path, store) for store in self.stores + self.private)

    def can_modify(self, path):
        """Changing an existing file in place (content, permissions, times)."""
        if self.is_device(path):
            return True
        if not self._writable_target(path):
            return False
        if within(path, self.kb) or within(path, self.codebase):
            return self._tree(path, self.approved["write"])
        if within(path, self.archive) and not self._own(path):
            # A parent can edit an existing child artifact in place. This
            # capability does not authorize new names in the child's folders.
            return os.path.isfile(path) and any(within(path, folder) for folder in self.child_artifacts)
        return self._own(path) or self._created(path) or self._tree(path, self.approved["write"])

    def can_delete(self, path):
        """Deleting, or renaming, an existing file or folder."""
        if within(self.archive, path) or within(path, self.archive) and not self._own(path):
            return False
        if not self._writable_target(path) or any(key(path) == key(value) for value in self.own):
            return False
        if within(path, self.kb) or within(path, self.codebase):
            return self._tree(path, self.approved["delete"])
        # A CLI's private home, or a folder in it, holds its settings and YAAM's hook.
        if self._runtime(path) and os.path.isdir(path) and not os.path.islink(path):
            return False
        temporary = self._own(path) and within(path, os.path.join(self.chat_folder, "tmp"))
        return temporary or self._tree(path, self.approved["delete"])

    def can_write(self, path):
        return self.can_modify(path) if os.path.lexists(path) else self.can_create(path)

    def needs_record(self, path):
        """A path the model creates outside its own folders: remember that it is the model's."""
        return not (self._own(path) or self._created(path) or self.is_device(path))

    def can_move(self, source, target):
        """Moving *source* to *target* (the final name, not a folder that receives it)."""
        if (not self.can_read(source) or not self._writable_target(source) or within(self.archive, source)
                or within(source, self.archive) and not self._own(source)
                or any(key(source) == key(folder) for folder in self.own)):
            return False
        replaces = os.path.lexists(target)
        if replaces and not self.can_delete(target):
            return False
        if self.can_delete(source) and (self.can_modify(target) if replaces else self.can_create(target)):
            return True
        # A file keeps its name when it moves between folders the model may add to.
        same_name = os.path.basename(source) == os.path.basename(target)
        parent = os.path.dirname(source)
        return (same_name and not replaces and not within(source, self.kb) and not within(source, self.codebase)
                and (self._own(parent) or self._folder(parent, create=True) or self._tree(parent, self.approved["create"]))
                and self.can_create(target))
