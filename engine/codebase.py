"""Filesystem operations of the YAAM code editor."""
import codecs
import errno
import hashlib
import json
import os
import re
import shutil
import stat
import uuid
from pathlib import Path

from engine.knowledge import portable
from engine.project_layout import data_dir
from engine.storage_io import exclusive_lock

HIDDEN = {".git", ".svn", ".hg", "CVS", ".DS_Store", "Thumbs.db"}
MAX_ENTRIES = 5000
MAX_BYTES = 50 * 1024 * 1024
ENCODINGS = {"utf8": (b"", "utf-8"), "utf8bom": (codecs.BOM_UTF8, "utf-8"),
             "utf16le": (codecs.BOM_UTF16_LE, "utf-16-le"), "utf16be": (codecs.BOM_UTF16_BE, "utf-16-be"),
             "latin1": (b"", "latin-1")}


def fail(key, **extra):
    return {"ok": False, "errorKey": key, **extra}


def relative(value):
    if value is None or value == "":
        return ""
    if not isinstance(value, str) or os.path.isabs(value) or "\0" in value:
        raise ValueError("Invalid path.")
    parts = [p for p in value.split("/") if p]
    if any(p in (".", "..") or Path(p).name != p or Path(p).drive for p in parts):
        raise ValueError("Invalid path.")
    return "/".join(parts)


def confined(root, rel, *, follow=True, allow_root=False):
    base = Path(root).absolute()
    if base.is_symlink():
        raise ValueError("Invalid codebase.")
    rel = relative(rel)
    target = base / rel
    if not rel:
        if allow_root:
            return base
        raise ValueError("Expected an entry.")
    real = target.resolve() if follow else target.parent.resolve() / target.name
    if not real.is_relative_to(base.resolve()):
        raise ValueError("Invalid codebase path.")
    return target


def absolute(root, rel):
    try:
        target = confined(root, rel, follow=False, allow_root=True)
        return str(target) if os.path.lexists(target) else None
    except (OSError, RuntimeError, ValueError):
        return None


def _row(root, target, folder):
    return {"path": target.relative_to(root).as_posix(), "name": target.name, "kind": "folder" if folder else "file"}


def _sort_key(item):
    return [int(s) if i % 2 else s for i, s in enumerate(re.split(r"([0-9]+)", item["name"].casefold()))]


def list_dir(root, rel=""):
    try:
        folder = confined(root, rel, allow_root=True)
        if not rel:
            folder.mkdir(parents=True, exist_ok=True)
        directories, files = [], []
        real = Path(root).resolve()
        with os.scandir(folder) as entries:
            for entry in entries:
                if entry.name in HIDDEN:
                    continue
                target = Path(entry.path)
                if entry.is_symlink() and not target.resolve().is_relative_to(real):
                    continue
                is_dir = entry.is_dir()
                if is_dir or entry.is_file():
                    (directories if is_dir else files).append(_row(root, target, is_dir))
        entries = sorted(directories, key=_sort_key) + sorted(files, key=_sort_key)
        result = {"ok": True, "path": relative(rel), "entries": entries[:MAX_ENTRIES]}
        if len(entries) > MAX_ENTRIES:
            result.update(truncated=True, total=len(entries))
        return result
    except (OSError, RuntimeError, ValueError):
        return fail("Could not load the codebase.")


def _is_folder(file):
    return not file.is_symlink() and file.is_dir()


def _collision(file):
    return fail("A folder with this name already exists." if _is_folder(file) else "A file with this name already exists.")


def _valid(name):
    return portable(name) and name not in HIDDEN


def _empty_notebook():
    cell = {"cell_type": "code", "id": str(uuid.uuid4()), "metadata": {}, "source": [], "execution_count": None, "outputs": []}
    metadata = {"kernelspec": {"name": "python3", "display_name": "Python 3", "language": "python"}, "language_info": {"name": "python"}}
    return json.dumps({"cells": [cell], "metadata": metadata, "nbformat": 4, "nbformat_minor": 5}, indent=1) + "\n"


def create(root, rel, name, kind):
    try:
        segments = [s.strip() for s in name.split("/")] if isinstance(name, str) else []
        if not segments or not all(_valid(s) for s in segments):
            return fail("The name is not a valid " + kind + " name.")
        parent = confined(root, rel, allow_root=True)
        if not parent.is_dir():
            raise ValueError("Missing parent.")
        dest = parent.joinpath(*segments)
        confined(root, dest.relative_to(root).as_posix(), follow=False)
        if os.path.lexists(dest):
            return _collision(dest)
        dest.parent.mkdir(parents=True, exist_ok=True)
        if kind == "folder":
            dest.mkdir()
        else:
            with dest.open("x", encoding="utf-8") as stream:
                if dest.suffix.lower() == ".ipynb":
                    stream.write(_empty_notebook())
        return dict(ok=True, **_row(root, dest, kind == "folder"))
    except FileExistsError:
        return _collision(dest)
    except (OSError, RuntimeError, ValueError):
        return fail("Could not create the " + kind + ".")


def _copy(source, parent, folder):
    extension = "" if folder else source.suffix
    stem = source.name[:-len(extension)] if extension else source.name
    for index in range(10000):
        suffix = "" if index == 0 else (" copy" if index == 1 else f" copy {index}")
        dest = parent / (stem + suffix + extension)
        try:
            if source.is_symlink():
                dest.symlink_to(os.readlink(source), target_is_directory=folder)
            elif folder:
                if os.path.lexists(dest):
                    continue
                shutil.copytree(source, dest, symlinks=True)
            else:
                with source.open("rb") as src, dest.open("xb") as out:
                    try:
                        shutil.copyfileobj(src, out)
                        shutil.copymode(source, dest)
                    except BaseException:
                        out.close()
                        dest.unlink(missing_ok=True)
                        raise
            return dest
        except FileExistsError:
            continue
    raise OSError("No free copy name.")


def relocate(root, rel, action, name=None, toDir=""):
    kind = "file"
    try:
        src = confined(root, rel, follow=False)
        src.lstat()
        folder = _is_folder(src)
        kind = "folder" if folder else "file"
        if action == "rename":
            if not isinstance(name, str) or not _valid(name.strip()):
                return fail("The name is not a valid " + kind + " name.")
            dest = src.with_name(name.strip())
        else:
            parent = confined(root, toDir, allow_root=True)
            if not parent.is_dir():
                raise ValueError("Missing destination.")
            if folder and parent.resolve().is_relative_to(src.resolve()):
                return fail("Cannot move a folder into itself." if action == "move" else "Cannot copy a folder into itself.")
            dest = parent / src.name
        if action == "copy":
            dest = _copy(src, parent, folder)
        elif str(dest) != str(src):
            if os.path.lexists(dest) and not (action == "rename" and src.name.casefold() == dest.name.casefold()
                                              and os.path.samestat(src.lstat(), dest.lstat())):
                return _collision(dest)
            try:
                src.rename(dest)
            except OSError as error:
                if error.errno != errno.EXDEV:
                    raise
                shutil.move(str(src), str(dest))
        return dict(ok=True, **_row(root, dest, folder))
    except (OSError, RuntimeError, ValueError):
        return fail("Could not " + action + " the " + kind + ".")


def import_entries(root, sources, toDir=""):
    imported, skipped = [], 0
    try:
        parent = confined(root, toDir, allow_root=True)
        if not parent.is_dir():
            raise ValueError("Missing destination.")
        for value in sources if isinstance(sources, list) else []:
            try:
                src = Path(value)
                if not src.is_absolute() or src.name in HIDDEN or not (src.is_file() or src.is_dir()):
                    raise ValueError("Invalid source.")
                folder = src.is_dir()
                if folder and parent.resolve().is_relative_to(src.resolve()):
                    raise ValueError("Nested destination.")
                imported.append(_row(root, _copy(src, parent, folder), folder))
            except (OSError, TypeError, RuntimeError, ValueError):
                skipped += 1
    except (OSError, RuntimeError, ValueError):
        pass
    return {"ok": True, "imported": imported, "skipped": skipped} if imported else fail("Could not import the files.")


def remove(root, rel, permanent=False):
    kind = "file"
    try:
        target = confined(root, rel, follow=False)
        target.lstat()
        kind = "folder" if _is_folder(target) else "file"
        if not permanent:
            return {"ok": True, "target": str(target), "kind": kind}
        if kind == "folder":
            shutil.rmtree(target)
        else:
            target.unlink()
        return {"ok": True, "trashed": False}
    except (OSError, RuntimeError, ValueError):
        return fail("Could not delete the " + kind + ".")


def _info(rel, info):
    return {"ok": True, "path": relative(rel), "size": info.st_size, "mtimeMs": info.st_mtime_ns / 1e6}


def stat_entry(root, rel):
    try:
        info = confined(root, rel, allow_root=True).stat()
        return {**_info(rel, info), "kind": "folder" if stat.S_ISDIR(info.st_mode) else "file"}
    except FileNotFoundError:
        return fail("Could not open the file.", missing=True)
    except (ValueError, OSError, RuntimeError):
        return fail("Could not open the file.")


def _decode(data):
    for encoding, (bom, codec) in ENCODINGS.items():
        if bom and data.startswith(bom):
            return encoding, data[len(bom):].decode(codec, "replace")
    try:
        return "utf8", data.decode("utf-8")
    except UnicodeDecodeError:
        return "latin1", data.decode("latin-1")


def _revision(info):
    # Compare the opened file even if another process replaces its directory entry.
    return ":".join(str(field) for field in (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns))


def read(root, rel, previousRevision=None):
    try:
        target = confined(root, rel)
        if not stat.S_ISREG(target.stat().st_mode):
            return fail("Could not open the file.")
        with open(target, "rb", opener=lambda file, flags: os.open(file, flags | getattr(os, "O_NONBLOCK", 0))) as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode):
                raise ValueError("Not a file.")
            if info.st_size > MAX_BYTES:
                return fail("The file is too large to open in the editor.")
            revision = _revision(info) if previousRevision is not None else ""
            if revision and revision == previousRevision:
                return {**_info(rel, info), "unchanged": True}
            data = stream.read(MAX_BYTES + 1)
            if revision and revision != _revision(os.fstat(stream.fileno())):
                revision = ""
        if len(data) > MAX_BYTES:
            return fail("The file is too large to open in the editor.")
        if not data.startswith(tuple(bom for bom, _ in ENCODINGS.values() if bom)) and b"\0" in data[:8192]:
            return fail("Binary files cannot be opened in the editor.")
        if len(data) >= 1024 * 1024:
            # Hashlib releases the GIL. Hash and decode a large document in
            # parallel, keeping the complete version check off the UI thread.
            from concurrent.futures import ThreadPoolExecutor
            with ThreadPoolExecutor(max_workers=1) as pool:
                version = pool.submit(hashlib.sha1, data)
                encoding, content = _decode(data)
                digest = version.result().hexdigest()
        else:
            encoding, content = _decode(data)
            digest = hashlib.sha1(data).hexdigest()
        result = dict(_info(rel, info), encoding=encoding, content=content, version=digest)
        if revision:
            result["revision"] = revision
        return result
    except FileNotFoundError:
        return fail("Could not open the file.", missing=True)
    except (ValueError, OSError, RuntimeError):
        return fail("Could not open the file.")


def write(root, rel, content, encoding="utf8", expectedVersion="", overwrite=False):
    try:
        target = confined(root, rel)
        if not isinstance(content, str) or encoding not in ENCODINGS:
            raise ValueError("Invalid content.")
        bom, codec = ENCODINGS[encoding]
        try:
            data = bom + content.encode(codec)
        except UnicodeEncodeError:
            encoding = "utf8"
            data = content.encode("utf-8", "replace")
        folder = data_dir(Path(root).absolute().parent)
        if folder.is_symlink():
            raise ValueError("Invalid project data folder.")
        folder.mkdir(exist_ok=True)
        with exclusive_lock(folder / ".code-editor-write.lock"):
            target = confined(root, rel).resolve()
            if target.exists() and not target.is_file():
                raise ValueError("Expected a file.")
            if expectedVersion and not overwrite and target.exists():
                digest = hashlib.sha1()
                with target.open("rb") as original:
                    for chunk in iter(lambda: original.read(262144), b""):
                        digest.update(chunk)
                if digest.hexdigest() != expectedVersion:
                    return fail("The file has changed on disk.", conflict=True)
            temporary = target.with_name(".yaam-write-" + uuid.uuid4().hex)
            try:
                with temporary.open("xb") as stream:
                    stream.write(data)
                if target.exists():
                    shutil.copymode(target, temporary)
                temporary.replace(target)
                info = target.stat()
            finally:
                temporary.unlink(missing_ok=True)
        return dict(_info(rel, info), version=hashlib.sha1(data).hexdigest(), encoding=encoding)
    except (ValueError, OSError, RuntimeError):
        return fail("Could not write the file.")


METHODS = {
    "code.list": list_dir, "code.absolute": absolute, "code.stat": stat_entry, "code.read": read, "code.write": write,
    "code.createFile": lambda root, rel, name: create(root, rel, name, "file"),
    "code.createFolder": lambda root, rel, name: create(root, rel, name, "folder"),
    "code.rename": lambda root, rel, name: relocate(root, rel, "rename", name=name),
    "code.copy": lambda root, rel, toDir: relocate(root, rel, "copy", toDir=toDir),
    "code.move": lambda root, rel, toDir: relocate(root, rel, "move", toDir=toDir),
    "code.import": import_entries, "code.delete": remove,
}
