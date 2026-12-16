"""Selection and paste operations on a workflow draft, independent of the canvas."""
import re

from engine.i18n import translate, ui_catalog
from engine.refs import _ALL_REF, _INDEXED_OUTPUTS
from engine.roles import AGENT_ROLES
from engine.schema import AGENT_NAME

START, STOP = "__start__", "__stop__"
TEMPLATE_REF = re.compile(r"\{\{(?:compute|boolean|color|evaluate|text)_[1-9]\d{0,8}_out\}\}", re.I)


def ends(edge):
    if "from" in edge:
        a, b = edge["from"], edge["to"]
        return (a["name"], a.get("pin") or "bottom"), (b["name"], b.get("pin") or "top")
    return (edge["fromName"], edge["fromPin"]), (edge["toName"], edge["toPin"])


def copy(workflow, names, selectedEdges=None):
    names = set(names)
    agents = [row for row in workflow.get("agents", []) if row["name"] in names]
    start = workflow.get("startPoint") if START in names else None
    stop = workflow.get("stopPoint") if STOP in names else None
    if agents or start or stop:
        edges = [e for e in workflow.get("edges", []) if all(n in names for n, p in ends(e))]
    else:
        selected = {ends(e) for e in selectedEdges or []}
        edges = [e for e in workflow.get("edges", []) if ends(e) in selected]
    return dict(agents=agents, start=start, stop=stop, edges=edges)


def unique_name(base, taken):
    base = (base or "Agent")[:50]
    for n in range(2, 10000):
        suffix = str(n)
        name = base[:50-len(suffix)] + suffix
        if AGENT_NAME.fullmatch(name) and name.lower() not in taken:
            taken.add(name.lower())
            return name
    raise ValueError("An agent with this name already exists.")


def preamble(node, original, labels):
    def enabled(key):
        return node.get(key) in ("true", True)
    if node.get("role") in ("Dynamic", "Custom") or not (enabled("includeName") or enabled("includeRole")):
        return
    def t(key, **variables):
        return translate(key, variables, labels)
    old = node.get("preamble") or ""
    role = node.get("role") or "Unassigned"
    localized = t(role) if role in AGENT_ROLES else role
    name_key, role_key = "Your name is {name}.", "You are an agent of type {role}."
    first, _, rest = old.partition("\n")
    if first.strip() == t(name_key, name=original).strip() or re.fullmatch(r"(Your name is |Il tuo nome è ).+\.", first.strip()):
        old = rest
    first, _, rest = old.partition("\n")
    match = re.fullmatch(r"(?:You are an agent of type |Sei un agente di tipo |You are |Sei )(.+)\.", first.strip())
    if first.strip() == t(role_key, role=localized).strip() or match and match[1] in {*AGENT_ROLES, *(t(r) for r in AGENT_ROLES)}:
        old = rest
    prefix = []
    if enabled("includeName"):
        prefix.append(t(name_key, name=node["name"]))
    if enabled("includeRole"):
        prefix.append(t(role_key, role=localized))
    node["preamble"] = "\n".join(prefix) + ("\n" if old and not old.startswith((" ", "\n")) else "") + old


def paste(workflow, clipboard, x=0, y=0, labels=None):
    current = workflow.get("agents") or []
    source = clipboard.get("agents") or []
    original_start, original_stop = clipboard.get("start"), clipboard.get("stop")
    points = [*source, *(p for p in (original_start, original_stop) if p)]
    dx = x - min((p.get("x", 0) for p in points), default=0)
    dy = y - min((p.get("y", 0) for p in points), default=0)
    taken = {row["name"].lower() for row in current}
    rename = {row["name"]: unique_name(row["name"], taken) for row in source}
    copied, output, errors = [], {}, []
    used = {kind: {n.get(key) for n in current if n.get("type") == kind} for kind, (key, _, _) in _INDEXED_OUTPUTS.items()}
    catalog = {"translations": labels} if labels is not None else None
    def remap(value):
        return output.get(str(value or "").strip().lower(), value)
    def add(row):
        nonlocal catalog
        name, kind = row["name"], row.get("type", "llm")
        node = dict(row, name=rename[name], x=row.get("x", 0)+dx, y=row.get("y", 0)+dy)
        if kind == "llm":
            output["{{"+name.lower()+"_out}}"] = "{{"+node["name"]+"_out}}"
            if node.get("includeName") in ("true", True) or node.get("includeRole") in ("true", True):
                catalog = catalog or ui_catalog()
                preamble(node, name, catalog)
        elif kind in _INDEXED_OUTPUTS:
            field, prefix, suffixes = _INDEXED_OUTPUTS[kind]
            # An Open node may keep its preferred index when pasted into another graph.
            number = row.get(field) if kind == "open" else None
            if type(number) is not int or number < 1 or number in used[kind]:
                number = 1
                while number in used[kind]:
                    number += 1
            used[kind].add(number)
            node[field] = number
            for suffix in suffixes:
                output["{{%s_%s_%s}}" % (prefix, row.get(field, 0), suffix)] = "{{%s_%s_%s}}" % (prefix, number, suffix)
        copied.append(node)
        return node
    for row in source:
        if row.get("type") not in ("print", "compute"):
            add(row)
    pending = [row for row in source if row.get("type") == "compute"]
    dependencies = {"{{compute_%s_out}}" % row.get("computeIndex", 0) for row in pending}
    while pending:
        for i, row in enumerate(pending):
            refs = {str(row.get(f) or "").strip().lower() for f in ("left", "right")}
            if not ((refs & dependencies) - output.keys()):
                break
        else:
            errors.append(["Compute expression", "Could not configure Compute expression."])
            for row in pending:
                rename.pop(row["name"], None)
            break
        pending.pop(i)
        node = add(row)
        for key in ("left", "right", "operator"):
            node[key] = remap(row.get(key)) or ""
    for row in source:
        if row.get("type") == "print":
            ref = (row.get("source") or "").strip().lower()
            if ref in dependencies and ref not in output:
                errors.append(["Print", "Select a valid output reference for Print."])
                rename.pop(row["name"], None)
                continue
            node = add(row)
            node.update(source=remap(row.get("source")) or "", asyncPrint=remap(row.get("asyncPrint", "false")))
    for node in copied:
        kind = node.get("type", "llm")
        if kind in ("print", "compute"):
            continue
        pattern = _ALL_REF if kind in ("boolean", "color") else TEMPLATE_REF
        for field in ("text", "command", "preamble", "path", "source", "left", "right", "value"):
            if isinstance(node.get(field), str):
                node[field] = pattern.sub(lambda m: remap(m[0]), node[field])
        exact = ["roleValue", "roleColor"] if node.get("role") == "Dynamic" else []
        if kind in ("llm", "shell"):
            exact.extend(["includeName", "includeRole", "timeout"] if kind == "llm" else ["timeout"])
            if node.get("provider") == "Dynamic":
                exact.extend(["providerValue", "model", "effort"])
        for key in exact:
            if key in node:
                node[key] = remap(node[key])
    result = dict(agents=copied, startPoint=None, stopPoint=None, edges=[], errors=errors)
    for key, name, point, title in (("startPoint", START, original_start, "Start"), ("stopPoint", STOP, original_stop, "Stop")):
        if point:
            if workflow.get(key):
                message = ("A workflow can have only one start point." if key == "startPoint"
                           else "A workflow can have only one stop point.")
                errors.append([title, message])
            else:
                rename[name] = name
                result[key] = dict(x=point["x"]+dx, y=point["y"]+dy)
    if not points:
        rename = {row["name"]: row["name"] for row in current}
        for key, name in (("startPoint", START), ("stopPoint", STOP)):
            if workflow.get(key):
                rename[name] = name
    old = [ends(e) for e in workflow.get("edges") or []]
    from_used, to_used = {a for a,b in old}, {b for a,b in old}
    pairs = {frozenset((a,b)) for a,b in old}
    for edge in clipboard.get("edges") or []:
        (from_name, from_pin), (to_name, to_pin) = ends(edge)
        if from_name not in rename or to_name not in rename:
            continue
        a, b = (rename[from_name], from_pin), (rename[to_name], to_pin)
        pair = frozenset((a,b))
        if pair in pairs or a in from_used or b[0] != STOP and b in to_used:
            continue
        from_used.add(a)
        to_used.add(b)
        pairs.add(pair)
        result["edges"].append({"from": dict(name=a[0], pin=a[1]), "to": dict(name=b[0], pin=b[1])})
    return result
