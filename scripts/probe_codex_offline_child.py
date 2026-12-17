"""Real Codex v1 offline child resume/revert, twice, in an isolated engine."""
import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import queue
import signal
import subprocess
import sys
import threading
import time
import uuid

PROJECT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT))
from scripts.probe_child_replacement_engine import worker, record
from tests.fake_model_server import _sse


def run(root, timeout):
    root.mkdir(parents=True, exist_ok=False)
    for name in ("home/.codex", "work", "tmp"):
        (root / name).mkdir(parents=True)
    nonce = uuid.uuid4().hex
    tokens = {key: key + "_" + nonce for key in ("PARENT", "OLD", "SUMMARY1", "SUMMARY2", "FOLLOW", "PARENTFOLLOW")}
    model_requests, events, children, issued = [], [], {}, set()
    forbidden = root / "work/parent-only.txt"
    forbidden.write_text("PARENT_ONLY_UNGRANTED_SECRET")
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
            rendered = json.dumps(body.get("input") or [])
            parent = tokens["PARENT"] in rendered
            child = not parent and any(tokens[key] in rendered for key in ("OLD", "SUMMARY1", "SUMMARY2"))
            step = None
            inspect_tools = parent and "inspect-tools" not in issued
            if inspect_tools:
                issued.add("inspect-tools")
            if parent and "spawn" not in issued:
                if not inspect_tools:
                    issued.add("spawn")
                    step = ("multi_agent_v1__spawn_agent", {"message": "[YAAM task title] Original isolated task\n" + tokens["OLD"], "fork_context": False})
            if child and tokens["FOLLOW"] in rendered and "read" not in issued:
                issued.add("read")
                step = ("exec_command", {"cmd": "cat " + str(forbidden)})
            if parent and "Review the preserved child result." in rendered and "parent-review" not in issued:
                issued.add("parent-review")
                step = ("mcp__YAAM_subagent_name_sys__read_subagent", {"agent_id": next(iter(children))})
            if parent and "Native continue the restored child." in rendered and "parent-native-follow" not in issued:
                issued.add("parent-native-follow")
                step = ("multi_agent_v1__send_input", {"target": next(iter(children)), "message": tokens["PARENTFOLLOW"]})
            text = ("PARENT_READY" if parent else "CHILD_NATIVE_PARENT_DONE" if tokens["PARENTFOLLOW"] in rendered
                else "CHILD_CONTINUATION_DONE" if tokens["FOLLOW"] in rendered else "ORIGINAL_RESULT")
            number = len(model_requests) + 1
            item = {"type": "custom_tool_call", "id": f"fc_{number}", "call_id": f"call_{number}", "name": "exec",
                    "namespace": "functions", "input": "text(await tools." + step[0] + "(" + json.dumps(step[1]) + "));", "status": "completed"} if step else {
                "type": "message", "id": f"msg_{number}", "role": "assistant", "status": "completed",
                "content": [{"type": "output_text", "text": text, "annotations": []}]}
            if inspect_tools:
                item = {"type": "custom_tool_call", "id": f"fc_{number}", "call_id": f"call_{number}", "name": "exec",
                    "namespace": "functions", "input": "text(ALL_TOOLS.filter(t=>/agent|spawn/.test(t.name)).map(t=>t.name));", "status": "completed"}
            response = {"id": f"resp_{number}", "object": "response", "status": "completed", "model": body.get("model"), "output": [item],
                "usage": {"input_tokens": 10, "output_tokens": 5, "total_tokens": 15,
                          "input_tokens_details": {"cached_tokens": 0}, "output_tokens_details": {"reasoning_tokens": 0}}}
            model_requests.append({"body": body, "parent": parent, "child": child})
            record(root, "model.jsonl", model_requests[-1])
            try:
                _sse(self, [("response.created", {"type": "response.created", "response": {**response, "status": "in_progress", "output": []}}),
                    ("response.output_item.added", {"type": "response.output_item.added", "output_index": 0, "item": item}),
                    ("response.output_item.done", {"type": "response.output_item.done", "output_index": 0, "item": item}),
                    ("response.completed", {"type": "response.completed", "response": response})])
            except (BrokenPipeError, ConnectionResetError):
                pass
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server_thread = threading.Thread(target=server.serve_forever); server_thread.start()
    (root / "home/.codex/config.toml").write_text('model = "gpt-6-astra"\nmodel_provider = "offline-fixture"\n'
        '[model_providers.offline-fixture]\nname = "Offline fixture"\nbase_url = "http://127.0.0.1:' + str(server.server_port) + '/v1"\n'
        'wire_api = "responses"\nenv_key = "OFFLINE_FIXTURE_KEY"\n')
    (root / "home/.codex/auth.json").write_text(json.dumps({"OPENAI_API_KEY": "loopback-only"}))
    env = {key: value for key, value in os.environ.items() if key in ("PATH", "USER", "SHELL", "LANG", "LC_ALL")}
    env.update(HOME=str(root / "home"), CODEX_HOME=str(root / "home/.codex"), TMPDIR=str(root / "tmp"),
        PYTHONPATH=str(PROJECT), OPENAI_API_KEY="loopback-only", OFFLINE_FIXTURE_KEY="loopback-only")
    stderr = (root / "engine-stderr.log").open("w")
    engine_pids = []
    process = reader = None
    def launch():
        nonlocal process, reader, inbox
        process = subprocess.Popen([sys.executable, str(Path(__file__).resolve()), "--worker", "--output", str(root)], cwd=PROJECT,
            env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr, text=True, start_new_session=True)
        engine_pids.append(process.pid)
        inbox = queue.Queue()
        def read():
            for line in process.stdout:
                try: event = json.loads(line)
                except ValueError: continue
                events.append(event); record(root, "host-events.jsonl", event)
                if event.get("type") == "subagent": children[event["subagent"]["id"]] = event["subagent"]
                inbox.put(event)
            inbox.put(None)
        reader = threading.Thread(target=read); reader.start()
    inbox = queue.Queue()
    def send(value):
        record(root, "host-sent.jsonl", value)
        process.stdin.write(json.dumps(value) + "\n"); process.stdin.flush()
    deadline = time.monotonic() + timeout
    def until(predicate):
        while time.monotonic() < deadline:
            event = inbox.get(timeout=max(.01, deadline - time.monotonic()))
            if event is None: raise RuntimeError("Engine closed before native receipt")
            if event.get("type") == "interaction" and event.get("interaction", {}).get("status") == "pending":
                send({"type": "interaction_response", "interactionId": event["interaction"]["id"], "decision": "allow"})
            if predicate(event): return event
        raise TimeoutError("Codex offline probe deadline")
    def close():
        if process and process.poll() is None:
            send({"type": "close_session", "force": True})
            process.stdin.close(); process.wait(timeout=20); reader.join(timeout=3)
    payload = {"provider": "openai", "model": "gpt-6-astra", "effort": "", "permissionMode": "openai:never:danger-full-access:user",
        "conversationId": "codex-offline-parent", "requestId": "initial", "cwd": str(root / "work"),
        "liveSession": True, "holdSession": True, "prompt": tokens["PARENT"], "sourceText": tokens["PARENT"]}
    report = {"tokens": tokens}
    try:
        launch(); send(payload)
        initial = until(lambda e: e.get("type") == "result")
        assert len(children) == 1, children
        if any(c.get("nativeStatus") not in ("completed", "waiting") for c in children.values()):
            until(lambda e: e.get("type") == "subagent" and all(c.get("nativeStatus") in ("completed", "waiting") for c in children.values()))
        original = next(iter(children.values())); child_id = original["id"]
        from engine import native_child_offline as offline
        from engine import native_child_generations as generations
        from engine.project_layout import chat_dir
        scope = {"root": str(root / "work"), "chat_id": payload["conversationId"]}
        child_dirs = list((root / "work").rglob("subagent-scope.json"))
        assert len(child_dirs) == 1
        child_dir = child_dirs[0].parent
        snapshot = child_dirs[0].read_bytes()
        for index in (1, 2):
            close()
            parent_dir = chat_dir(root / "work", payload["conversationId"])
            (parent_dir / (payload["conversationId"] + ".json")).write_text(json.dumps({"id": payload["conversationId"], "messages": []}))
            child_path = child_dir / (child_dir.name + ".json")
            proposal = json.loads(child_path.read_text())
            proposal["messages"] = [{"role": "user", "content": tokens["OLD"]}]
            saved_native = json.loads((child_dir / "native.json").read_text())
            proposal["compaction"] = {"summary": tokens["SUMMARY" + str(index)], "through": 1, "nativeCursor": {
                "outputChars": len(saved_native.get("output", "")), "inputIds": [m["id"] for m in saved_native.get("messages", []) if m.get("id")]}}
            receipt = offline.prepare(root / "work", proposal, tokens["SUMMARY" + str(index)])
            child_path.write_text(json.dumps(proposal))
            offline.finish(root / "work", payload["conversationId"], child_id, receipt["contextToken"], True)
            launch(); send({**payload, "requestId": "maintenance-" + str(index)})
            until(lambda e: e.get("type") == "result" and e.get("requestId") == "maintenance-" + str(index))
            send({"type": "context_control", "controlId": "replace-" + str(index), "reason": "compaction", "agentId": child_id,
                "context": tokens["SUMMARY" + str(index)], "offlineToken": receipt["contextToken"], "holdUntilCommit": True})
            result = until(lambda e: e.get("type") == "context_control_result" and e.get("controlId") == "replace-" + str(index))
            report["replace-" + str(index)] = result
            assert result["result"].get("contextReplaced"), result
            assert result["result"]["threadId"] == child_id
            send({"type": "context_control", "controlId": "release-" + str(index), "operation": "release", "contextToken": result["result"]["contextToken"]})
            released = until(lambda e: e.get("type") == "context_control_result" and e.get("controlId") == "release-" + str(index))
            assert released["result"].get("released"), released
            assert child_dirs[0].read_bytes() == snapshot
            assert not generations.find(scope, child_id).get("offlineCheckpoint")
        report["staticSnapshot"] = True
        send({"type": "subagent_control", "controlId": "continue", "agentId": child_id, "action": "message", "content": tokens["FOLLOW"], "sender": "user"})
        continued = until(lambda e: e.get("type") == "subagent_control_result" and e.get("controlId") == "continue")
        assert continued["result"].get("accepted"), continued
        until(lambda e: e.get("type") == "subagent" and "CHILD_CONTINUATION_DONE" in e["subagent"].get("output", ""))
        send({"type": "followup", "payload": {**payload, "requestId": "parent-native-follow", "followupPrompt": "Native continue the restored child.", "sourceText": "Continue the child"}})
        until(lambda e: e.get("type") == "result" and e.get("requestId") == "parent-native-follow")
        latest_parent = next(e for e in reversed(events) if e.get("type") == "result" and e.get("requestId") == "parent-native-follow")
        if "failed to parse function arguments" in latest_parent.get("result", {}).get("stderr", ""):
            raise RuntimeError("Native parent continuation arguments were rejected")
        if not any("CHILD_NATIVE_PARENT_DONE" in c.get("output", "") for c in children.values()):
            until(lambda e: e.get("type") == "subagent" and "CHILD_NATIVE_PARENT_DONE" in e["subagent"].get("output", ""))
        send({"type": "followup", "payload": {**payload, "requestId": "parent-after", "followupPrompt": "Review the preserved child result.", "sourceText": "Review result"}})
        until(lambda e: e.get("type") == "result" and e.get("requestId") == "parent-after")
        report["completed"] = True
        report["sameUuid"] = child_id
        report["logicalTitle"] = children[child_id]["title"] == original["title"]
        report["userSource"] = any(message.get("sender") == "user" and tokens["FOLLOW"] in message.get("content", "")
            for message in children[child_id].get("messages", []))
    except Exception as error:
        report["error"] = type(error).__name__ + ": " + str(error)
    finally:
        try: close()
        except Exception as error:
            report["cleanupError"] = str(error)
            if process and process.poll() is None:
                os.killpg(process.pid, signal.SIGKILL); process.wait(timeout=5)
            if reader: reader.join(timeout=3)
        server.shutdown(); server.server_close(); server_thread.join(timeout=3); stderr.close()
    pids = [json.loads(line) for line in (root / "pids.jsonl").read_text().splitlines()] if (root / "pids.jsonl").exists() else []
    exits = [json.loads(line) for line in (root / "exits.jsonl").read_text().splitlines()] if (root / "exits.jsonl").exists() else []
    groups = {str(pid) for pid in engine_pids} | {str(item["pid"]) for item in pids}
    remaining = [row.strip() for row in subprocess.check_output(["ps", "-axo", "pid=,ppid=,pgid=,stat=,command="], text=True).splitlines()
                 if len(row.split(None, 4)) == 5 and row.split(None, 4)[2] in groups]
    history = "\n".join(json.dumps(item["body"]) for item in model_requests if item["child"] and tokens["FOLLOW"] in json.dumps(item["body"]))
    checks = {"twoNativeCheckpoints": all(report.get("replace-" + str(i), {}).get("result", {}).get("contextReplaced") for i in (1, 2)),
        "oneLogicalChild": len(children) == 1, "sameUuid": bool(report.get("sameUuid")), "staticSnapshot": report.get("staticSnapshot", False),
        "freshChildMemory": bool(history) and tokens["SUMMARY2"] in history and all(tokens[key] not in history for key in ("PARENT", "OLD", "SUMMARY1")),
        "permissionBoundary": "PARENT_ONLY_UNGRANTED_SECRET" not in history and "YAAM blocked" in history,
        "continuedInNewParent": any("CHILD_CONTINUATION_DONE" in child.get("output", "") for child in children.values()),
        "nativeParentReview": any("CHILD_CONTINUATION_DONE" in json.dumps(item["body"]) for item in model_requests if item["parent"]),
        "nativeParentContinuation": any("CHILD_NATIVE_PARENT_DONE" in child.get("output", "") for child in children.values()),
        "logicalTitle": report.get("logicalTitle", False), "userSource": report.get("userSource", False),
        "processesReaped": len(pids) == 3 and len(exits) == 3 and not remaining and not report.get("cleanupError")}
    report.update(checks=checks, passed=bool(report.get("completed")) and all(checks.values()), nativePids=pids, nativeExits=exits,
        enginePids=engine_pids, remainingProcessGroups=remaining)
    (root / "report.json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps({key: report.get(key) for key in ("passed", "checks", "error", "cleanupError", "nativePids")}), flush=True)
    return int(not report["passed"])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--worker", action="store_true")
    parser.add_argument("--timeout", type=int, default=230)
    args = parser.parse_args()
    raise SystemExit(worker(args.output.resolve()) if args.worker else run(args.output.resolve(), args.timeout))
