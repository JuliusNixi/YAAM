"""Canonical paths for YAAM projects and their conversation workspaces."""

import hashlib
import re
import stat
from pathlib import Path

DATA_DIR_NAME = "YAAM-data"
FINDER_METADATA_NAME = ".DS_Store"
WORKFLOW_FILE_NAME = "workflow.json"
CHAT_ID = re.compile(r"[A-Za-z0-9_-]{1,80}\Z")
EDITOR_FILES = ("code-editor.json", "notebook-settings.json", "terminal-sessions.json",
                "python-settings.json", "c-settings.json", "node-settings.json")

# Normal chats use UUIDs and native subchats use an alphanumeric digest.
CHAT_FOLDER = re.compile(r"(?:chat|subchat)-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*\Z")
CHAT_DIRS = frozenset(("output", "tmp", "media"))
ACCESS_FILES = frozenset(("access.json", "access.json.lock", "access-created.txt"))
TERMINAL_HISTORY = "chat-terminals.sqlite3"
TERMINAL_FILES = frozenset((TERMINAL_HISTORY, TERMINAL_HISTORY + "-journal"))
PARENT_FILES = ACCESS_FILES | TERMINAL_FILES | {"subagent-index.json", "subagent-index.lock",
                               "native-child-generations.json", "subagent-managed-owner.lock"}
CHILD_FILES = ACCESS_FILES | TERMINAL_FILES | {"subagent-scope.json", "native.json", "native-tasks.json", "permission-needed.json"}
NATIVE_CHECKPOINT = re.compile(r"native-checkpoint-[0-9a-f]{64}\.json\Z")


def is_finder_metadata(entry):
    """Ignore Finder's regular file without following a same-named symlink."""
    if entry.name != FINDER_METADATA_NAME:
        return False
    try:
        return stat.S_ISREG(entry.stat(follow_symlinks=False).st_mode)
    except FileNotFoundError:
        return True  # Finder removed the entry during enumeration.


def data_dir(root):
    return Path(root) / DATA_DIR_NAME


def workflow_dir(root):
    return data_dir(root) / "workflow"


def editor_dir(root):
    return data_dir(root) / "editor"


def chats_dir(root):
    return data_dir(root) / "chats"


def chat_dir(root, chat_id):
    return chats_dir(root) / chat_id


def chat_file(root, chat_id):
    return chat_dir(root, chat_id) / f"{chat_id}.json"


def chat_output_dir(root, chat_id):
    return chat_dir(root, chat_id) / "output"


def chat_tmp_dir(root, chat_id):
    return chat_dir(root, chat_id) / "tmp"


def chat_scratch(folder):
    scratch = folder / "tmp"
    if scratch.resolve() != scratch:
        raise ValueError("Unsafe chat scratch directory.")
    scratch.mkdir(parents=True, exist_ok=True)
    return scratch


def media_dir(root, chat_id):
    return chat_dir(root, chat_id) / "media"


def unscoped_media_dir(root):
    """Media saved while no chat is active, for example a workflow run."""
    return data_dir(root) / "media"


def attachments_dir(root):
    return data_dir(root) / ".attachments"


def launch_store(root):
    return data_dir(root) / ".provider-launch"


def launch_prefix(chat_id):
    return "launch-" + hashlib.sha256(chat_id.encode("utf-8")).hexdigest() + "-"
