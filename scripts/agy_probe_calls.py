"""Loopback-model calls selected from the real CLI function declarations."""
from tests.fake_model_server import _tool_schema


def long_text(kib):
    """Deterministic, individually identifiable bytes for end-to-end comparisons."""
    import hashlib
    return ("YAAM_LONG_INPUT_BEGIN\n" + hashlib.shake_256(b"AGY native checkpoint probe").hexdigest(kib * 512)
            + "\nYAAM_LONG_INPUT_END_71ad39")


def tool(body, name, arguments):
    properties = _tool_schema(body, name)["properties"]
    labels = {key: "Native fixture" for key in ("toolSummary", "toolAction") if key in properties}
    return {"tool": [name, {**arguments, **labels}]}


def define(body):
    args = {"Name": "engine-probe", "Description": "Engine integration fixture",
            "SystemPrompt": "Execute only the assigned isolated fixture task.",
            "EnableMCPTools": True, "EnableSubagentTools": False, "EnableWriteTools": False}
    if "Name" not in _tool_schema(body, "define_subagent")["properties"]:
        args = dict(zip(("name", "description", "system_prompt", "enable_mcp_tools",
                         "enable_subagent_tools", "enable_write_tools"), args.values()))
    return tool(body, "define_subagent", args)


def invoke(body, index, model=None, extra_prompt=""):
    spec = {"TypeName": "engine-probe", "Role": f"Engine fixture {index}", "Prompt": f"ENGINE_AGY_CHILD_{index}"}
    if extra_prompt:
        spec["Prompt"] += "\n" + extra_prompt
    if model is not None:
        spec["Model"] = model
    if "Subagents" in _tool_schema(body, "invoke_subagent")["properties"]:
        spec = {"Subagents": [spec]}
    return tool(body, "invoke_subagent", spec)
