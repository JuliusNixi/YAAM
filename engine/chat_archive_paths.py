"""Shared metadata for a project chat archive."""
from pathlib import Path

from engine.project_layout import DATA_DIR_NAME


def is_project_store(folder):
    return folder.name == "chats" and folder.parent.name == DATA_DIR_NAME


def metadata_dir(directory, *, create=False):
    folder = Path(directory)
    # Embedded clients supply their entire store instead of a project layout.
    if is_project_store(folder):
        folder = folder.parent / ".chat-metadata"
    if folder.is_symlink() or folder.parent.is_symlink():
        raise ValueError("Unsafe chat metadata directory.")
    if create:
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    return folder


def staging_dir(file):
    """Keep uncommitted project chat files in the host's private metadata area."""
    store = file.parent.parent
    return metadata_dir(store, create=True) if is_project_store(store) else file.parent
