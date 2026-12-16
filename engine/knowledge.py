"""Knowledge-base catalog and filesystem operations shared by all clients."""
import os
import re
import shutil
from pathlib import Path

from engine.kb import MCP_CATALOG
from engine.storage_io import directory_lock

TYPES = {".md": "markdown", ".pdf": "pdf", ".m4a": "audio"}
DOC_TYPES = ("Incidents", "UI Design Principles", "Infrastructure Topology", "Architecture Design Principles")
SKIP = {"node_modules", "__pycache__", "CVS", "dist", "build", "coverage", "venv", "Thumbs.db"}
BAD_NAME = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
RESERVED = re.compile(r"^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)", re.I)


def _text(value):
    return value.strip() if isinstance(value, str) else ""


def portable(name):
    return bool(name and len(name.encode("utf-16-le")) <= 510 and not BAD_NAME.search(name)
                and not RESERVED.match(name) and not name.endswith((".", " ")))


def folder_problem(name):
    name = _text(name)
    if name.lower() in ("skills", "mcp"):
        return name.upper() + " cannot be used as a folder name."
    return "" if portable(name) and not name.startswith(".") else "The name is not a valid folder name."


def markdown_name(name):
    name = _text(name)
    stem = name[:-3].strip() if name.lower().endswith(".md") else name
    return stem + ".md" if stem else ""


def markdown_problem(name):
    file = markdown_name(name)
    if file.lower() == "mcp.md":
        return "MCP cannot be used as a folder name."
    return "" if portable(file) and "." not in file[:-3] else "The name is not a valid file name."


def import_problem(name):
    base = Path(str(name).replace("\\", "/")).name
    file = Path(base)
    if file.suffix.lower() not in TYPES:
        return "type"
    if not portable(base) or not file.stem.strip() or base.startswith(".") or file.stem.endswith((".", " ")) or file.stem.strip().lower() == "mcp":
        return "name"
    return ""


def with_extension(name, extension):
    value = _text(name)
    suffix = "." + extension.lower()
    if not value:
        return ""
    if value.lower().endswith(suffix):
        return value[:-len(suffix)].strip() + suffix
    return "" if Path(value).suffix.lower() in TYPES else value + suffix


def _base(root=None, directory=None):
    path = Path(directory) if directory is not None else Path(root) / "kb"
    if path.is_symlink():
        raise ValueError("Invalid knowledge-base folder.")
    return path


def _entry(base, rel):
    parts = _text(rel).replace("\\", "/").split("/")
    if any(not part or part in (".", "..") or part.lower() == "mcp" or ":" in part for part in parts):
        raise ValueError("Invalid knowledge-base path.")
    cursor = base
    for part in parts:
        cursor = cursor / part
        if cursor.is_symlink():
            raise ValueError("Invalid knowledge-base path.")
    return cursor


def ensure(root=None, directory=None):
    base = _base(root, directory)
    base.mkdir(parents=True, exist_ok=True)
    _entry(base, "SKILLS").mkdir(exist_ok=True)
    return "SKILLS"


def _doc_type(file):
    try:
        with file.open(encoding="utf-8", errors="replace") as stream:
            if stream.readline().rstrip("\r\n") != "---":
                return ""
            value = ""
            for line in stream:
                if line.startswith("---"):
                    return value
                if not value and line.strip().lower().startswith("type:"):
                    candidate = line.strip()[5:].strip().strip("'\"")
                    value = candidate if candidate in DOC_TYPES else ""
    except OSError:
        pass
    return ""


def _tree(folder, prefix, budget=None, *, chat_picker=False):
    code = budget is not None
    folders, files = [], []
    try:
        entries = sorted(folder.iterdir(), key=lambda e: e.name.casefold())
    except OSError:
        return []
    for entry in entries:
        if code and budget[0] <= 0:
            break
        name = entry.name
        if name.startswith(".") or entry.is_symlink() or (code and name in SKIP):
            continue
        rel = prefix + "/" + name if prefix else name
        item = {"name": name, "path": rel}
        if chat_picker and rel.split("/", 1)[0] in ("codebase", "kb"):
            item["path"] = "kb/" + rel
        if code:
            item["source"] = "codebase"
        if entry.is_dir():
            if not prefix and name.lower() in ("skills", "mcp"):
                continue
            if code:
                budget[0] -= 1
            folders.append(dict(item, kind="folder", children=_tree(entry, rel, budget, chat_picker=chat_picker)))
        elif entry.is_file():
            if code:
                budget[0] -= 1
                if entry.suffix[1:]:
                    item["fileType"] = entry.suffix[1:]
            else:
                kind = TYPES.get(entry.suffix.lower())
                if not kind and not chat_picker:
                    continue
                item.update(fileType=kind or "file", label=entry.stem if kind == "markdown" else name,
                            docType=_doc_type(entry) if kind == "markdown" else "")
            files.append(dict(item, kind="file"))
    return folders + files


def code_tree(root):
    folder = Path(root) / "codebase"
    with directory_lock(folder, write=False):
        if not folder.is_dir() or folder.is_symlink():
            return None
        return {"kind": "folder", "name": "codebase", "path": "codebase", "source": "codebase",
                "children": _tree(folder, "codebase", [2000])}


def kb_tree(root=None, includeCode=False, directory=None, chatPicker=False):
    base = _base(root, directory)
    with directory_lock(base, write=False):
        skills = ensure(root, directory)
        resources = [{"kind": "folder", "name": "MCP", "children": MCP_CATALOG["builtin"] + MCP_CATALOG["system"]},
                     {"kind": "folder", "name": "SKILLS", "path": skills,
                      "children": _tree(base / skills, skills, chat_picker=chatPicker)},
                     *_tree(base, "", chat_picker=chatPicker)]
    if includeCode and not chatPicker:
        code = code_tree(base.parent)
        if code:
            resources.append(code)
    return resources


def import_files(sources, root=None, directory=None):
    base = _base(root, directory)
    base.mkdir(parents=True, exist_ok=True)
    imported, rejected, seen = [], [], set()
    for item in sources if isinstance(sources, list) else []:
        if not _text(item):
            continue
        source = Path(item).absolute()
        if source in seen:
            continue
        seen.add(source)
        reason = import_problem(source.name)
        if not reason and source.is_file():
            for index in range(1, 1000):
                name = source.name if index == 1 else f"{source.stem} ({index}){source.suffix}"
                dest = base / name
                try:
                    with source.open("rb") as src, dest.open("xb") as out:
                        try:
                            shutil.copyfileobj(src, out)
                        except BaseException:
                            out.close()
                            dest.unlink(missing_ok=True)
                            raise
                    imported.append({"name": name, "path": name, "source": str(source), "type": TYPES[source.suffix.lower()]})
                    break
                except FileExistsError:
                    continue
                except OSError:
                    reason = "unreadable"
                    break
            else:
                reason = "unreadable"
        else:
            reason = reason or "unreadable"
        if reason:
            rejected.append({"name": source.name, "source": str(source), "reason": reason})
    return {"imported": imported, "rejected": rejected}


def _fail(key):
    return {"ok": False, "errorKey": key}


def edit(root, action, payload=None):
    verb, kind = action.split("-")
    error = "Could not " + ({"read": "open", "locate": "open"}.get(verb, verb)) + " the " + kind + "."
    if not root:
        return _fail(error)
    data = payload if isinstance(payload, dict) else {}
    try:
        base = _base(root)
        if verb == "create":
            name = _text(payload if kind == "folder" else data.get("name"))
            problem = folder_problem(name) if kind == "folder" else markdown_problem(name)
            if problem:
                return _fail(problem)
            base.mkdir(parents=True, exist_ok=True)
            if kind == "folder":
                _entry(base, name).mkdir()
                return {"ok": True, "name": name}
            name = markdown_name(name)
            category = data.get("docType")
            if category not in DOC_TYPES:
                category = DOC_TYPES[0]
            with _entry(base, name).open("x", encoding="utf-8", newline="\n") as stream:
                stream.write("---\ntype: " + category + "\n---\n\n")
            return {"ok": True, "name": name, "docType": category}
        rel = _text(data.get("from", data.get("path", payload))).replace("\\", "/")
        todir = _text(data.get("toDir")).replace("\\", "/")
        if kind == "folder" and rel.strip("/").lower() == "skills":
            return _fail({"rename": "The SKILLS folder cannot be renamed.",
                          "move": "The SKILLS folder cannot be moved.",
                          "delete": "The SKILLS folder cannot be deleted."}[verb])
        if verb == "move" and "mcp" in (rel + "/" + todir).lower().split("/"):
            return _fail("Cannot move " + kind + "s into MCP.")
        src = _entry(base, rel)
        if not (src.is_dir() if kind == "folder" else src.is_file()):
            return _fail(error)
        if verb == "delete":
            shutil.rmtree(src) if kind == "folder" else src.unlink()
            return {"ok": True}
        if verb == "locate":
            return {"ok": True, "path": str(src)} if src.suffix.lower() in TYPES else _fail(error)
        if verb in ("read", "write"):
            if src.suffix.lower() != ".md":
                return _fail(error)
            if verb == "read":
                return {"ok": True, "path": rel, "content": src.read_bytes().decode("utf-8", "replace")}
            if not isinstance(data.get("content"), str):
                return _fail(error)
            src.write_bytes(data["content"].encode("utf-8"))
            return {"ok": True, "path": rel}
        name = src.name
        if verb == "rename":
            name = _text(data.get("to"))
            if kind == "folder":
                problem = folder_problem(name)
            elif src.suffix.lower() in TYPES and src.suffix.lower() != ".md":
                name = with_extension(name, src.suffix[1:])
                problem = "The name is not a valid file name." if import_problem(name) or not portable(name) else ""
            else:
                problem = markdown_problem(name)
                name = markdown_name(name)
            if problem:
                return _fail(problem)
            dest = _entry(base, (src.parent / name).relative_to(base).as_posix())
        else:
            if kind == "folder" and (todir == rel or todir.startswith(rel + "/")):
                return _fail("Cannot move a folder into itself.")
            if kind == "file" and src.suffix.lower() not in TYPES:
                return _fail(error)
            dest = _entry(base, todir + "/" + name if todir else name)
        if dest != src:
            if dest.exists() and not (verb == "rename" and name.casefold() == src.name.casefold() and src.samefile(dest)):
                raise FileExistsError()
            src.rename(dest)
        result = {"ok": True, "path": dest.relative_to(base).as_posix()}
        if verb == "rename":
            result["name"] = name
        return result
    except FileExistsError:
        return _fail("A " + kind + " with this name already exists.")
    except (OSError, ValueError, TypeError):
        return _fail(error)


def find_skills(home):
    if not isinstance(home, str) or not Path(home).is_dir():
        return []
    matches = []
    for directory, _, files in os.walk(Path(home).absolute(), followlinks=False):
        for name in files:
            if name.lower() == "skill.md":
                file = Path(directory) / name
                if file.is_file():
                    matches.append(str(file))
    return sorted(matches, key=lambda value: (value.casefold(), value))


def skill_file(home, value):
    if not home or not isinstance(value, str):
        return None
    file = Path(value).absolute()
    if file.name.lower() == "skill.md" and file.is_relative_to(Path(home).absolute()) and file.is_file():
        return str(file)
    return None


def _operation(action):
    return lambda root, payload=None: edit(root, action, payload)


METHODS = {
    "skills.find": find_skills, "skills.file": skill_file,
    "kb.scan": lambda directory, prefix="": _tree(_base(directory=directory), prefix),
    "kb.tree": kb_tree, "kb.ensure": ensure, "kb.codeTree": code_tree, "kb.import": import_files,
    "kb.folderNameError": folder_problem, "kb.markdownName": markdown_name, "kb.markdownNameError": markdown_problem,
    "kb.importNameProblem": import_problem, "kb.withExtension": with_extension,
    **{"kb." + action: _operation(action) for action in
       ("create-file", "create-folder", "rename-file", "rename-folder", "move-file", "move-folder",
        "read-file", "write-file", "delete-file", "delete-folder", "locate-file")},
}
