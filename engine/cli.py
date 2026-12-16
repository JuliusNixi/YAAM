import argparse
import json
from pathlib import Path
import sys

from engine.errors import EngineError
from engine.interpreter import execute_node, execute_workflow
from engine.loader import find_node, load_workflow
from engine.runs import list_states, reconcile


def _open_workflow(root):
    from engine.project_service import open_project
    result = open_project(root)
    if not result["ok"]:
        from engine.i18n import translate, ui_catalog
        catalog = ui_catalog()
        reasons = [translate(error["key"], error.get("vars"), catalog) for error in result["errors"]]
        raise EngineError("\n".join([str(root), *reasons]))
    return load_workflow(root)


def _transcribe_result(payload):
    from engine.audio_to_text import audio_to_text

    payload = payload if isinstance(payload, dict) else {}
    language = payload.get("language")
    language = language.strip() if isinstance(language, str) and language.strip() else None
    try:
        if "streamId" in payload:
            from engine.audio_stream import transcribe_stream
            transcribed = transcribe_stream(payload)
        else:
            transcribed = audio_to_text(payload.get("source"), language=language)
        text = transcribed.get("text") if isinstance(transcribed, dict) else ""
        return {
            **(transcribed if isinstance(transcribed, dict) else {}),
            "ok": True,
            "text": text if isinstance(text, str) else "",
            "errors": [],
        }
    except Exception as error:
        return {
            "ok": False,
            "text": "",
            "errors": [{"key": "Could not transcribe the audio.", "vars": {}}],
            "detail": str(error),
        }


JSON_COMMANDS = frozenset({
    "provider-catalog", "provider-status", "provider-usage", "template-refs-config",
    "output-options", "insertion-options", "agent-config", "role-config",
    "shell-config", "file-path-config", "evaluate-config", "if-config",
    "compute-config", "parse-transcript", "chat-access", "slash-commands",
    "transcribe", "print-config",
})


def json_command(command, read_payload):
    """Dispatch a structured request from the CLI or an engine client."""
    if command in ("provider-catalog", "provider-status", "provider-usage"):
        try:
            payload = read_payload()
            provider = payload.get("provider") if isinstance(payload, dict) else None
            if command == "provider-catalog":
                from engine.model_catalog import list_provider_models
                result = list_provider_models(provider)
            elif command == "provider-status":
                from engine.provider_registry import connection_status
                result = connection_status(provider)
            else:
                from engine.provider_registry import usage
                result = usage(provider)
        except (EngineError, OSError, ValueError, TypeError) as error:
            failure = {"provider-catalog": "Could not load models.",
                       "provider-status": "Could not determine whether {name} is logged in.",
                       "provider-usage": "Could not load usage."}[command]
            result = {"ok": False, "errorKey": failure, "detail": str(error)}
        return result

    if command == "template-refs-config":
        from engine.refs import template_refs_config

        try:
            payload = read_payload()
        except json.JSONDecodeError:
            payload = None
        payload = payload if isinstance(payload, dict) else {}
        result = template_refs_config(payload.get("workflow"), payload.get("nodeName"), payload.get("fields"))
        return result

    if command in ("output-options", "insertion-options"):
        from engine.refs import output_options
        from engine.reference_context import insertion_options
        try:
            payload = read_payload()
        except json.JSONDecodeError:
            payload = None
        payload = payload if isinstance(payload, dict) else {}
        result = (output_options(payload.get("workflow"), payload.get("nodeName"))
                  if command == "output-options" else
                  insertion_options(payload.get("workflow"), payload.get("kind"), payload.get("name")))
        return result

    if command == "agent-config":
        from engine.agent_config import agent_config

        try:
            payload = read_payload()
        except json.JSONDecodeError:
            payload = None
        fields = payload if isinstance(payload, dict) else {}
        result = agent_config(fields.get("workflow"), fields.get("config"),
                              fields.get("catalog"), fields.get("providers"))
        return result

    if command == "role-config":
        from engine.roles import role_config

        try:
            payload = read_payload()
        except json.JSONDecodeError:
            payload = None
        workflow = payload.get("workflow") if isinstance(payload, dict) else None
        node_name = payload.get("nodeName") if isinstance(payload, dict) else None
        result = (role_config(workflow, payload["config"], node_name)
                  if isinstance(payload, dict) and "config" in payload
                  else role_config(workflow, node_name=node_name))
        return result

    if command == "shell-config":
        from engine.refs import shell_config

        try:
            payload = read_payload()
        except json.JSONDecodeError:
            payload = None
        workflow = payload.get("workflow") if isinstance(payload, dict) else None
        node_name = payload.get("nodeName") if isinstance(payload, dict) else None
        selected = None
        if isinstance(payload, dict) and ("shell" in payload or "command" in payload or "timeout" in payload):
            selected = {key: payload[key] for key in ("shell", "command", "timeout") if key in payload}
            if list(selected) == ["shell"]:
                selected = payload["shell"]
        result = (
            shell_config(workflow, selected, node_name)
            if selected is not None
            else shell_config(workflow, node_name=node_name)
        )
        return result

    if command == "file-path-config":
        from engine.refs import file_path_config

        try:
            payload = read_payload()
        except json.JSONDecodeError:
            payload = None
        workflow = payload.get("workflow") if isinstance(payload, dict) else None
        node_name = payload.get("nodeName") if isinstance(payload, dict) else None
        result = (
            file_path_config(workflow, payload["config"], node_name)
            if isinstance(payload, dict) and "config" in payload
            else file_path_config(workflow, node_name=node_name)
        )
        return result

    if command == "evaluate-config":
        from engine.refs import evaluate_config

        try:
            payload = read_payload()
        except json.JSONDecodeError:
            payload = None
        workflow = payload.get("workflow") if isinstance(payload, dict) else None
        node_name = payload.get("nodeName") if isinstance(payload, dict) else None
        result = (
            evaluate_config(workflow, payload["config"], node_name)
            if isinstance(payload, dict) and "config" in payload
            else evaluate_config(workflow, node_name=node_name)
        )
        return result

    if command == "if-config":
        from engine.refs import if_config

        try:
            payload = read_payload()
        except json.JSONDecodeError:
            payload = None
        workflow = payload.get("workflow") if isinstance(payload, dict) else None
        node_name = payload.get("nodeName") if isinstance(payload, dict) else None
        result = (
            if_config(workflow, payload["config"], node_name)
            if isinstance(payload, dict) and "config" in payload
            else if_config(workflow, node_name=node_name)
        )
        return result

    if command == "compute-config":
        from engine.refs import compute_config

        try:
            payload = read_payload()
        except json.JSONDecodeError:
            payload = None
        workflow = payload.get("workflow") if isinstance(payload, dict) else None
        node_name = payload.get("nodeName") if isinstance(payload, dict) else None
        context = payload.get("context") if isinstance(payload, dict) else None
        result = (compute_config(workflow, payload["config"], node_name, context=context)
                  if isinstance(payload, dict) and "config" in payload
                  else compute_config(workflow, node_name=node_name, context=context))
        return result

    if command == "parse-transcript":
        from engine.transcript import parse_payload

        try:
            payload = read_payload()
        except json.JSONDecodeError:
            payload = {}
        text = payload.get("text") if isinstance(payload, dict) else None
        if isinstance(text, str) and text.startswith("\x1eYAAM_RENDER:"):
            # Compatibility transport for an already-running Electron main
            # process. New instances use the persistent Python render service.
            from engine.rendering import render_content
            try:
                result = {**render_content(json.loads(text[13:])), "chunks": [], "answer": ""}
            except Exception:
                result = {"ok": False, "chunks": [], "answer": ""}
        else:
            result = parse_payload(payload if isinstance(payload, dict) else {"text": ""})
        return result

    if command == "chat-access":
        from engine.chat_access import list_grants, revoke
        from engine.chat_scope import _chat_id
        try:
            payload = read_payload()
            if not isinstance(payload, dict) or not isinstance(payload.get("root"), str) or not _chat_id(payload.get("chatId")):
                raise ValueError("Invalid chat access request.")
            root = Path(payload["root"]).resolve()
            if payload.get("action") == "revoke":
                revoke(root, payload["chatId"], path=payload.get("path"), chat=payload.get("chat"),
                       grant_id=payload.get("grant"))
            elif payload.get("action") != "list":
                raise ValueError("Invalid chat access request.")
            result = {"ok": True, "entries": list_grants(root, payload["chatId"])}
        except (EngineError, OSError, ValueError, TypeError) as error:
            result = {"ok": False, "entries": [], "errorKey": "Could not update the chat's access.", "detail": str(error)}
        return result

    if command == "slash-commands":
        from engine.slash import filter_commands, list_commands

        try:
            payload = read_payload()
        except json.JSONDecodeError:
            payload = {}
        payload = payload if isinstance(payload, dict) else {}
        try:
            result = list_commands(
                payload.get("provider"),
                payload.get("cwd"),
                probe=payload.get("probe"),
            )
            query = payload.get("query")
            if isinstance(query, str) and query.strip():
                result = {**result, "commands": filter_commands(result["commands"], query)}
        except EngineError as error:
            result = {"ok": False, "commands": [], "errors": [{"key": str(error), "vars": {}}]}
        return result

    if command == "transcribe":
        try:
            payload = read_payload()
        except json.JSONDecodeError:
            payload = {}
        result = _transcribe_result(payload)
        return result

    if command == "print-config":
        from engine.refs import print_config

        try:
            payload = read_payload()
        except json.JSONDecodeError:
            payload = None
        workflow = payload.get("workflow") if isinstance(payload, dict) else None
        selectors = {}
        if isinstance(payload, dict):
            if "source" in payload:
                selectors["source"] = payload["source"]
            if "asyncPrint" in payload:
                selectors["async_print"] = payload["asyncPrint"]
            if "nodeName" in payload:
                selectors["node_name"] = payload["nodeName"]
            if "context" in payload:
                selectors["context"] = payload["context"]
        result = print_config(workflow, **selectors)
        return result

    raise ValueError("Unknown engine method.")


def main(argv=None):
    arguments = list(sys.argv[1:] if argv is None else argv)
    # Workflow IPC starts this CLI frequently. Only help displays these labels.
    translations = {}
    if any(arg in ("-h", "--help") for arg in arguments):
        from engine.i18n import ui_catalog
        translations = ui_catalog()["translations"]

    def t(key):
        return translations.get(key, key)

    parser = argparse.ArgumentParser(
        prog="YAAM-engine",
        description=t("Execute YAAM workflow JSON independently of the designer."),
    )
    subparsers = parser.add_subparsers(dest="command", required=True)
    run = subparsers.add_parser("run", help=t("Run a workflow or a single node"))
    run.add_argument("--project", required=True, help=t("Path to the YAAM project folder"))
    run.add_argument("--node", help=t("Name of a single node to execute"))
    run.add_argument("--run-id", help=t("Execution ID for a full workflow run"))
    run.add_argument("--color", help=t("Label color for this run"))
    run.add_argument(
        "--start-at",
        help=t("ISO 8601 date and time (e.g. 2026-09-22T15:00:00Z) at which a full workflow run starts; default: now"),
    )
    run.add_argument(
        "--timeout-ms",
        type=int,
        default=None,
        help=t("Override node timeout in milliseconds (0 disables)"),
    )
    status = subparsers.add_parser("status", help=t("Read the status of a workflow run"))
    status.add_argument("--project", required=True, help=t("Path to the YAAM project folder"))
    status.add_argument("--run-id", help=t("Execution ID"))
    validate = subparsers.add_parser(
        "validate",
        help=t("Validate workflow JSON from stdin (schema, pins, occupancy, output refs)"),
    )
    validate.add_argument("--draft", action="store_true", help=t("Validate saved structure without requiring execution order"))
    subparsers.add_parser("output-options", help=t("List completed upstream outputs for a consumer"))
    subparsers.add_parser(
        "template-refs-config",
        help=t("Validate interpolated output references in a template node from workflow JSON on stdin"),
    )
    subparsers.add_parser("insertion-options", help=t("List safe workflow connections for a new Print or Compute"))
    subparsers.add_parser(
        "print-config", help=t("List or validate Print output selectors from workflow JSON on stdin")
    )
    subparsers.add_parser(
        "parse-transcript", help=t("Split an LLM transcript into answer, thinking and tool chunks")
    )
    subparsers.add_parser(
        "slash-commands", help=t("List provider CLI slash commands parsed from live --help output")
    )
    subparsers.add_parser("provider-catalog", help=t("Read models and effort from an installed provider CLI"))
    subparsers.add_parser("chat-access", help=t("List or revoke a chat's file-access grants (JSON on stdin)"))
    subparsers.add_parser("provider-status", help=t("Check an installed provider's authentication"))
    subparsers.add_parser("provider-usage", help=t("Read account usage exposed by the provider CLI"))
    subparsers.add_parser(
        "transcribe", help=t("Transcribe an audio file to text with the shared Whisper engine")
    )
    subparsers.add_parser(
        "transcribe-loop",
        help=t("Keep the Whisper model loaded and transcribe JSON lines from stdin"),
    )
    subparsers.add_parser(
        "compute-config", help=t("List or validate Compute operands from workflow JSON on stdin")
    )
    subparsers.add_parser(
        "evaluate-config", help=t("List or validate Evaluate expression selectors from workflow JSON on stdin")
    )
    subparsers.add_parser(
        "if-config", help=t("List or validate If condition selectors from workflow JSON on stdin")
    )
    subparsers.add_parser(
        "shell-config", help=t("List or validate Shell type selectors from workflow JSON on stdin")
    )
    subparsers.add_parser(
        "file-path-config", help=t("List or validate Open/Write path selectors from workflow JSON on stdin")
    )
    subparsers.add_parser(
        "role-config", help=t("List or validate agent roles from workflow JSON on stdin")
    )
    subparsers.add_parser(
        "agent-config", help=t("Validate agent creation against a trusted CLI catalog on stdin")
    )
    project = subparsers.add_parser(
        "validate-project",
        help=t("Validate a YAAM project folder (settings, workflow, runs)"),
    )
    project.add_argument("--project", required=True, help=t("Path to the YAAM project folder"))
    if translations:
        # argparse creates its own help action and headings for each subcommand.
        class HelpFormatter(argparse.HelpFormatter):
            def add_usage(self, usage, actions, groups, prefix=None):
                super().add_usage(usage, actions, groups, prefix or t("usage:") + " ")

        for command in (parser, *subparsers.choices.values()):
            command.formatter_class = HelpFormatter
            command._positionals.title = t("positional arguments")
            command._optionals.title = t("options")
            for action in command._actions:
                if isinstance(action, argparse._HelpAction):
                    action.help = t("show this help message and exit")
    args = parser.parse_args(arguments)

    if args.command in JSON_COMMANDS:
        result = json_command(args.command, lambda: json.load(sys.stdin))
        json.dump(result, sys.stdout, ensure_ascii=False)
        sys.stdout.write("\n")
        return 0 if args.command == "parse-transcript" or result.get("ok") else 1

    if args.command == "transcribe-loop":
        import asyncio
        from engine.dictation_mcp import transcribe_loop
        asyncio.run(transcribe_loop())
        return 0

    if args.command == "validate":
        from engine.refs import format_ref_error
        from engine.schema import validate_workflow

        try:
            payload = json.load(sys.stdin)
        except json.JSONDecodeError:
            json.dump({"ok": False, "errors": [{"key": "Could not save the project.", "vars": {}}]}, sys.stdout)
            sys.stdout.write("\n")
            return 1
        if isinstance(payload, dict) and "workflow" in payload:
            workflow = payload.get("workflow")
        else:
            workflow = payload
        errors = validate_workflow(workflow if isinstance(workflow, dict) else {}, refs=not args.draft)
        json.dump(
            {
                "ok": not errors,
                "errors": errors,
                "messages": [format_ref_error(item) for item in errors],
            },
            sys.stdout,
        )
        sys.stdout.write("\n")
        return 0 if not errors else 1

    if args.command == "validate-project":
        from engine.project_service import validate_directory
        from engine.refs import format_ref_error

        errors = validate_directory(args.project)["errors"]
        json.dump(
            {
                "ok": not errors,
                "errors": errors,
                "messages": [format_ref_error(item) for item in errors],
            },
            sys.stdout,
        )
        sys.stdout.write("\n")
        return 0 if not errors else 1

    if args.command == "status":
        try:
            project = _open_workflow(args.project)
            if args.run_id:
                payload = reconcile(project["root"], args.run_id)
            else:
                payload = {"ok": True, "runs": list_states(project["root"])}
        except (EngineError, ValueError) as error:
            json.dump({"ok": False, "status": "unknown", "error": str(error)}, sys.stdout)
            sys.stdout.write("\n")
            return 2
        json.dump(payload, sys.stdout)
        sys.stdout.write("\n")
        return 0 if payload.get("ok") else 1

    if args.command != "run":
        from engine.i18n import translate
        parser.error(translate("Unknown command."))

    try:
        project = _open_workflow(args.project)
        if args.timeout_ms is not None:
            project["timeout_override_ms"] = args.timeout_ms
        if args.node:
            if args.start_at:
                raise EngineError("A start time can only be used with --run-id.")
            node_type = find_node(project["workflow"], args.node).get("type")
            if node_type == "print":
                raise EngineError("Print can only run as part of a workflow.")
            if node_type == "number":
                raise EngineError("Number can only run as part of a workflow.")
            if node_type == "boolean":
                raise EngineError("Boolean can only run as part of a workflow.")
            if node_type == "color":
                raise EngineError("Color can only run as part of a workflow.")
            if node_type == "compute":
                raise EngineError("Compute can only run as part of a workflow.")
            result = execute_node(project, args.node)
        elif args.run_id:
            result = execute_workflow(project, args.run_id, args.color, args.start_at)
        else:
            raise EngineError("Pass --node NAME or --run-id ID.")
    except (EngineError, ValueError) as error:
        from engine.i18n import translate_diagnostic
        sys.stderr.write(f"YAAM-engine: {translate_diagnostic(str(error))}\n")
        return 2

    if not result.get("streamed"):
        sys.stderr.write(result.get("stderr") or "")
    code = result.get("code")
    return 0 if code in (0, None) else int(code)
