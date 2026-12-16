from engine.nodes.base import NodeExecutor


class TextNodeExecutor(NodeExecutor):
    node_type = "text"

    def execute(self, node, project, on_context=None):
        text = node.get("text") if isinstance(node.get("text"), str) else ""
        return {"code": 0, "stdout": text, "stderr": "", "output": text}
