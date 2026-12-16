"""Prospective consumers inserted into existing workflow connections.

The designer applies only the returned connection split. Availability and all
validation of the prospective flow remain in Python.
"""
import copy
import json
import re

from engine.availability import available_before


def _error(key, **variables):
    return {"key": key, "vars": variables}


def prepare_reference_context(workflow, context, expected_type):
    result = {"ok": False, "errors": []}
    if not isinstance(workflow, dict) or not isinstance(workflow.get("agents"), list):
        result["errors"].append(_error("The workflow section is invalid."))
        return result
    if (expected_type not in ("print", "compute") or not isinstance(context, dict)
            or context.get("type") != expected_type):
        result["errors"].append(_error("Choose a valid workflow connection for this module."))
        return result
    name = context.get("name")
    if not isinstance(name, str) or not re.fullmatch(r"[A-Za-z0-9]{1,50}", name):
        result["errors"].append(_error("The name can only contain letters and numbers (max 50 characters)."))
        return result
    if any(isinstance(node, dict) and isinstance(node.get("name"), str)
           and node["name"].lower() == name.lower() for node in workflow["agents"]):
        result["errors"].append(_error("An agent with this name already exists."))
        return result
    edge = context.get("edge")
    edges = workflow.get("edges")
    if (not isinstance(edge, dict) or set(edge) != {"from", "to"}
            or any(not isinstance(edge.get(side), dict)
                   or set(edge[side]) != {"name", "pin"}
                   or not all(isinstance(edge[side][field], str) for field in ("name", "pin"))
                   for side in ("from", "to"))
            or not isinstance(edges, list) or edges.count(edge) != 1):
        result["errors"].append(_error("Choose a valid workflow connection for this module."))
        return result
    # Check the original connection before splitting it: inserting must never
    # accidentally make an invalid pin or occupancy configuration look valid.
    from engine.availability import execution_order
    original = execution_order(workflow)
    if original["errors"]:
        result["errors"].extend(original["errors"])
        return result
    virtual = copy.deepcopy(workflow)
    virtual["agents"].append({"name": name, "type": expected_type})
    index = virtual["edges"].index(edge)
    virtual["edges"][index:index + 1] = [
        {"from": copy.deepcopy(edge["from"]), "to": {"name": name, "pin": "top"}},
        {"from": {"name": name, "pin": "bottom"}, "to": copy.deepcopy(edge["to"])},
    ]
    availability = available_before(virtual, name)
    if availability["errors"]:
        result["errors"].extend(availability["errors"])
        return result
    result.update(ok=True, workflow=virtual, nodeName=name,
                  context={"name": name, "type": expected_type, "edge": copy.deepcopy(edge)})
    return result


def insertion_options(workflow, kind, name):
    result = {"ok": False, "options": [], "errors": []}
    if not isinstance(workflow, dict) or not isinstance(workflow.get("edges"), list):
        result["errors"].append(_error("The workflow section is invalid."))
        return result
    if kind not in ("print", "compute"):
        result["errors"].append(_error("Choose a valid workflow connection for this module."))
        return result
    if not isinstance(name, str) or not re.fullmatch(r"[A-Za-z0-9]{1,50}", name):
        result["errors"].append(_error("The name can only contain letters and numbers (max 50 characters)."))
        return result
    if kind == "compute":
        agents = workflow.get("agents") if isinstance(workflow.get("agents"), list) else []
        if not any(isinstance(node, dict) and node.get("type") == "number" for node in agents):
            result["errors"].append(_error("Add a Number module before creating Compute."))
            return result
    # Existing configuration authorities apply the correct output-type filter
    # to every prospective location; do not maintain another producer catalog.
    from engine.refs import compute_config, print_config
    for edge in workflow["edges"]:
        context = {"name": name, "type": kind, "edge": edge}
        configured = (print_config(workflow, context=context) if kind == "print"
                      else compute_config(workflow, context=context))
        if not configured.get("ok") or not configured.get("options"):
            continue
        canonical = configured.get("context", context)["edge"]
        left, right = canonical["from"], canonical["to"]
        result["options"].append({
            "value": json.dumps(canonical, ensure_ascii=False, separators=(",", ":")),
            "label": f"{left['name']} [{left['pin']}] → {right['name']} [{right['pin']}]",
        })
    if not result["options"]:
        result["errors"].append(_error("Connect an output-producing module to the flow before inserting this module."))
    result["ok"] = not result["errors"]
    return result
