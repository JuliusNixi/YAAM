import json

from engine.errors import EngineError
from engine.nodes.base import NodeExecutor

_TRUE_TOKENS = frozenset(("y", "Y", "yes", "YES", "Yes", "t", "T", "true", "TRUE", "True"))
_FALSE_TOKENS = frozenset(("n", "N", "no", "NO", "No", "f", "F", "false", "FALSE", "False"))


def parse_boolean(text):
    """Parse the exact supported tokens without trimming or case folding."""
    if isinstance(text, str):
        if text in _TRUE_TOKENS:
            return True
        if text in _FALSE_TOKENS:
            return False
    shown = json.dumps(text, ensure_ascii=False) if isinstance(text, str) else repr(text)
    if len(shown) > 200:
        shown = shown[:200] + "…"
    raise EngineError("Could not parse {value} as a boolean.".replace("{value}", shown))


class BooleanNodeExecutor(NodeExecutor):
    node_type = "boolean"

    def execute(self, node, project, on_context=None):
        # Outputs share the same text transport as other indexed producers.
        # JSON serialization preserves false and produces canonical lowercase.
        output = json.dumps(parse_boolean(node.get("value")))
        return {"code": 0, "stdout": output, "stderr": "", "output": output}
