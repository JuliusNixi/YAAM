import json
import math
import re

from engine.errors import EngineError
from engine.nodes.base import NodeExecutor
from engine.nodes.color import parse_color
from engine.refs import (
    EVALUATE_TYPE_LABELS,
    bind_evaluate_operator,
    evaluate_config,
    format_ref_error,
)

_RGB = re.compile(r"rgb\(\s*([0-9]+)\s*,\s*([0-9]+)\s*,\s*([0-9]+)\s*\)", re.I)
_HEX = re.compile(r"#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})", re.I)
_NUMERIC = re.compile(r"-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?", re.ASCII)
_OPS = {
    "==": lambda a, b: a == b,
    "<": lambda a, b: a < b,
    ">": lambda a, b: a > b,
    "<=": lambda a, b: a <= b,
    ">=": lambda a, b: a >= b,
}


def _number(value):
    if not isinstance(value, str) or not value.strip():
        raise EngineError("Evaluate operands must be finite numbers.")
    text = value.strip()
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        if not _NUMERIC.fullmatch(text):
            raise EngineError("Evaluate operands must be finite numbers.")
        parsed = float(text) if any(token in text for token in (".", "e", "E")) else int(text)
    if isinstance(parsed, bool) or not isinstance(parsed, (int, float)) or not math.isfinite(parsed):
        raise EngineError("Evaluate operands must be finite numbers.")
    return parsed


def _boolean(value):
    if value == "true":
        return True
    if value == "false":
        return False
    raise EngineError("Evaluate operands must be true or false.")


def _color_key(value):
    parse_color(value)
    candidate = value.strip()
    match = _RGB.fullmatch(candidate)
    if match:
        return tuple(int(channel.lstrip("0") or "0") for channel in match.groups())
    body = candidate[1:]
    if len(body) in (3, 4):
        return tuple(int(channel + channel, 16) for channel in body[:3])
    return tuple(int(body[index:index + 2], 16) for index in (0, 2, 4))


def evaluate_expression(left, operator, right, value_type="number"):
    op = operator.strip() if isinstance(operator, str) else ""
    label = EVALUATE_TYPE_LABELS.get(value_type, "Number")
    if op not in _OPS:
        raise EngineError(
            "Unknown operator {op}.".replace("{op}", str(operator or "").strip() or op)
        )
    if value_type in ("boolean", "color") and op != "==":
        raise EngineError(format_ref_error({
            "key": "The operator {op} cannot be used with {type}.",
            "vars": {"op": op, "type": label},
        }))
    if value_type == "number":
        left_value, right_value = _number(left), _number(right)
    elif value_type == "boolean":
        left_value, right_value = _boolean(left), _boolean(right)
    elif value_type == "color":
        left_value, right_value = _color_key(left), _color_key(right)
    else:
        left_value = left if isinstance(left, str) else ""
        right_value = right if isinstance(right, str) else ""
    try:
        result = _OPS[op](left_value, right_value)
    except TypeError as error:
        raise EngineError("Could not evaluate the expression.") from error
    return bool(result)


class EvaluateNodeExecutor(NodeExecutor):
    node_type = "evaluate"

    def bind_inputs(self, node, project, outputs):
        result = evaluate_config(project.get("workflow"), {
            "valueType": node.get("valueType") or "number",
            "left": node.get("left") or "",
            "operator": node.get("operator") or "",
            "right": node.get("right") or "",
        }, node.get("name"))
        if not result["ok"]:
            raise EngineError(format_ref_error(result["errors"][0]))
        config = result["config"]
        node["valueType"] = config["valueType"]
        mapping = {key.lower(): value for key, value in outputs.items() if isinstance(key, str)}
        for field in ("left", "right"):
            key = config[field][2:-2].lower()
            if key not in mapping:
                raise EngineError("No {type} output is available for this reference.".replace(
                    "{type}", EVALUATE_TYPE_LABELS[config["valueType"]]
                ))
            node[field] = mapping[key]
        node["operator"] = bind_evaluate_operator(config["operator"], outputs, config["valueType"])

    def execute(self, node, project, on_context=None):
        left = node.get("left") if isinstance(node.get("left"), str) else ""
        operator = node.get("operator") if isinstance(node.get("operator"), str) else ""
        right = node.get("right") if isinstance(node.get("right"), str) else ""
        value_type = node.get("valueType") if node.get("valueType") in EVALUATE_TYPE_LABELS else "number"
        result = evaluate_expression(left, operator, right, value_type)
        text = "true" if result else "false"
        return {"code": 0, "stdout": text, "stderr": "", "output": text}
