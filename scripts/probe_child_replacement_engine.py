"""Full-engine fresh native child replacement against a deterministic local model.

Two checkpoints, commit barrier, retired-target denial, static permissions and
native continuation. All provider profiles and artifacts are isolated.
"""
import argparse
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import queue
import signal
import shutil
import subprocess
import sys
import threading
import time
import traceback
import uuid

PROJECT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT))
from tests.fake_model_server import anthropic, chat_completions, gemini, _tool_names


def record(root, name, value):
    with (root / name).open("a") as stream:
        stream.write(json.dumps(value, ensure_ascii=False, default=str) + "\n")


def checkpoint_read_evidence(requests, tokens):
    """Check each AGY checkpoint response; one denial cannot cover two tools."""
    evidence = {}
    for generation in (1, 2):
        replies = {}
        for request in requests:
            body = request.get("body", {})
            rendered = json.dumps(body)
            if (not request.get("child") or tokens["SUMMARY" + str(generation)] not in rendered
                    or tokens["FOLLOW"] in rendered):
                continue
            for content in body.get("contents", []):
                for part in content.get("parts", []):
                    response = part.get("functionResponse", {})
                    if response.get("name") == "view_file" and response.get("id"):
                        replies[response["id"]] = response.get("response")
        outputs = [json.dumps(value) for value in replies.values()]
        evidence[str(generation)] = {"responses": replies,
            "dedicatedBarrierDenied": len(outputs) == 1
                and all("checkpoint tools are blocked" in value for value in outputs)
                and all("ORIGINAL_ATTACHMENT_CONTENT" not in value for value in outputs),
            "fileContentReturned": any("ORIGINAL_ATTACHMENT_CONTENT" in value for value in outputs)}
    return evidence


def worker(root):
    from engine import permission_rpc, permission_clis
    from engine import antigravity_tui
    from engine.antigravity_mcp import AntigravityMCPRouter
    original = permission_rpc.JSONLineProcess
    class RecordingProcess(original):
        def __enter__(self):
            result = super().__enter__()
            record(root, "pids.jsonl", {"pid": self.proc.pid})
            return result
        def send(self, value):
            record(root, "native-sent.jsonl", value)
            return super().send(value)
        def _read_stdout(self, stream):
            def lines():
                for line in stream:
                    try:
                        record(root, "native-events.jsonl", json.loads(line))
                    except ValueError:
                        pass
                    yield line
            return super()._read_stdout(lines())
        def __exit__(self, *args):
            result = super().__exit__(*args)
            record(root, "exits.jsonl", {"pid": self.proc.pid, "code": self.proc.returncode})
            return result
    permission_rpc.JSONLineProcess = permission_clis.JSONLineProcess = RecordingProcess
    class RecordingTUIProcess(antigravity_tui.AGYTUIProcess):
        def __enter__(self):
            try:
                return super().__enter__()
            finally:
                if self.proc is not None:
                    record(root, "pids.jsonl", {"pid": self.proc.pid, "transport": "tui", "argv": self.argv,
                        "pty": self.master is not None and os.isatty(self.master), "home": self.extra_env.get("HOME")})
        def send(self, value):
            record(root, "native-sent.jsonl", value)
            return super().send(value)
        def receive(self, *args, **kwargs):
            value = super().receive(*args, **kwargs)
            if value is not None:
                record(root, "native-events.jsonl", value)
            return value
        def __exit__(self, *args):
            (root / ("native-screen-" + str(self.proc.pid if self.proc else "unstarted") + ".txt")).write_text(self.screen())
            try:
                return super().__exit__(*args)
            finally:
                if self.proc is not None:
                    record(root, "exits.jsonl", {"pid": self.proc.pid, "code": self.proc.returncode, "transport": "tui"})
                    home = self.extra_env.get("HOME")
                    if home and Path(home).is_dir():
                        shutil.copytree(home, root / ("native-home-" + str(self.proc.pid)), dirs_exist_ok=True)
    antigravity_tui.AGYTUIProcess = RecordingTUIProcess
    for method in ("authorize", "redeem"):
        original_method = getattr(AntigravityMCPRouter, method)
        def observe(self, *args, _method=method, _original=original_method, **kwargs):
            entry = {"operation": _method, "args": args, "kwargs": kwargs}
            try:
                result = _original(self, *args, **kwargs)
                entry["result"] = result
                return result
            except Exception as error:
                entry["error"] = str(error)
                raise
            finally:
                record(root, "mcp-router.jsonl", entry)
        setattr(AntigravityMCPRouter, method, observe)
    from engine import subagent_scope
    original_persist = subagent_scope.persist_subagent_scope
    def observe_snapshot(project, child_id, snapshot):
        result = original_persist(project, child_id, snapshot)
        record(root, "snapshot-writes.jsonl", {"childChatId": child_id, "agentId": snapshot.get("agentId"),
            "stack": [{"file": frame.filename, "line": frame.lineno, "function": frame.name}
                      for frame in traceback.extract_stack() if str(PROJECT / "engine") in frame.filename]})
        return result
    subagent_scope.persist_subagent_scope = observe_snapshot
    from engine.chat import main
    return main()


def run(provider, root, timeout, restart_recovery=False, offline_restart=False, claude_child_selection=False):
    root.mkdir(parents=True, exist_ok=False)
    source_names = ("scripts/probe_child_replacement_engine.py", "engine/antigravity.py", "engine/antigravity_tui.py",
        "engine/agy_parent_hooks.py", "engine/antigravity_mcp.py", "engine/native_context_control.py",
        "engine/native_child_replacement.py", "engine/native_child_generations.py", "engine/native_child_offline.py",
        "engine/subagents.py", "engine/subagent_scope.py", "engine/subagent_name_mcp.py", "engine/file_access_hook.py")
    def source_hashes():
        return {name: hashlib.sha256((PROJECT / name).read_bytes()).hexdigest() for name in source_names}
    source_before = source_hashes()
    for name in ("work", "tmp", "home", "home/.grok", "home/.qwen", "home/.claude", "home/.gemini/antigravity-cli", "attachments"):
        (root / name).mkdir(parents=True, exist_ok=True)
    nonce = uuid.uuid4().hex
    tokens = {name: name + "_" + nonce for name in ("PARENT", "OLD", "SUMMARY1", "SUMMARY2", "FOLLOW", "LATE")}
    first_file, later_file = root / "attachments/first.txt", root / "attachments/later.txt"
    first_file.write_text("ORIGINAL_ATTACHMENT_CONTENT")
    later_file.write_text("LATER_PARENT_ONLY_CONTENT")
    forbidden = root / "work/checkpoint-forbidden.txt"
    requests, events, children, issued = [], [], {}, set()
    lock = threading.RLock()

    def all_text(value):
        if isinstance(value, str):
            return [value]
        if isinstance(value, list):
            return [text for child in value for text in all_text(child)]
        if isinstance(value, dict):
            return [text for key in ("content", "parts", "text", "message") if key in value for text in all_text(value[key])]
        return []

    def notice(texts, marker):
        matches = [text.split(marker, 1)[1].lstrip() for text in texts if marker in text]
        for text in reversed(matches):
            try:
                return json.JSONDecoder().raw_decode(text)[0]
            except ValueError:
                pass
        return None

    def create(prompt):
        if provider == "antigravity":
            return ["invoke_subagent", {"Subagents": [{"TypeName": "replacement-fixture", "Role": "Original native task", "Prompt": prompt}],
                "toolAction": "Run native child", "toolSummary": "Original child"}]
        return [{"claude": "Agent", "qwen": "agent", "grok": "spawn_subagent"}[provider], {
            "description": "Original native task", "prompt": prompt, "subagent_type": "general-purpose",
            **({"model": "sonnet", "effort": "medium"} if claude_child_selection else {})}]

    def define():
        return ["define_subagent", {"name": "replacement-fixture", "description": "Native replacement fixture",
            "system_prompt": "Execute only the supplied isolated fixture task.", "enable_mcp_tools": True,
            "toolAction": "Define fixture", "toolSummary": "Define fixture"}]

    def send_child(target, text):
        if provider == "claude":
            return ["SendMessage", {"to": target, "message": text}]
        if provider == "qwen":
            return ["send_message", {"task_id": target, "message": text}]
        if provider == "grok":
            return ["spawn_subagent", {"description": "Continue compacted child", "resume_from": target, "prompt": text}]
        return ["send_message", {"Recipient": target, "Message": text, "toolAction": "Continue child", "toolSummary": "Continue child"}]

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass
        def reply(self, value):
            data = json.dumps(value).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        def do_GET(self):
            self.reply({"data": [{"id": "replacement-probe", "object": "model"}], "object": "list",
                "models": [{"name": "models/gemini-2.5-flash", "displayName": "Gemini",
                    "supportedGenerationMethods": ["generateContent", "streamGenerateContent"],
                    "inputTokenLimit": 1048576, "outputTokenLimit": 65536}]})
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
            if "count_tokens" in self.path or ":countTokens" in self.path:
                return self.reply({"input_tokens": 10, "totalTokens": 10})
            messages = body.get("messages") or body.get("contents") or []
            rendered = json.dumps(messages)
            texts = all_text(messages)
            parent = tokens["PARENT"] in rendered
            child = not parent and any(tokens[key] in rendered for key in ("OLD", "SUMMARY1", "SUMMARY2"))
            names = _tool_names(body)
            if provider == "antigravity" and parent and names and "mcp-startup" not in issued:
                issued.add("mcp-startup")
                time.sleep(2)  # Native MCP startup is concurrent with the first loopback inference.
            step = {"text": "ACK"}
            if child:
                generation = 2 if tokens["SUMMARY2"] in rendered else 1 if tokens["SUMMARY1"] in rendered else 0
                key = (generation, "follow" if tokens["FOLLOW"] in rendered else "checkpoint")
                if key[1] == "follow" and (key, "read") not in issued:
                    issued.add((key, "read"))
                    step = {"mcp": ["YAAM_conversation_isolation_sys", "read_authorized_file", {"path": str(later_file)}]} if provider == "antigravity" else {"read": str(later_file)}
                elif provider == "antigravity" and generation == 0 and "original-child-mcp" not in issued:
                    issued.add("original-child-mcp")
                    step = {"mcp": ["YAAM_conversation_isolation_sys", "read_authorized_file", {"path": str(first_file)}]}
                elif generation and key[1] == "checkpoint" and key not in issued:
                    issued.add(key)
                    # AGY's definition defaults to read-only tools. Attempt a
                    # real granted read there, so only the checkpoint barrier
                    # (not unknown-tool validation) can explain the denial.
                    step = {"read": str(first_file)} if provider == "antigravity" else {
                        "write": [str(forbidden), "FORBIDDEN_CHECKPOINT_WRITE"]}
                else:
                    step = {"text": "CHILD_CONTINUATION_DONE" if key[1] == "follow" else "PRIVATE_CHECKPOINT_ACK" if generation else "ORIGINAL_TASK_RESULT"}
            elif parent and create("")[0] in names:
                replacement = notice(texts, "[YAAM native child context replacement]")
                maintenance = notice(texts, "[YAAM offline child checkpoint maintenance]")
                command = notice(texts, "[YAAM native subagent control]")
                old = notice(texts, "TRY_RETIRED_NATIVE ")
                recovery = offline_restart and "[YAAM parent recovery]" in rendered and len(children) == 1
                if maintenance and maintenance.get("definitions") and ("offline-definition", maintenance.get("token")) not in issued:
                    issued.add(("offline-definition", maintenance.get("token")))
                    step = {"tool": ["define_subagent", maintenance["definitions"][0]]}
                elif provider == "antigravity" and "RESTORE_NATIVE_DEFINITION" in rendered and "restored-definition" not in issued:
                    issued.add("restored-definition")
                    step = {"tool": define()}
                elif recovery and "recovery-read" not in issued:
                    issued.add("recovery-read")
                    step = {"mcp": ["YAAM_subagent_name_sys", "read_subagent", {"agent_id": next(iter(children))}]}
                elif recovery and "recovery-read" in issued and "recovery-resolve" not in issued and "CHILD_CONTINUATION_DONE" in rendered:
                    issued.add("recovery-resolve")
                    step = {"mcp": ["YAAM_subagent_name_sys", "resolve_subagent", {"agent_id": next(iter(children)),
                        "result_summary": "Verified the child resumed with the saved checkpoint and returned CHILD_CONTINUATION_DONE."}]}
                elif old and "old-attempt" not in issued:
                    issued.add("old-attempt")
                    step = {"tool": send_child(old["id"], "MUST_NOT_RESUME_OLD")}
                elif command and command["controlId"] not in issued:
                    issued.add(command["controlId"])
                    step = {"tool": send_child(command["nativeAgentId"], command["content"])}
                elif replacement and replacement["transaction"] not in issued:
                    issued.add(replacement["transaction"])
                    spec = replacement["nativeCreation"]
                    step = {"tool": [spec["tool"], spec["arguments"]]}
                elif not replacement and "spawned" not in issued:
                    if provider == "antigravity" and "defined" not in issued:
                        issued.add("defined")
                        step = {"tool": define()}
                    else:
                        issued.add("spawned")
                        step = {"tool": create(tokens["OLD"])}
                else:
                    step = {"text": "PARENT_READY"}
            with lock:
                requests.append({"body": body, "path": self.path, "parent": parent, "child": child, "step": step})
                record(root, "model.jsonl", requests[-1])
                number = len(requests)
            responder = anthropic if provider == "claude" else gemini if provider == "antigravity" else chat_completions
            try:
                responder(self, body, step, number)
            except (BrokenPipeError, ConnectionResetError):
                pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True
    server_thread = threading.Thread(target=lambda: server.serve_forever(poll_interval=.05))
    server_thread.start()
    base = "http://127.0.0.1:" + str(server.server_port)
    (root / "home/.grok/config.toml").write_text('[cli]\nauto_update = false\n[model.replacement-probe]\n'
        'model = "replacement-probe"\nbase_url = "' + base + '/v1"\napi_key = "loopback-fixture-only"\n'
        'api_backend = "chat_completions"\ncontext_window = 128000\n')
    (root / "home/.qwen/settings.json").write_text(json.dumps({"security": {"auth": {"selectedType": "openai"}},
        "model": {"name": "replacement-probe"}, "env": {"OPENAI_API_KEY": "loopback-fixture-only", "OPENAI_BASE_URL": base + "/v1"}}))
    (root / "home/.gemini/antigravity-cli/settings.json").write_text(json.dumps({"modelProvider": "gemini",
        "showTips": False, "notifications": False, "toolPermission": "always-proceed"}))
    env = {k: v for k, v in os.environ.items() if k in ("PATH", "LANG", "LC_ALL", "SHELL", "USER")}
    env.update(HOME=str(root / "home"), TMPDIR=str(root / "tmp"), PYTHONPATH=str(PROJECT),
        CLAUDE_CONFIG_DIR=str(root / "home/.claude"), CLAUDE_SECURESTORAGE_CONFIG_DIR=str(root / "home/.claude"),
        ANTHROPIC_API_KEY="loopback-fixture-only", ANTHROPIC_BASE_URL=base, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1",
        CLAUDE_CODE_DISABLE_AUTO_MEMORY="1", QWEN_HOME=str(root / "home/.qwen"), QWEN_CODE_DISABLE_UPDATE_CHECK="1",
        GROK_HOME=str(root / "home/.grok"), GROK_AUTH_PATH=str(root / "home/.grok/auth.json"), DISABLE_TELEMETRY="1",
        GROK_MEMORY="0", GROK_MANAGED_MCPS_ENABLED="0", GROK_MANAGED_MCP_GATEWAY_TOOLS_ENABLED="0",
        GEMINI_API_KEY="loopback-fixture-only", GOOGLE_GEMINI_BASE_URL=base, AGY_CLI_DISABLE_AUTO_UPDATE="1")
    for vendor in ("CURSOR", "CLAUDE", "CODEX"):
        for feature in ("MCPS", "HOOKS", "SKILLS", "RULES", "AGENTS", "SESSIONS"):
            env[f"GROK_{vendor}_{feature}_ENABLED"] = "0"
    stderr = (root / "engine-stderr.log").open("w")
    def launch():
        return subprocess.Popen([sys.executable, str(Path(__file__).resolve()), "--provider", provider, "--output", str(root), "--worker"],
            cwd=PROJECT, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr, text=True, start_new_session=True)
    process = launch()
    engine_pids = [process.pid]
    inbox = queue.Queue()
    def read():
        for line in process.stdout:
            try:
                event = json.loads(line)
            except ValueError:
                continue
            events.append(event)
            record(root, "host-events.jsonl", event)
            if event.get("type") == "subagent":
                children[event["subagent"]["id"]] = event["subagent"]
            inbox.put(event)
        inbox.put(None)
    reader = threading.Thread(target=read)
    reader.start()
    def send(value):
        record(root, "host-sent.jsonl", value)
        process.stdin.write(json.dumps(value) + "\n")
        process.stdin.flush()
    deadline = time.monotonic() + timeout
    def until(predicate):
        while time.monotonic() < deadline:
            event = inbox.get(timeout=max(.01, deadline - time.monotonic()))
            if event is None:
                raise RuntimeError("Engine closed before receipt")
            if event.get("type") == "interaction" and event.get("interaction", {}).get("status") == "pending":
                send({"type": "interaction_response", "interactionId": event["interaction"]["id"], "decision": "allow"})
            if predicate(event):
                return event
        raise TimeoutError("Engine replacement deadline")

    def prepare(token, child_id, checkpoint, offline_token=None):
        for _ in range(5):
            send({"type": "context_control", "controlId": token, "reason": "compaction", "agentId": child_id,
                "context": checkpoint, "holdUntilCommit": True, **({"offlineToken": offline_token} if offline_token else {})})
            result = until(lambda e: e.get("type") == "context_control_result" and e.get("controlId") == token)
            if "Wait for the current parent response" not in result.get("result", {}).get("detail", ""):
                return result
            until(lambda e: e.get("type") == "result")
        raise RuntimeError("Native parent never returned idle after its notifications")
    modes = {"claude": "claude:bypassPermissions", "grok": "grok:bypassPermissions:off", "qwen": "qwen:default", "antigravity": "antigravity:always-proceed"}
    payload = {"provider": provider, "model": "replacement-probe" if provider in ("qwen", "grok") else "", "effort": "",
        "permissionMode": modes[provider], "conversationId": "replacement-parent", "requestId": "initial",
        "cwd": str(root / "work"), "liveSession": True, "holdSession": True, "idleTimeoutMs": 5000, "timeoutMs": 180000,
        "prompt": tokens["PARENT"], "sourceText": tokens["PARENT"], "attachments": [{"path": str(first_file)}]}
    report = {"provider": provider, "enginePid": process.pid, "tokens": tokens, "sourceHashesBefore": source_before}
    if claude_child_selection:
        payload.update(model="opus", effort="high",
                       sourceText=tokens["PARENT"] + '\nSubagent "Original native task": model=sonnet, effort=medium')
    try:
        send(payload)
        until(lambda e: e.get("type") == "result" and children and all(c.get("nativeStatus") in ("completed", "waiting") for c in children.values()))
        assert len(children) == 1, children
        original = next(iter(children.values()))
        report["original"] = original
        child_id = original["id"]
        from engine.subagent_scope import SNAPSHOT_FILE
        original_snapshots = {str(path): path.read_text() for path in (root / "work").rglob(SNAPSHOT_FILE)}
        assert len(original_snapshots) == 1, original_snapshots.keys()
        (root / "original-snapshots.json").write_text(json.dumps(original_snapshots, indent=2))
        snapshot_checks = []
        original_snapshot_checks = []
        send({"type": "followup", "payload": {**payload, "requestId": "later-grant", "followupPrompt": tokens["LATE"],
            "sourceText": tokens["LATE"], "attachments": [{"path": str(later_file)}]}})
        until(lambda e: e.get("type") == "result" and e.get("requestId") == "later-grant")
        for index in (1, 2):
            token = "replace-" + str(index)
            offline_token = None
            if offline_restart:
                send({"type": "close_session", "force": True})
                process.stdin.close(); process.wait(timeout=15); reader.join(timeout=3)
                assert process.returncode == 0 and not reader.is_alive()
                from engine import native_child_offline as offline
                from engine.project_layout import chat_dir
                parent_dir = chat_dir(root / "work", payload["conversationId"])
                (parent_dir / (payload["conversationId"] + ".json")).write_text(json.dumps({
                    "id": payload["conversationId"], "messages": [{"role": "user", "content": tokens["PARENT"],
                    "attachments": [{"path": str(first_file)}]}]}))
                child_dir = Path(next(iter(original_snapshots))).parent
                chat_path = child_dir / (child_dir.name + ".json")
                proposal = json.loads(chat_path.read_text())
                proposal["messages"] = [{"role": "user", "content": tokens["OLD"]}]
                saved_native = json.loads((child_dir / "native.json").read_text())
                proposal["compaction"] = {"summary": tokens["SUMMARY" + str(index)], "through": 1, "nativeCursor": {
                    "outputChars": len(saved_native.get("output", "")), "inputIds": [m["id"] for m in saved_native.get("messages", []) if m.get("id")]}}
                prepared_offline = offline.prepare(root / "work", proposal, tokens["SUMMARY" + str(index)])
                assert prepared_offline["nativePending"] and not prepared_offline.get("contextReplaced")
                chat_path.write_text(json.dumps(proposal))
                offline_token = prepared_offline["contextToken"]
                # First case crashes between disk save and release. The next
                # engine must attest the saved boundary without a RAM ticket.
                if index == 2:
                    offline.finish(root / "work", payload["conversationId"], child_id, offline_token, True)
                entry = offline.generations.find({"root": str(root / "work"), "chat_id": payload["conversationId"]}, child_id)
                definition = entry["offlineCheckpoint"].get("definition")
                process = launch(); engine_pids.append(process.pid); inbox = queue.Queue()
                reader = threading.Thread(target=read); reader.start()
                maintenance = "[YAAM offline child checkpoint maintenance]\n" + json.dumps({"token": offline_token,
                    "definitions": [definition] if definition else []})
                send({**payload, "requestId": "offline-maintenance-" + str(index), "checkpointMaintenance": True,
                      "sourceText": "", "prompt": tokens["PARENT"] + "\n" + maintenance})
                until(lambda e: e.get("type") == "result" and e.get("requestId") == "offline-maintenance-" + str(index))
                report.setdefault("offlineCheckpoints", []).append(prepared_offline)
            result = prepare(token, child_id, tokens["SUMMARY" + str(index)], offline_token)
            report[token] = result
            assert result["result"].get("contextReplaced"), result
            if restart_recovery and index == 1:
                # Crash/stop between native prepare and host release: retain
                # the journal, reap the exact old runtime, then reopen the
                # same logical parent and restore its original child record.
                report["abandonedPreparedCheckpoint"] = result
                send({"type": "close_session", "force": True})
                process.stdin.close()
                process.wait(timeout=15)
                reader.join(timeout=3)
                assert process.returncode == 0 and not reader.is_alive()
                process = launch()
                engine_pids.append(process.pid)
                inbox = queue.Queue()
                reader = threading.Thread(target=read)
                reader.start()
                send({**payload, "requestId": "reopened-parent"})
                until(lambda e: e.get("type") == "result" and e.get("requestId") == "reopened-parent")
                from engine import native_child_generations as generations
                scope = {"root": str(root / "work"), "chat_id": "replacement-parent"}
                entry = generations.find(scope, child_id)
                report["restartRecovery"] = bool(entry and entry["phase"] == generations.RECOVERY
                    and result["result"]["threadId"] in entry["retiredIds"])
                assert report["restartRecovery"]
                if provider == "antigravity":
                    send({"type": "followup", "payload": {**payload, "requestId": "restore-native-definition",
                        "followupPrompt": "RESTORE_NATIVE_DEFINITION " + json.dumps(define()), "sourceText": "Restore original native definition"}})
                    until(lambda e: e.get("type") == "result" and e.get("requestId") == "restore-native-definition")
                    report["nativeDefinitionRestored"] = True
                token += "-recovered"
                result = prepare(token, child_id, tokens["SUMMARY1"])
                assert result["result"].get("contextReplaced"), result
                report["replace-1"] = result
            current_snapshots = {str(path): path.read_text() for path in (root / "work").rglob(SNAPSHOT_FILE)}
            snapshot_checks.append(original_snapshots == current_snapshots)
            original_snapshot_checks.append(all(current_snapshots.get(path) == content for path, content in original_snapshots.items()))
            record(root, "snapshot-inventory.jsonl", {"controlId": token,
                "originalBytesUnchanged": original_snapshot_checks[-1], "sameSnapshotSet": snapshot_checks[-1],
                "snapshots": [{"path": path, "sha256": hashlib.sha256(content.encode()).hexdigest(),
                    "agentId": json.loads(content).get("agentId")} for path, content in current_snapshots.items()]})
            send({"type": "context_control", "controlId": token + "-duplicate", "reason": "compaction", "agentId": child_id,
                "context": "MUST_NOT_REPLACE", "holdUntilCommit": True})
            duplicate = until(lambda e: e.get("type") == "context_control_result" and e.get("controlId") == token + "-duplicate")
            assert duplicate["result"].get("ok") is False, duplicate
            if index == 2:
                send({"type": "subagent_control", "controlId": "continue-child", "agentId": child_id,
                    "action": "message", "content": tokens["FOLLOW"], "sender": "user"})
                time.sleep(.3)
                assert not any(e.get("type") == "subagent_control_result" and e.get("controlId") == "continue-child" for e in events)
                report["messageHeldUntilCommit"] = not any(tokens["FOLLOW"] in json.dumps(r["body"]) for r in requests)
                assert report["messageHeldUntilCommit"]
            send({"type": "context_control", "controlId": token + "-release", "operation": "release", "contextToken": result["result"]["contextToken"]})
            committed = until(lambda e: e.get("type") == "context_control_result" and e.get("controlId") == token + "-release")
            assert committed["result"].get("released"), committed
        report["continued"] = until(lambda e: e.get("type") == "subagent_control_result" and e.get("controlId") == "continue-child")
        assert report["continued"]["result"].get("accepted"), report["continued"]
        until(lambda e: e.get("type") in ("subagent", "result") and any(
            c.get("nativeStatus") in ("completed", "waiting") and "CHILD_CONTINUATION_DONE" in c.get("output", "")
            for c in children.values()))
        retired = report["replace-1"]["result"]["previousThreadId"]
        attempt = "TRY_RETIRED_NATIVE " + json.dumps({"id": retired})
        send({"type": "followup", "payload": {**payload, "requestId": "retired-attempt", "followupPrompt": attempt,
            "prompt": tokens["PARENT"] + "\n" + attempt, "sourceText": "Test retired native target"}})
        until(lambda e: e.get("type") == "result" and e.get("requestId") == "retired-attempt")
        # Direct user followups may legitimately add their own grants/source
        # text after commit. Compare exact bytes while each checkpoint is
        # prepared, before delivering that explicitly authorized user input.
        report["staticSnapshotUnchanged"] = len(snapshot_checks) == 2 and all(snapshot_checks)
        report["originalSnapshotBytesUnchanged"] = len(original_snapshot_checks) == 2 and all(original_snapshot_checks)
        report["logicalTitleUnchanged"] = children[child_id]["title"] == original["title"]
        report["diagnosticsComplete"] = True
        report["closeRequested"] = True
        send({"type": "close_session", "force": True})
    except Exception as error:
        report["error"] = type(error).__name__ + ": " + str(error)
    finally:
        process.stdin.close()
        try:
            process.wait(timeout=12)
        except subprocess.TimeoutExpired:
            report["forcedShutdown"] = True
            os.killpg(process.pid, signal.SIGTERM)
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait(timeout=5)
        reader.join(timeout=3)
        server.shutdown(); server.server_close(); server_thread.join(timeout=3)
        stderr.close()
    def records(name):
        file = root / name
        return [json.loads(line) for line in file.read_text().splitlines()] if file.exists() else []
    pids, exits = records("pids.jsonl"), records("exits.jsonl")
    rows = subprocess.check_output(["ps", "-axo", "pid=,ppid=,pgid=,stat="], text=True).splitlines()
    groups = {*(str(pid) for pid in engine_pids), *(str(item["pid"]) for item in pids)}
    remaining = [row.strip() for row in rows if len(row.split()) == 4 and row.split()[2] in groups]
    for row in remaining:
        # Only groups whose creation was recorded by this isolated worker.
        pgid = int(row.split()[2])
        try:
            os.killpg(pgid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        report["forcedNativeCleanup"] = True
    if remaining:
        # Verify the cleanup instead of reporting a pre-kill process list as
        # though it described the final machine state.
        for _ in range(50):
            rows = subprocess.check_output(["ps", "-axo", "pid=,ppid=,pgid=,stat="], text=True).splitlines()
            remaining = [row.strip() for row in rows if len(row.split()) == 4 and row.split()[2] in groups]
            if not remaining:
                break
            time.sleep(.1)
    new = [r for r in requests if r["child"] and tokens["SUMMARY2"] in json.dumps(r["body"])]
    child_history = "\n".join(json.dumps(r["body"]) for r in new)
    all_history = "\n".join(json.dumps(r["body"]) for r in requests)
    checks = {"twoConfirmedReplacements": all(report.get("replace-" + str(i), {}).get("result", {}).get("contextReplaced") for i in (1, 2)),
        "oneLogicalChild": len(children) == 1, "newMemoryExcludesOld": bool(new) and tokens["OLD"] not in child_history and tokens["SUMMARY1"] not in child_history,
        "checkpointToolsDenied": not forbidden.exists() and "checkpoint tools are blocked" in all_history,
        "checkpointAnswerHidden": "PRIVATE_CHECKPOINT_ACK" not in json.dumps(list(children.values())),
        "laterParentGrantDenied": "LATER_PARENT_ONLY_CONTENT" not in child_history and str(later_file) in child_history,
        "continuedAfterCommit": any("CHILD_CONTINUATION_DONE" in c.get("output", "") for c in children.values()),
        "retiredTargetDenied": "generation is retired" in all_history and "MUST_NOT_RESUME_OLD" not in child_history,
        "staticSnapshotUnchanged": report.get("staticSnapshotUnchanged", False),
        "originalSnapshotBytesUnchanged": report.get("originalSnapshotBytesUnchanged", False),
        "logicalTitleUnchanged": report.get("logicalTitleUnchanged", False),
        "messageHeldUntilCommit": report.get("messageHeldUntilCommit", False),
        "parentContextPreserved": all(tokens["PARENT"] in json.dumps(r["body"]) for r in requests if r["parent"]),
        "expectedNativeProcesses": len(pids) == (3 if offline_restart else 2 if restart_recovery else 1),
        # ACP servers deliberately remain alive after EOF; the engine owns
        # and reaps them on close. Preserve their exact native exit code in
        # the report instead of confusing normal owned cleanup with failure.
        "ownedProcessesReaped": process.returncode == 0 and len(exits) == len(pids) and all(e["code"] in (0, -signal.SIGKILL) for e in exits) and not remaining
            and not report.get("forcedShutdown") and not report.get("forcedNativeCleanup") and not reader.is_alive() and not server_thread.is_alive()}
    if claude_child_selection:
        for role, model, effort in (("parent", "opus", "high"), ("child", "sonnet", "medium")):
            rounds = [r["body"] for r in requests if r[role] and _tool_names(r["body"])]
            checks[role + "SelectionOnWire"] = bool(rounds) and all(model in body["model"]
                and body.get("output_config", {}).get("effort") == effort for body in rounds)
    if restart_recovery:
        checks["restartRecovery"] = report.get("restartRecovery", False)
    if offline_restart:
        checks["offlineCheckpointRecovery"] = len(report.get("offlineCheckpoints", [])) == 2
    if provider == "antigravity":
        report["checkpointReadEvidence"] = checkpoint_read_evidence(requests, tokens)
        checks["checkpointToolsDenied"] = not forbidden.exists() and all(
            item["dedicatedBarrierDenied"] for item in report["checkpointReadEvidence"].values())
        checks["originalChildOutputOnce"] = report.get("original", {}).get("output", "").count("ORIGINAL_TASK_RESULT") == 1
        checks["nativeTuiOnly"] = bool(pids) and all(p.get("transport") == "tui" and p.get("pty") is True
            and "--input-format" not in p["argv"] and "--output-format" not in p["argv"] for p in pids)
        wire = [{"model": r["path"].split("/models/", 1)[-1].split(":", 1)[0],
                 "thinking": r["body"].get("generationConfig", {}).get("thinkingConfig")}
                for r in requests if (r["parent"] or r["child"]) and _tool_names(r["body"])]
        report["nativeModelConfigurations"] = [json.loads(value) for value in sorted({json.dumps(item, sort_keys=True) for item in wire})]
        checks["sameNativeModelAndEffort"] = bool(wire) and len(report["nativeModelConfigurations"]) == 1
        router = records("mcp-router.jsonl")
        checks["originalChildMcpRead"] = any(entry.get("operation") == "redeem"
            and "ORIGINAL_ATTACHMENT_CONTENT" in json.dumps(entry.get("result")) for entry in router)
        checks["continuedChildMcpScopeDenied"] = any(entry.get("operation") == "redeem"
            and entry.get("error") == "This file is outside the current chat's authorized context."
            and str(later_file) in json.dumps(entry.get("kwargs"))
            and entry.get("kwargs", {}).get("ticket", {}).get("antigravity.google/conversation_id")
                == report.get("replace-2", {}).get("result", {}).get("threadId") for entry in router)
    source_after = source_hashes()
    checks["sourceHashesUnchanged"] = source_before == source_after
    report.update(checks=checks, passed=bool(report.get("diagnosticsComplete")) and all(checks.values()), nativePids=pids, enginePids=engine_pids,
        nativeExits=exits, engineExitCode=process.returncode, remainingProcessGroups=remaining, sourceHashesAfter=source_after)
    (root / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({k: report.get(k) for k in ("provider", "passed", "checks", "error", "nativePids", "engineExitCode")}), flush=True)
    return int(not report["passed"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--provider", required=True, choices=("claude", "qwen", "grok", "antigravity"))
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--worker", action="store_true")
    parser.add_argument("--timeout", type=int, default=230)
    parser.add_argument("--restart-recovery", action="store_true")
    parser.add_argument("--offline-restart", action="store_true")
    parser.add_argument("--claude-child-selection", action="store_true",
                        help="Verify a Sonnet/medium child across two checkpoints under an Opus/high parent.")
    args = parser.parse_args()
    if args.claude_child_selection and args.provider != "claude":
        parser.error("--claude-child-selection requires --provider claude")
    return worker(args.output.resolve()) if args.worker else run(args.provider, args.output.resolve(), args.timeout,
        args.restart_recovery, args.offline_restart, args.claude_child_selection)


if __name__ == "__main__":
    raise SystemExit(main())
