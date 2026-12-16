"""Portable workspace state of the editor and its terminal sessions."""
import json
import re

from engine import workspace_settings
from engine.codebase import relative

SESSION = re.compile(r"t[a-z0-9]{6,40}\Z")
SHELL = re.compile(r"[a-z0-9-]{1,32}\Z")
HISTORY = 200 * 1024
FILES = {"editor": "code-editor.json", "terminal": "terminal-sessions.json"}


def matches(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def text(value, limit):
    if isinstance(value, str) and len(value) <= limit and len(value.encode("utf-16-le", "surrogatepass")) <= 2 * limit:
        return value
    return ""


def size(value, limit):
    return value if type(value) is int and 0 < value <= limit else 0


def history(value):
    if not isinstance(value, str):
        return ""
    data = value[-HISTORY:].encode("utf-16-le", "surrogatepass")
    if len(value) <= HISTORY and len(data) <= 2 * HISTORY:
        return value
    tail = data[-2 * HISTORY:].decode("utf-16-le", "surrogatepass")
    return tail.partition("\n")[2] if "\n" in tail else tail


def terminal(data=None, directories=None):
    sessions, seen = [], set()
    directories = directories if isinstance(directories, dict) else {}
    incoming = data.get("sessions") if isinstance(data, dict) else None
    for item in incoming if isinstance(incoming, list) else ():
        if not isinstance(item, dict):
            continue
        id = item.get("id")
        if not matches(SESSION, id) or id in seen or not matches(SHELL, item.get("shell")):
            continue
        seen.add(id)
        sessions.append(dict(id=id, shell=item["shell"], name=text(item.get("name"), 80).strip(),
                             cwd=text(directories.get(id, item.get("cwd")), 4096), cols=size(item.get("cols"), 1000),
                             rows=size(item.get("rows"), 500), history=history(item.get("history"))))
        if len(sessions) == 32:
            break
    return dict(version=1, sessions=sessions)


def clean_relative(value):
    # Older clients save display paths with leading or repeated separators.
    try:
        return relative(text(value, 4096).lstrip("/"))
    except ValueError:
        return ""


def editor(data=None):
    data = data if isinstance(data, dict) else {}
    files, sessions = {}, set()
    panes = 0

    def layout(node, depth=0):
        nonlocal panes
        if depth > 8 or not isinstance(node, dict) or panes >= 12:
            return None
        if "file" in node:
            file = clean_relative(node["file"])
            if not file or file in files:
                return None
            files[file] = None
            panes += 1
            return {"file": file}
        if node.get("terminal") is True:
            ids = []
            incoming = node.get("sessions")
            for id in incoming if isinstance(incoming, list) else ():
                if matches(SESSION, id) and id not in sessions and len(sessions) < 32:
                    sessions.add(id)
                    ids.append(id)
                if len(ids) == 12:
                    break
            if ids:
                panes += 1
                return dict(terminal=True, sessions=ids, active=node["active"] if node.get("active") in ids else ids[0])
            return None
        if node.get("axis") in ("horizontal", "vertical"):
            first = layout(node.get("first"), depth + 1)
            second = layout(node.get("second"), depth + 1)
            if first and second:
                branch = dict(axis=node["axis"], first=first, second=second)
                ratio = node.get("ratio")
                if type(ratio) in (int, float) and 0 < ratio < 1:
                    branch["ratio"] = ratio
                return branch
            return first or second
        return None

    tree = layout(data.get("layout"))
    expanded, views = {}, {}
    for item in data["expanded"] if isinstance(data.get("expanded"), list) else ():
        rel = clean_relative(item)
        if rel:
            expanded[rel] = None
        if len(expanded) == 2000:
            break
    for key, view in list(data["views"].items())[-100:] if isinstance(data.get("views"), dict) else ():
        rel = clean_relative(key)
        if rel and isinstance(view, dict):
            encoded = json.dumps(view, ensure_ascii=False, separators=(",", ":"))
            if text(encoded, 32768):
                views[rel] = view
    git = data.get("git") if isinstance(data.get("git"), dict) else {}
    sections = git.get("collapsed") if isinstance(git.get("collapsed"), list) else []
    selected = clean_relative(data.get("active"))
    active_terminal = data.get("activeTerminal")
    shell = data.get("terminalShell")
    return dict(version=1, expanded=list(expanded), layout=tree,
                active=selected if selected in files else next(iter(files), ""),
                activeTerminal=active_terminal if matches(SESSION, active_terminal) and active_terminal in sessions else "",
                terminalShell=shell if matches(SHELL, shell) else "", views=views,
                git=dict(open=git.get("open") is not False, height=size(git.get("height"), 5000),
                         collapsed=[key for key in ("changes", "branches", "commits") if key in sections]))


def load(project, kind):
    try:
        data = workspace_settings.load(project, FILES[kind])
    except (ValueError, OSError):
        data = None
    return terminal(data) if kind == "terminal" else editor(data)


def save(project, kind, data=None, directories=None):
    value = terminal(data, directories) if kind == "terminal" else editor(data)
    name = FILES[kind]
    if kind == "terminal" and not value["sessions"]:
        try:
            if not workspace_settings._path(project, name).exists():
                return {"ok": True}
        except (ValueError, OSError):
            return {"ok": False}
    return workspace_settings.save(project, name, value)


METHODS = {"editor.normalize": editor, "terminal.normalize": terminal,
           "editor.load": lambda project: load(project, "editor"), "terminal.load": lambda project: load(project, "terminal"),
           "editor.save": lambda project, data=None: save(project, "editor", data),
           "terminal.save": lambda project, data=None, directories=None: save(project, "terminal", data, directories)}
