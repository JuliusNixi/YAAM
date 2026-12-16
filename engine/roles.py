"""Authoritative configuration and runtime binding for agent roles."""
import re
import unicodedata

from engine.errors import EngineError
from engine.nodes.color import parse_color
from engine.refs import (_COLOR_REF, _TEXT_REF, _UNSELECTED, boolean_flag_catalog,
                         normalize_boolean_flag, normalize_timeout_flag,
                         number_timeout_catalog, output_options,
                         structural_output_reference_options)

AGENT_ROLES = ("Unassigned", "Elucidate", "Document", "Implement or fix",
               "Review", "Deploy", "Test", "Custom", "Dynamic")
DYNAMIC_PROVIDER = "Dynamic"
from engine.provider_registry import SUPPORTED_PROVIDERS
_PICKER_COLOR = re.compile(r"#[0-9a-fA-F]{6}")


def validate_role_value(value):
    if not isinstance(value, str) or not 1 <= len(value.strip()) <= 50:
        raise EngineError("Enter a role of 1 to 50 characters.")
    if ("{{" in value or "}}" in value
            or any(unicodedata.category(char) in ("Cc", "Cf", "Cs", "Zl", "Zp")
                   for char in value)):
        raise EngineError("The role cannot contain output references or control characters.")
    return value.strip()


def _typed_options(workflow, kind):
    counts = {}
    for node in workflow["agents"]:
        if not isinstance(node, dict) or node.get("type") != kind:
            continue
        # A typed selector may only reference a valid, unambiguous producer.
        if type(node.get(kind + "Index")) is not int:
            continue
        for item in structural_output_reference_options({"agents": [node]}):
            ref = item["value"]
            counts[ref] = counts.get(ref, 0) + 1
    return counts


def role_config(workflow, config=_UNSELECTED, node_name=None, *, structural=False):
    result = {"ok": False,
              "options": [{"value": role, "label": role} for role in AGENT_ROLES],
              "textOptions": [], "colorOptions": [], "booleanOptions": [
                  {"value": "false", "label": "false"}, {"value": "true", "label": "true"}
              ], "timeoutOptions": [{"value": "0", "label": "0"}], "errors": []}

    def error(key, **variables):
        result["errors"].append({"key": key, "vars": variables})

    if not isinstance(workflow, dict):
        error("The workflow section is invalid.")
        return result
    if not isinstance(workflow.get("agents"), list):
        error("workflow.agents must be an array.")
        return result
    counts = {kind: _typed_options(workflow, kind) for kind in ("text", "color")}
    selection = ({"options": structural_output_reference_options(workflow), "errors": []}
                 if structural else output_options(workflow, node_name))
    available_values = {item["value"].lower() for item in selection["options"]}
    for kind in counts:
        result[kind + "Options"] = [{"value": ref, "label": ref}
                                    for ref, count in counts[kind].items() if count == 1 and ref in available_values]
    catalog = boolean_flag_catalog(workflow, node_name, structural=structural)
    result["booleanOptions"] = catalog["options"]
    timeout_catalog = number_timeout_catalog(workflow, node_name, structural=structural)
    result["timeoutOptions"] = timeout_catalog["options"]
    if config is _UNSELECTED:
        result["errors"].extend(selection["errors"])
        result["ok"] = not result["errors"]
        return result
    selected = config if isinstance(config, dict) else {}
    role = selected.get("role", "Unassigned")
    if not isinstance(config, dict) or role not in AGENT_ROLES:
        error("Choose a valid agent role.")
        return result
    canonical = {"role": role, "roleValue": "", "roleColor": ""}
    if role == "Custom":
        try:
            canonical["roleValue"] = validate_role_value(selected.get("roleValue"))
        except EngineError as exc:
            error(str(exc))
        color = selected.get("roleColor")
        if not isinstance(color, str) or not _PICKER_COLOR.fullmatch(color):
            error("Choose a valid custom role color.")
        else:
            canonical["roleColor"] = color
    elif role == "Dynamic":
        result["errors"].extend(selection["errors"])
        if not result["textOptions"] or not result["colorOptions"]:
            error("Dynamic role requires at least one Text module and one Color module.")
        for field, kind, pattern, invalid, missing in (
            ("roleValue", "text", _TEXT_REF,
             "Select a Text output reference for the dynamic role.",
             "No Text output is available for this reference."),
            ("roleColor", "color", _COLOR_REF,
             "Select a Color output reference for the dynamic role color.",
             "No Color output is available for this reference."),
        ):
            value = selected.get(field)
            if not isinstance(value, str) or not pattern.fullmatch(value.strip()):
                error(invalid)
                continue
            value = value.strip().lower()
            count = counts[kind].get(value, 0)
            if count > 1:
                error("The role output reference {ref} is ambiguous.", ref=value)
            elif count == 0 or value not in available_values:
                error(missing)
            else:
                canonical[field] = value
    elif any(field in selected and not isinstance(selected[field], str)
             for field in ("roleValue", "roleColor")):
        error("Choose a valid agent role.")
    for field, empty_key, invalid_key in (
        (
            "includeName",
            "Choose a valid Include name value.",
            "Select true, false, or a Boolean output reference for Include name.",
        ),
        (
            "includeRole",
            "Choose a valid Include role value.",
            "Select true, false, or a Boolean output reference for Include role.",
        ),
    ):
        if field not in selected:
            continue
        flag, flag_error = normalize_boolean_flag(
            selected.get(field),
            catalog,
            empty_key=empty_key,
            invalid_key=invalid_key,
            allow_bool=True,
        )
        if flag_error:
            result["errors"].append(flag_error)
        else:
            canonical[field] = flag
    if "timeout" in selected:
        timeout, timeout_error = normalize_timeout_flag(
            selected.get("timeout"),
            timeout_catalog,
            empty_key="Choose a valid Timeout value.",
            invalid_key="Select 0 or a Number output reference for Timeout.",
        )
        if timeout_error:
            result["errors"].append(timeout_error)
        else:
            canonical["timeout"] = timeout
    if selected.get("provider") == DYNAMIC_PROVIDER:
        if role != "Dynamic":
            result["errors"].extend(selection["errors"])
        if not result["textOptions"]:
            error("Dynamic provider requires at least one Text module.")
        canonical["provider"] = DYNAMIC_PROVIDER
        for field, invalid in (
            ("providerValue", "Select a Text output reference for the dynamic provider."),
            ("model", "Select a Text output reference for the dynamic model."),
            ("effort", "Select a Text output reference for the dynamic effort."),
        ):
            value = selected.get(field)
            if not isinstance(value, str) or not _TEXT_REF.fullmatch(value.strip()):
                error(invalid)
                continue
            value = value.strip().lower()
            count = counts["text"].get(value, 0)
            if count > 1:
                error("The output reference {ref} is ambiguous.", ref=value)
            elif count == 0 or value not in available_values:
                error("No Text output is available for this reference.")
            else:
                canonical[field] = value
    result["ok"] = not result["errors"]
    if result["ok"]:
        result["config"] = canonical
    return result


def bind_role(node, outputs):
    """Read both dynamic values from the caller's one locked output snapshot."""
    role = node.get("role", "Unassigned")
    if role not in ("Custom", "Dynamic"):
        return None
    value, color = node.get("roleValue"), node.get("roleColor")
    if role == "Dynamic":
        values = []
        for ref in (value, color):
            key = ref[2:-2].lower()
            matches = [item for name, item in outputs.items()
                       if isinstance(name, str) and name.lower() == key]
            if len(matches) != 1 or not isinstance(matches[0], str):
                raise EngineError("Dynamic role values are not available. Run the complete workflow.")
            values.append(matches[0])
        value, color = values
        try:
            color = parse_color(color)
        except EngineError as exc:
            raise EngineError("The dynamic role color is invalid.") from exc
    value = validate_role_value(value)
    return {"roleValue": value, "roleColor": color,
            "roleConfig": {"role": role, "roleValue": node["roleValue"],
                           "roleColor": node["roleColor"]}}


def _read_text_output(outputs, ref, missing_key):
    if not isinstance(ref, str) or not _TEXT_REF.fullmatch(ref.strip()):
        raise EngineError(missing_key)
    key = ref.strip()[2:-2].lower()
    matches = [item for name, item in (outputs or {}).items()
               if isinstance(name, str) and name.lower() == key]
    if len(matches) != 1 or not isinstance(matches[0], str) or not matches[0].strip():
        raise EngineError("Dynamic provider values are not available. Run the complete workflow.")
    return matches[0].strip()


def bind_dynamic_provider(node, outputs, *, list_models=None):
    """Resolve Dynamic provider/model/effort text refs against the live catalog."""
    if node.get("provider") != DYNAMIC_PROVIDER:
        return
    from engine.model_catalog import list_provider_models, match_ignore_case, match_model
    from engine.refs import format_ref_error

    provider_text = _read_text_output(
        outputs, node.get("providerValue"),
        "Select a Text output reference for the dynamic provider.")
    model_text = _read_text_output(
        outputs, node.get("model"),
        "Select a Text output reference for the dynamic model.")
    effort_text = _read_text_output(
        outputs, node.get("effort"),
        "Select a Text output reference for the dynamic effort.")
    provider = match_ignore_case(provider_text, SUPPORTED_PROVIDERS)
    if not provider:
        raise EngineError(format_ref_error({
            "key": "The provider output {value} does not match a supported provider.",
            "vars": {"value": provider_text},
        }))
    catalog = (list_models or list_provider_models)(provider)
    if not isinstance(catalog, dict) or not catalog.get("ok"):
        raise EngineError("Could not load models.")
    models = catalog.get("models") if isinstance(catalog.get("models"), list) else []
    model = match_model(model_text, models)
    if not model:
        raise EngineError(format_ref_error({
            "key": "The model output {value} does not match an available model.",
            "vars": {"value": model_text},
        }))
    entry = next((item for item in models if isinstance(item, dict) and item.get("id") == model), {})
    efforts = entry["efforts"] if isinstance(entry, dict) and "efforts" in entry else catalog.get("efforts") or []
    if not isinstance(efforts, list):
        efforts = []
    effort = match_ignore_case(effort_text, [item for item in efforts if isinstance(item, str)])
    if not effort:
        raise EngineError(format_ref_error({
            "key": "The effort output {value} does not match an available effort level.",
            "vars": {"value": effort_text},
        }))
    node["provider"] = provider
    node["model"] = model
    node["effort"] = effort
