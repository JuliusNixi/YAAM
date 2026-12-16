from engine.errors import EngineError
from engine.media import resolve_open_path
from engine.nodes.base import NodeExecutor
from engine.refs import bind_file_path, file_path_config, format_ref_error


class OpenNodeExecutor(NodeExecutor):
    node_type = "open"

    def bind_inputs(self, node, project, outputs):
        result = file_path_config(
            project.get("workflow"),
            {"path": node.get("path") or ""},
            node.get("name"),
        )
        if not result["ok"]:
            raise EngineError(format_ref_error(result["errors"][0]))
        node["path"] = result["config"]["path"]
        node["_path"] = bind_file_path(node["path"], outputs)

    def execute(self, node, project, on_context=None):
        raw = node.get("_path") if isinstance(node.get("_path"), str) else ""
        path = resolve_open_path(raw, project["root"])
        try:
            data = path.read_bytes()
        except OSError as error:
            raise EngineError("Could not open the file.") from error
        text = str(path)
        return {
            "code": 0,
            "stdout": text + "\n",
            "stderr": "",
            "output": text,
            "path": text,
            "bytes": data,
        }
