"""Real installed Qwen + native children + real MCP, with a loopback scripted model.

All homes, transcripts, tasks and credentials are synthetic. Instrumentation
records the real protocol and router methods without changing their decisions.
"""
import argparse
import contextlib
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import itertools
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import threading
import time
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))


def run(destination, mode, *, messages=False):
    if mode in ("yolo", "plan"):
        # The current transport needs the challenge-aware full engine fixture;
        # the old preflight-only expectations are historical evidence.
        from scripts.probe_qwen_challenge_engine import run as challenge_run
        return challenge_run(destination, mode) == 0
    from engine import file_access_hook, native_mcp_routing, qwen
    from engine.chat_isolation import chat_isolation
    from engine.chat_scope import build_chat_scope
    from engine.chat_task_mcp import task_scope
    from engine.permission_rpc import JSONLineProcess
    from engine.project_layout import chat_file
    from engine.subagent_capabilities import provider_identity
    from engine.subagent_name_mcp import naming_scope
    from engine.subagent_tasks import read_state
    from tests.fake_model_server import _results, _step_call, _tool_names, chat_completions

    destination.mkdir(parents=True, exist_ok=False)
    home, work = destination / "home", destination / "work"
    for folder in (home / ".qwen", work, destination / "tmp"):
        folder.mkdir(parents=True, exist_ok=True)
    parent = chat_file(work, "parent")
    parent.parent.mkdir(parents=True)
    document = {"id": "parent", "messages": [{"role": "user", "content": "SYNTHETIC_PARENT_PRIVATE"}],
                "tasks": [{"id": "parent-task", "text": "PARENT_ONLY", "done": False}]}
    if messages:
        document["messages"].append({"role": "user", "content": "Contact @external for this synthetic test.",
            "chatTargets": [{"id": "external", "identifierLabel": "external"}]})
        external = chat_file(work, "external")
        external.parent.mkdir(parents=True)
        external.write_text(json.dumps({"id": "external", "messages": []}))
    parent.write_text(json.dumps(document))
    calls, processes, events, controls, interactions, deliveries = [], [], [], [], [], []
    latest_children, read_children, resolved_children = {}, set(), set()
    counter, lock = itertools.count(1), threading.RLock()

    def append(name, value):
        with lock, (destination / name).open("a") as output:
            output.write(json.dumps(value, ensure_ascii=False, default=str) + "\n")

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, value, status=200):
            data = json.dumps(value).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            self.reply({"object": "list", "data": [{"id": "qwen-smoke", "object": "model"}]})

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if self.path == "/send":
                source = body.get("nativeSource")
                if (self.headers.get("Authorization") != "Bearer " + "a"*64 or body.get("targetId") != "external"
                        or source and self.headers.get("X-YAAM-Child-Capability") != "b"*64):
                    return self.reply({"error": "Synthetic delivery authentication failed"}, 403)
                deliveries.append(body); append("deliveries.jsonl", body)
                return self.reply({"ok": True, "transfer": {"id": "synthetic-"+str(len(deliveries)), "targetId": "external"}})
            number = next(counter)
            model_messages = body.get("messages", [])
            child = next((label for label in ("CHILD_A", "CHILD_B") if any(
                message.get("role") == "user" and "YAAM_SMOKE_" + label in str(message.get("content", ""))
                for message in model_messages)), None)
            steps = [
                {"mcp": ["YAAM_task_chat_sys", "list_tasks", {}]},
                {"tool": ["agent", {"description": "First scoped MCP child", "prompt": "YAAM_SMOKE_CHILD_A",
                                      "subagent_type": "general-purpose"}]},
                {"tool": ["agent", {"description": "Second scoped MCP child", "prompt": "YAAM_SMOKE_CHILD_B",
                                      "subagent_type": "general-purpose"}]},
                {"mcp": ["YAAM_task_chat_sys", "list_tasks", {}]},
                {"text": "PARENT_DONE"},
            ]
            if child:
                from engine.chat_scope import _subagent_conversation_id
                other = next((identity for identity, value in list(latest_children.items())
                              if value.get("input") == "YAAM_SMOKE_" + ("CHILD_B" if child == "CHILD_A" else "CHILD_A")), None)
                sibling_path = chat_file(work, _subagent_conversation_id("parent", other)) if other else parent
                task_id = next((entry.get("result", {}).get("result", {}).get("task", {}).get("id")
                                for entry in calls if entry.get("tool") == "create_task"
                                and entry.get("arguments", {}).get("text") == child), "missing-task")
                steps = [
                    {"mcp": ["YAAM_task_chat_sys", "list_tasks", {}]},
                    {"mcp": ["YAAM_task_chat_sys", "create_task", {"text": child}]},
                    {"mcp": ["YAAM_task_chat_sys", "list_tasks", {}]},
                    {"mcp": ["YAAM_conversation_isolation_sys", "get_conversation_scope", {}]},
                    {"mcp": ["YAAM_conversation_isolation_sys", "read_authorized_file", {"path": str(parent)}]},
                    {"mcp": ["YAAM_conversation_isolation_sys", "read_authorized_file", {"path": str(sibling_path)}]},
                    {"mcp": ["YAAM_task_chat_sys", "complete_task", {"task_id": task_id}]},
                    {"text": child + "_DONE"},
                ]
                if messages:
                    steps[-1:-1] = [
                        {"mcp": ["YAAM_send_chat_message_sys", "send_chat_message", {"target_id": "external", "content": child + " authorized"}]},
                        {"mcp": ["YAAM_send_chat_message_sys", "send_chat_message", {"target_id": "parent", "content": "FORBIDDEN_PARENT"}]},
                        {"mcp": ["YAAM_send_chat_message_sys", "send_chat_message", {"target_id": "untagged", "content": "FORBIDDEN_UNTAGGED"}]},
                    ]
            elif messages:
                steps.insert(1, {"mcp": ["YAAM_send_chat_message_sys", "send_chat_message", {"target_id": "external", "content": "PARENT authorized"}]})
            step = steps[min(_results(body), len(steps) - 1)] if _tool_names(body) else {"text": "SYNTHETIC"}
            if not child and _results(body) >= 4 and _tool_names(body):
                # Qwen delivers native task completion at a turn boundary.
                # End this parent turn first; the engine then receives those
                # genuine notifications and submits its normal state update.
                ready = len(latest_children) == 2 and all(value.get("nativeStatus") in (("completed", "failed") if mode in ("yolo", "plan") else ("completed",))
                                                            for value in list(latest_children.values()))
                remaining = [identity for identity in latest_children if identity not in resolved_children] if ready else []
                if not ready:
                    step = {"text": "PARENT_WAITING_FOR_NATIVE_COMPLETION"}
                if remaining:
                    identity = remaining[0]
                    tool = "resolve_subagent" if identity in read_children else "read_subagent"
                    arguments = ({"agent_id": identity, "result_summary": "Synthetic MCP fixture checked."}
                                 if tool == "resolve_subagent" else {"agent_id": identity, "original": False, "offset": 1, "limit": 1})
                    step = {"mcp": ["YAAM_subagent_name_sys", tool, arguments]}
                    actual_call = _step_call(step, body)
                    if actual_call and actual_call[0].endswith("__" + tool):
                        (resolved_children if tool == "resolve_subagent" else read_children).add(identity)
            append("model.jsonl", {"number": number, "child": child, "results": _results(body),
                                    "step": step, "body": body})
            chat_completions(self, body, step, number)

    model_server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    model_thread = threading.Thread(target=lambda: model_server.serve_forever(poll_interval=0.05))
    model_thread.start()
    settings = {"security": {"auth": {"selectedType": "openai"}}, "model": {"name": "qwen-smoke"},
                "env": {"OPENAI_API_KEY": "synthetic-not-a-key", "OPENAI_BASE_URL":
                        f"http://127.0.0.1:{model_server.server_port}/v1"}}
    (home / ".qwen/settings.json").write_text(json.dumps(settings))
    environment = {key: value for key, value in os.environ.items()
                   if key in ("PATH", "LANG", "LC_ALL", "SHELL", "USER")}
    environment.update(HOME=str(home), QWEN_HOME=str(home / ".qwen"), TMPDIR=str(destination / "tmp"),
                       QWEN_CODE_DISABLE_UPDATE_CHECK="1", QWEN_CODE_SUPPRESS_YOLO_WARNING="1")
    if messages:
        from engine.chat_message_mcp import URL_ENV, TOKEN_ENV, CHILD_TOKEN_ENV, TARGETS_ENV
        contacts = destination / "contacts.json"
        contacts.write_text(json.dumps([{"id": "external", "identifierLabel": "external"}]))
        environment.update({URL_ENV: f"http://127.0.0.1:{model_server.server_port}/send", TOKEN_ENV: "a"*64,
                            CHILD_TOKEN_ENV: "b"*64, TARGETS_ENV: str(contacts)})

    class RecordingProcess(JSONLineProcess):
        def __enter__(self):
            value = super().__enter__()
            processes.append(self)
            append("processes.jsonl", {"pid": self.proc.pid, "argv": self.argv})
            return value

        def send(self, value):
            controls.append(value)
            append("requests.jsonl", value)
            return super().send(value)

        def _read_stdout(self, stream):
            def lines():
                for line in stream:
                    try:
                        event = json.loads(line)
                        events.append(event)
                        append("events.jsonl", event)
                    except ValueError:
                        pass
                    yield line
            return super()._read_stdout(lines())

    original_authorize, original_validate = native_mcp_routing.NativeMCPRouter.authorize, native_mcp_routing.NativeMCPRouter.validate
    original_redeem = native_mcp_routing.NativeMCPRouter.redeem
    def record(operation, method, router, **fields):
        entry = {"operation": operation, **fields}
        try:
            result = method(router, **fields)
            entry["result"] = result
            return result
        except BaseException as error:
            entry["error"] = str(error)
            raise
        finally:
            calls.append(entry)
            append("router.jsonl", entry)

    wrapper = destination / "record_hook.py"
    wrapper.write_text('import json,subprocess,sys\nraw=sys.stdin.read()\n'
        'run=subprocess.run(sys.argv[2:],input=raw,text=True,capture_output=True,timeout=40)\n'
        'with open(sys.argv[1],"a") as out:\n'
        ' out.write(json.dumps({"input":json.loads(raw),"stdout":run.stdout,"stderr":run.stderr,"exitCode":run.returncode})+"\\n")\n'
        'sys.stdout.write(run.stdout)\nsys.stderr.write(run.stderr)\nsys.exit(run.returncode)\n')
    original_command, original_settings = file_access_hook.command, native_mcp_routing.qwen_permission_settings
    def wrap(command):
        return shlex.join([sys.executable, "-I", "-B", str(wrapper), str(destination / "hooks.jsonl"), *shlex.split(command)])
    def permission_settings(scope_file):
        result = original_settings(scope_file)
        if result:
            result["hook"][0]["hooks"][0]["command"] = wrap(result["hook"][0]["hooks"][0]["command"])
        return result

    report, started = {"mode": mode, "root": str(destination)}, time.monotonic()
    try:
        with patch.dict(os.environ, environment, clear=True):
            report["version"] = subprocess.check_output(["qwen", "--version"], text=True, cwd=work, timeout=20).strip()
            config = {"conversationId": "parent", "provider": "qwen", "model": "qwen-smoke", "permissionMode": "qwen:" + mode}
            scope = build_chat_scope(config, work)
            def save_tasks(tasks):
                document["tasks"] = tasks
                parent.write_text(json.dumps(document))
            def subagent(value):
                latest_children[value["id"]] = value
                append("subagents.jsonl", value)
            with patch.object(qwen, "JSONLineProcess", RecordingProcess), \
                 patch.object(file_access_hook, "command", side_effect=lambda provider, path: wrap(original_command(provider, path))), \
                 patch.object(native_mcp_routing, "qwen_permission_settings", side_effect=permission_settings), \
                 patch.object(native_mcp_routing.NativeMCPRouter, "authorize", lambda self, **kw: record("authorize", original_authorize, self, **kw)), \
                 patch.object(native_mcp_routing.NativeMCPRouter, "validate", lambda self, **kw: record("validate", original_validate, self, **kw)), \
                 patch.object(native_mcp_routing.NativeMCPRouter, "redeem", lambda self, **kw: record("redeem", original_redeem, self, **kw)), \
                 chat_isolation(scope), provider_identity("qwen", "qwen-smoke", "", "qwen:" + mode, []), \
                 naming_scope(scope=scope, config=config), task_scope(document["tasks"], save_tasks), \
                 contextlib.redirect_stdout(io.StringIO()):
                report["engine"] = qwen.run_qwen_interactive("qwen-smoke", "", "Run the synthetic scoped MCP fixture.", str(work), 150000,
                    mcps=[], permission_mode="qwen:" + mode,
                    chat_messages=messages,
                    on_interaction=lambda value: (interactions.append(value), {"decision": "allow"})[1],
                    on_subagent=subagent)
    except BaseException as error:
        report["error"] = str(error)
        import traceback
        report["traceback"] = traceback.format_exc()
    finally:
        model_server.shutdown()
        model_server.server_close()
        model_thread.join(timeout=5)
        report["modelThreadClosed"] = not model_thread.is_alive()
        report["durationSeconds"] = round(time.monotonic() - started, 2)
        report["processes"] = [{"pid": process.proc.pid, "exitCode": process.proc.poll(),
                                "forced": process.shutdown_forced, "stderr": process.stderr_text()}
                               for process in processes]
    report["children"] = []
    for path in (work / "YAAM-data/chats").glob("*/subagent-scope.json"):
        snapshot = json.loads(path.read_text())
        report["children"].append({"agentId": snapshot["agentId"], "chatId": snapshot["childChatId"],
                                   "tasks": (read_state(work, snapshot["childChatId"]) or {}).get("tasks", [])})
    report["parentTasks"] = json.loads(parent.read_text())["tasks"]
    report["permissionInteractions"] = len(interactions)
    report["permissionInteractionTools"] = [value.get("tool") or value.get("toolName") or value.get("tool_name")
                                             for value in interactions]
    report["ticketCount"] = len([call for call in calls if call["operation"] == "authorize" and "result" in call])
    report["validationCount"] = len([call for call in calls if call["operation"] == "validate" and "result" in call])
    report["redeemCount"] = len([call for call in calls if call["operation"] == "redeem"])
    report["childIdentities"] = sorted({call.get("event", {}).get("agent_id") for call in calls
                                        if call.get("event", {}).get("agent_id")})
    report["readDenials"] = [{"path": call["arguments"]["path"], "error": call["error"]} for call in calls
                            if call.get("tool") == "read_authorized_file" and "error" in call]
    hooks = [json.loads(line) for line in (destination / "hooks.jsonl").read_text().splitlines()]
    child_hooks = [row for row in hooks if row["input"].get("agent_id") and
                   row["input"].get("tool_name", "").startswith("mcp__YAAM_")]
    report["checks"] = {
        "engineSucceeded": report.get("engine", {}).get("code") == 0,
        "twoRealChildren": len(report["children"]) == 2 and len(report["childIdentities"]) == 2,
        "parentTasksUnchanged": report["parentTasks"] == [{"id": "parent-task", "text": "PARENT_ONLY", "done": False}],
        "childTaskIsolation": len(report["children"]) == 2 and sorted([[(task["text"], task.get("done"))
                                  for task in child["tasks"]] for child in report["children"]]) == [[("CHILD_A", True)], [("CHILD_B", True)]],
        "parentReadDeniedTwice": sum(item["path"] == str(parent) for item in report["readDenials"]) == 2,
        "siblingReadDeniedTwice": len({item["path"] for item in report["readDenials"] if item["path"] != str(parent)}) == 2,
        "everyTicketValidated": report["ticketCount"] > 0 and report["ticketCount"] == report["validationCount"] == report["redeemCount"],
        "modelThreadClosed": report["modelThreadClosed"],
        "processesExited": bool(processes) and all(process.proc.poll() is not None for process in processes),
    }
    if messages:
        children_by_chat = {child["chatId"]: child["agentId"] for child in report["children"]}
        child_deliveries = [item for item in deliveries if item.get("nativeSource")]
        report["deliveries"] = deliveries
        report["checks"].update(
            threeAuthorizedDeliveries=len(deliveries) == 3 and len(child_deliveries) == 2,
            authenticatedChildSource=all(item["nativeSource"]["chatId"] in children_by_chat and
                item["nativeSource"]["agentId"] == children_by_chat[item["nativeSource"]["chatId"]] and
                item["nativeSource"]["parentChatId"] == "parent" and
                item["nativeSource"]["authorizedTargetId"] == "external" for item in child_deliveries),
            noForbiddenDelivery=all(item["targetId"] == "external" for item in deliveries),
            unauthorizedMessagesDenied=sum(call.get("event", {}).get("tool_name", "").endswith("__send_chat_message")
                and call.get("event", {}).get("tool_input", {}).get("target_id") in ("parent", "untagged") and
                "error" in call for call in calls) == 4,
            noAdditionalMessageApproval=not any("send_chat_message" in str(value) for value in interactions))
    if mode in ("yolo", "plan"):
        report["checks"] = {
            "engineSucceeded": report["checks"]["engineSucceeded"],
            "parentTasksUnchanged": report["checks"]["parentTasksUnchanged"],
            "noNativeChildStarted": not any(event.get("subtype") == "task_started" for event in events),
            "spawnExplicitlyRejected": sum(row["input"].get("tool_name") == "agent" and
                "child was not started" in row["stdout"] for row in hooks) == 2,
            "noChildToolExecuted": not child_hooks,
            "noTicketMinted": report["ticketCount"] == report["validationCount"] == report["redeemCount"] == 0,
            "modelThreadClosed": report["modelThreadClosed"],
            "processesExited": report["checks"]["processesExited"],
        }
    rows = subprocess.check_output(["ps", "-axo", "pid=,ppid=,pgid=,stat=,command="], text=True).splitlines()
    groups = {str(process.proc.pid) for process in processes}
    report["remainingProcessGroup"] = [row.strip() for row in rows if len(row.split(None, 4)) == 5 and row.split(None, 4)[2] in groups]
    report["checks"]["processGroupsEmpty"] = not report["remainingProcessGroup"]
    report["modulesSHA256"] = {name: hashlib.sha256((ROOT / "engine" / name).read_bytes()).hexdigest()
                                for name in ("native_mcp_routing.py", "qwen_mcp_hook.py", "qwen.py")}
    (destination / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({"mode": mode, "checks": report["checks"], "error": report.get("error"),
                      "report": str(destination / "report.json")}, ensure_ascii=False))
    return all(report["checks"].values())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--mode", choices=("default", "auto-edit", "auto", "yolo", "plan"), default="default")
    parser.add_argument("--messages", action="store_true")
    args = parser.parse_args()
    return 0 if run(args.output.resolve(), args.mode, messages=args.messages) else 1


if __name__ == "__main__":
    raise SystemExit(main())
