"""Creation-only agent validation against the application's trusted CLI catalog.

Existing workflow nodes retain their previous schema and execution behavior.
This module never loads provider credentials or contacts a provider.
"""
import re


_NAME = re.compile(r"[A-Za-z0-9]{1,50}")
from engine.provider_registry import SUPPORTED_PROVIDERS as _PROVIDERS


def _selection(value):
    return value.strip() if isinstance(value, str) else ""


def _valid_options(values):
    return (isinstance(values, list)
            and all(isinstance(value, str) and value and value == value.strip()
                    for value in values))


def agent_config(workflow, config, catalog, providers):
    """Require an unused name and current provider/model/effort selections."""
    result = {"ok": False, "options": [], "errors": []}

    def error(key):
        result["errors"].append({"key": key, "vars": {}})

    if not isinstance(workflow, dict):
        error("The workflow section is invalid.")
        return result
    agents = workflow.get("agents")
    if not isinstance(agents, list):
        error("workflow.agents must be an array.")
        return result
    if any(not isinstance(node, dict) or not isinstance(node.get("name"), str)
           for node in agents):
        error("The workflow section is invalid.")
        return result
    selected = config if isinstance(config, dict) else {}
    canonical = {field: _selection(selected.get(field))
                 for field in ("name", "provider", "model", "effort")}
    if not _NAME.fullmatch(canonical["name"]):
        error("The name can only contain letters and numbers (max 50 characters).")
    elif any(node["name"].lower() == canonical["name"].lower() for node in agents):
        error("An agent with this name already exists.")
    if (not isinstance(providers, list)
            or any(not isinstance(value, str) or value not in _PROVIDERS for value in providers)
            or canonical["provider"] not in _PROVIDERS
            or canonical["provider"] not in providers):
        error("Select a connected provider.")

    models = catalog.get("models") if isinstance(catalog, dict) else None
    if (not isinstance(catalog, dict)
            or ("ok" in catalog and catalog["ok"] is not True)
            or not isinstance(models, list)
            or ("efforts" in catalog and not _valid_options(catalog["efforts"]))
            or any(not isinstance(model, dict)
                   or not isinstance(model.get("id"), str)
                   or not model["id"] or model["id"] != model["id"].strip()
                   or ("efforts" in model and not _valid_options(model["efforts"]))
                   for model in models)):
        error("The provider model catalog is unavailable.")
        return result
    identifiers = [model["id"] for model in models]
    if len(set(identifiers)) != len(identifiers):
        error("The provider model catalog is unavailable.")
        return result
    model = next((model for model in models if model["id"] == canonical["model"]), None)
    if model is None:
        error("Select an available model.")
        if not canonical["effort"]:
            error("Select an available effort level.")
    else:
        # An explicit empty list means this model supports no effort levels.
        # Only a missing property may inherit the provider-wide catalog.
        efforts = model["efforts"] if "efforts" in model else catalog.get("efforts", [])
        if not efforts:
            error("The selected model has no available effort levels.")
        elif not canonical["effort"] or canonical["effort"] not in efforts:
            error("Select an available effort level.")
    result["ok"] = not result["errors"]
    if result["ok"]:
        result["config"] = canonical
    return result
