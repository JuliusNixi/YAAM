from engine.errors import EngineError
from engine.nodes.base import NodeExecutor
from engine.providers import run_shell_command
from engine.refs import bind_shell_kind, bind_text_command, bind_timeout_flag, format_ref_error, shell_config


class ShellNodeExecutor(NodeExecutor):
    node_type = "shell"

    def bind_inputs(self, node, project, outputs):
        result = shell_config(project.get("workflow"), {
            "shell": node.get("shell") or "",
            "command": node.get("command") or "",
            "timeout": node.get("timeout", 0),
        }, node.get("name"))
        if not result["ok"]:
            raise EngineError(format_ref_error(result["errors"][0]))
        node["shell"] = bind_shell_kind(result["config"].get("shell") or "", outputs)
        node["command"] = bind_text_command(result["config"]["command"], outputs)
        node["timeout"] = bind_timeout_flag(
            result["config"].get("timeout", 0),
            outputs,
            empty_key="Choose a valid Timeout value.",
            invalid_key="Select 0 or a Number output reference for Timeout.",
            output_key="The Timeout output must be a non-negative number.",
        )

    def execute(self, node, project, on_context=None):
        command = node.get("command") if isinstance(node.get("command"), str) else ""
        timeout_ms = node.get("timeout")
        if not isinstance(timeout_ms, (int, float)) or timeout_ms < 0:
            timeout_ms = 0
        override = project.get("timeout_override_ms")
        if isinstance(override, (int, float)) and override >= 0:
            timeout_ms = override
        shell = node.get("shell") if isinstance(node.get("shell"), str) else ""
        return run_shell_command(command, project["root"], int(timeout_ms), shell)
