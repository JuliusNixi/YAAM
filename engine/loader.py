import json
from pathlib import Path

from engine.errors import EngineError
from engine.project_layout import WORKFLOW_FILE_NAME, workflow_dir


def workflow_settings_path(project_dir):
    root = Path(project_dir).expanduser().resolve()
    return workflow_dir(root) / WORKFLOW_FILE_NAME


def load_workflow(project_dir):
    root = Path(project_dir).expanduser().resolve()
    settings = workflow_settings_path(root)
    if not settings.is_file():
        raise EngineError("Missing project settings file: {settings}".format(settings=settings))
    try:
        data = json.loads(settings.read_text(encoding="utf-8"))
    except json.JSONDecodeError as error:
        raise EngineError("Project settings JSON is invalid: {error}".format(error=error)) from error
    if not isinstance(data, dict) or "workflow" not in data:
        raise EngineError("Missing workflow section.")
    workflow = data["workflow"]
    if not isinstance(workflow, dict):
        raise EngineError("The workflow section is invalid.")
    if not isinstance(workflow.get("agents"), list):
        raise EngineError("workflow.agents must be an array.")
    return {"root": root, "workflow": workflow, "path": settings}


def find_node(workflow, name):
    agents = workflow.get("agents") or []
    exact = [node for node in agents if isinstance(node, dict) and node.get("name") == name]
    if len(exact) == 1:
        return exact[0]
    if len(exact) > 1:
        raise EngineError("Multiple nodes named '{name}'.".format(name=name))
    lowered = name.lower()
    matches = [
        node
        for node in agents
        if isinstance(node, dict) and str(node.get("name") or "").lower() == lowered
    ]
    if len(matches) == 1:
        return matches[0]
    if len(matches) > 1:
        raise EngineError("Multiple nodes named '{name}'.".format(name=name))
    raise EngineError("Node not found: {name}".format(name=name))
