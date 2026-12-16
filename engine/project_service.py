"""Project lifecycle and the portable on-disk workflow representation."""
import json
import os
import re
from pathlib import Path

from engine import project_layout as layout
from engine.project_version import current_version
from engine.schema import folder_errors, validate_project
from engine.storage_io import atomic_json, directory_lock, exclusive_lock


def empty_project():
    return {"workflow": {"agents": [], "edges": [], "startPoint": None, "stopPoint": None}}


def ensure_workflow(root):
    return str(layout.workflow_dir(root) / layout.WORKFLOW_FILE_NAME)


def ensure_chats(root):
    path = layout.chats_dir(root)
    try:
        if path.parent.is_symlink() or path.is_symlink():
            raise ValueError("Invalid chats folder.")
        path.mkdir(exist_ok=True)
        return []
    except (OSError, ValueError):
        return [{"key": '"{name}" must be a folder.', "vars": {"name": "chats"}}]


def _initialize_missing(paths):
    for path in paths:
        if path.suffix == ".json":
            initial = empty_project() if path.name == layout.WORKFLOW_FILE_NAME else {}
            try:
                atomic_json(path, initial, replace=False)
            except FileExistsError:
                if path.is_symlink() or not path.is_file():
                    raise
        else:
            path.mkdir(exist_ok=True)
            if path.is_symlink():
                raise NotADirectoryError(f'"{path}" must be a folder.')


def open_project(root, version=None):
    missing = []
    errors = validate_project(root, version=version, missing=missing)
    if missing and not errors:
        # Recheck after acquiring the lock so a concurrent opener cannot
        # replace a workflow or settings file that has just been initialized.
        try:
            with exclusive_lock(layout.data_dir(root) / ".project.lock"):
                missing.clear()
                errors = validate_project(root, version=version, missing=missing)
                if not errors:
                    _initialize_missing(missing)
        except (OSError, ValueError) as exc:
            errors = [{"key": "Could not initialize the project: {reason}", "vars": {"reason": str(exc)}}]
    return {"ok": not errors, "errors": errors}


def create(root, version=None):
    from engine.refs import format_ref_error
    root = Path(root).expanduser().absolute()
    installed = current_version(version)
    root.mkdir(parents=True, exist_ok=True)
    with directory_lock(root):
        if all(layout.is_finder_metadata(entry) for entry in root.iterdir()):
            created = []
            try:
                for name in ("kb", "codebase", layout.DATA_DIR_NAME):
                    path = root / name
                    path.mkdir()
                    created.append(path)
                atomic_json(layout.data_dir(root) / "version.json", {"version": installed})
            except OSError:
                # A failed first write must not strand a versionless project.
                for path in reversed(created):
                    try:
                        path.rmdir()
                    except OSError:
                        pass
                raise
        result = open_project(root, installed)
        if not result["ok"]:
            raise ValueError("\n".join(format_ref_error(error) for error in result["errors"]))
    return str(root)


def _text(value, default=""):
    return value if isinstance(value, str) else default


def _trim(value):
    return value.strip() if isinstance(value, str) else value


def _flag(value):
    if isinstance(value, bool):
        return str(value).lower()
    return _trim(value)


def _kb(agent):
    from engine.kb import canonicalize_mcp
    from engine.schema import _kb_item_ok
    refs = agent.get("kb")
    if not isinstance(refs, list):
        legacy = agent.get("mcps")
        refs = [dict(kind="mcp", name=i.get("name"), server=i.get("server"))
                for i in legacy if isinstance(i, dict)] if isinstance(legacy, list) else []
    result = []
    for item in refs:
        if _kb_item_ok(item):
            item = canonicalize_mcp(item) if item["kind"] == "mcp" else item
            if item not in result:
                result.append(item)
    return result


def _agent(agent):
    from engine.schema import (AGENT_PROVIDERS, AGENT_ROLES, SHELL_KIND, TEXT_OUT_REF,
                               _is_index, _is_timeout, _is_ways)
    node = {k: agent[k] for k in ("type", "name", "x", "y") if k in agent}
    kind = agent.get("type")
    if kind in ("shell", "text", "open", "compute", "evaluate", "color", "boolean", "number"):
        index = str(kind) + "Index"
        value = agent.get(index)
        if _is_index(value) and (kind not in ("boolean", "color") or value <= 999999999):
            node[index] = value
    if kind == "shell":
        shell = _text(agent.get("shell"))
        if SHELL_KIND.fullmatch(shell) or TEXT_OUT_REF.fullmatch(shell.strip()):
            node["shell"] = shell
        timeout = agent.get("timeout", 0)
        node.update(command=_text(agent.get("command")), timeout=_trim(timeout) if _is_timeout(timeout) else 0)
    elif kind in ("text", "open", "color", "boolean", "number"):
        field = {"text": "text", "open": "path"}.get(kind, "value")
        node[field] = _text(agent.get(field))
    elif kind in ("print", "if", "write"):
        source = _text(agent.get("source")).strip()
        if kind == "print":
            node["asyncPrint"] = _trim(agent.get("asyncPrint", "false"))
        if kind == "write":
            node["path"] = _text(agent.get("path"))
            legacy = _text(agent.get("content")).strip()
            if not source and re.fullmatch(r"\{\{(?:[A-Za-z0-9]{1,50}_out|shell_[1-9][0-9]{0,8}_(?:stdout|stderr|exitcode))\}\}", legacy, re.I):
                source = legacy
        node["source"] = source
    elif kind in ("compute", "evaluate"):
        node.update(left=_text(agent.get("left")), right=_text(agent.get("right")),
                    operator=_text(agent.get("operator"), "+" if kind == "compute" else "=="))
        if kind == "evaluate":
            value = agent.get("valueType")
            node["valueType"] = value if value in ("number", "text", "boolean", "color") else "number"
    elif kind in ("parallel", "merge"):
        node["ways"] = agent["ways"] if _is_ways(agent.get("ways")) else 2
    else:
        role = agent.get("role")
        provider = _text(agent.get("provider"))
        provider = provider if provider in AGENT_PROVIDERS or provider == "Dynamic" else ""
        node.update(type="llm", role=role if role in AGENT_ROLES else "Unassigned", provider=provider,
                    model=_text(agent.get("model")) if provider else "", effort=_text(agent.get("effort")) if provider else "",
                    preamble=_text(agent.get("preamble")), timeout=_trim(agent.get("timeout", 0)), kb=_kb(agent))
        for field in ("includeName", "includeRole"):
            node[field] = _flag(agent.get(field, "false"))
        if role in ("Custom", "Dynamic"):
            for field in ("roleValue", "roleColor"):
                node[field] = agent.get(field, "")
        if provider == "Dynamic":
            node["providerValue"] = agent.get("providerValue", "")
    return node


def _workflow(graph, *, saving=False):
    from engine.schema import _point_ok
    agents = graph.get("agents", [])
    edges = []
    for edge in graph.get("edges", []):
        if not isinstance(edge, dict):
            continue
        if all(isinstance(edge.get(side), dict) and isinstance(edge[side].get("name"), str)
               for side in ("from", "to")):
            edges.append({side: {"name": edge[side]["name"], "pin": _text(edge[side].get("pin"), pin)}
                          for side, pin in (("from", "bottom"), ("to", "top"))})
    result = {"agents": [_agent(a) if isinstance(a, dict) else a for a in agents] if saving
              else [a for a in agents if isinstance(a, dict)], "edges": edges}
    for field in ("startPoint", "stopPoint"):
        point = graph.get(field)
        result[field] = {k: point[k] for k in ("x", "y")} if point is not None and _point_ok(point) else None
    return result


def parse(text):
    def fail(key, **values):
        error = {"key": key}
        if values:
            error["vars"] = values
        return {"ok": False, "errors": [error], "data": None}
    if not text.strip():
        return fail("Missing workflow section.")
    try:
        data = json.loads(text)
    except ValueError:
        return fail('"{name}" is not valid JSON.', name=layout.WORKFLOW_FILE_NAME)
    if isinstance(data, dict) and "workflow" not in data:
        return fail("Missing workflow section.")
    graph = data.get("workflow") if isinstance(data, dict) else None
    if not isinstance(graph, dict):
        return fail("The workflow section is invalid.")
    if not isinstance(graph.get("agents"), list):
        return fail("workflow.agents must be an array.")
    if not isinstance(graph.get("edges", []), list):
        return fail("workflow.edges must be an array.")
    data["workflow"] = _workflow(graph)
    return {"ok": True, "errors": [], "data": data}


def _revision(info):
    return ":".join(map(str, (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)))


def load(root):
    with Path(ensure_workflow(root)).open(encoding="utf-8") as source:
        # A concurrent atomic replacement must not attach the new revision to
        # the old graph. Read the revision from the same open file descriptor.
        revision = _revision(os.fstat(source.fileno()))
        result = parse(source.read())
    if result["ok"]:
        result["revision"] = revision
    return result


def _save_workflow(root, workflow, expected_revision):
    file = Path(ensure_workflow(root))
    if not file.parent.is_dir():
        file.parent.mkdir(parents=True, exist_ok=True)
    with exclusive_lock(file.parent / ".workflow.lock"):
        if expected_revision is not None:
            try:
                current_revision = _revision(file.stat())
            except FileNotFoundError:
                current_revision = ""
            if expected_revision != current_revision:
                return {"ok": False, "conflict": True}
        try:
            current = json.loads(file.read_text(encoding="utf-8"))
        except (FileNotFoundError, ValueError):
            current = {}
        if not isinstance(current, dict):
            current = {}
        current["workflow"] = _workflow(workflow, saving=True)
        atomic_json(file, current)
        return {"ok": True, "data": current, "revision": _revision(file.stat())}


def save_settings(root, workflow, expectedRevision=None):
    result = _save_workflow(root, workflow, expectedRevision)
    # Existing clients consume the raw settings document (including extra fields).
    return result["data"] if expectedRevision is None else result


def validate_directory(root):
    errors = validate_project(root)
    return {"ok": not errors, "errors": errors}


def validate(workflow, draft=False):
    from engine.schema import validate_workflow
    errors = validate_workflow(workflow, refs=not draft)
    return {"ok": not errors, "errors": errors}


def save(root, workflow, expectedRevision=None):
    from engine.schema import validate_workflow
    errors = validate_workflow(workflow, refs=False)
    if errors:
        return {"ok": False, "errors": errors}
    result = _save_workflow(root, workflow, expectedRevision)
    if result["ok"]:
        result["workflow"] = result.pop("data")["workflow"]
    return result


METHODS = {
    "project.empty": empty_project, "project.create": create, "project.open": open_project, "project.load": load, "project.save": save,
    "project.validate": validate_directory, "workflow.validate": validate, "project.parse": parse, "project.saveSettings": save_settings,
    "project.ensureWorkflow": ensure_workflow, "project.ensureChats": ensure_chats,
    "project.folderErrors": folder_errors,
}
