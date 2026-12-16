from engine.errors import EngineError

START = "__start__"
STOP = "__stop__"


def outgoing_map(workflow):
    mapping = {}
    for edge in workflow.get("edges") or []:
        if not isinstance(edge, dict):
            continue
        frm = edge.get("from") or {}
        to = edge.get("to") or {}
        if not isinstance(frm, dict) or not isinstance(to, dict):
            continue
        name = frm.get("name")
        target = to.get("name")
        pin = frm.get("pin") or "bottom"
        if isinstance(name, str) and isinstance(target, str):
            mapping.setdefault(name, []).append((str(pin), target))
    for name in mapping:
        mapping[name].sort(key=lambda item: item[0])
    return mapping


def _outgoing(workflow):
    mapping = {}
    for name, items in outgoing_map(workflow).items():
        if items:
            mapping[name] = items[0][1]
    return mapping


def _has_incoming(workflow, name):
    return incoming_count(workflow, name) > 0


def incoming_count(workflow, name):
    count = 0
    for edge in workflow.get("edges") or []:
        if not isinstance(edge, dict):
            continue
        to = edge.get("to") or {}
        if isinstance(to, dict) and to.get("name") == name:
            count += 1
    return count


def unassigned_llm_names(workflow):
    missing = []
    for node in workflow.get("agents") or []:
        if not isinstance(node, dict):
            continue
        node_type = node.get("type") or "llm"
        if node_type != "llm":
            continue
        if str(node.get("provider") or "").strip():
            continue
        name = node.get("name")
        if isinstance(name, str) and name:
            missing.append(name)
    return missing


def require_llm_providers(workflow):
    missing = unassigned_llm_names(workflow)
    if missing:
        raise EngineError(
            "Agent {name} has no provider assigned.".replace(
                "{name}", ", ".join(missing)
            )
        )


def executable_nodes(workflow):
    if not workflow.get("startPoint"):
        raise EngineError("Add a start point first.")
    if not workflow.get("stopPoint"):
        raise EngineError("Add a stop point first.")
    graph = outgoing_map(workflow)
    if START not in graph:
        raise EngineError("Start must have an outgoing connection.")
    if not _has_incoming(workflow, STOP):
        raise EngineError("Stop must have an incoming connection.")
    from engine.availability import execution_order
    from engine.refs import format_ref_error
    causal = execution_order(workflow)
    if causal["errors"]:
        raise EngineError(format_ref_error(causal["errors"][0]))
    require_llm_providers(workflow)
    agents = {}
    for node in workflow.get("agents") or []:
        if isinstance(node, dict) and isinstance(node.get("name"), str):
            agents[node["name"]] = node
    graph = outgoing_map(workflow)
    nodes = []
    visited = set()
    reached_stop = False
    queue = [START]
    while queue:
        name = queue.pop(0)
        if name in visited:
            continue
        visited.add(name)
        if name not in (START, STOP):
            node = agents.get(name)
            if not node:
                raise EngineError("The workflow does not reach stop.")
            node_type = node.get("type") or "llm"
            if node_type == "parallel":
                targets = [target for _pin, target in graph.get(name, []) if target]
                if len(targets) < 2:
                    raise EngineError(
                        "Parallel {name} needs at least two outgoing connections.".replace(
                            "{name}", name
                        )
                    )
            if node_type == "merge":
                if incoming_count(workflow, name) < 2:
                    raise EngineError(
                        "Merge {name} needs at least two incoming connections.".replace(
                            "{name}", name
                        )
                    )
                if name not in causal["active"]:
                    raise EngineError("Module {name} is not reachable from Start with all required inputs.".replace("{name}", name))
            if node_type == "if":
                pins = {pin for pin, target in graph.get(name, []) if target}
                if pins != {"true", "false"}:
                    raise EngineError(
                        "If {name} needs outgoing connections on both IF (true) and ELSE (false).".replace(
                            "{name}", name
                        )
                    )
            if node_type in (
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
            ):
                nodes.append(node)
        for _pin, target in graph.get(name, []):
            if target == STOP:
                reached_stop = True
                continue
            if target in visited:
                continue
            if target in queue:
                continue
            queue.append(target)
    if not reached_stop:
        raise EngineError("The workflow does not reach stop.")
    return nodes


def reachable_order(workflow):
    if not workflow or not workflow.get("startPoint"):
        return []
    graph = outgoing_map(workflow)
    if START not in graph:
        return []
    agents = {}
    for node in workflow.get("agents") or []:
        if isinstance(node, dict) and isinstance(node.get("name"), str):
            agents[node["name"]] = node
    nodes = []
    visited = set()
    queue = [START]
    while queue:
        name = queue.pop(0)
        if name in visited:
            continue
        visited.add(name)
        if name not in (START, STOP):
            node = agents.get(name)
            if node:
                node_type = node.get("type") or "llm"
                if node_type in (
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
                ):
                    nodes.append(node)
        for _pin, target in graph.get(name, []):
            if not target or target in visited or target in queue:
                continue
            queue.append(target)
    return nodes


def can_reach(workflow, src, dst):
    if not src or not dst:
        return False
    if src == dst:
        return True
    graph = outgoing_map(workflow)
    seen = set()
    stack = [src]
    while stack:
        name = stack.pop()
        if name in seen:
            continue
        seen.add(name)
        for _pin, target in graph.get(name, []):
            if target == dst:
                return True
            if target and target not in seen:
                stack.append(target)
    return False
