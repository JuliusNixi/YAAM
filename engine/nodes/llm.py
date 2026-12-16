from engine.errors import EngineError
from engine.nodes.base import NodeExecutor
from engine.providers import run_llm_cli
from engine.outputs import apply_output_refs, copy_outputs
from engine.refs import bind_boolean_flag, bind_timeout_flag, format_ref_error
from engine.roles import bind_dynamic_provider, bind_role, role_config


class LlmNodeExecutor(NodeExecutor):
    node_type = "llm"

    def bind_inputs(self, node, project, outputs):
        node.pop("_role_appearance", None)
        configured = role_config(project.get("workflow"), node, node.get("name"))
        if not configured["ok"]:
            raise EngineError(format_ref_error(configured["errors"][0]))
        node.update(configured["config"])
        snapshot = copy_outputs(outputs)
        appearance = bind_role(node, snapshot)
        bind_dynamic_provider(node, snapshot)
        apply_output_refs(node, snapshot)
        node["timeout"] = bind_timeout_flag(
            node.get("timeout", 0),
            snapshot,
            empty_key="Choose a valid Timeout value.",
            invalid_key="Select 0 or a Number output reference for Timeout.",
            output_key="The Timeout output must be a non-negative number.",
        )
        stored_name = node.get("includeName", False)
        stored_role = node.get("includeRole", False)
        include_name = bind_boolean_flag(
            stored_name,
            snapshot,
            empty_key="Choose a valid Include name value.",
            invalid_key="Select true, false, or a Boolean output reference for Include name.",
            output_key="The Include name output must be true or false.",
        )
        include_role = bind_boolean_flag(
            stored_role,
            snapshot,
            empty_key="Choose a valid Include role value.",
            invalid_key="Select true, false, or a Boolean output reference for Include role.",
            output_key="The Include role output must be true or false.",
        )
        if appearance is not None:
            node["_role_appearance"] = appearance
            # These modes save only the editable body. Compose managed prefixes
            # after substitution, so a role never gets interpolated a second time.
            parts = []
            if include_name:
                parts.append(f"Your name is {node.get('name', '')}.")
            if include_role:
                parts.append(f"You are an agent of type {appearance['roleValue']}.")
            body = node.get("preamble") if isinstance(node.get("preamble"), str) else ""
            if body:
                parts.append(body)
            node["preamble"] = "\n".join(parts)
            return
        # Preset roles store static prefixes in the preamble. Runtime Boolean
        # flags still prepend here because the editor cannot know their value.
        name_is_ref = isinstance(stored_name, str) and stored_name.strip().startswith("{{")
        role_is_ref = isinstance(stored_role, str) and stored_role.strip().startswith("{{")
        if not name_is_ref and not role_is_ref:
            return
        parts = []
        if name_is_ref and include_name:
            parts.append(f"Your name is {node.get('name', '')}.")
        if role_is_ref and include_role:
            parts.append(f"You are an agent of type {node.get('role') or 'Unassigned'}.")
        body = node.get("preamble") if isinstance(node.get("preamble"), str) else ""
        if body:
            parts.append(body)
        if parts:
            node["preamble"] = "\n".join(parts)

    def execute(self, node, project, on_context=None):
        provider = (node.get("provider") or "").strip()
        if not provider:
            name = node.get("name") if isinstance(node.get("name"), str) else ""
            raise EngineError(
                "Agent {name} has no provider assigned.".replace("{name}", name)
            )
        model = (node.get("model") or "").strip()
        effort = (node.get("effort") or "").strip()
        message = node.get("preamble") if isinstance(node.get("preamble"), str) else ""
        timeout_ms = node.get("timeout")
        if not isinstance(timeout_ms, (int, float)) or timeout_ms < 0:
            timeout_ms = 0
        override = project.get("timeout_override_ms")
        if isinstance(override, (int, float)) and override >= 0:
            timeout_ms = override
        from engine.kb import mcps_from_kb_refs

        kb = node.get("kb") if isinstance(node.get("kb"), list) else None
        legacy = node.get("mcps") if isinstance(node.get("mcps"), list) else []
        mcps = mcps_from_kb_refs(kb if kb is not None else legacy)
        return run_llm_cli(
            provider,
            model,
            effort,
            message,
            project["root"],
            int(timeout_ms),
            on_context=on_context,
            mcps=mcps,
        )
