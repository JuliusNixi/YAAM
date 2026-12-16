import base64

from engine.errors import EngineError
from engine.nodes.base import NodeExecutor
from engine.nodes.write import _source_kind, bind_source
from engine.refs import bind_boolean_flag


def _stream_text(data):
    """Represent the entire stream without lossy replacement or truncation."""
    data = bytes(data)
    try:
        text = data.decode("utf-8")
        if all(character in "\n\r\t" or
               (ord(character) >= 32 and not 127 <= ord(character) <= 159)
               for character in text):
            return text
    except UnicodeDecodeError:
        pass
    return "Base64:\n" + base64.b64encode(data).decode("ascii")


class PrintNodeExecutor(NodeExecutor):
    node_type = "print"

    def bind_inputs(self, node, project, outputs):
        node.pop("_bound_message", None)
        node.pop("_bound_async_print", None)
        mapping = outputs if isinstance(outputs, dict) else {}
        node["_bound_async_print"] = bind_boolean_flag(
            node.get("asyncPrint", "false"),
            mapping,
            empty_key="Choose a valid Async print value.",
            invalid_key="Select true, false, or a Boolean output reference for Async print.",
            output_key="The Async print output must be true or false.",
        )
        source = node.get("source") if isinstance(node.get("source"), str) else ""
        kind, stem = _source_kind(source)
        if not kind or not stem:
            raise EngineError("No output selected.")
        if kind == "bytes":
            # Write's snapshot reads only materialized run outputs, never a
            # path provided by the contents of another node.
            bind_source(node, project)
            node["_bound_message"] = _stream_text(node.pop("_bound_source")["data"])
            return
        key = next((key for key in mapping if isinstance(key, str) and key.lower() == stem.lower()), None)
        value = mapping.get(key)
        if key is None or not isinstance(value, str):
            raise EngineError("No output is available for this reference.")
        message = value
        if kind == "agent":
            from engine.outputs import load_llm_transcript
            transcript = load_llm_transcript(project.get("root"), project.get("run_id"), key)
            if isinstance(transcript, str) and transcript:
                message = transcript
        node["_bound_message"] = message

    def execute(self, node, project, on_context=None):
        message = node.get("_bound_message")
        if not isinstance(message, str):
            raise EngineError("No output is available for this reference.")
        asynchronous = node.get("_bound_async_print")
        if not isinstance(asynchronous, bool):
            raise EngineError("Choose a valid Async print value.")
        if asynchronous:
            from engine.print_message import print_message_dialog_async
            result = print_message_dialog_async(message, project_root=project.get("root"))
        else:
            from engine.print_message import print_message_dialog
            result = print_message_dialog(message, project_root=project.get("root"))
        if isinstance(result, dict) and result.get("cancelled"):
            return {"code": 130, "stdout": "", "stderr": "", "cancelled": True,
                    "acknowledged": False}
        if (not isinstance(result, dict) or result.get("ok") is not True
                or result.get("launched" if asynchronous else "acknowledged") is not True):
            error = result.get("error") if isinstance(result, dict) else None
            raise EngineError(error if isinstance(error, str) and error else "Could not display the message.")
        return {"code": 0, "stdout": "", "stderr": "", "acknowledged": not asynchronous}
