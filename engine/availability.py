"""Execution-order analysis for the engine's AND forks and AND joins.

A producer is available only when it must have completed before the consumer
can start. Sibling branches do not share outputs until an explicit Merge.
"""
from collections import deque
import re

from engine.walk import START, STOP


def _error(key, **variables):
    return {"key": key, "vars": variables}


def execution_order(workflow):
    result = {"errors": [], "nodes": {}, "active": set(), "before": {}}
    if not isinstance(workflow, dict):
        result["errors"].append(_error("The workflow section is invalid."))
        return result
    agents = workflow.get("agents")
    if not isinstance(agents, list):
        result["errors"].append(_error("workflow.agents must be an array."))
        return result
    names = set()
    for node in agents:
        name = node.get("name") if isinstance(node, dict) else None
        if not isinstance(name, str) or not re.fullmatch(r"[A-Za-z0-9]{1,50}", name):
            result["errors"].append(_error("The workflow section is invalid."))
            return result
        if name.lower() in names:
            result["errors"].append(_error("An agent with this name already exists."))
            return result
        names.add(name.lower())
        result["nodes"][name] = node
    # Reuse the schema's exact pin/occupancy checks without a module-level
    # circular dependency through schema -> refs -> availability.
    from engine.schema import _validate_edges
    result["errors"].extend(_validate_edges(workflow, agents))
    if result["errors"]:
        return result
    nodes = {START: {}, STOP: {}, **result["nodes"]}
    incoming = {name: [] for name in nodes}
    outgoing = {name: [] for name in nodes}
    for edge in workflow.get("edges") or []:
        left, right = edge["from"]["name"], edge["to"]["name"]
        incoming[right].append(left)
        outgoing[left].append(right)
    degree = {name: len(parents) for name, parents in incoming.items()}
    ready = deque(name for name in nodes if degree[name] == 0)
    ordered = []
    while ready:
        name = ready.popleft()
        ordered.append(name)
        for child in outgoing[name]:
            degree[child] -= 1
            if degree[child] == 0:
                ready.append(child)
    if len(ordered) != len(nodes):
        result["errors"].append(_error("The workflow has a cycle."))
        return result
    active = result["active"]
    before = result["before"]
    if workflow.get("startPoint"):
        active.add(START)
        before[START] = set()
    for name in ordered:
        if name == START:
            continue
        parents = incoming[name]
        kind = nodes[name].get("type") or "llm"
        # Stop is an OR termination signal, never a source of availability.
        if name == STOP:
            if any(parent in active for parent in parents):
                active.add(STOP)
            continue
        required = len(parents) >= 2 if kind == "merge" else len(parents) == 1
        if not required or STOP in parents or not all(parent in active for parent in parents):
            continue
        if any(nodes[parent].get("type") == "parallel" and len(outgoing[parent]) < 2
               for parent in parents):
            continue
        completed = set()
        for parent in parents:
            completed.update(before.get(parent, set()))
            if parent not in (START, STOP):
                completed.add(parent)
        active.add(name)
        before[name] = completed
    return result


def available_before(workflow, node_name):
    result = execution_order(workflow)
    result["available"] = set()
    if result["errors"]:
        return result
    matches = [name for name in result["nodes"]
               if isinstance(node_name, str) and name.lower() == node_name.lower()]
    if len(matches) != 1:
        result["errors"].append(_error("Select a consumer module to list available outputs."))
        return result
    name = matches[0]
    result["consumer"] = name
    if name not in result["active"]:
        result["errors"].append(_error("Module {name} is not reachable from Start with all required inputs.", name=name))
        return result
    result["available"] = result["before"].get(name, set()).copy()
    return result


def graph_predecessors(workflow, node_name):
    """Modules with a directed path to node_name, excluding START, STOP, and self.

    Topology errors (cycles, occupancy) still fail. Unlike available_before,
    the consumer does not need to be reachable from Start: a wired chain that
    is not yet attached to Start still exposes its ancestors for settings.
    """
    result = execution_order(workflow)
    result["predecessors"] = set()
    if result["errors"]:
        return result
    matches = [name for name in result["nodes"]
               if isinstance(node_name, str) and name.lower() == node_name.lower()]
    if len(matches) != 1:
        result["errors"].append(_error("Select a consumer module to list available outputs."))
        return result
    name = matches[0]
    result["consumer"] = name
    incoming = {item: [] for item in (START, STOP, *result["nodes"])}
    for edge in workflow.get("edges") or []:
        incoming[edge["to"]["name"]].append(edge["from"]["name"])
    seen = set()
    stack = list(incoming.get(name, []))
    while stack:
        parent = stack.pop()
        if parent in seen:
            continue
        seen.add(parent)
        if parent not in (START, STOP):
            result["predecessors"].add(parent)
        stack.extend(incoming.get(parent, []))
    return result
