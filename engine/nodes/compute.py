import json
import math
import re

from engine.errors import EngineError
from engine.nodes.base import NodeExecutor
from engine.refs import COMPUTE_OPERATORS, bind_compute_operator, compute_config, format_ref_error

# Number and Compute publish JSON numeric text. Parse bounded floats directly:
# even exponentiation cannot allocate an unbounded Python integer.
_NUMERIC = re.compile(r"-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?", re.ASCII)
MAX_OPERAND_CHARS = 1024


def _number(value):
    if not isinstance(value, str) or len(value) > MAX_OPERAND_CHARS:
        raise EngineError("Compute operands must be finite numbers.")
    value = value.strip()
    if not _NUMERIC.fullmatch(value):
        raise EngineError("Compute operands must be finite numbers.")
    number = float(value)
    if not math.isfinite(number):
        raise EngineError("Compute operands must be finite numbers.")
    return number


def compute_expression(left, operator, right):
    if not isinstance(operator, str) or operator not in COMPUTE_OPERATORS:
        raise EngineError("Choose a valid Compute operator.")
    a, b = _number(left), _number(right)
    if (operator in ("/", "%") and b == 0) or (operator == "^" and a == 0 and b < 0):
        raise EngineError("Cannot divide by zero.")
    if operator == "^" and a < 0 and not b.is_integer():
        raise EngineError("Compute cannot produce a complex number.")
    try:
        if operator == "+":
            result = a + b
        elif operator == "-":
            result = a - b
        elif operator == "*":
            result = a * b
        elif operator == "/":
            result = a / b
        elif operator == "%":
            result = a % b
        else:
            result = math.pow(a, b)
    except (OverflowError, ValueError) as error:
        raise EngineError("Compute result is outside the supported numeric range.") from error
    if not math.isfinite(result):
        raise EngineError("Compute result is outside the supported numeric range.")
    if result.is_integer() and abs(result) <= 2 ** 53:
        return str(int(result))
    return json.dumps(result, allow_nan=False)


class ComputeNodeExecutor(NodeExecutor):
    node_type = "compute"

    def bind_inputs(self, node, project, outputs):
        # Validate before substitution so a literal number, injected output or
        # a missing/deleted producer can never masquerade as a numeric selector.
        result = compute_config(project.get("workflow"), node, node.get("name"))
        if not result["ok"]:
            raise EngineError(format_ref_error(result["errors"][0]))
        mapping = {key.lower(): value for key, value in outputs.items() if isinstance(key, str)}
        node.update(result["config"])
        for field in ("left", "right"):
            key = node[field][2:-2].lower()
            if key not in mapping:
                raise EngineError("No numeric output is available for this reference.")
            node[field] = mapping[key]
        node["operator"] = bind_compute_operator(node.get("operator"), outputs)

    def execute(self, node, project, on_context=None):
        output = compute_expression(node.get("left"), node.get("operator"), node.get("right"))
        return {"code": 0, "stdout": output, "stderr": "", "output": output}
