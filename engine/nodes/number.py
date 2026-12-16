import json
import math
import re

from engine.errors import EngineError
from engine.nodes.base import NodeExecutor

_INT = re.compile(r"^[+-]?\d+$")
_FLOAT = re.compile(r"^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$")


def parse_number(text):
    raw = text if isinstance(text, str) else ""
    stripped = raw.strip()
    shown = stripped if stripped else '""'
    if len(shown) > 200:
        shown = shown[:200] + "…"
    if _INT.fullmatch(stripped):
        return str(int(stripped))
    # Accept either decimal separator; output stays a JSON number so downstream
    # references are locale-independent. Mixed/repeated separators still fail.
    normalized = stripped.replace(",", ".")
    if _FLOAT.fullmatch(normalized):
        value = float(normalized)
        if not math.isfinite(value):
            raise EngineError(
                "Could not parse {value} as a number.".replace("{value}", shown)
            )
        return json.dumps(value)
    raise EngineError("Could not parse {value} as a number.".replace("{value}", shown))


class NumberNodeExecutor(NodeExecutor):
    node_type = "number"

    def execute(self, node, project, on_context=None):
        text = node.get("value") if isinstance(node.get("value"), str) else ""
        parsed = parse_number(text)
        return {"code": 0, "stdout": parsed, "stderr": "", "output": parsed}
