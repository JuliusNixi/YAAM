import json
import math
import os
import re
import stat
from pathlib import Path

from engine import project_layout as layout
from engine.project_version import current_version, read_version, version_key
from engine.refs import compute_config, file_path_config, print_config, validate_output_refs
from engine.roles import AGENT_ROLES, role_config, validate_role_value
from engine.errors import EngineError
from engine.schedule import parse_start_at
from engine.nodes.color import parse_color

START = "__start__"
STOP = "__stop__"
AGENT_NAME = re.compile(r"^[A-Za-z0-9]{1,50}$")
AGENT_TYPES = (
    "llm",
    "shell",
    "text",
    "write",
    "print",
    "open",
    "evaluate",
    "number",
    "boolean",
    "color",
    "compute",
    "parallel",
    "merge",
    "if",
)
from engine.provider_registry import SUPPORTED_PROVIDERS
AGENT_PROVIDERS = set(SUPPORTED_PROVIDERS)
DYNAMIC_PROVIDER = "Dynamic"
SHELL_KIND = re.compile(r"^[a-z][a-z0-9_-]{0,31}$")
TEXT_OUT_REF = re.compile(r"^\{\{text_[1-9]\d{0,8}_out\}\}$", re.I)
KB_KIND = re.compile(r"^[a-z][a-z0-9_]{0,31}$")
KB_NAME = re.compile(r"^[^\\/\0]{1,200}$")
KB_SERVER = re.compile(r"^[A-Za-z][A-Za-z0-9_]{0,49}$")
KB_ITEM_KEYS = {
    "mcp": {"kind", "name", "server"},
    "file": {"kind", "name"},
    "folder": {"kind", "name"},
}
OUT_PIN = re.compile(r"^out([1-9]\d{0,2})$")
IN_PIN = re.compile(r"^in([1-9]\d{0,2})$")
RUN_STATUSES = {"scheduled", "running", "ok", "error", "stopped", "unknown"}
RUN_COLOR = re.compile(r"^#[0-9A-Fa-f]{6}$")
RUN_FIELDS = {
    "id",
    "pid",
    "status",
    "node",
    "error",
    "color",
    "node_since",
    "agents",
    "nodes",
    "start_at",
}
RUN_AGENT_USAGE_FIELDS = {"used", "total", "roleValue", "roleColor", "roleConfig", "roleResolvedAt"}
RUN_OUTPUT_FILE = re.compile(
    r"^([A-Za-z0-9]{1,50})(?:-(?:img|vid|aud|file)(?:-\d+)?)?\."
    r"(md|txt|markdown|png|jpe?g|gif|webp|svg|bmp|tiff?|heic|avif|ico|"
    r"mp4|webm|mov|mkv|avi|m4v|mp3|wav|ogg|m4a|aac|flac|pdf|json|csv|"
    r"tsv|xml|zip|gz|tar|html?)$",
    re.I,
)
RUN_SHELL_OUTPUT_FILE = re.compile(
    r"^shell_[1-9]\d{0,8}_(stdout|stderr|exitcode)\.(txt|md)$", re.I
)
RUN_TEXT_OUTPUT_FILE = re.compile(r"^text_[1-9]\d{0,8}_out\.(txt|md)$", re.I)
RUN_EVAL_OUTPUT_FILE = re.compile(r"^evaluate_[1-9]\d{0,8}_out\.(txt|md)$", re.I)
RUN_NUMBER_OUTPUT_FILE = re.compile(r"^number_[1-9]\d{0,8}_out\.(txt|md)$", re.I)
RUN_BOOLEAN_OUTPUT_FILE = re.compile(r"^boolean_[1-9]\d{0,8}_out\.(txt|md)$", re.I)
RUN_COLOR_OUTPUT_FILE = re.compile(r"^color_[1-9]\d{0,8}_out\.(txt|md)$", re.I)
RUN_COMPUTE_OUTPUT_FILE = re.compile(r"^compute_[1-9]\d{0,8}_out\.(txt|md)$", re.I)
RUN_OPEN_PATH_FILE = re.compile(r"^open_file_[1-9]\d{0,8}_path\.(txt|md)$", re.I)
RUN_OPEN_STREAM_FILE = re.compile(
    r"^open_file_[1-9]\d{0,8}_stream(?:\.[A-Za-z0-9]{1,16})?$", re.I
)
RUN_TRANSCRIPT_FILE = re.compile(
    r"^([A-Za-z0-9]{1,50})-transcript\.txt$", re.I
)
MIN_WAYS = 2
MAX_WAYS = 32


def _err(key, **vars):
    return {"key": key, "vars": vars}


def _visible(entries):
    return [entry for entry in entries if not entry.name.startswith(".")]


def _is_timeout(value):
    if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
        return True
    return isinstance(value, str)


def _is_index(value):
    return isinstance(value, int) and not isinstance(value, bool) and value >= 1


def _is_ways(value):
    return (
        isinstance(value, int)
        and not isinstance(value, bool)
        and MIN_WAYS <= value <= MAX_WAYS
    )


def _out_index(pin, ways=None):
    if not isinstance(pin, str):
        return None
    match = OUT_PIN.fullmatch(pin)
    if not match:
        return None
    index = int(match.group(1))
    if ways is not None and index > ways:
        return None
    return index


def _in_index(pin, ways=None):
    if not isinstance(pin, str):
        return None
    match = IN_PIN.fullmatch(pin)
    if not match:
        return None
    index = int(match.group(1))
    if ways is not None and index > ways:
        return None
    return index


def _kb_item_ok(item):
    if not isinstance(item, dict):
        return False
    kind = item.get("kind")
    name = item.get("name")
    if not isinstance(kind, str) or not KB_KIND.fullmatch(kind):
        return False
    if not isinstance(name, str) or not KB_NAME.fullmatch(name):
        return False
    allowed = KB_ITEM_KEYS.get(kind)
    if allowed:
        if set(item.keys()) - allowed:
            return False
        if kind == "mcp":
            server = item.get("server")
            if not isinstance(server, str) or not KB_SERVER.fullmatch(server):
                return False
        return True
    return set(item.keys()) <= {"kind", "name"}


def _agent_kb_ok(value):
    return isinstance(value, list) and all(_kb_item_ok(item) for item in value)


def _legacy_mcps_ok(value):
    if not isinstance(value, list):
        return False
    for item in value:
        if not isinstance(item, dict):
            return False
        if set(item.keys()) - {"server", "name"}:
            return False
        server = item.get("server")
        name = item.get("name")
        if not isinstance(server, str) or not KB_SERVER.fullmatch(server):
            return False
        if not isinstance(name, str) or not KB_SERVER.fullmatch(name):
            return False
    return True


def _validate_agent(agent):
    errors = []
    if not isinstance(agent, dict):
        return [_err("Invalid module {name}.", name="?")]
    name = agent.get("name")
    label = name if isinstance(name, str) and name else "?"
    if not isinstance(name, str) or not AGENT_NAME.fullmatch(name):
        errors.append(_err("Invalid module {name}.", name=label))
        return errors
    if "type" not in agent:
        errors.append(_err("Module {name} has no type.", name=name))
        return errors
    ntype = agent.get("type")
    if ntype not in AGENT_TYPES:
        errors.append(_err("Invalid module {name}.", name=name))
        return errors
    if ntype == "shell":
        if "command" in agent and not isinstance(agent.get("command"), str):
            errors.append(_err("Invalid module {name}.", name=name))
        if "timeout" in agent and not _is_timeout(agent.get("timeout")):
            errors.append(_err("Invalid module {name}.", name=name))
        if "shellIndex" in agent and not _is_index(agent.get("shellIndex")):
            errors.append(_err("Invalid module {name}.", name=name))
        if "shell" in agent:
            shell = agent.get("shell")
            if not isinstance(shell, str) or (
                shell
                and not SHELL_KIND.fullmatch(shell)
                and not TEXT_OUT_REF.fullmatch(shell.strip())
            ):
                errors.append(_err("Invalid module {name}.", name=name))
        return errors
    if ntype == "text":
        if "text" in agent and not isinstance(agent.get("text"), str):
            errors.append(_err("Invalid module {name}.", name=name))
        if "textIndex" in agent and not _is_index(agent.get("textIndex")):
            errors.append(_err("Invalid module {name}.", name=name))
        return errors
    if ntype == "write":
        if "path" in agent and not isinstance(agent.get("path"), str):
            errors.append(_err("Invalid module {name}.", name=name))
        if "source" in agent and not isinstance(agent.get("source"), str):
            errors.append(_err("Invalid module {name}.", name=name))
        if "content" in agent and not isinstance(agent.get("content"), str):
            errors.append(_err("Invalid module {name}.", name=name))
        return errors
    if ntype == "print":
        # Required selectors and producer existence are checked against the
        # complete workflow below, even when graph-reference checks are off.
        return errors
    if ntype == "open":
        if "path" in agent and not isinstance(agent.get("path"), str):
            errors.append(_err("Invalid module {name}.", name=name))
        if "openIndex" in agent and not _is_index(agent.get("openIndex")):
            errors.append(_err("Invalid module {name}.", name=name))
        return errors
    if ntype == "evaluate":
        if "left" in agent and not isinstance(agent.get("left"), str):
            errors.append(_err("Invalid module {name}.", name=name))
        if "operator" in agent and not isinstance(agent.get("operator"), str):
            errors.append(_err("Invalid module {name}.", name=name))
        if "right" in agent and not isinstance(agent.get("right"), str):
            errors.append(_err("Invalid module {name}.", name=name))
        if "valueType" in agent and agent.get("valueType") not in ("number", "text", "boolean", "color"):
            errors.append(_err("Invalid module {name}.", name=name))
        if "evaluateIndex" in agent and not _is_index(agent.get("evaluateIndex")):
            errors.append(_err("Invalid module {name}.", name=name))
        return errors
    if ntype == "number":
        if "value" in agent and not isinstance(agent.get("value"), str):
            errors.append(_err("Invalid module {name}.", name=name))
        if "numberIndex" in agent and not _is_index(agent.get("numberIndex")):
            errors.append(_err("Invalid module {name}.", name=name))
        return errors
    if ntype == "boolean":
        if "value" in agent and not isinstance(agent.get("value"), str):
            errors.append(_err("Invalid module {name}.", name=name))
        if not _is_index(agent.get("booleanIndex")) or agent["booleanIndex"] > 999999999:
            errors.append(_err("Invalid module {name}.", name=name))
        return errors
    if ntype == "color":
        if "value" in agent and not isinstance(agent.get("value"), str):
            errors.append(_err("Invalid module {name}.", name=name))
        if not _is_index(agent.get("colorIndex")) or agent["colorIndex"] > 999999999:
            errors.append(_err("Invalid module {name}.", name=name))
        return errors
    if ntype == "compute":
        if not _is_index(agent.get("computeIndex")) or agent["computeIndex"] > 999999999:
            errors.append(_err("Invalid module {name}.", name=name))
        return errors
    if ntype in ("parallel", "merge"):
        if "ways" in agent and not _is_ways(agent.get("ways")):
            errors.append(_err("Invalid module {name}.", name=name))
        return errors
    if ntype == "if":
        if "source" in agent and not isinstance(agent.get("source"), str):
            errors.append(_err("Invalid module {name}.", name=name))
        return errors
    if "role" in agent and agent.get("role") not in AGENT_ROLES:
        errors.append(_err("Invalid module {name}.", name=name))
    if "provider" in agent:
        provider = agent.get("provider")
        if provider != "" and provider not in AGENT_PROVIDERS and provider != DYNAMIC_PROVIDER:
            errors.append(_err("Invalid module {name}.", name=name))
    if agent.get("provider") == DYNAMIC_PROVIDER and "providerValue" in agent and not isinstance(agent.get("providerValue"), str):
        errors.append(_err("Invalid module {name}.", name=name))
    if "model" in agent and not isinstance(agent.get("model"), str):
        errors.append(_err("Invalid module {name}.", name=name))
    if "effort" in agent and not isinstance(agent.get("effort"), str):
        errors.append(_err("Invalid module {name}.", name=name))
    if "preamble" in agent and not isinstance(agent.get("preamble"), str):
        errors.append(_err("Invalid module {name}.", name=name))
    if "includeName" in agent and not isinstance(agent.get("includeName"), (bool, str)):
        errors.append(_err("Invalid module {name}.", name=name))
    if "includeRole" in agent and not isinstance(agent.get("includeRole"), (bool, str)):
        errors.append(_err("Invalid module {name}.", name=name))
    if "timeout" in agent and not _is_timeout(agent.get("timeout")):
        errors.append(_err("Invalid module {name}.", name=name))
    if "kb" in agent and not _agent_kb_ok(agent.get("kb")):
        errors.append(_err("Invalid module {name}.", name=name))
    if "mcps" in agent and not _legacy_mcps_ok(agent.get("mcps")):
        errors.append(_err("Invalid module {name}.", name=name))
    return errors


def _from_pin_ok(node, pin):
    ntype = (node or {}).get("type") if node else None
    if ntype == "parallel":
        ways = node.get("ways") if _is_ways(node.get("ways")) else MAX_WAYS
        return _out_index(pin, ways) is not None
    if ntype == "if":
        return pin in ("true", "false")
    return pin == "bottom"


def _to_pin_ok(node, pin):
    ntype = (node or {}).get("type") if node else None
    if ntype == "merge":
        ways = node.get("ways") if _is_ways(node.get("ways")) else MAX_WAYS
        return _in_index(pin, ways) is not None
    if ntype == "if":
        return pin == "top"
    return pin == "top"


def _validate_edges(workflow, agents):
    errors = []
    names = {node["name"] for node in agents}
    if workflow.get("startPoint"):
        names.add(START)
    if workflow.get("stopPoint"):
        names.add(STOP)
    by_name = {node["name"]: node for node in agents}
    raw = workflow.get("edges")
    if "edges" not in workflow:
        raw = []
    elif not isinstance(raw, list):
        return [_err("workflow.edges must be an array.")]
    seen_pairs = set()
    seen_out = set()
    seen_in = set()
    for edge in raw:
        if not isinstance(edge, dict):
            errors.append(_err("Invalid workflow edge."))
            continue
        frm = edge.get("from")
        to = edge.get("to")
        if not isinstance(frm, dict) or not isinstance(to, dict):
            errors.append(_err("Invalid workflow edge."))
            continue
        from_name = frm.get("name")
        to_name = to.get("name")
        from_pin = frm.get("pin")
        to_pin = to.get("pin")
        if not isinstance(from_name, str) or not isinstance(to_name, str):
            errors.append(_err("Invalid workflow edge."))
            continue
        if from_name == STOP or to_name == START:
            errors.append(_err("Invalid workflow edge."))
            continue
        if from_name not in names or to_name not in names:
            errors.append(_err("Invalid workflow edge."))
            continue
        if from_name == to_name and from_pin == to_pin:
            errors.append(_err("Invalid workflow edge."))
            continue
        from_node = by_name.get(from_name)
        to_node = by_name.get(to_name)
        if from_name == START:
            pin_ok = from_pin == "bottom"
        else:
            pin_ok = _from_pin_ok(from_node, from_pin)
        if to_name == STOP:
            to_ok = to_pin == "top"
        else:
            to_ok = _to_pin_ok(to_node, to_pin)
        if not pin_ok or not to_ok:
            errors.append(_err("Invalid workflow edge."))
            continue
        pair = tuple(sorted([(from_name, from_pin), (to_name, to_pin)]))
        if pair in seen_pairs:
            errors.append(_err("Invalid workflow edge."))
            continue
        out_key = (from_name, from_pin)
        if out_key in seen_out:
            errors.append(
                _err(
                    "Output pin {pin} on {name} is already used.",
                    pin=str(from_pin),
                    name=from_name,
                )
            )
            continue
        in_key = (to_name, to_pin)
        to_stop = to_name == STOP
        if not to_stop and in_key in seen_in:
            errors.append(
                _err(
                    "Input pin {pin} on {name} is already used.",
                    pin=str(to_pin),
                    name=to_name,
                )
            )
            continue
        seen_pairs.add(pair)
        seen_out.add(out_key)
        if not to_stop:
            seen_in.add(in_key)
    return errors


def _point_ok(value):
    if value is None:
        return True
    return (
        isinstance(value, dict)
        and "x" in value
        and "y" in value
        and isinstance(value.get("x"), (int, float))
        and isinstance(value.get("y"), (int, float))
        and not isinstance(value.get("x"), bool)
        and not isinstance(value.get("y"), bool)
    )


def validate_workflow(workflow, refs=True):
    errors = []
    if not isinstance(workflow, dict):
        return [_err("The workflow section is invalid.")]
    agents_raw = workflow.get("agents")
    if not isinstance(agents_raw, list):
        return [_err("workflow.agents must be an array.")]
    if "startPoint" in workflow and not _point_ok(workflow.get("startPoint")):
        errors.append(_err("Invalid start point."))
    if "stopPoint" in workflow and not _point_ok(workflow.get("stopPoint")):
        errors.append(_err("Invalid stop point."))
    agents = []
    seen = set()
    for agent in agents_raw:
        agent_errors = _validate_agent(agent)
        errors.extend(agent_errors)
        if agent_errors:
            continue
        key = str(agent.get("name")).lower()
        if key in seen:
            errors.append(_err("An agent with this name already exists."))
            continue
        seen.add(key)
        agents.append(agent)
    errors.extend(_validate_edges(workflow, agents))
    compute_indices = set()
    boolean_indices = set()
    color_indices = set()
    for agent in agents:
        if (agent.get("type") or "llm") == "llm":
            errors.extend(role_config(workflow, agent, agent.get("name"), structural=True)["errors"])
        if agent.get("type") == "print":
            errors.extend(print_config(workflow, agent.get("source"), agent.get("asyncPrint", "false"), agent.get("name"), structural=True)["errors"])
        if agent.get("type") in ("open", "write"):
            path = agent.get("path") if isinstance(agent.get("path"), str) else ""
            if path.strip():
                errors.extend(file_path_config(workflow, {"path": path}, agent.get("name"), structural=True)["errors"])
        if agent.get("type") == "compute":
            errors.extend(compute_config(workflow, agent, agent.get("name"), structural=True)["errors"])
            if agent["computeIndex"] in compute_indices:
                errors.append(_err("Compute output identifiers must be unique."))
            compute_indices.add(agent["computeIndex"])
        if agent.get("type") == "boolean":
            if agent["booleanIndex"] in boolean_indices:
                errors.append(_err("Boolean output identifiers must be unique."))
            boolean_indices.add(agent["booleanIndex"])
        if agent.get("type") == "color":
            if agent["colorIndex"] in color_indices:
                errors.append(_err("Color output identifiers must be unique."))
            color_indices.add(agent["colorIndex"])
    if refs:
        errors.extend(validate_output_refs(workflow))
    return errors


def _run_output_name_ok(name):
    value = str(name or "")
    if (
        RUN_SHELL_OUTPUT_FILE.fullmatch(value)
        or RUN_TEXT_OUTPUT_FILE.fullmatch(value)
        or RUN_EVAL_OUTPUT_FILE.fullmatch(value)
        or RUN_NUMBER_OUTPUT_FILE.fullmatch(value)
        or RUN_BOOLEAN_OUTPUT_FILE.fullmatch(value)
        or RUN_COLOR_OUTPUT_FILE.fullmatch(value)
        or RUN_COMPUTE_OUTPUT_FILE.fullmatch(value)
        or RUN_OPEN_PATH_FILE.fullmatch(value)
        or RUN_OPEN_STREAM_FILE.fullmatch(value)
        or RUN_TRANSCRIPT_FILE.fullmatch(value)
    ):
        return True
    match = RUN_OUTPUT_FILE.fullmatch(value)
    if not match:
        return False
    return bool(AGENT_NAME.fullmatch(match.group(1)))


def _run_agents_ok(agents):
    if agents is None:
        return True
    if not isinstance(agents, dict):
        return False
    for name, entry in agents.items():
        if not AGENT_NAME.fullmatch(str(name)):
            return False
        if not isinstance(entry, dict):
            return False
        if set(entry.keys()) - RUN_AGENT_USAGE_FIELDS:
            return False
        if "used" in entry:
            used = entry.get("used")
            if not isinstance(used, int) or isinstance(used, bool) or used < 0:
                return False
        if "total" in entry:
            total = entry.get("total")
            if not isinstance(total, int) or isinstance(total, bool) or total < 0:
                return False
        appearance_fields = {"roleValue", "roleColor", "roleConfig", "roleResolvedAt"}
        if appearance_fields.intersection(entry):
            if not appearance_fields.issubset(entry):
                return False
            try:
                validate_role_value(entry["roleValue"])
                parse_color(entry["roleColor"])
            except EngineError:
                return False
            stamp = entry["roleResolvedAt"]
            if (isinstance(stamp, bool) or not isinstance(stamp, (int, float))
                    or not math.isfinite(stamp) or stamp < 0):
                return False
            config = entry["roleConfig"]
            if (not isinstance(config, dict)
                    or set(config) != {"role", "roleValue", "roleColor"}
                    or config["role"] not in ("Custom", "Dynamic")):
                return False
            if config["role"] == "Custom":
                if not role_config({"agents": []}, config, structural=True)["ok"]:
                    return False
            else:
                from engine.refs import _TEXT_REF, _COLOR_REF
                if (not isinstance(config["roleValue"], str)
                        or not _TEXT_REF.fullmatch(config["roleValue"])
                        or not isinstance(config["roleColor"], str)
                        or not _COLOR_REF.fullmatch(config["roleColor"])):
                    return False
    return True


def _run_nodes_ok(nodes):
    if nodes is None:
        return True
    return isinstance(nodes, list) and all(isinstance(name, str) for name in nodes)


def _run_record_ok(data, stem):
    if not isinstance(data, dict):
        return False
    if set(data.keys()) - RUN_FIELDS:
        return False
    run_id = data.get("id")
    if not isinstance(run_id, str) or not AGENT_NAME.fullmatch(run_id):
        return False
    if run_id != stem:
        return False
    if data.get("status") not in RUN_STATUSES:
        return False
    if "node" in data and data.get("node") is not None and not isinstance(data.get("node"), str):
        return False
    if "error" in data and data.get("error") is not None and not isinstance(data.get("error"), str):
        return False
    if "color" in data and data.get("color") is not None:
        color = data.get("color")
        if not isinstance(color, str) or not RUN_COLOR.fullmatch(color):
            return False
    if "pid" in data and data.get("pid") is not None:
        pid = data.get("pid")
        if not isinstance(pid, int) or isinstance(pid, bool) or pid < 0:
            return False
    if "node_since" in data and data.get("node_since") is not None:
        if not isinstance(data.get("node_since"), (int, float)) or isinstance(
            data.get("node_since"), bool
        ):
            return False
    if "agents" in data and not _run_agents_ok(data.get("agents")):
        return False
    if "nodes" in data and not _run_nodes_ok(data.get("nodes")):
        return False
    if "start_at" in data and data.get("start_at") is not None:
        if not isinstance(data.get("start_at"), str):
            return False
        try:
            parse_start_at(data.get("start_at"))
        except EngineError:
            return False
    return True


def _validate_run_outputs(folder, folder_name):
    errors = []
    try:
        entries = _visible(folder.iterdir())
    except OSError:
        return [_err('Invalid run file "{name}".', name=folder_name)]
    for entry in entries:
        if entry.name.endswith(".tmp"):
            continue
        if entry.is_symlink() or not entry.is_file() or not _run_output_name_ok(entry.name):
            errors.append(
                _err(
                    'Unexpected item "{name}" in "{folder}".',
                    name=entry.name,
                    folder=f"{layout.DATA_DIR_NAME}/workflow/runs/{folder_name}",
                )
            )
    return errors


def _validate_runs_folder(runs_path):
    errors = []
    try:
        entries = _visible(runs_path.iterdir())
    except OSError:
        return [_err('"{name}" must be a folder in "{folder}".', name="runs", folder=f"{layout.DATA_DIR_NAME}/workflow")]
    for entry in entries:
        if entry.name.endswith(".tmp"):
            continue
        if not entry.is_symlink() and entry.is_dir():
            if not AGENT_NAME.fullmatch(entry.name):
                errors.append(
                    _err(
                        'Unexpected item "{name}" in "{folder}".',
                        name=entry.name,
                        folder=f"{layout.DATA_DIR_NAME}/workflow/runs",
                    )
                )
                continue
            errors.extend(_validate_run_outputs(entry, entry.name))
            continue
        if entry.is_symlink() or not entry.is_file() or not entry.name.endswith(".json"):
            errors.append(
                _err(
                    'Unexpected item "{name}" in "{folder}".',
                    name=entry.name,
                    folder=f"{layout.DATA_DIR_NAME}/workflow/runs",
                )
            )
            continue
        stem = entry.name[: -len(".json")]
        try:
            parsed = json.loads(entry.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            errors.append(_err('"{name}" is not valid JSON.', name=entry.name))
            continue
        if not _run_record_ok(parsed, stem):
            errors.append(_err('Invalid run file "{name}".', name=entry.name))
    return errors


def folder_errors(root):
    root = Path(root)
    required = {"kb", "codebase", layout.DATA_DIR_NAME}
    entries = {entry.name: entry for entry in root.iterdir() if not layout.is_finder_metadata(entry)}
    errors = []
    for name in sorted(required):
        entry = entries.get(name)
        if entry is None:
            errors.append(_err('Missing folder "{name}".', name=name))
        elif entry.is_symlink() or not entry.is_dir():
            errors.append(_err('"{name}" must be a folder.', name=name))
    errors.extend(_err('Unexpected item "{name}".', name=name) for name in sorted(entries.keys() - required))
    return errors


def _check_items(root, folder, directories, files, missing):
    """Collect absent paths in creation order. Never descend through a wrong type."""
    label = folder.relative_to(root).as_posix()
    entries = {entry.name: entry for entry in _visible(folder.iterdir())} if folder.is_dir() else {}
    errors = []
    for name in directories:
        path = entries.get(name)
        if path is None:
            missing.append(folder / name)
        elif path.is_symlink() or not path.is_dir():
            errors.append(_err('"{name}" must be a folder in "{folder}".', name=name, folder=label))
    for name in files:
        path = entries.get(name)
        if path is None:
            missing.append(folder / name)
        elif path.is_symlink() or not path.is_file():
            errors.append(_err('"{name}" must be a file in "{folder}".', name=name, folder=label))
    for name in sorted(entries.keys() - set(directories) - set(files)):
        errors.append(_err('Unexpected item "{name}" in "{folder}".', name=name, folder=label))
    return errors


def _workflow_file_errors(path):
    try:
        document = json.loads(path.read_text(encoding="utf-8"))
    except (ValueError, OSError):
        return [_err('"{name}" is not valid JSON.', name=path.name)]
    if not isinstance(document, dict) or "workflow" not in document:
        return [_err("Missing workflow section.")]
    if not isinstance(document["workflow"], dict):
        return [_err("The workflow section is invalid.")]
    return validate_workflow(document["workflow"], refs=False)


def _check_chat_entries(chat):
    child = chat.name.startswith("subchat-")
    files = layout.CHILD_FILES if child else layout.PARENT_FILES
    transcript = chat.name + ".json"
    with os.scandir(chat.path) as entries:
        for entry in entries:
            if layout.is_finder_metadata(entry):
                continue
            if entry.name in layout.CHAT_DIRS:
                valid = entry.is_dir(follow_symlinks=False)
            else:
                allowed = (entry.name == transcript or entry.name in files
                           or child and layout.NATIVE_CHECKPOINT.fullmatch(entry.name))
                valid = allowed and entry.is_file(follow_symlinks=False)
            if not valid:
                return [_err('Unexpected item "{name}" in "{folder}".', name=entry.name,
                             folder=f"{layout.DATA_DIR_NAME}/chats/{chat.name}")]
    return []


def _project_errors(root, version, missing):
    errors = folder_errors(root)
    if errors:
        return errors
    data = layout.data_dir(root)
    errors = _check_items(root, data, ("workflow", "editor", "media", "chats"), ("version.json",), missing)
    version_file = data / "version.json"
    if version_file in missing:
        errors.append(_err('Missing file "{name}" in "{folder}".', name=version_file.name, folder=data.name))
    if errors:
        return errors
    try:
        recorded = read_version(version_file)
    except (ValueError, OSError):
        return [_err('Invalid project version in "{name}".', name=version_file.name)]
    installed = current_version(version)
    if version_key(recorded) > version_key(installed):
        return [_err("This project requires YAAM {required} or later. Installed version: {current}.",
                     required=recorded, current=installed)]

    workflow = layout.workflow_dir(root)
    skills = root / "kb" / "SKILLS"
    try:
        if not stat.S_ISDIR(skills.lstat().st_mode):
            return [_err('"{name}" must be a folder in "{folder}".', name="SKILLS", folder="kb")]
    except FileNotFoundError:
        missing.append(skills)
    editor = layout.editor_dir(root)
    chats = layout.chats_dir(root)
    errors.extend(_check_items(root, workflow, ("runs",), (layout.WORKFLOW_FILE_NAME,), missing))
    errors.extend(_check_items(root, editor, (), layout.EDITOR_FILES, missing))
    if chats not in missing:
        with os.scandir(chats) as entries:
            for entry in entries:
                if layout.is_finder_metadata(entry):
                    continue
                if (len(entry.name) > 80 or not layout.CHAT_FOLDER.fullmatch(entry.name)
                        or not entry.is_dir(follow_symlinks=False)):
                    errors.append(_err('Unexpected item "{name}" in "{folder}".',
                                       name=entry.name, folder=f"{data.name}/chats"))
                else:
                    errors.extend(_check_chat_entries(entry))
                if errors:
                    return errors
    if errors:
        return errors
    file = workflow / layout.WORKFLOW_FILE_NAME
    if file not in missing:
        errors.extend(_workflow_file_errors(file))
    if workflow / "runs" not in missing:
        errors.extend(_validate_runs_folder(workflow / "runs"))
    return errors


def validate_project(project_dir, *, version=None, missing=None):
    """Pure validation. Openers can collect creatable paths after checking compatibility."""
    root = Path(project_dir).expanduser().absolute()
    absent = [] if missing is None else missing
    try:
        errors = _project_errors(root, version, absent)
    except (ValueError, OSError) as exc:
        return [_err("Could not verify the project: {reason}", reason=str(exc))]
    if not errors and missing is None:
        for path in absent:
            if path.suffix == ".json":
                errors.append(_err('Missing file "{name}" in "{folder}".', name=path.name,
                                   folder=path.parent.relative_to(root).as_posix()))
            else:
                errors.append(_err('Missing folder "{name}".', name=path.relative_to(root).as_posix()))
    return errors
