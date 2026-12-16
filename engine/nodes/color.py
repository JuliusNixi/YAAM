import json
import re

from engine.errors import EngineError
from engine.nodes.base import NodeExecutor

_RGB = re.compile(r"rgb\(\s*([0-9]+)\s*,\s*([0-9]+)\s*,\s*([0-9]+)\s*\)", re.I)
_HEX = re.compile(r"#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})", re.I)


def parse_color(text):
    """Validate a CSS RGB/hex color while preserving the original string."""
    if isinstance(text, str):
        candidate = text.strip()
        match = _RGB.fullmatch(candidate)
        # Strip zero padding before conversion so even oversized untrusted
        # inputs cannot overflow Python's integer-string conversion limit.
        channels = [channel.lstrip("0") or "0" for channel in match.groups()] if match else []
        if _HEX.fullmatch(candidate) or (match and all(len(channel) <= 3 and int(channel) <= 255 for channel in channels)):
            return text
    shown = json.dumps(text, ensure_ascii=False) if isinstance(text, str) else repr(text)
    if len(shown) > 200:
        shown = shown[:200] + "…"
    raise EngineError("Could not parse {value} as a color.".replace("{value}", shown))


class ColorNodeExecutor(NodeExecutor):
    node_type = "color"

    def execute(self, node, project, on_context=None):
        output = parse_color(node.get("value"))
        return {"code": 0, "stdout": output, "stderr": "", "output": output}
