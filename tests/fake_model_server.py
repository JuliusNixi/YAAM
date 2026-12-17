"""A scripted model endpoint for running the real provider CLIs without a model or an account.

It speaks the APIs the CLIs use: Anthropic Messages (Claude Code), OpenAI
Responses (Codex, Grok), OpenAI Chat Completions (Qwen, Grok) and Gemini
(Antigravity). Each request gets the step of the script that matches the
number of tool results already in it, so a script is a list of turns:

    [{"shell": "ls ~/Downloads"}, {"text": "done"}]

A step is {"shell": command}, {"read": path}, {"write": [path, content]},
{"tool": [name, arguments]}, {"mcp": [server, name, arguments]} (an MCP tool,
called the way the CLI offers it), {"custom": [name, input]} (a freeform tool
such as Codex's apply_patch) or {"text": answer}.
The server picks the CLI's own tool for shell, read and write from the tools
listed in the request.

Usage: fake_model_server.py <port-file> <log-dir> <script.json>
Every request body is saved in the log folder; a request without tools (a
title or a summary) gets a short text answer.
"""
import itertools
import re
import json
from pathlib import Path
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

_COUNTER = itertools.count(1)
_LOCK = threading.Lock()

SHELL_TOOLS = ("Bash", "shell", "exec_command", "shell_command", "run_shell_command", "run_terminal_command",
               "run_command", "local_shell")
READ_TOOLS = ("Read", "read_file", "view_file")
WRITE_TOOLS = ("Write", "write_file", "write_to_file", "create_file")
# Tools that load MCP tools on demand: their calls are not steps of the script.
DISCOVERY_TOOLS = ("tool_search", "search_tool", "ToolSearch")
AUTH_CHALLENGE = re.compile(r"YAAM_AUTH_CHALLENGE=(yq1\.[0-9a-f]{64}\.[0-9a-f]{64})")


def _auth_challenge(message, calls):
    """Transport retries do not advance the scripted model's task steps."""
    function = calls.get(message.get("tool_call_id"), {})
    name = function.get("name", "")
    if name == "tool_call":
        name = json.loads(function.get("arguments") or "{}").get("name", "")
    if not name.startswith("mcp__YAAM_"):
        return None
    match = AUTH_CHALLENGE.search(str(message.get("content", "")))
    return match.group(1) if match else None


def _auth_retry(body):
    messages = body.get("messages") or []
    calls = {call.get("id"): call.get("function", {}) for message in messages
             for call in message.get("tool_calls") or []}
    latest = next((message for message in reversed(messages) if message.get("role") == "tool"), {})
    challenge = _auth_challenge(latest, calls)
    if challenge:
        function = calls[latest["tool_call_id"]]
        arguments = json.loads(function.get("arguments") or "{}")
        if function["name"] == "tool_call":
            return {"tool": ["tool_call", {**arguments, "arguments": {
                **arguments.get("arguments", {}), "_yaam_challenge_ticket": challenge}}]}
        return {"tool": [function["name"], {**arguments, "_yaam_challenge_ticket": challenge}]}
    return None


def _tool_names(body):
    names = []
    for tool in body.get("tools") or []:
        if not isinstance(tool, dict):
            continue
        if isinstance(tool.get("function"), dict):
            names.append(tool["function"].get("name"))
        elif tool.get("functionDeclarations"):
            names.extend(item.get("name") for item in tool["functionDeclarations"])
        elif tool.get("function_declarations"):
            names.extend(item.get("name") for item in tool["function_declarations"])
        else:
            names.append(tool.get("name") or tool.get("type"))
    return [name for name in names if isinstance(name, str)]


def _code_mode(body):
    # Current Codex publishes its V8 tool namespace in a developer message,
    # rather than the Responses request's tools field. Match that declaration,
    # not a model name or words supplied in a user request.
    return any(item.get("role") == "developer" and "ALL_TOOLS" in json.dumps(item)
               and "tools.exec_command(" in json.dumps(item)
               for item in body.get("input", []) if isinstance(item, dict))


def _code_step(step):
    if "shell" in step:
        return "text(await tools.exec_command(" + json.dumps({"cmd": step["shell"], "yield_time_ms": 10000}) + "));"
    if "mcp" in step:
        server, name, arguments = step["mcp"]
        return ("const matches = ALL_TOOLS.filter(t => t.name.toLowerCase().includes(" + json.dumps(server.lower())
                + ") && t.name.endsWith(" + json.dumps("__" + name) + ")); "
                + "if (matches.length !== 1) throw new Error('Expected one native MCP tool'); "
                + "text(await tools[matches[0].name](" + json.dumps(arguments) + "));")
    return None


def _tool_schema(body, name):
    for tool in body.get("tools") or []:
        if not isinstance(tool, dict):
            continue
        for candidate in [tool, tool.get("function") or {}, *(tool.get("functionDeclarations") or []),
                          *(tool.get("function_declarations") or [])]:
            if isinstance(candidate, dict) and candidate.get("name") == name:
                return candidate.get("input_schema") or candidate.get("parameters") or candidate.get("parametersJsonSchema") or {}
    return {}


def _pick(names, wanted):
    for name in wanted:
        if name in names:
            return name
    lowered = {name.lower(): name for name in names}
    for name in wanted:
        if name.lower() in lowered:
            return lowered[name.lower()]
    return None


def _arguments_for(schema, values):
    """Fill the CLI's own argument names: command/cmd/CommandLine, path/file_path/AbsolutePath."""
    properties = (schema or {}).get("properties") or {}
    result = {}
    for key, value in values.items():
        candidates = {"command": ("command", "cmd", "CommandLine", "commandLine"),
                      "path": ("file_path", "absolute_path", "path", "AbsolutePath", "target_file", "TargetFile",
                               "filePath"),
                      "content": ("content", "CodeContent", "contents", "file_text", "text")}[key]
        name = next((candidate for candidate in candidates if candidate in properties), candidates[0])
        kind = (properties.get(name) or {}).get("type")
        if key == "command" and kind == "array":
            value = ["bash", "-lc", value]
        result[name] = value
    for name, spec in properties.items():
        if name in ("SafeToAutoRun",) and name not in result:
            result[name] = True
        if name in ("WaitMsBeforeAsync",) and name not in result:
            result[name] = 2000
        if name == "Cwd" and name not in result and "cwd" in values:
            result[name] = values["cwd"]
    required = (schema or {}).get("required") or []
    for name in required:
        if name not in result:
            spec = properties.get(name) or {}
            kind = spec.get("type")
            result[name] = {"boolean": False, "integer": 0, "number": 0, "array": [], "object": {}}.get(kind, "")
            if name.lower() in ("description", "toolsummary", "toolaction"):
                result[name] = "YAAM test step"
    return result


def _mcp_call(step, body):
    """An MCP tool as the CLI offers it: listed by name (Claude), in a namespace (Codex), behind
    call_mcp_tool (Antigravity) or use_tool (Grok), or once found with tool_search (Qwen). A namespace
    comes back third, for the Responses API."""
    server, tool, arguments = step
    names = _tool_names(body)
    for name in names:
        if name.lower().endswith(tool.lower()) and server.lower() in name.lower():
            return name, arguments
    for namespace in body.get("tools") or []:
        if (isinstance(namespace, dict) and namespace.get("type") == "namespace"
                and server.lower() in str(namespace.get("name")).lower()
                and tool in [item.get("name") for item in namespace.get("tools") or [] if isinstance(item, dict)]):
            return tool, arguments, namespace["name"]
    if "call_mcp_tool" in names:
        # Descriptive labels only where the CLI declares them: agy 1.5.8
        # rejects them as additional properties of call_mcp_tool.
        declared = (_tool_schema(body, "call_mcp_tool").get("properties") or {})
        labels = {name: value for name, value in (("toolAction", "Calling a tool"), ("toolSummary", "Tool call"))
                  if name in declared}
        return "call_mcp_tool", {"ServerName": server, "ToolName": tool, "Arguments": arguments, **labels}
    if "use_tool" in names:
        # Grok calls the name search_tool found.
        results = [message.get("content") for message in body.get("messages") or [] if message.get("role") == "tool"]
        found = re.findall(r'\\*"tool_name\\*"\s*:\s*\\*"([^"\\]+)', json.dumps(results))
        found = [name for name in found if server.lower() in name.lower() and name.endswith("__"+tool)]
        if found or "search_tool" not in names:
            return "use_tool", {"tool_name": found[-1] if found else f"{server}__{tool}", "tool_input": arguments}
        return "search_tool", {"query": f"{server} {tool}"}
    if "tool_call" in names:
        # Qwen's deferred tools stay in search results, rather than becoming
        # top-level declarations on the next model request.
        for message in reversed(body.get("messages") or []):
            if message.get("role") != "tool":
                continue
            content = message.get("content", "")
            if isinstance(content, list):
                content = "\n".join(item.get("text", "") for item in content if isinstance(item, dict))
            for declaration in re.findall(r"<function>(.*?)</function>",
                                          content, re.DOTALL):
                name = json.loads(declaration).get("name", "")
                if name.lower().endswith(tool.lower()) and server.lower() in name.lower():
                    return "tool_call", {"name": name, "arguments": arguments}
    discovery = _pick(names, DISCOVERY_TOOLS)
    if discovery:
        return discovery, {"query": f"{server} {tool}"}
    return tool, arguments


def _step_call(step, body):
    names = _tool_names(body)
    if "tool" in step:
        name, arguments = step["tool"]
        return name, arguments
    if "custom" in step:
        name, text = step["custom"]
        return name, {"input": text}
    if "mcp" in step:
        return _mcp_call(step["mcp"], body)
    if "shell" in step:
        name = _pick(names, SHELL_TOOLS) or "Bash"
        return name, _arguments_for(_tool_schema(body, name), {"command": step["shell"]})
    if "read" in step:
        name = _pick(names, READ_TOOLS) or "Read"
        return name, _arguments_for(_tool_schema(body, name), {"path": step["read"]})
    if "write" in step:
        path, content = step["write"]
        name = _pick(names, WRITE_TOOLS) or "Write"
        return name, _arguments_for(_tool_schema(body, name), {"path": path, "content": content})
    return None


def _results(body):
    """How many tool results the request already carries, besides those of tool discovery."""
    count, discovery, calls = 0, set(), {}
    for message in body.get("messages") or []:
        content = message.get("content") if isinstance(message, dict) else None
        for call in message.get("tool_calls") or [] if isinstance(message, dict) else []:
            calls[call.get("id")] = call.get("function") or {}
            if (call.get("function") or {}).get("name") in DISCOVERY_TOOLS:
                discovery.add(call.get("id"))
        if message.get("role") == "tool":
            count += message.get("tool_call_id") not in discovery and not _auth_challenge(message, calls)
        elif isinstance(content, list):
            for block in content:
                if isinstance(block, dict) and block.get("type") == "tool_use" and block.get("name") in DISCOVERY_TOOLS:
                    discovery.add(block.get("id"))
                elif isinstance(block, dict) and block.get("type") == "tool_result":
                    count += block.get("tool_use_id") not in discovery
    for item in body.get("input") or [] if isinstance(body.get("input"), list) else []:
        if isinstance(item, dict) and item.get("type") == "function_call" and item.get("name") in DISCOVERY_TOOLS:
            discovery.add(item.get("call_id"))
        if isinstance(item, dict) and item.get("type") in ("function_call_output", "custom_tool_call_output",
                                                           "local_shell_call_output"):
            count += item.get("call_id") not in discovery
    for content in body.get("contents") or []:
        for part in content.get("parts") or []:
            response = part.get("functionResponse") or part.get("function_response") if isinstance(part, dict) else None
            if isinstance(response, dict):
                count += response.get("name") not in DISCOVERY_TOOLS
    return count


class Server:
    def __init__(self, log_dir, script):
        self.log_dir, self.script = Path(log_dir), script
        self.log_dir.mkdir(parents=True, exist_ok=True)

    def step(self, body):
        if not _tool_names(body) and not _code_mode(body):
            return {"text": "YAAM test"}
        return _auth_retry(body) or self.script[min(_results(body), len(self.script) - 1)]


def _sse(handler, events):
    data = "".join((f"event: {name}\n" if name else "") + "data: " + (payload if isinstance(payload, str)
                                                                         else json.dumps(payload)) + "\n\n"
                   for name, payload in events).encode()
    handler.send_response(200)
    handler.send_header("Content-Type", "text/event-stream")
    handler.send_header("Content-Length", str(len(data)))
    handler.end_headers()
    handler.wfile.write(data)


def anthropic(handler, body, step, number):
    call = _step_call(step, body)
    usage = {"input_tokens": 10, "output_tokens": 5, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0}
    start = {"type": "message_start", "message": {"id": f"msg_{number}", "type": "message", "role": "assistant",
                                                 "model": body.get("model") or "claude-test", "content": [],
                                                 "stop_reason": None, "stop_sequence": None, "usage": usage}}
    if call:
        name, arguments = call[:2]
        block = {"type": "tool_use", "id": f"toolu_{number}", "name": name, "input": {}}
        events = [("message_start", start),
                  ("content_block_start", {"type": "content_block_start", "index": 0, "content_block": block}),
                  ("content_block_delta", {"type": "content_block_delta", "index": 0,
                                           "delta": {"type": "input_json_delta", "partial_json": json.dumps(arguments)}}),
                  ("content_block_stop", {"type": "content_block_stop", "index": 0}),
                  ("message_delta", {"type": "message_delta", "delta": {"stop_reason": "tool_use", "stop_sequence": None},
                                     "usage": {"output_tokens": 5}}),
                  ("message_stop", {"type": "message_stop"})]
    else:
        text = step.get("text", "done")
        events = [("message_start", start),
                  ("content_block_start", {"type": "content_block_start", "index": 0,
                                           "content_block": {"type": "text", "text": ""}}),
                  ("content_block_delta", {"type": "content_block_delta", "index": 0,
                                           "delta": {"type": "text_delta", "text": text}}),
                  ("content_block_stop", {"type": "content_block_stop", "index": 0}),
                  ("message_delta", {"type": "message_delta", "delta": {"stop_reason": "end_turn", "stop_sequence": None},
                                     "usage": {"output_tokens": 5}}),
                  ("message_stop", {"type": "message_stop"})]
    if body.get("stream"):
        _sse(handler, events)
    else:
        content = [events[1][1]["content_block"]]
        if call:
            content[0] = {**content[0], "input": call[1]}
        else:
            content[0] = {"type": "text", "text": step.get("text", "done")}
        handler.reply({**start["message"], "content": content, "stop_reason": "tool_use" if call else "end_turn"})


def responses(handler, body, step, number):
    call = _step_call(step, body)
    code = _code_step(step) if _code_mode(body) else None
    usage = {"input_tokens": 10, "output_tokens": 5, "total_tokens": 15, "input_tokens_details": {"cached_tokens": 0},
             "output_tokens_details": {"reasoning_tokens": 0}}
    if code:
        item = {"type": "custom_tool_call", "id": f"ctc_{number}", "call_id": f"call_{number}", "name": "exec",
                "namespace": "functions", "input": code, "status": "completed"}
    elif "custom" in step:
        name, text = step["custom"]
        item = {"type": "custom_tool_call", "id": f"ctc_{number}", "call_id": f"call_{number}", "name": name,
                "input": text, "status": "completed"}
    elif call:
        name, arguments = call[:2]
        item = {"type": "function_call", "id": f"fc_{number}", "call_id": f"call_{number}", "name": name,
                "arguments": json.dumps(arguments), "status": "completed",
                **({"namespace": call[2]} if len(call) > 2 else {})}
    else:
        item = {"type": "message", "id": f"msg_{number}", "role": "assistant", "status": "completed",
                "content": [{"type": "output_text", "text": step.get("text", "done"), "annotations": []}]}
    response = {"id": f"resp_{number}", "object": "response", "status": "completed", "model": body.get("model"),
                "output": [item], "usage": usage}
    events = [("response.created", {"type": "response.created", "response": {**response, "status": "in_progress",
                                                                              "output": []}}),
              ("response.output_item.added", {"type": "response.output_item.added", "output_index": 0, "item": item}),
              ("response.output_item.done", {"type": "response.output_item.done", "output_index": 0, "item": item}),
              ("response.completed", {"type": "response.completed", "response": response})]
    if body.get("stream", True):
        _sse(handler, events)
    else:
        handler.reply(response)


def chat_completions(handler, body, step, number):
    call = _step_call(step, body)
    base = {"id": f"chatcmpl-{number}", "object": "chat.completion.chunk", "created": 0,
            "model": body.get("model") or "test"}
    usage = {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}
    if call:
        name, arguments = call[:2]
        delta = {"role": "assistant", "content": step.get("text"), "tool_calls": [
            {"index": 0, "id": f"call_{number}", "type": "function",
             "function": {"name": name, "arguments": json.dumps(arguments)}}]}
        finish = "tool_calls"
    else:
        delta = {"role": "assistant", "content": step.get("text", "done")}
        finish = "stop"
    if body.get("stream"):
        events = [("", {**base, "choices": [{"index": 0, "delta": delta, "finish_reason": None}]}),
                  ("", {**base, "choices": [{"index": 0, "delta": {}, "finish_reason": finish}], "usage": usage}),
                  ("", "[DONE]")]
        _sse(handler, events)
    else:
        message = dict(delta)
        if call:
            message["tool_calls"] = [{key: value for key, value in item.items() if key != "index"}
                                     for item in delta["tool_calls"]]
        handler.reply({**base, "object": "chat.completion",
                       "choices": [{"index": 0, "message": message, "finish_reason": finish}], "usage": usage})


def gemini(handler, body, step, number):
    call = _step_call(step, body)
    part = {"functionCall": {"name": call[0], "args": call[1]}} if call else {"text": step.get("text", "done")}
    parts = ([{"text": step["text"]}] if call and step.get("text") else []) + [part]
    chunk = {"candidates": [{"content": {"role": "model", "parts": parts}, "finishReason": "STOP", "index": 0}],
             "usageMetadata": {"promptTokenCount": 10, "candidatesTokenCount": 5, "totalTokenCount": 15},
             "modelVersion": "gemini-2.5-flash", "responseId": f"r{number}"}
    if "alt=sse" in handler.path or "streamgeneratecontent" in handler.path.lower():
        _sse(handler, [("", chunk)])
    else:
        handler.reply(chunk)


def serve(port_file, log_dir, script):
    server_state = Server(log_dir, script)

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args):
            pass

        def reply(self, payload, status=200):
            data = json.dumps(payload).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            number = next(_COUNTER)
            (server_state.log_dir / f"{number:03d}-GET.json").write_text(json.dumps({"path": self.path}))
            if "models" in self.path:
                self.reply({"object": "list", "data": [{"id": "test-model", "object": "model", "created": 0,
                                                        "owned_by": "yaam"}],
                            "models": [{"name": "models/gemini-2.5-flash", "displayName": "Gemini",
                                        "supportedGenerationMethods": ["generateContent", "streamGenerateContent"],
                                        "inputTokenLimit": 1048576, "outputTokenLimit": 65536}]})
            else:
                self.reply({"error": {"message": "not found"}}, 404)

        def do_POST(self):
            number = next(_COUNTER)
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length) if length else b""
            try:
                body = json.loads(raw or b"{}")
            except ValueError:
                body = {}
            (server_state.log_dir / f"{number:03d}-POST.json").write_text(json.dumps(
                {"path": self.path, "body": body}, indent=1))
            if "count_tokens" in self.path or ":countTokens" in self.path:
                return self.reply({"input_tokens": 10, "totalTokens": 10})
            step = server_state.step(body)
            with _LOCK:
                with open(server_state.log_dir / "steps.log", "a") as handle:
                    handle.write(json.dumps({"n": number, "path": self.path, "results": _results(body),
                                             "tools": _tool_names(body)[:80], "step": step}) + "\n")
            route = self.path.split("?", 1)[0].rstrip("/")
            if route.endswith("/messages"):
                anthropic(self, body, step, number)
            elif route.endswith("/responses"):
                responses(self, body, step, number)
            elif "chat/completions" in route:
                chat_completions(self, body, step, number)
            elif "generatecontent" in self.path.lower():
                gemini(self, body, step, number)
            else:
                self.reply({"error": {"message": "unsupported"}}, 404)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True
    Path(port_file).write_text(str(server.server_address[1]))
    server.serve_forever()


if __name__ == "__main__":
    serve(sys.argv[1], sys.argv[2], json.loads(Path(sys.argv[3]).read_text()))
