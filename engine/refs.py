import re

from engine.availability import available_before, execution_order, graph_predecessors
from engine.errors import EngineError

_AGENT_REF = re.compile(r"\{\{([A-Za-z0-9]{1,50})_out\}\}", re.I)
_SHELL_REF = re.compile(
    r"\{\{shell_([1-9]\d{0,8})_(stdout|stderr|exitcode)\}\}", re.I
)
_TEXT_REF = re.compile(r"\{\{text_([1-9]\d{0,8})_out\}\}", re.I)
_EVAL_REF = re.compile(r"\{\{evaluate_([1-9]\d{0,8})_out\}\}", re.I)
_NUMBER_REF = re.compile(r"\{\{number_([1-9]\d{0,8})_out\}\}", re.I)
_BOOLEAN_REF = re.compile(r"\{\{boolean_([1-9]\d{0,8})_out\}\}", re.I)
_COLOR_REF = re.compile(r"\{\{color_([1-9]\d{0,8})_out\}\}", re.I)
_COMPUTE_REF = re.compile(r"\{\{compute_([1-9]\d{0,8})_out\}\}", re.I)
_OPEN_REF = re.compile(
    r"\{\{open_file_([1-9]\d{0,8})_(path|stream)\}\}", re.I
)
_ALL_REF = re.compile(
    r"\{\{(?:"
    r"open_file_[1-9]\d{0,8}_(?:path|stream)|"
    r"[A-Za-z0-9]{1,50}_out|"
    r"shell_[1-9]\d{0,8}_(?:stdout|stderr|exitcode)|"
    r"text_[1-9]\d{0,8}_out|"
    r"evaluate_[1-9]\d{0,8}_out|"
    r"number_[1-9]\d{0,8}_out|"
    r"boolean_[1-9]\d{0,8}_out|"
    r"color_[1-9]\d{0,8}_out|"
    r"compute_[1-9]\d{0,8}_out"
    r")\}\}",
    re.I,
)
_INDEXED_OUTPUTS = {
    "shell": ("shellIndex", "shell", ("stdout", "stderr", "exitcode")),
    "text": ("textIndex", "text", ("out",)),
    "evaluate": ("evaluateIndex", "evaluate", ("out",)),
    "number": ("numberIndex", "number", ("out",)),
    "boolean": ("booleanIndex", "boolean", ("out",)),
    "color": ("colorIndex", "color", ("out",)),
    "compute": ("computeIndex", "compute", ("out",)),
    "open": ("openIndex", "open_file", ("path", "stream")),
}
_UNSELECTED = object()
PRINT_PRODUCER_TYPES = frozenset({"llm", "text", "number", "boolean", "color", "compute", "shell"})
COMPUTE_OPERATORS = ("+", "-", "*", "/", "^", "%")
EVALUATE_TYPES = ("number", "text", "boolean", "color")
EVALUATE_OPERATORS = (">", "<", "<=", ">=", "==")
EVALUATE_EQUALITY_ONLY = frozenset({"boolean", "color"})
EVALUATE_TYPE_LABELS = {
    "number": "Number",
    "text": "Text",
    "boolean": "Boolean",
    "color": "Color",
}
_EVALUATE_TYPE_REF = {
    "number": _NUMBER_REF,
    "text": _TEXT_REF,
    "boolean": _BOOLEAN_REF,
    "color": _COLOR_REF,
}


def boolean_flag_catalog(workflow, node_name=None, *, structural=False, available_names=None,
                         available_values=None):
    """Literal true/false plus unique Boolean outputs available before node_name."""
    options = [{"value": "false", "label": "false"}, {"value": "true", "label": "true"}]
    if not isinstance(workflow, dict) or not isinstance(workflow.get("agents"), list):
        return {"options": options, "errors": [], "available": set(), "counts": {}}
    counts = {}
    for value, producers in reference_producers(workflow).items():
        if _BOOLEAN_REF.fullmatch(value):
            counts[value] = len(producers)
    if available_values is not None:
        available = {str(value).lower() for value in available_values}
        errors = []
    elif available_names is not None:
        available = {
            value.lower()
            for value, producers in reference_producers(workflow).items()
            if len(producers) == 1 and producers[0]["node"]["name"] in available_names
        }
        errors = []
    elif structural:
        available = {item["value"].lower() for item in structural_output_reference_options(workflow)}
        errors = []
    else:
        selection = output_options(workflow, node_name)
        available = {item["value"].lower() for item in selection["options"]}
        errors = list(selection["errors"])
    options.extend(
        {"value": value, "label": value}
        for value, count in counts.items()
        if count == 1 and value in available
    )
    return {
        "options": options,
        "errors": errors,
        "available": available,
        "counts": counts,
    }


def normalize_boolean_flag(value, catalog, *, empty_key, invalid_key, allow_bool=False):
    if allow_bool:
        if value is True:
            value = "true"
        elif value is False:
            value = "false"
    if not isinstance(value, str) or not value.strip():
        return None, {"key": empty_key, "vars": {}}
    selected = value.strip()
    if selected in ("true", "false"):
        return selected, None
    if not _BOOLEAN_REF.fullmatch(selected):
        return None, {"key": invalid_key, "vars": {}}
    canonical = selected.lower()
    count = catalog["counts"].get(canonical, 0)
    if count > 1:
        return None, {
            "key": "The Boolean output reference {ref} is ambiguous.",
            "vars": {"ref": canonical},
        }
    if count == 0 or canonical not in catalog["available"]:
        return None, {"key": "No Boolean output is available for this reference.", "vars": {}}
    return canonical, None


def number_timeout_catalog(workflow, node_name=None, *, structural=False):
    """Literal 0 plus unique Number outputs available before node_name."""
    options = [{"value": "0", "label": "0"}]
    if not isinstance(workflow, dict) or not isinstance(workflow.get("agents"), list):
        return {"options": options, "errors": [], "available": set(), "counts": {}}
    selection = (
        {"options": structural_output_reference_options(workflow), "errors": []}
        if structural
        else output_options(workflow, node_name)
    )
    counts = {}
    for value, producers in reference_producers(workflow).items():
        if _NUMBER_REF.fullmatch(value):
            counts[value] = len(producers)
    available = {item["value"].lower() for item in selection["options"]}
    options.extend(
        {"value": value, "label": value}
        for value, count in counts.items()
        if count == 1 and value in available
    )
    return {
        "options": options,
        "errors": list(selection["errors"]),
        "available": available,
        "counts": counts,
    }


def normalize_timeout_flag(value, catalog, *, empty_key, invalid_key):
    if type(value) is int and value >= 0:
        return ("0" if value == 0 else value), None
    if not isinstance(value, str) or not value.strip():
        return None, {"key": empty_key, "vars": {}}
    selected = value.strip()
    if selected == "0":
        return "0", None
    if not _NUMBER_REF.fullmatch(selected):
        return None, {"key": invalid_key, "vars": {}}
    canonical = selected.lower()
    count = catalog["counts"].get(canonical, 0)
    if count > 1:
        return None, {
            "key": "The numeric output reference {ref} is ambiguous.",
            "vars": {"ref": canonical},
        }
    if count == 0 or canonical not in catalog["available"]:
        return None, {"key": "No Number output is available for this reference.", "vars": {}}
    return canonical, None


def bind_timeout_flag(value, outputs, *, empty_key, invalid_key, output_key):
    import json
    import math

    if type(value) is int and value >= 0:
        return value
    if isinstance(value, float) and math.isfinite(value) and value >= 0:
        return int(value)
    if not isinstance(value, str) or not value.strip():
        raise EngineError(empty_key)
    selected = value.strip()
    if selected == "0":
        return 0
    if not _NUMBER_REF.fullmatch(selected):
        raise EngineError(invalid_key)
    keys = [
        key
        for key in (outputs or {})
        if isinstance(key, str) and key.lower() == selected[2:-2].lower()
    ]
    if len(keys) != 1:
        raise EngineError("No Number output is available for this reference.")
    resolved = outputs[keys[0]]
    if not isinstance(resolved, str):
        raise EngineError(output_key)
    try:
        parsed = json.loads(resolved)
    except json.JSONDecodeError as exc:
        raise EngineError(output_key) from exc
    if isinstance(parsed, bool) or not isinstance(parsed, (int, float)) or not math.isfinite(parsed) or parsed < 0:
        raise EngineError(output_key)
    return int(parsed)


def bind_boolean_flag(value, outputs, *, empty_key, invalid_key, output_key):
    if value is True:
        return True
    if value is False:
        return False
    if not isinstance(value, str) or not value.strip():
        raise EngineError(empty_key)
    selected = value.strip()
    if selected == "true":
        return True
    if selected == "false":
        return False
    if not _BOOLEAN_REF.fullmatch(selected):
        raise EngineError(invalid_key)
    keys = [
        key
        for key in (outputs or {})
        if isinstance(key, str) and key.lower() == selected[2:-2].lower()
    ]
    if len(keys) != 1:
        raise EngineError("No Boolean output is available for this reference.")
    resolved = outputs[keys[0]]
    if not isinstance(resolved, str) or resolved not in ("true", "false"):
        raise EngineError(output_key)
    return resolved == "true"


def bind_compute_operator(value, outputs):
    if not isinstance(value, str) or not value.strip():
        raise EngineError("Choose a valid Compute operator.")
    selected = value.strip()
    if selected in COMPUTE_OPERATORS:
        return selected
    if not _TEXT_REF.fullmatch(selected):
        raise EngineError("Choose a valid Compute operator.")
    keys = [
        key
        for key in (outputs or {})
        if isinstance(key, str) and key.lower() == selected[2:-2].lower()
    ]
    if len(keys) != 1:
        raise EngineError("No Text output is available for this reference.")
    resolved = outputs[keys[0]]
    if not isinstance(resolved, str):
        raise EngineError(format_ref_error({
            "key": "The Text output {ref} is not a valid Compute operator.",
            "vars": {"ref": selected},
        }))
    matched = resolved.strip()
    if matched not in COMPUTE_OPERATORS:
        raise EngineError(format_ref_error({
            "key": "The Text output {ref} is not a valid Compute operator.",
            "vars": {"ref": selected},
        }))
    return matched


def bind_shell_kind(value, outputs):
    from engine.shells import SHELL_ID, list_shells

    selected = value.strip() if isinstance(value, str) else ""
    catalog = {
        item["id"]: item
        for item in (list_shells().get("shells") or [])
        if isinstance(item, dict) and isinstance(item.get("id"), str)
    }
    ids = {sid.lower(): sid for sid in catalog}
    if not selected:
        return ""
    if selected.lower() in ids:
        return ids[selected.lower()]
    if SHELL_ID.fullmatch(selected) and not _TEXT_REF.fullmatch(selected):
        raise EngineError("The selected shell was not found.")
    if not _TEXT_REF.fullmatch(selected):
        raise EngineError("Choose a valid shell type.")
    keys = [
        key
        for key in (outputs or {})
        if isinstance(key, str) and key.lower() == selected[2:-2].lower()
    ]
    if len(keys) != 1:
        raise EngineError("No Text output is available for this reference.")
    resolved = outputs[keys[0]]
    if not isinstance(resolved, str):
        raise EngineError(format_ref_error({
            "key": "The Text output {ref} is not a valid shell type.",
            "vars": {"ref": selected},
        }))
    matched = resolved.strip()
    if matched.lower() not in ids:
        raise EngineError(format_ref_error({
            "key": "The Text output {ref} is not a valid shell type.",
            "vars": {"ref": selected},
        }))
    return ids[matched.lower()]


def bind_text_command(value, outputs):
    if not isinstance(value, str) or not value.strip():
        raise EngineError("No command configured.")
    selected = value.strip()
    if not _TEXT_REF.fullmatch(selected):
        raise EngineError("Select a Text output for the command.")
    keys = [
        key
        for key in (outputs or {})
        if isinstance(key, str) and key.lower() == selected[2:-2].lower()
    ]
    if len(keys) != 1:
        raise EngineError("No Text output is available for this reference.")
    resolved = outputs[keys[0]]
    if not isinstance(resolved, str):
        raise EngineError("No command configured.")
    return resolved


def bind_file_path(value, outputs):
    selected = value.strip() if isinstance(value, str) else ""
    if not selected:
        raise EngineError("No path configured.")
    if _TEXT_REF.fullmatch(selected):
        keys = [
            key
            for key in (outputs or {})
            if isinstance(key, str) and key.lower() == selected[2:-2].lower()
        ]
        if len(keys) != 1:
            raise EngineError("No Text output is available for this reference.")
        resolved = outputs[keys[0]]
        if not isinstance(resolved, str) or not resolved.strip():
            raise EngineError("No path configured.")
        selected = resolved.strip()
    if "{{" in selected:
        raise EngineError("Select a Text output or choose a path.")
    return selected


def file_path_config(workflow, selected=_UNSELECTED, node_name=None, *, structural=False):
    """Text outputs (and a chosen static path) available for Open/Write path."""
    result = {"ok": False, "options": [], "errors": []}

    def error(key, **variables):
        result["errors"].append({"key": key, "vars": variables})

    available_values = set()
    counts, canonical = {}, {}
    if isinstance(workflow, dict) and isinstance(workflow.get("agents"), list):
        available_values = selector_available_values(
            workflow, node_name, structural=structural
        )
        for value, producers in reference_producers(workflow).items():
            if not _TEXT_REF.fullmatch(value):
                continue
            counts[value] = len(producers)
            canonical[value] = producers[0]["value"]
        for value, count in counts.items():
            if count == 1 and value in available_values:
                result["options"].append({"value": canonical[value], "label": canonical[value]})

    if selected is _UNSELECTED:
        result["ok"] = True
        return result
    path = selected.get("path") if isinstance(selected, dict) else selected
    if not isinstance(path, str) or not path.strip():
        error("Select a Text output or choose a path.")
        result["ok"] = False
        return result
    value = path.strip()
    if _TEXT_REF.fullmatch(value):
        key = value.lower()
        if counts.get(key, 0) > 1:
            error("The Text output reference {ref} is ambiguous.", ref=value)
        elif counts.get(key, 0) != 1 or key not in available_values:
            error("No Text output is available for this reference.")
        else:
            result["ok"] = True
            result["config"] = {"path": canonical[key]}
            return result
        result["ok"] = not result["errors"]
        return result
    if "{{" in value or _ALL_REF.search(value):
        error("Select a Text output or choose a path.")
        result["ok"] = False
        return result
    if not any(item["value"] == value for item in result["options"]):
        result["options"].insert(0, {"value": value, "label": value})
    result["ok"] = True
    result["config"] = {"path": value}
    return result


def reference_producers(workflow):
    """Structural catalog preserving every producer, including ambiguities."""
    entries = {}
    for node in _agents(workflow):
        if not re.fullmatch(r"[A-Za-z0-9]{1,50}", node["name"]):
            continue
        ntype = node.get("type", "llm")
        if not isinstance(ntype, str):
            continue
        if ntype == "llm":
            values = ["{{" + node["name"] + "_out}}"]
        elif ntype in _INDEXED_OUTPUTS:
            field, prefix, streams = _INDEXED_OUTPUTS[ntype]
            index = node.get(field)
            if type(index) is not int:
                continue
            if not 1 <= index <= 999999999 or int(index) != index:
                continue
            values = ["{{" + f"{prefix}_{int(index)}_{stream}" + "}}" for stream in streams]
        else:
            continue
        for value in values:
            entries.setdefault(value.lower(), []).append({"value": value, "label": value, "node": node})
    return entries


def structural_output_reference_options(workflow):
    return [{"value": items[0]["value"], "label": items[0]["label"]}
            for items in reference_producers(workflow).values() if len(items) == 1]


def output_options(workflow, node_name=None):
    availability = available_before(workflow, node_name)
    result = {"ok": not availability["errors"], "options": [], "errors": availability["errors"]}
    if result["ok"]:
        result["options"] = [{"value": items[0]["value"], "label": items[0]["label"]}
                             for items in reference_producers(workflow).values()
                             if len(items) == 1 and items[0]["node"]["name"] in availability["available"]]
    return result


def output_reference_options(workflow, node_name=None):
    """Only completed upstream producers; missing context never exposes all."""
    return output_options(workflow, node_name)["options"]


def _not_reachable_errors(errors):
    return bool(errors) and all(
        (item.get("key") if isinstance(item, dict) else None)
        == "Module {name} is not reachable from Start with all required inputs."
        for item in errors
    )


def _downstream_names(workflow, start):
    """Names reachable from start, excluding start itself."""
    if not isinstance(workflow, dict) or not isinstance(start, str):
        return set()
    graph = {}
    for edge in workflow.get("edges") or []:
        if not isinstance(edge, dict):
            continue
        frm, to = edge.get("from") or {}, edge.get("to") or {}
        if not isinstance(frm, dict) or not isinstance(to, dict):
            continue
        src, dst = frm.get("name"), to.get("name")
        if isinstance(src, str) and isinstance(dst, str):
            graph.setdefault(src.lower(), []).append(dst)
    queue = [start.lower()]
    seen = set()
    found = set()
    while queue:
        name = queue.pop(0)
        if name in seen:
            continue
        seen.add(name)
        for child in graph.get(name, []):
            key = child.lower()
            found.add(key)
            queue.append(key)
    return found


def selector_available_values(workflow, node_name=None, *, structural=False):
    """Unique output refs this consumer may select.

    On the Start path this is available_before. If the consumer is not
    reachable yet, unique producers that are not downstream of it are still
    offered so Shell type/timeout can be configured before the node is wired.
    """
    if structural:
        return {item["value"].lower() for item in structural_output_reference_options(workflow)}
    selection = output_options(workflow, node_name)
    if selection.get("ok"):
        return {item["value"].lower() for item in selection["options"]}
    if not _not_reachable_errors(selection.get("errors") or []):
        return set()
    downstream = _downstream_names(workflow, node_name)
    consumer = node_name.lower() if isinstance(node_name, str) else ""
    available = set()
    for value, producers in reference_producers(workflow).items():
        if len(producers) != 1:
            continue
        producer = producers[0]["node"]["name"]
        if not isinstance(producer, str):
            continue
        if producer.lower() == consumer or producer.lower() in downstream:
            continue
        available.add(value.lower())
    return available


def _selector_context(workflow, node_name, context, kind, structural):
    if context is not None:
        from engine.reference_context import prepare_reference_context
        prepared = prepare_reference_context(workflow, context, kind)
        if not prepared["ok"]:
            return workflow, node_name, None, prepared["errors"]
        return prepared["workflow"], prepared["nodeName"], prepared["context"], []
    return workflow, node_name, None, []


def _print_producer_entries(workflow):
    entries = {}
    for value, producers in reference_producers(workflow).items():
        kept = [
            item for item in producers
            if (item["node"].get("type") or "llm") in PRINT_PRODUCER_TYPES
        ]
        if kept:
            entries[value] = kept
    return entries


def _print_options(entries, allowed_names=None):
    options = []
    for items in entries.values():
        if len(items) != 1:
            continue
        name = items[0]["node"]["name"]
        if allowed_names is not None and name not in allowed_names:
            continue
        options.append({"value": items[0]["value"], "label": items[0]["label"]})
    return options


def print_output_selection(workflow, node_name=None, *, structural=False):
    """Unique Color/Boolean/Number/Text/Compute/Agent/Shell outputs for Print.

    Creation (no consumer) lists every unique producer of those families on the
    canvas. Settings keep the same families, restricted to graph ancestors of
    Print. Start-reachability is not required to list those ancestors. Evaluate
    and Open outputs are never offered.
    """
    entries = _print_producer_entries(workflow)
    if structural or not isinstance(node_name, str) or not node_name.strip():
        return {"options": _print_options(entries), "errors": []}
    ancestry = graph_predecessors(workflow, node_name)
    if ancestry["errors"]:
        return {"options": [], "errors": ancestry["errors"]}
    return {
        "options": _print_options(entries, ancestry["predecessors"]),
        "errors": [],
    }


def print_config(workflow, source=_UNSELECTED, async_print=_UNSELECTED, node_name=None,
                 *, context=None, structural=False):
    """The shared creation/settings/schema authority for Print selectors."""
    result = {"ok": False, "options": [], "asyncOptions": [], "errors": []}
    if async_print is _UNSELECTED:
        result["asyncPrint"] = "false"

    def error(key, **variables):
        result["errors"].append({"key": key, "vars": variables})

    if not isinstance(workflow, dict):
        error("The workflow section is invalid.")
        return result
    if not isinstance(workflow.get("agents"), list):
        error("workflow.agents must be an array.")
        return result
    workflow, node_name, canonical_context, errors = _selector_context(workflow, node_name, context, "print", structural)
    result["errors"].extend(errors)
    if errors:
        return result
    selection = print_output_selection(workflow, node_name, structural=structural)
    result["errors"].extend(selection["errors"])
    options = selection["options"]
    result["options"] = options
    if structural or not isinstance(node_name, str) or not node_name.strip():
        catalog = boolean_flag_catalog(workflow, structural=True)
    else:
        catalog = boolean_flag_catalog(
            workflow,
            available_values=selector_available_values(workflow, node_name),
        )
    result["asyncOptions"] = catalog["options"]
    if source is _UNSELECTED:
        if not options:
            error("Add an output-producing module before creating Print.")
    elif not isinstance(source, str) or not source.strip():
        error("No output selected.")
    elif not _ALL_REF.fullmatch(source.strip()):
        error("Select a valid output reference for Print.")
    else:
        canonical = next((item["value"] for item in options
                          if item["value"].lower() == source.strip().lower()), None)
        if len(reference_producers(workflow).get(source.strip().lower(), [])) > 1:
            error("The output reference {ref} is ambiguous.", ref=source.strip())
        elif canonical is None:
            error("No output is available for this reference.")
        else:
            result["source"] = canonical
    if async_print is not _UNSELECTED:
        canonical, flag_error = normalize_boolean_flag(
            async_print,
            catalog,
            empty_key="Choose a valid Async print value.",
            invalid_key="Select true, false, or a Boolean output reference for Async print.",
        )
        if flag_error:
            result["errors"].append(flag_error)
        else:
            result["asyncPrint"] = canonical
    result["ok"] = not result["errors"]
    if result["ok"] and canonical_context is not None:
        result["context"] = canonical_context
    return result


def compute_config(workflow, config=_UNSELECTED, node_name=None, *, context=None, structural=False):
    """One authority for Compute creation, settings, schema and execution."""
    result = {"ok": False, "options": [], "operators": list(COMPUTE_OPERATORS), "errors": []}

    def error(key, **variables):
        result["errors"].append({"key": key, "vars": variables})

    if not isinstance(workflow, dict):
        error("The workflow section is invalid.")
        return result
    if not isinstance(workflow.get("agents"), list):
        error("workflow.agents must be an array.")
        return result
    if context is not None and not any(
        isinstance(node, dict) and node.get("type") == "number" for node in workflow["agents"]
    ):
        error("Add a Number module before creating Compute.")
        return result
    workflow, node_name, canonical_context, errors = _selector_context(workflow, node_name, context, "compute", structural)
    result["errors"].extend(errors)
    if errors:
        return result
    selection = ({"options": structural_output_reference_options(workflow), "errors": []}
                 if structural else output_options(workflow, node_name))
    result["errors"].extend(selection["errors"])
    available_values = {item["value"].lower() for item in selection["options"]}
    selected_name = node_name.lower() if isinstance(node_name, str) else None
    self_values, seen_values = set(), set()
    for node in _agents(workflow):
        node_type = node.get("type")
        if node_type not in ("number", "compute"):
            continue
        index = node.get("numberIndex" if node_type == "number" else "computeIndex")
        # Match the workflow schema: booleans and even integral JSON floats
        # are not valid indices. Do not offer an unusable producer to Compute.
        if type(index) is not int or not 1 <= index <= 999999999:
            continue
        for item in structural_output_reference_options({"agents": [node]}):
            key = item["value"].lower()
            if key in seen_values:
                error("The numeric output reference {ref} is ambiguous.", ref=item["value"])
                continue
            seen_values.add(key)
            if node["name"].lower() == selected_name:
                self_values.add(key)
            elif key in available_values:
                result["options"].append(item)
    text_counts, text_canonical = {}, {}
    for value, producers in reference_producers(workflow).items():
        if not _TEXT_REF.fullmatch(value):
            continue
        text_counts[value] = len(producers)
        text_canonical[value] = producers[0]["value"]
    for value, count in text_counts.items():
        if count == 1 and value in available_values:
            result["operators"].append(text_canonical[value])
    if result["errors"]:
        result["options"] = []
        return result
    if config is _UNSELECTED:
        if not result["options"]:
            error("Add a Number or Compute module before creating Compute.")
        result["ok"] = not result["errors"]
        if result["ok"] and canonical_context is not None:
            result["context"] = canonical_context
        return result
    selected = config if isinstance(config, dict) else {}
    canonical = {}
    options = {item["value"].lower(): item["value"] for item in result["options"]}
    for field, missing in (("left", "Select a numeric output for the left operand."),
                           ("right", "Select a numeric output for the right operand.")):
        value = selected.get(field)
        if not isinstance(value, str) or not value.strip():
            error(missing)
            continue
        value = value.strip()
        if not (_NUMBER_REF.fullmatch(value) or _COMPUTE_REF.fullmatch(value)):
            error("Select a valid Number or Compute output reference.")
        elif value.lower() in self_values:
            error("Compute cannot reference its own output.")
        elif value.lower() not in options:
            error("No numeric output is available for this reference.")
        else:
            canonical[field] = options[value.lower()]
    operator = selected.get("operator")
    operator = operator.strip() if isinstance(operator, str) else None
    if operator in COMPUTE_OPERATORS:
        canonical["operator"] = operator
    elif operator and _TEXT_REF.fullmatch(operator):
        key = operator.lower()
        if text_counts.get(key, 0) > 1:
            error("The Text output reference {ref} is ambiguous.", ref=operator)
        elif text_counts.get(key, 0) != 1 or key not in available_values:
            error("No Text output is available for this reference.")
        else:
            canonical["operator"] = text_canonical[key]
    else:
        error("Choose a valid Compute operator.")
    result["ok"] = not result["errors"]
    if result["ok"]:
        result["config"] = canonical
        if canonical_context is not None:
            result["context"] = canonical_context
    return result


def shell_config(workflow, selected=_UNSELECTED, node_name=None, *, structural=False):
    """Catalog shells plus unique Text outputs available before this Shell."""
    from engine.shells import SHELL_ID, default_shell_id, list_shells

    result = {
        "ok": False,
        "options": [],
        "commandOptions": [],
        "timeoutOptions": [{"value": "0", "label": "0"}],
        "errors": [],
        "default": default_shell_id(),
    }

    def error(key, **variables):
        result["errors"].append({"key": key, "vars": variables})

    catalog = []
    seen = set()
    for item in list_shells().get("shells") or []:
        if not isinstance(item, dict):
            continue
        sid = item.get("id")
        if not isinstance(sid, str) or sid in seen:
            continue
        seen.add(sid)
        catalog.append({"value": sid, "label": item.get("name") or sid})
    result["options"].extend(catalog)

    available_values = set()
    text_counts, text_canonical = {}, {}
    number_counts, number_canonical = {}, {}
    if isinstance(workflow, dict) and isinstance(workflow.get("agents"), list):
        available_values = selector_available_values(
            workflow, node_name, structural=structural
        )
        for value, producers in reference_producers(workflow).items():
            if _TEXT_REF.fullmatch(value):
                text_counts[value] = len(producers)
                text_canonical[value] = producers[0]["value"]
            if _NUMBER_REF.fullmatch(value):
                number_counts[value] = len(producers)
                number_canonical[value] = producers[0]["value"]
        for value, count in text_counts.items():
            if count == 1 and value in available_values:
                ref = {"value": text_canonical[value], "label": text_canonical[value]}
                result["options"].append(ref)
                result["commandOptions"].append(ref)
        for value, count in number_counts.items():
            if count == 1 and value in available_values:
                result["timeoutOptions"].append(
                    {"value": number_canonical[value], "label": number_canonical[value]}
                )
    timeout_catalog = {
        "options": result["timeoutOptions"],
        "available": available_values,
        "counts": number_counts,
        "errors": [],
    }

    def accept_text_ref(raw):
        if not isinstance(raw, str) or not raw.strip():
            error("Select a Text output for the command.")
            return None
        value = raw.strip()
        if not _TEXT_REF.fullmatch(value):
            error("Select a Text output for the command.")
            return None
        key = value.lower()
        if text_counts.get(key, 0) > 1:
            error("The Text output reference {ref} is ambiguous.", ref=value)
            return None
        if text_counts.get(key, 0) != 1 or key not in available_values:
            error("No Text output is available for this reference.")
            return None
        return text_canonical[key]

    if selected is _UNSELECTED:
        result["ok"] = True
        return result
    shell_value = _UNSELECTED
    command = _UNSELECTED
    if isinstance(selected, str):
        shell_value = selected
    elif isinstance(selected, dict):
        if "shell" in selected:
            shell_value = selected.get("shell")
        if "command" in selected:
            command = selected.get("command")
    else:
        error("Choose a valid shell type.")
        result["ok"] = False
        return result
    config = {}
    if shell_value is not _UNSELECTED:
        if not isinstance(shell_value, str):
            error("Choose a valid shell type.")
        else:
            value = shell_value.strip()
            if not value:
                config["shell"] = ""
            elif SHELL_ID.fullmatch(value) and not _TEXT_REF.fullmatch(value):
                config["shell"] = value
            elif _TEXT_REF.fullmatch(value):
                key = value.lower()
                if text_counts.get(key, 0) > 1:
                    error("The Text output reference {ref} is ambiguous.", ref=value)
                elif text_counts.get(key, 0) != 1 or key not in available_values:
                    error("No Text output is available for this reference.")
                else:
                    config["shell"] = text_canonical[key]
            else:
                error("Choose a valid shell type.")
    if command is not _UNSELECTED:
        canonical_command = accept_text_ref(command)
        if canonical_command is not None:
            config["command"] = canonical_command
    timeout = _UNSELECTED
    if isinstance(selected, dict) and "timeout" in selected:
        timeout = selected.get("timeout")
    if timeout is not _UNSELECTED:
        canonical_timeout, timeout_error = normalize_timeout_flag(
            timeout,
            timeout_catalog,
            empty_key="Choose a valid Timeout value.",
            invalid_key="Select 0 or a Number output reference for Timeout.",
        )
        if timeout_error:
            result["errors"].append(timeout_error)
        else:
            config["timeout"] = canonical_timeout
    result["ok"] = not result["errors"]
    if result["ok"]:
        result["config"] = config
    return result


def evaluate_operators_for(value_type):
    if value_type in EVALUATE_EQUALITY_ONLY:
        return ("==",)
    return EVALUATE_OPERATORS


def bind_evaluate_operator(value, outputs, value_type):
    allowed = set(evaluate_operators_for(value_type))
    label = EVALUATE_TYPE_LABELS.get(value_type, "Number")
    selected = value.strip() if isinstance(value, str) else ""
    if selected in EVALUATE_OPERATORS:
        if selected not in allowed:
            raise EngineError(format_ref_error({
                "key": "The operator {op} cannot be used with {type}.",
                "vars": {"op": selected, "type": label},
            }))
        return selected
    if not _TEXT_REF.fullmatch(selected):
        raise EngineError(
            "Unknown operator {op}.".replace("{op}", selected or "")
        )
    keys = [
        key
        for key in (outputs or {})
        if isinstance(key, str) and key.lower() == selected[2:-2].lower()
    ]
    if len(keys) != 1:
        raise EngineError("No Text output is available for this reference.")
    resolved = outputs[keys[0]]
    if not isinstance(resolved, str):
        raise EngineError(format_ref_error({
            "key": "The Text output {ref} is not a valid Evaluate operator.",
            "vars": {"ref": selected},
        }))
    matched = resolved.strip()
    if matched not in EVALUATE_OPERATORS:
        raise EngineError(format_ref_error({
            "key": "The Text output {ref} is not a valid Evaluate operator.",
            "vars": {"ref": selected},
        }))
    if matched not in allowed:
        raise EngineError(format_ref_error({
            "key": "The operator {op} cannot be used with {type}.",
            "vars": {"op": matched, "type": label},
        }))
    return matched


def evaluate_config(workflow, selected=_UNSELECTED, node_name=None, *, structural=False):
    """Typed Evaluate selectors: same-type operands, static/dynamic operators."""
    result = {
        "ok": False,
        "types": [{"value": key, "label": label} for key, label in EVALUATE_TYPE_LABELS.items()],
        "options": [],
        "operators": [],
        "errors": [],
        "valueType": "number",
    }

    def error(key, **variables):
        result["errors"].append({"key": key, "vars": variables})

    stored_type = "number"
    if isinstance(workflow, dict):
        for node in workflow.get("agents") or []:
            if not isinstance(node, dict) or not isinstance(node_name, str):
                continue
            if node.get("name") != node_name:
                continue
            if node.get("valueType") in EVALUATE_TYPES:
                stored_type = node["valueType"]
            break
    value_type = stored_type
    if isinstance(selected, dict) and selected.get("valueType") in EVALUATE_TYPES:
        value_type = selected["valueType"]
    result["valueType"] = value_type
    equality_only = value_type in EVALUATE_EQUALITY_ONLY
    result["operators"] = [
        {"value": op, "label": op}
        for op in EVALUATE_OPERATORS
        if not (equality_only and op != "==")
    ]

    available_values = set()
    typed_counts, typed_canonical = {}, {}
    text_counts, text_canonical = {}, {}
    if isinstance(workflow, dict) and isinstance(workflow.get("agents"), list):
        selection = (
            {"ok": True, "options": structural_output_reference_options(workflow), "errors": []}
            if structural
            else output_options(workflow, node_name)
        )
        if selection.get("ok"):
            available_values = {item["value"].lower() for item in selection["options"]}
            pattern = _EVALUATE_TYPE_REF[value_type]
            for value, producers in reference_producers(workflow).items():
                if pattern.fullmatch(value):
                    typed_counts[value] = len(producers)
                    typed_canonical[value] = producers[0]["value"]
                if _TEXT_REF.fullmatch(value):
                    text_counts[value] = len(producers)
                    text_canonical[value] = producers[0]["value"]
            for value, count in typed_counts.items():
                if count == 1 and value in available_values:
                    result["options"].append(
                        {"value": typed_canonical[value], "label": typed_canonical[value]}
                    )
            for value, count in text_counts.items():
                if count == 1 and value in available_values:
                    result["operators"].append(
                        {"value": text_canonical[value], "label": text_canonical[value]}
                    )

    if selected is _UNSELECTED:
        result["ok"] = True
        return result
    if not isinstance(selected, dict):
        error("Choose a valid expression type.")
        result["ok"] = False
        return result
    if selected.get("valueType") not in EVALUATE_TYPES and "valueType" in selected:
        error("Choose a valid expression type.")
    config = {"valueType": value_type}
    label = EVALUATE_TYPE_LABELS[value_type]
    for field, missing in (
        ("left", "Select a {type} output for the left value."),
        ("right", "Select a {type} output for the right value."),
    ):
        if field not in selected:
            continue
        raw = selected.get(field)
        if not isinstance(raw, str) or not raw.strip():
            error(missing, type=label)
            continue
        value = raw.strip()
        pattern = _EVALUATE_TYPE_REF[value_type]
        if not pattern.fullmatch(value):
            error(missing, type=label)
            continue
        key = value.lower()
        if typed_counts.get(key, 0) > 1:
            error("The output reference {ref} is ambiguous.", ref=value)
        elif typed_counts.get(key, 0) != 1 or key not in available_values:
            error("No {type} output is available for this reference.", type=label)
        else:
            config[field] = typed_canonical[key]
    if "operator" in selected:
        operator = selected.get("operator")
        operator = operator.strip() if isinstance(operator, str) else ""
        if operator in EVALUATE_OPERATORS:
            if equality_only and operator != "==":
                error("The operator {op} cannot be used with {type}.", op=operator, type=label)
            else:
                config["operator"] = operator
        elif _TEXT_REF.fullmatch(operator):
            key = operator.lower()
            if text_counts.get(key, 0) > 1:
                error("The Text output reference {ref} is ambiguous.", ref=operator)
            elif text_counts.get(key, 0) != 1 or key not in available_values:
                error("No Text output is available for this reference.")
            else:
                config["operator"] = text_canonical[key]
        else:
            error("Select an operator.")
    result["ok"] = not result["errors"]
    if result["ok"]:
        result["config"] = config
    return result


def bind_if_condition(value, outputs):
    selected = value.strip() if isinstance(value, str) else ""
    if not (_BOOLEAN_REF.fullmatch(selected) or _EVAL_REF.fullmatch(selected)):
        raise EngineError("Select a Boolean or Evaluate output for If.")
    keys = [
        key
        for key in (outputs or {})
        if isinstance(key, str) and key.lower() == selected[2:-2].lower()
    ]
    if len(keys) != 1:
        raise EngineError("No Boolean or Evaluate output is available for this reference.")
    resolved = outputs[keys[0]]
    if resolved not in ("true", "false"):
        raise EngineError("The If condition must be true or false.")
    return resolved


def _if_option_sort(item):
    value = item.get("value") or ""
    boolean = _BOOLEAN_REF.fullmatch(value)
    if boolean:
        return (0, int(boolean.group(1)))
    evaluate = _EVAL_REF.fullmatch(value)
    return (1, int(evaluate.group(1)) if evaluate else 0)


def if_config(workflow, selected=_UNSELECTED, node_name=None, *, structural=False):
    """Boolean and Evaluate outputs available before this If."""
    result = {"ok": False, "options": [], "errors": []}

    def error(key, **variables):
        result["errors"].append({"key": key, "vars": variables})

    available_values = set()
    counts, canonical = {}, {}
    if isinstance(workflow, dict) and isinstance(workflow.get("agents"), list):
        selection = (
            {"ok": True, "options": structural_output_reference_options(workflow), "errors": []}
            if structural
            else output_options(workflow, node_name)
        )
        if selection.get("ok"):
            available_values = {item["value"].lower() for item in selection["options"]}
            for value, producers in reference_producers(workflow).items():
                if not (_BOOLEAN_REF.fullmatch(value) or _EVAL_REF.fullmatch(value)):
                    continue
                counts[value] = len(producers)
                canonical[value] = producers[0]["value"]
            for value, count in counts.items():
                if count == 1 and value in available_values:
                    result["options"].append({"value": canonical[value], "label": canonical[value]})
            result["options"].sort(key=_if_option_sort)

    if selected is _UNSELECTED:
        result["ok"] = True
        return result
    source = selected.get("source") if isinstance(selected, dict) else selected
    if not isinstance(source, str) or not source.strip():
        error("Select a Boolean or Evaluate output for If.")
        result["ok"] = False
        return result
    value = source.strip()
    if not (_BOOLEAN_REF.fullmatch(value) or _EVAL_REF.fullmatch(value)):
        error("Select a Boolean or Evaluate output for If.")
        result["ok"] = False
        return result
    key = value.lower()
    if counts.get(key, 0) > 1:
        error("The output reference {ref} is ambiguous.", ref=value)
    elif counts.get(key, 0) != 1 or key not in available_values:
        error("No Boolean or Evaluate output is available for this reference.")
    else:
        result["ok"] = True
        result["config"] = {"source": canonical[key]}
        return result
    result["ok"] = not result["errors"]
    return result


def node_fields(node):
    ntype = (node.get("type") if isinstance(node, dict) else None) or "llm"
    if ntype == "llm":
        fields = [node.get("preamble") or ""]
        if node.get("role") == "Dynamic":
            fields.extend([node.get("roleValue") or "", node.get("roleColor") or ""])
        if node.get("provider") == "Dynamic":
            fields.extend([node.get("providerValue") or "", node.get("model") or "", node.get("effort") or ""])
        fields.extend([node.get("includeName") or "", node.get("includeRole") or "", node.get("timeout") or ""])
        return fields
    if ntype == "shell":
        return [node.get("command") or "", node.get("shell") or "", node.get("timeout") or ""]
    if ntype == "text":
        return [node.get("text") or ""]
    if ntype == "write":
        source = node.get("source") if isinstance(node.get("source"), str) else ""
        source = source.strip()
        if not source:
            source = node.get("content") if isinstance(node.get("content"), str) else ""
            source = source.strip()
        return [node.get("path") or "", source]
    if ntype == "print":
        return [node.get("source") or "", node.get("asyncPrint") or ""]
    if ntype == "if":
        return [node.get("source") or ""]
    if ntype == "open":
        return [node.get("path") or ""]
    if ntype == "evaluate":
        return [
            node.get("valueType") or "",
            node.get("left") or "",
            node.get("operator") or "",
            node.get("right") or "",
        ]
    if ntype == "compute":
        return [
            node.get("left") or "",
            node.get("operator") or "",
            node.get("right") or "",
        ]
    if ntype in ("number", "boolean", "color"):
        return [node.get("value") or ""]
    return []


def node_has_output_refs(node):
    return any(find_refs(field) for field in node_fields(node))


def find_refs(text):
    found = []
    source = text if isinstance(text, str) else ""
    for match in _ALL_REF.finditer(source):
        raw = match.group(0)
        open_ref = _OPEN_REF.fullmatch(raw)
        if open_ref:
            found.append(
                {
                    "raw": raw,
                    "kind": "open",
                    "index": int(open_ref.group(1)),
                    "stream": open_ref.group(2).lower(),
                }
            )
            continue
        agent = _AGENT_REF.fullmatch(raw)
        if (
            agent
            and not _TEXT_REF.fullmatch(raw)
            and not _SHELL_REF.fullmatch(raw)
            and not _EVAL_REF.fullmatch(raw)
            and not _NUMBER_REF.fullmatch(raw)
            and not _BOOLEAN_REF.fullmatch(raw)
            and not _COLOR_REF.fullmatch(raw)
            and not _COMPUTE_REF.fullmatch(raw)
        ):
            found.append({"raw": raw, "kind": "agent", "name": agent.group(1)})
            continue
        text_ref = _TEXT_REF.fullmatch(raw)
        if text_ref:
            found.append(
                {"raw": raw, "kind": "text", "index": int(text_ref.group(1))}
            )
            continue
        eval_ref = _EVAL_REF.fullmatch(raw)
        if eval_ref:
            found.append(
                {"raw": raw, "kind": "evaluate", "index": int(eval_ref.group(1))}
            )
            continue
        number_ref = _NUMBER_REF.fullmatch(raw)
        if number_ref:
            found.append(
                {"raw": raw, "kind": "number", "index": int(number_ref.group(1))}
            )
            continue
        boolean_ref = _BOOLEAN_REF.fullmatch(raw)
        if boolean_ref:
            found.append({"raw": raw, "kind": "boolean", "index": int(boolean_ref.group(1))})
            continue
        color_ref = _COLOR_REF.fullmatch(raw)
        if color_ref:
            found.append({"raw": raw, "kind": "color", "index": int(color_ref.group(1))})
            continue
        compute_ref = _COMPUTE_REF.fullmatch(raw)
        if compute_ref:
            found.append({"raw": raw, "kind": "compute", "index": int(compute_ref.group(1))})
            continue
        shell = _SHELL_REF.fullmatch(raw)
        if shell:
            found.append(
                {
                    "raw": raw,
                    "kind": "shell",
                    "index": int(shell.group(1)),
                    "stream": shell.group(2).lower(),
                }
            )
    known = {item["raw"] for item in found}
    for match in re.finditer(r"\{\{[^{}\r\n]+\}\}", source):
        raw = match.group(0)
        if raw not in known and re.search(r"_(?:out|stdout|stderr|exitcode|path|stream)\s*\}\}$", raw, re.I):
            found.append({"raw": raw, "kind": "unknown"})
    return found


def _agents(workflow):
    items = []
    for node in (workflow or {}).get("agents") or []:
        if isinstance(node, dict) and isinstance(node.get("name"), str):
            items.append(node)
    return items


def resolve_producer(ref, workflow):
    producers = reference_producers(workflow).get(str(ref.get("raw") or "").lower(), [])
    return producers[0]["node"] if len(producers) == 1 else None


def validate_output_refs(workflow):
    order = execution_order(workflow)
    if order["errors"]:
        return order["errors"]
    catalog = reference_producers(workflow)
    errors = []
    seen = set()
    for node in _agents(workflow):
        consumer = node.get("name")
        for field in node_fields(node):
            for ref in find_refs(field):
                raw = ref.get("raw") or ""
                key = (consumer, raw.lower())
                if key in seen:
                    continue
                seen.add(key)
                producers = catalog.get(raw.lower(), [])
                if not producers:
                    message = "Unknown output reference {ref} in {name}."
                elif len(producers) != 1:
                    message = "The output reference {ref} is ambiguous."
                elif consumer not in order["active"]:
                    message = "Module {name} is not reachable from Start with all required inputs."
                elif producers[0]["node"]["name"] not in order["active"]:
                    message = "Cannot use {ref} in {name}: the source module is not on the workflow path."
                elif producers[0]["node"]["name"] not in order["before"].get(consumer, set()):
                    message = "Cannot use {ref} in {name}: the source module has not run yet."
                else:
                    continue
                errors.append({"key": message, "vars": {"ref": raw, "name": consumer}})
    return errors


def require_ready_references(workflow, node, outputs, completed=None):
    """Reject unsafe/missing inputs before any executor can cause effects."""
    refs = [ref for field in node_fields(node) for ref in find_refs(field)]
    if not refs:
        return
    availability = available_before(workflow, node.get("name"))
    if availability["errors"]:
        raise EngineError(format_ref_error(availability["errors"][0]))
    catalog = reference_producers(workflow)
    for ref in refs:
        raw, name = ref["raw"], node.get("name")
        producers = catalog.get(raw.lower(), [])
        if not producers:
            message = "Unknown output reference {ref} in {name}."
        elif len(producers) != 1:
            message = "The output reference {ref} is ambiguous."
        elif producers[0]["node"]["name"] not in availability["available"]:
            message = "Cannot use {ref} in {name}: the source module has not run yet."
        else:
            producer = producers[0]["node"]
            key = (producer["name"] if ref.get("kind") == "agent" else raw[2:-2]).lower()
            matches = [value for candidate, value in outputs.items()
                       if isinstance(candidate, str) and candidate.lower() == key]
            if ((completed is not None and producer["name"] not in completed)
                    or len(matches) != 1 or not isinstance(matches[0], (str, bytes, bytearray))):
                message = "Output {ref} is not available for {name} in this execution."
            else:
                continue
        raise EngineError(format_ref_error({"key": message, "vars": {"ref": raw, "name": name}}))


_TEMPLATE_FIELDS = ("text", "value", "preamble", "command", "shell", "path", "left", "operator", "right")


def template_refs_config(workflow, node_name, fields=None):
    """Validate interpolated output refs in a template node against execution order."""
    result = {"ok": False, "options": [], "errors": []}

    def error(key, **variables):
        result["errors"].append({"key": key, "vars": variables})

    if not isinstance(workflow, dict) or not isinstance(workflow.get("agents"), list):
        error("The workflow section is invalid.")
        return result
    if not isinstance(node_name, str) or not node_name:
        error("The workflow section is invalid.")
        return result
    updates = fields if isinstance(fields, dict) else {}
    values = [updates[key] for key in _TEMPLATE_FIELDS if isinstance(updates.get(key), str)]
    if not any(find_refs(value) for value in values):
        result["ok"] = True
        return result
    wanted = node_name.lower()
    patched, found = [], False
    for node in workflow["agents"]:
        if isinstance(node, dict) and isinstance(node.get("name"), str) and node["name"].lower() == wanted:
            current = dict(node)
            for key in _TEMPLATE_FIELDS:
                if key in updates:
                    current[key] = updates[key]
            patched.append(current)
            found = True
        else:
            patched.append(node)
    if not found:
        error("The workflow section is invalid.")
        return result
    patched_workflow = {**workflow, "agents": patched}
    order = execution_order(patched_workflow)
    if order["errors"]:
        result["errors"] = list(order["errors"])
        return result
    catalog = reference_producers(patched_workflow)
    consumer = next(node["name"] for node in patched if isinstance(node, dict) and str(node.get("name") or "").lower() == wanted)
    seen = set()
    for field in values:
        for ref in find_refs(field):
            raw = ref.get("raw") or ""
            key = (consumer, raw.lower())
            if key in seen:
                continue
            seen.add(key)
            producers = catalog.get(raw.lower(), [])
            if not producers:
                error("Unknown output reference {ref} in {name}.", ref=raw, name=consumer)
                continue
            if len(producers) != 1:
                error("The output reference {ref} is ambiguous.", ref=raw, name=consumer)
                continue
            producer = producers[0]["node"]["name"]
            if consumer not in order["active"] or producer not in order["active"]:
                continue
            if producer not in order["before"].get(consumer, set()):
                error("Cannot use {ref} in {name}: the source module has not run yet.", ref=raw, name=consumer)
    result["ok"] = not result["errors"]
    return result


def format_ref_error(error):
    if isinstance(error, str):
        return error
    text = str(error.get("key") or "")
    for key, value in (error.get("vars") or {}).items():
        text = text.replace("{" + str(key) + "}", str(value))
    return text
