import re
from pathlib import Path

from engine.errors import EngineError
from engine.media import (
    publish_memory_files,
    resolve_write_path,
    snapshot_stem_files,
)
from engine.nodes.base import NodeExecutor
from engine.outputs import output_dir
from engine.refs import bind_file_path, file_path_config, find_refs, format_ref_error, resolve_producer

_AGENT_REF = re.compile(r"^\{\{([A-Za-z0-9]{1,50})_out\}\}$", re.I)
_SHELL_REF = re.compile(
    r"^\{\{shell_([1-9]\d{0,8})_(stdout|stderr|exitcode)\}\}$", re.I
)
_TEXT_REF = re.compile(r"^\{\{text_([1-9]\d{0,8})_out\}\}$", re.I)
_EVAL_REF = re.compile(r"^\{\{evaluate_([1-9]\d{0,8})_out\}\}$", re.I)
_NUMBER_REF = re.compile(r"^\{\{number_([1-9]\d{0,8})_out\}\}$", re.I)
_BOOLEAN_REF = re.compile(r"^\{\{boolean_([1-9]\d{0,8})_out\}\}$", re.I)
_COLOR_REF = re.compile(r"^\{\{color_([1-9]\d{0,8})_out\}\}$", re.I)
_COMPUTE_REF = re.compile(r"^\{\{compute_([1-9]\d{0,8})_out\}\}$", re.I)
_OPEN_REF = re.compile(
    r"^\{\{open_file_([1-9]\d{0,8})_(path|stream)\}\}$", re.I
)


def _source_kind(source):
    text = str(source or "").strip()
    match = _OPEN_REF.match(text)
    if match:
        index = int(match.group(1))
        field = match.group(2).lower()
        stem = f"open_file_{index}_{field}"
        if field == "stream":
            return "bytes", stem
        return "plain", stem
    match = _TEXT_REF.match(text)
    if match:
        return "plain", f"text_{int(match.group(1))}_out"
    match = _EVAL_REF.match(text)
    if match:
        return "plain", f"evaluate_{int(match.group(1))}_out"
    match = _NUMBER_REF.match(text)
    if match:
        return "plain", f"number_{int(match.group(1))}_out"
    match = _COMPUTE_REF.match(text)
    if match:
        return "plain", f"compute_{int(match.group(1))}_out"
    match = _BOOLEAN_REF.fullmatch(text)
    if match:
        return "plain", f"boolean_{int(match.group(1))}_out"
    match = _COLOR_REF.fullmatch(text)
    if match:
        return "plain", f"color_{int(match.group(1))}_out"
    match = _SHELL_REF.match(text)
    if match:
        return "plain", f"shell_{int(match.group(1))}_{match.group(2).lower()}"
    match = _AGENT_REF.match(text)
    if match:
        return "agent", match.group(1)
    return "", ""


def _plain_dest(dest):
    dest = Path(dest)
    dest.parent.mkdir(parents=True, exist_ok=True)
    if not dest.suffix:
        dest = dest.with_suffix(".txt")
    return dest


def _read_plain_text(folder, stem, *, preserve_newlines=False):
    folder = Path(folder)
    for ext in (".txt", ".md"):
        path = folder / f"{stem}{ext}"
        if not path.is_file():
            continue
        try:
            with path.open(encoding="utf-8", newline="" if preserve_newlines else None) as stream:
                return stream.read()
        except OSError as error:
            raise EngineError("Could not write the file.") from error
    raise EngineError("No output is available for this reference.")


def _source_selector(node):
    source = (node.get("source") if isinstance(node.get("source"), str) else "").strip()
    if not source:
        source = (node.get("content") if isinstance(node.get("content"), str) else "").strip()
    return source


def bind_source(node, project):
    if not isinstance(node, dict):
        return node
    source = _source_selector(node)
    kind, stem = _source_kind(source)
    if not kind or not stem:
        node.pop("_bound_source", None)
        return node
    run_id = project.get("run_id") if isinstance(project, dict) else None
    if not isinstance(run_id, str) or not run_id:
        raise EngineError("No output is available for this reference.")
    folder = output_dir(project["root"], run_id)
    if kind == "plain":
        preserve_newlines = bool(_COLOR_REF.fullmatch(source))
        text = _read_plain_text(folder, stem, preserve_newlines=preserve_newlines)
        node["_bound_source"] = {
            "kind": "plain",
            "text": text.encode("utf-8").decode("utf-8"),
        }
        if preserve_newlines:
            node["_bound_source"]["preserve_newlines"] = True
        return node
    if kind == "bytes":
        files = snapshot_stem_files(folder, stem)
        primary = next((item for item in files if item.get("stem") == stem), None)
        if primary is None:
            raise EngineError("No output is available for this reference.")
        node["_bound_source"] = {
            "kind": "bytes",
            "data": bytes(primary.get("data") or b""),
            "suffix": primary.get("suffix") or ".bin",
        }
        return node
    # Agent tags are case-insensitive, but their materialized filenames use
    # the producer's canonical graph name (including on Linux). Resolve the
    # same unique producer accepted by the shared reference authority.
    refs = find_refs(source)
    producer = resolve_producer(refs[0], project.get("workflow") or {}) if len(refs) == 1 else None
    if producer is None:
        raise EngineError("No output is available for this reference.")
    stem = producer["name"]
    files = snapshot_stem_files(folder, stem)
    if not files:
        raise EngineError("No output is available for this reference.")
    node["_bound_source"] = {"kind": "agent", "files": files}
    return node


def _write_bound(bound, dest):
    if not isinstance(bound, dict):
        raise EngineError("No output is available for this reference.")
    kind = bound.get("kind")
    try:
        if kind == "plain":
            text = bound.get("text") if isinstance(bound.get("text"), str) else ""
            dest = _plain_dest(dest)
            with dest.open("w", encoding="utf-8", newline="" if bound.get("preserve_newlines") else None) as stream:
                stream.write(text)
            return [dest]
        if kind == "bytes":
            dest = Path(dest)
            dest.parent.mkdir(parents=True, exist_ok=True)
            suffix = bound.get("suffix") or ".bin"
            if not dest.suffix:
                dest = dest.with_suffix(suffix)
            dest.write_bytes(bytes(bound.get("data") or b""))
            return [dest]
        if kind == "agent":
            return publish_memory_files(bound.get("files"), dest)
    except OSError as error:
        raise EngineError("Could not write the file.") from error
    raise EngineError("No output selected.")


class WriteNodeExecutor(NodeExecutor):
    node_type = "write"

    def bind_inputs(self, node, project, outputs):
        result = file_path_config(
            project.get("workflow"),
            {"path": node.get("path") or ""},
            node.get("name"),
        )
        if not result["ok"]:
            raise EngineError(format_ref_error(result["errors"][0]))
        node["path"] = result["config"]["path"]
        node["_path"] = bind_file_path(node["path"], outputs)
        bind_source(node, project)

    def execute(self, node, project, on_context=None):
        path = node.get("_path") if isinstance(node.get("_path"), str) else ""
        bound = node.get("_bound_source")
        if not isinstance(bound, dict):
            kind, stem = _source_kind(_source_selector(node))
            if not kind or not stem:
                raise EngineError("No output selected.")
            raise EngineError("No output is available for this reference.")
        dest = resolve_write_path(path, project["root"])
        written = _write_bound(bound, dest)
        lines = [str(item) for item in written]
        text = "\n".join(lines)
        return {
            "code": 0,
            "stdout": text + ("\n" if text else ""),
            "stderr": "",
            "output": text,
        }
