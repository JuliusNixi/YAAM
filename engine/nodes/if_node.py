from engine.errors import EngineError
from engine.nodes.base import NodeExecutor
from engine.refs import bind_if_condition, format_ref_error, if_config


class IfNodeExecutor(NodeExecutor):
    node_type = "if"

    def bind_inputs(self, node, project, outputs):
        result = if_config(
            project.get("workflow"),
            {"source": node.get("source") or ""},
            node.get("name"),
        )
        if not result["ok"]:
            raise EngineError(format_ref_error(result["errors"][0]))
        node["source"] = result["config"]["source"]
        node["_condition"] = bind_if_condition(node["source"], outputs)

    def execute(self, node, project, on_context=None):
        chosen = "true" if node.get("_condition") == "true" else "false"
        return {"code": 0, "stdout": chosen, "stderr": "", "output": chosen}
