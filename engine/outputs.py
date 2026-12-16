import re
from pathlib import Path

from engine.media import clear_stem_outputs, load_materialized_output, write_output_file
from engine.runs import _run_dir

_ID = re.compile(r"^[A-Za-z0-9]{1,50}$")
_REF = re.compile(
    r"\{\{(?:"
    r"open_file_([1-9]\d{0,8})_(path|stream)|"
    r"text_([1-9]\d{0,8})_out|"
    r"evaluate_([1-9]\d{0,8})_out|"
    r"number_([1-9]\d{0,8})_out|"
    r"shell_([1-9]\d{0,8})_(stdout|stderr|exitcode)|"
    r"([A-Za-z0-9]{1,50})_out|"
    r"compute_([1-9]\d{0,8})_out|"
    r"boolean_([1-9]\d{0,8})_out|"
    r"color_([1-9]\d{0,8})_out"
    r")\}\}",
    re.I,
)
_SHELL_STEM = re.compile(r"^shell_([1-9]\d{0,8})_(stdout|stderr|exitcode)$", re.I)
_TEXT_STEM = re.compile(r"^text_([1-9]\d{0,8})_out$", re.I)
_EVAL_STEM = re.compile(r"^evaluate_([1-9]\d{0,8})_out$", re.I)
_NUMBER_STEM = re.compile(r"^number_([1-9]\d{0,8})_out$", re.I)
_COMPUTE_STEM = re.compile(r"^compute_([1-9]\d{0,8})_out$", re.I)
_BOOLEAN_STEM = re.compile(r"^boolean_([1-9]\d{0,8})_out$", re.I)
_COLOR_STEM = re.compile(r"^color_([1-9]\d{0,8})_out$", re.I)
_OPEN_PATH_STEM = re.compile(r"^open_file_([1-9]\d{0,8})_path$", re.I)
_OPEN_STREAM_STEM = re.compile(r"^open_file_([1-9]\d{0,8})_stream$", re.I)


def _legacy_answer(stdout):
    """Read historical stdout-only results with the shared transcript parser."""
    from engine.transcript import answer_text
    return answer_text(stdout)


def output_dir(project_root, run_id):
    return _run_dir(project_root) / str(run_id)


def save_node_output(project_root, run_id, name, text):
    if not _ID.match(str(run_id or "")) or not _ID.match(str(name or "")):
        return
    folder = output_dir(project_root, run_id)
    folder.mkdir(parents=True, exist_ok=True)
    clear_stem_outputs(folder, name)
    write_output_file(
        folder / name,
        text if isinstance(text, str) else "",
        base_dir=project_root,
    )


def save_llm_transcript(project_root, run_id, name, stdout):
    """Keep the full marked transcript beside the answer used as {{name_out}}."""
    if not _ID.match(str(run_id or "")) or not _ID.match(str(name or "")):
        return
    if not isinstance(stdout, str):
        return
    folder = output_dir(project_root, run_id)
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / f"{name}-transcript.txt"
    try:
        path.write_text(stdout, encoding="utf-8")
    except OSError:
        return


def load_llm_transcript(project_root, run_id, name):
    if not _ID.match(str(run_id or "")) or not _ID.match(str(name or "")):
        return None
    path = output_dir(project_root, run_id) / f"{name}-transcript.txt"
    try:
        return path.read_text(encoding="utf-8")
    except OSError:
        return None


def _output_names(folder):
    names = []
    seen = set()
    try:
        entries = list(Path(folder).iterdir())
    except OSError:
        return names
    for path in entries:
        if not path.is_file():
            continue
        stem = path.stem
        if any(token in stem for token in ("-img", "-vid", "-aud", "-file")):
            continue
        if not _ID.match(stem) or stem.lower() in seen:
            continue
        seen.add(stem.lower())
        names.append(stem)
    return names


def save_text_output(project_root, run_id, index, result):
    if not _ID.match(str(run_id or "")) or not isinstance(index, int) or index < 1:
        return
    folder = output_dir(project_root, run_id)
    folder.mkdir(parents=True, exist_ok=True)
    payload = result if isinstance(result, dict) else {}
    text = payload.get("output")
    if not isinstance(text, str):
        text = payload.get("stdout") if isinstance(payload.get("stdout"), str) else ""
    stem = f"text_{index}_out"
    clear_stem_outputs(folder, stem)
    _write_text_file(folder / f"{stem}.txt", text)


def resolve_text_index(node, workflow):
    raw = node.get("textIndex") if isinstance(node, dict) else None
    if isinstance(raw, bool):
        raw = None
    if isinstance(raw, int) and raw >= 1:
        return raw
    if isinstance(raw, float) and raw >= 1 and raw == int(raw):
        return int(raw)
    target = node.get("name") if isinstance(node, dict) else None
    count = 0
    for agent in (workflow or {}).get("agents") or []:
        if not isinstance(agent, dict):
            continue
        if (agent.get("type") or "llm") != "text":
            continue
        count += 1
        if agent is node or (target and agent.get("name") == target):
            return count
    return 1


def save_evaluate_output(project_root, run_id, index, result):
    if not _ID.match(str(run_id or "")) or not isinstance(index, int) or index < 1:
        return
    folder = output_dir(project_root, run_id)
    folder.mkdir(parents=True, exist_ok=True)
    payload = result if isinstance(result, dict) else {}
    text = payload.get("output")
    if not isinstance(text, str):
        text = payload.get("stdout") if isinstance(payload.get("stdout"), str) else ""
    stem = f"evaluate_{index}_out"
    clear_stem_outputs(folder, stem)
    _write_text_file(folder / f"{stem}.txt", text)


def resolve_evaluate_index(node, workflow):
    raw = node.get("evaluateIndex") if isinstance(node, dict) else None
    if isinstance(raw, bool):
        raw = None
    if isinstance(raw, int) and raw >= 1:
        return raw
    if isinstance(raw, float) and raw >= 1 and raw == int(raw):
        return int(raw)
    target = node.get("name") if isinstance(node, dict) else None
    count = 0
    for agent in (workflow or {}).get("agents") or []:
        if not isinstance(agent, dict):
            continue
        if (agent.get("type") or "llm") != "evaluate":
            continue
        count += 1
        if agent is node or (target and agent.get("name") == target):
            return count
    return 1


def save_number_output(project_root, run_id, index, result):
    if not _ID.match(str(run_id or "")) or not isinstance(index, int) or index < 1:
        return
    folder = output_dir(project_root, run_id)
    folder.mkdir(parents=True, exist_ok=True)
    payload = result if isinstance(result, dict) else {}
    text = payload.get("output")
    if not isinstance(text, str):
        text = payload.get("stdout") if isinstance(payload.get("stdout"), str) else ""
    stem = f"number_{index}_out"
    clear_stem_outputs(folder, stem)
    _write_text_file(folder / f"{stem}.txt", text)


def resolve_number_index(node, workflow):
    raw = node.get("numberIndex") if isinstance(node, dict) else None
    if isinstance(raw, bool):
        raw = None
    if isinstance(raw, int) and raw >= 1:
        return raw
    if isinstance(raw, float) and raw >= 1 and raw == int(raw):
        return int(raw)
    target = node.get("name") if isinstance(node, dict) else None
    count = 0
    for agent in (workflow or {}).get("agents") or []:
        if not isinstance(agent, dict):
            continue
        if (agent.get("type") or "llm") != "number":
            continue
        count += 1
        if agent is node or (target and agent.get("name") == target):
            return count
    return 1


def save_compute_output(project_root, run_id, index, result):
    if not _ID.fullmatch(str(run_id or "")) or type(index) is not int or not 1 <= index <= 999999999:
        return
    folder = output_dir(project_root, run_id)
    folder.mkdir(parents=True, exist_ok=True)
    payload = result if isinstance(result, dict) else {}
    text = payload.get("output")
    if not isinstance(text, str):
        text = payload.get("stdout") if isinstance(payload.get("stdout"), str) else ""
    stem = f"compute_{index}_out"
    clear_stem_outputs(folder, stem)
    _write_text_file(folder / f"{stem}.txt", text)


def resolve_compute_index(node, workflow):
    from engine.errors import EngineError

    index = node.get("computeIndex") if isinstance(node, dict) else None
    if type(index) is not int or not 1 <= index <= 999999999:
        raise EngineError("Invalid module {name}.".replace("{name}", str((node or {}).get("name") or "?")))
    return index


def save_boolean_output(project_root, run_id, index, result):
    if not _ID.fullmatch(str(run_id or "")) or type(index) is not int or not 1 <= index <= 999999999:
        return
    folder = output_dir(project_root, run_id)
    folder.mkdir(parents=True, exist_ok=True)
    payload = result if isinstance(result, dict) else {}
    text = payload.get("output")
    if not isinstance(text, str):
        text = payload.get("stdout") if isinstance(payload.get("stdout"), str) else ""
    stem = f"boolean_{index}_out"
    clear_stem_outputs(folder, stem)
    _write_text_file(folder / f"{stem}.txt", text)


def resolve_boolean_index(node, workflow):
    from engine.errors import EngineError

    index = node.get("booleanIndex") if isinstance(node, dict) else None
    if type(index) is not int or not 1 <= index <= 999999999:
        raise EngineError("Invalid module {name}.".replace("{name}", str((node or {}).get("name") or "?")))
    return index


def save_color_output(project_root, run_id, index, result):
    if not _ID.fullmatch(str(run_id or "")) or type(index) is not int or not 1 <= index <= 999999999:
        return
    folder = output_dir(project_root, run_id)
    folder.mkdir(parents=True, exist_ok=True)
    payload = result if isinstance(result, dict) else {}
    text = payload.get("output")
    if not isinstance(text, str):
        text = payload.get("stdout") if isinstance(payload.get("stdout"), str) else ""
    stem = f"color_{index}_out"
    clear_stem_outputs(folder, stem)
    (folder / f"{stem}.txt").write_bytes(text.encode("utf-8"))


def resolve_color_index(node, workflow):
    from engine.errors import EngineError

    index = node.get("colorIndex") if isinstance(node, dict) else None
    if type(index) is not int or not 1 <= index <= 999999999:
        raise EngineError("Invalid module {name}.".replace("{name}", str((node or {}).get("name") or "?")))
    return index


def resolve_open_index(node, workflow):
    raw = node.get("openIndex") if isinstance(node, dict) else None
    if isinstance(raw, bool):
        raw = None
    if isinstance(raw, int) and raw >= 1:
        return raw
    if isinstance(raw, float) and raw >= 1 and raw == int(raw):
        return int(raw)
    target = node.get("name") if isinstance(node, dict) else None
    count = 0
    for agent in (workflow or {}).get("agents") or []:
        if not isinstance(agent, dict):
            continue
        if (agent.get("type") or "llm") != "open":
            continue
        count += 1
        if agent is node or (target and agent.get("name") == target):
            return count
    return 1


def save_open_output(project_root, run_id, index, result):
    if not _ID.match(str(run_id or "")) or not isinstance(index, int) or index < 1:
        return
    folder = output_dir(project_root, run_id)
    folder.mkdir(parents=True, exist_ok=True)
    payload = result if isinstance(result, dict) else {}
    path_text = payload.get("path")
    if not isinstance(path_text, str) or not path_text.strip():
        path_text = payload.get("output") if isinstance(payload.get("output"), str) else ""
    data = payload.get("bytes")
    if not isinstance(data, (bytes, bytearray)):
        data = b""
    suffix = Path(str(path_text)).suffix
    if not suffix or suffix == "." or len(suffix) > 16 or "/" in suffix or "\\" in suffix:
        suffix = ".bin"
    path_stem = f"open_file_{index}_path"
    stream_stem = f"open_file_{index}_stream"
    clear_stem_outputs(folder, path_stem)
    clear_stem_outputs(folder, stream_stem)
    _write_text_file(folder / f"{path_stem}.txt", str(path_text))
    (folder / f"{stream_stem}{suffix}").write_bytes(bytes(data))


def resolve_shell_index(node, workflow):
    raw = node.get("shellIndex") if isinstance(node, dict) else None
    if isinstance(raw, bool):
        raw = None
    if isinstance(raw, int) and raw >= 1:
        return raw
    if isinstance(raw, float) and raw >= 1 and raw == int(raw):
        return int(raw)
    target = node.get("name") if isinstance(node, dict) else None
    count = 0
    for agent in (workflow or {}).get("agents") or []:
        if not isinstance(agent, dict):
            continue
        if (agent.get("type") or "llm") != "shell":
            continue
        count += 1
        if agent is node or (target and agent.get("name") == target):
            return count
    return 1


def _write_text_file(path, text):
    Path(path).write_text(text if isinstance(text, str) else "", encoding="utf-8")


def _read_text_file(folder, stem, *, preserve_newlines=False):
    folder = Path(folder)
    for ext in (".txt", ".md"):
        path = folder / f"{stem}{ext}"
        if not path.is_file():
            continue
        try:
            with path.open(encoding="utf-8", newline="" if preserve_newlines else None) as stream:
                return stream.read()
        except OSError:
            return ""
    return ""


def save_shell_output(project_root, run_id, index, result):
    if not _ID.match(str(run_id or "")) or not isinstance(index, int) or index < 1:
        return
    folder = output_dir(project_root, run_id)
    folder.mkdir(parents=True, exist_ok=True)
    payload = result if isinstance(result, dict) else {}
    streams = {
        "stdout": payload.get("stdout") if isinstance(payload.get("stdout"), str) else "",
        "stderr": payload.get("stderr") if isinstance(payload.get("stderr"), str) else "",
    }
    code = payload.get("code")
    if isinstance(code, bool) or not isinstance(code, (int, float)):
        exit_text = ""
    else:
        exit_text = str(int(code))
    streams["exitcode"] = exit_text
    for kind, text in streams.items():
        stem = f"shell_{index}_{kind}"
        clear_stem_outputs(folder, stem)
        _write_text_file(folder / f"{stem}.txt", text)


def load_outputs(project_root, run_id):
    folder = output_dir(project_root, run_id)
    found = {}
    if not folder.is_dir():
        return found
    for name in _output_names(folder):
        found[name] = load_materialized_output(folder, name)
    try:
        entries = list(folder.iterdir())
    except OSError:
        return copy_outputs(found)
    seen = set()
    for path in entries:
        if not path.is_file():
            continue
        match = _SHELL_STEM.match(path.stem)
        if not match:
            continue
        key = f"shell_{int(match.group(1))}_{match.group(2).lower()}"
        if key in seen:
            continue
        seen.add(key)
        found[key] = _read_text_file(
            folder, f"shell_{int(match.group(1))}_{match.group(2).lower()}"
        )
    seen_text = set()
    for path in entries:
        if not path.is_file():
            continue
        match = _TEXT_STEM.match(path.stem)
        if not match:
            continue
        key = f"text_{int(match.group(1))}_out"
        if key in seen_text:
            continue
        seen_text.add(key)
        found[key] = _read_text_file(folder, key)
    seen_eval = set()
    for path in entries:
        if not path.is_file():
            continue
        match = _EVAL_STEM.match(path.stem)
        if not match:
            continue
        key = f"evaluate_{int(match.group(1))}_out"
        if key in seen_eval:
            continue
        seen_eval.add(key)
        found[key] = _read_text_file(folder, key)
    seen_number = set()
    for path in entries:
        if not path.is_file():
            continue
        match = _NUMBER_STEM.match(path.stem)
        if not match:
            continue
        key = f"number_{int(match.group(1))}_out"
        if key in seen_number:
            continue
        seen_number.add(key)
        found[key] = _read_text_file(folder, key)
    seen_open_path = set()
    seen_compute = set()
    for path in entries:
        if not path.is_file():
            continue
        match = _COMPUTE_STEM.fullmatch(path.stem)
        if not match:
            continue
        key = f"compute_{int(match.group(1))}_out"
        if key not in seen_compute:
            seen_compute.add(key)
            found[key] = _read_text_file(folder, key)
    seen_boolean = set()
    for path in entries:
        if not path.is_file():
            continue
        match = _BOOLEAN_STEM.fullmatch(path.stem)
        if not match:
            continue
        key = f"boolean_{int(match.group(1))}_out"
        if key not in seen_boolean:
            seen_boolean.add(key)
            found[key] = _read_text_file(folder, key)
    seen_color = set()
    for path in entries:
        if not path.is_file():
            continue
        match = _COLOR_STEM.fullmatch(path.stem)
        if not match:
            continue
        key = f"color_{int(match.group(1))}_out"
        if key not in seen_color:
            seen_color.add(key)
            found[key] = _read_text_file(folder, key, preserve_newlines=True)
    seen_open_stream = set()
    for path in entries:
        if not path.is_file():
            continue
        match = _OPEN_PATH_STEM.match(path.stem)
        if match:
            key = f"open_file_{int(match.group(1))}_path"
            if key in seen_open_path:
                continue
            seen_open_path.add(key)
            found[key] = _read_text_file(folder, key)
            continue
        match = _OPEN_STREAM_STEM.match(path.stem)
        if not match:
            continue
        key = f"open_file_{int(match.group(1))}_stream"
        if key in seen_open_stream:
            continue
        seen_open_stream.add(key)
        found[key] = str(path.resolve())
    return copy_outputs(found)


def _copied_text(value):
    if not isinstance(value, str):
        return ""
    return value.encode("utf-8").decode("utf-8")


def copy_outputs(outputs):
    mapping = outputs if isinstance(outputs, dict) else {}
    copied = {}
    for key, value in mapping.items():
        if not isinstance(key, str):
            continue
        if isinstance(value, str):
            copied[key] = _copied_text(value)
        elif isinstance(value, (bytes, bytearray)):
            copied[key] = bytes(value)
        else:
            copied[key] = value
    return copied


def inject_output_refs(text, outputs):
    source = text if isinstance(text, str) else ""
    mapping = copy_outputs(outputs)
    lowered = {
        str(key).lower(): value
        for key, value in mapping.items()
        if isinstance(key, str) and isinstance(value, str)
    }

    def lookup(key):
        if key in mapping and isinstance(mapping[key], str):
            return mapping[key]
        return lowered.get(key.lower())

    def replace(match):
        if match.group(1):
            key = f"open_file_{int(match.group(1))}_{match.group(2).lower()}"
            found = lookup(key)
            return _copied_text(found) if found is not None else match.group(0)
        text_index = match.group(3)
        if text_index:
            key = f"text_{int(text_index)}_out"
            found = lookup(key)
            return _copied_text(found) if found is not None else match.group(0)
        eval_index = match.group(4)
        if eval_index:
            key = f"evaluate_{int(eval_index)}_out"
            found = lookup(key)
            return _copied_text(found) if found is not None else match.group(0)
        number_index = match.group(5)
        if number_index:
            key = f"number_{int(number_index)}_out"
            found = lookup(key)
            return _copied_text(found) if found is not None else match.group(0)
        if match.group(6):
            key = f"shell_{int(match.group(6))}_{match.group(7).lower()}"
            found = lookup(key)
            return _copied_text(found) if found is not None else match.group(0)
        if match.group(9):
            key = f"compute_{int(match.group(9))}_out"
            found = lookup(key)
            return _copied_text(found) if found is not None else match.group(0)
        if match.group(10):
            key = f"boolean_{int(match.group(10))}_out"
            found = lookup(key)
            return _copied_text(found) if found is not None else match.group(0)
        if match.group(11):
            key = f"color_{int(match.group(11))}_out"
            found = lookup(key)
            return _copied_text(found) if found is not None else match.group(0)
        agent = match.group(8)
        found = lookup(agent)
        return _copied_text(found) if found is not None else match.group(0)

    return _copied_text(_REF.sub(replace, source))


def apply_output_refs(node, outputs):
    if not isinstance(node, dict):
        return node
    mapping = copy_outputs(outputs)
    ntype = node.get("type") or "llm"
    if ntype == "llm" and isinstance(node.get("preamble"), str):
        node["preamble"] = inject_output_refs(node["preamble"], mapping)
    elif ntype == "shell":
        # Typed Text selectors for command and shell kind are snapshotted by the executor.
        pass
    elif ntype == "text" and isinstance(node.get("text"), str):
        node["text"] = inject_output_refs(node["text"], mapping)
    elif ntype == "write":
        # Typed Text/static path selector is snapshotted by the executor.
        pass
    elif ntype == "print":
        # Like Write.source, this is a typed selector, not an interpolated
        # template. The executor snapshots its value before showing the dialog.
        pass
    elif ntype == "compute":
        # Typed numeric selectors are validated and snapshotted by its executor.
        pass
    elif ntype == "open":
        # Typed Text/static path selector is snapshotted by the executor.
        pass
    elif ntype == "evaluate":
        # Typed selectors are validated and snapshotted by the executor.
        pass
    elif ntype in ("number", "boolean", "color"):
        if isinstance(node.get("value"), str):
            node["value"] = inject_output_refs(node["value"], mapping)
    return node


def result_output(node, result):
    ntype = (node.get("type") if isinstance(node, dict) else None) or "llm"
    output = result.get("output") if isinstance(result, dict) else None
    # The shared provider parser's answer is authoritative, including an empty
    # answer for a tool-only turn. Never re-parse its diagnostic transcript.
    if isinstance(output, str) and (ntype == "llm" or output.strip()):
        return output
    stdout = result.get("stdout") if isinstance(result, dict) else ""
    stdout = stdout if isinstance(stdout, str) else ""
    if ntype == "llm":
        return _legacy_answer(stdout)
    if ntype == "text" and isinstance(node, dict) and isinstance(node.get("text"), str):
        return _copied_text(node["text"])
    return stdout
