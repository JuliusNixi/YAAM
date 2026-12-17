"""Isolated native Codex catalog-v1 probe. Remote use requires --live --auth-file.

--synthetic exercises the installed app-server and native children against a
loopback Responses fixture. It never reads user authentication. Synthetic
success is protocol evidence, not proof of remote model compatibility.
"""
import argparse
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import queue
import re
import shlex
import signal
import subprocess
import sys
import threading
import time
import uuid

PROJECT = Path(__file__).resolve().parents[1]
MODEL, EFFORT = "gpt-6-astra", "ultra"


def write(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n")


def text_parts(item):
    return [part.get("text", "") for part in item.get("content", [])
            if isinstance(part, dict) and part.get("type") in ("text", "input_text", "output_text")]


def tool_specs(body):
    """Normalize ordinary function tools and the native namespace wrapper."""
    output = []
    def visit(value, namespace=None):
        if isinstance(value, list):
            for item in value:
                visit(item, namespace)
        elif isinstance(value, dict):
            if value.get("type") == "namespace":
                visit(value.get("tools", []), value.get("name"))
            elif value.get("type") in ("function", "custom"):
                spec = value.get("function", value)
                output.append({"name": spec["name"], "namespace": namespace or spec.get("namespace"),
                               "type": value["type"], "parameters": spec.get("parameters", {})})
    visit(body.get("tools", []))
    for item in body.get("input", []):
        if isinstance(item, dict) and item.get("type") == "additional_tools":
            visit(item.get("tools", []))
    return output


class Fixture:
    def __init__(self, root, assignment, tokens):
        self.root, self.assignment, self.tokens = root, assignment, tokens
        self.requests, self.errors = [], []
        self.lock = threading.Lock()
        fixture = self
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass
            def do_GET(self):
                self.send_error(404)
            def do_POST(self):
                try:
                    body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                    with fixture.lock:
                        number = len(fixture.requests) + 1
                        fixture.requests.append(body)
                        write(root / f"request-{number:03d}.json", body)
                    item = fixture.answer(body, number)
                    usage = {"input_tokens": 100, "output_tokens": 10, "total_tokens": 110,
                             "input_tokens_details": {"cached_tokens": 0},
                             "output_tokens_details": {"reasoning_tokens": 0}}
                    response = {"id": f"resp_{number}", "object": "response", "status": "completed",
                                "model": body.get("model"), "output": [item], "usage": usage}
                    events = [
                        {"type": "response.created", "response": {**response, "status": "in_progress", "output": []}},
                        {"type": "response.output_item.added", "output_index": 0, "item": item},
                        {"type": "response.output_item.done", "output_index": 0, "item": item},
                        {"type": "response.completed", "response": response},
                    ]
                    payload = "".join("event: " + e["type"] + "\ndata: " + json.dumps(e) + "\n\n" for e in events).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                except Exception as error:
                    fixture.errors.append(type(error).__name__ + ": " + str(error))
                    self.send_error(500)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    @property
    def url(self):
        return f"http://127.0.0.1:{self.server.server_port}/v1"

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)
        assert not self.thread.is_alive()

    def answer(self, body, number):
        inputs = body.get("input", [])
        users = ["\n".join(text_parts(i)) for i in inputs if isinstance(i, dict) and i.get("role") == "user"]
        user = next((t for t in reversed(users) if t.startswith("YAAM_")), users[-1] if users else "")
        all_text = json.dumps(inputs, ensure_ascii=False)
        specs = tool_specs(body)
        def call(name, args):
            spec = next((s for s in specs if s["name"] == name), None)
            assert spec, f"Native {name} tool missing: {[s['name'] for s in specs]}"
            value = {"type": "function_call", "id": f"fc_{number}", "call_id": f"call_{number}",
                     "name": name, "arguments": json.dumps(args), "status": "completed"}
            if spec["namespace"]:
                value["namespace"] = spec["namespace"]
            return value
        def custom_exec(code):
            return {"type": "custom_tool_call", "id": f"ctc_{number}", "call_id": f"call_{number}",
                    "name": "exec", "namespace": "functions", "input": code, "status": "completed"}
        if user.startswith("YAAM_CATALOG_PARENT_INITIAL"):
            if not any(s["name"] == "spawn_agent" for s in specs):
                discoveries = [i for i in inputs if i.get("type") == "custom_tool_call"
                               and "YAAM_DISCOVER" in i.get("input", "")]
                if not discoveries and any(s["name"] == "exec" for s in specs):
                    return custom_exec('/* YAAM_DISCOVER */ text(ALL_TOOLS.filter(x => /spawn_agent|wait_agent|send_input|close_agent/.test(x.name)));')
                discovered = []
                for item in inputs:
                    if item.get("type") != "custom_tool_call_output":
                        continue
                    for part in item.get("output", []):
                        try:
                            value = json.loads(part.get("text", ""))
                        except (ValueError, AttributeError):
                            continue
                        if isinstance(value, list):
                            discovered.extend(t for t in value if isinstance(t, dict) and "name" in t)
                if any(t["name"].endswith("__spawn_agent") for t in discovered):
                    spawned = any(i.get("type") == "custom_tool_call" and "YAAM_SPAWN_V1" in i.get("input", "")
                                  for i in inputs)
                    if not spawned:
                        return custom_exec('/* YAAM_SPAWN_V1 */ '
                            'const spawn = ALL_TOOLS.find(t => t.name.endsWith("__spawn_agent")); '
                            'const wait = ALL_TOOLS.find(t => t.name.endsWith("__wait_agent")); '
                            'const child = await tools[spawn.name](' + json.dumps({"message": self.assignment, "fork_context": False}) + '); '
                            'text({spawn: child}); text(await tools[wait.name]({targets: [child.agent_id], timeout_ms: 10000}));')
                    answer = "YAAM_CATALOG_PARENT_READY"
                    return {"type": "message", "id": f"msg_{number}", "role": "assistant", "status": "completed",
                            "phase": "final_answer", "content": [{"type": "output_text", "text": answer, "annotations": []}]}
                answer = "YAAM_NO_NATIVE_SPAWN"
                return {"type": "message", "id": f"msg_{number}", "role": "assistant", "status": "completed",
                        "phase": "final_answer", "content": [{"type": "output_text", "text": answer, "annotations": []}]}
            calls = [i for i in inputs if i.get("type") == "function_call"]
            spawns = [i for i in calls if i.get("name") == "spawn_agent"]
            if not spawns:
                schema = next(s["parameters"] for s in specs if s["name"] == "spawn_agent")
                props = schema.get("properties", {})
                args = {"message": self.assignment}
                if "fork_context" in props:
                    args["fork_context"] = False
                if "fork_turns" in props:
                    args["fork_turns"] = "none"
                if "task_name" in props:
                    args["task_name"] = "catalog_input"
                return call("spawn_agent", args)
            if not any(i.get("name") in ("wait", "wait_agent") for i in calls):
                spawn = spawns[0]
                result = next(i for i in inputs if i.get("type") == "function_call_output"
                              and i.get("call_id") == spawn["call_id"])
                value = result.get("output", "")
                if isinstance(value, list):
                    value = "\n".join(p.get("text", "") for p in value)
                agent = json.loads(value)["agent_id"]
                return call("wait", {"ids": [agent], "timeout_ms": 10000})
            answer = "YAAM_CATALOG_PARENT_READY"
        elif user.startswith("YAAM_CATALOG_PARENT_FOLLOWUP"):
            if not any(i.get("type") == "custom_tool_call" and "YAAM_SEND_V1" in i.get("input", "") for i in inputs):
                target = re.search(r"target=([0-9a-f-]{36})", user).group(1)
                return custom_exec('/* YAAM_SEND_V1 */ '
                    'const send = ALL_TOOLS.find(t => t.name.endsWith("__send_input")); '
                    'const wait = ALL_TOOLS.find(t => t.name.endsWith("__wait_agent")); '
                    'text(await tools[send.name](' + json.dumps({"target": target, "message": "YAAM_CATALOG_RECALL\nRiporta solo i token già presenti nel contesto. Non usare strumenti."}) + ')); '
                    'text(await tools[wait.name](' + json.dumps({"targets": [target], "timeout_ms": 10000}) + '));')
            answer = "YAAM_CATALOG_PARENT_FOLLOWUP_DONE"
        elif user.startswith("YAAM_CATALOG_CHILD_INPUT"):
            answer = self.tokens["OLD"]
        elif user.startswith("YAAM_CATALOG_RECALL"):
            answer = " ".join(token for token in self.tokens.values() if token in all_text) or "NONE"
        else:
            answer = "YAAM_LOCAL_OK"
        return {"type": "message", "id": f"msg_{number}", "role": "assistant", "status": "completed",
                "phase": "final_answer", "content": [{"type": "output_text", "text": answer, "annotations": []}]}


class Session:
    def __init__(self, root, catalog, auth_file=None, fixture=None):
        self.root, self.events, self.requests, self.replies, self.terminals = root, [], [], {}, {}
        self.queue, self.serial = queue.Queue(), 0
        self.home, self.work, self.temp = [root / p for p in ("provider", "work", "tmp")]
        for p in (root, self.home, self.work, self.temp):
            p.mkdir(exist_ok=True)
        env = {k: v for k, v in os.environ.items()
               if not k.startswith("YAAM_") and k not in ("OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_AUTH_TOKEN",
                                                           "OPENAI_BASE_URL", "CODEX_HOME")}
        env.update(CODEX_HOME=str(self.home), TMPDIR=str(self.temp))
        if auth_file is not None:
            # Only an explicitly supplied, separately authorized path is used.
            (self.home / "auth.json").symlink_to(auth_file)
        if fixture:
            env["CODEX_API_KEY"] = "synthetic-local-only"
        config = ('model = "gpt-6-astra"\nmodel_provider = "openai"\nmodel_reasoning_effort = "ultra"\n'
                  'cli_auth_credentials_store = "file"\nproject_root_markers = []\n'
                  'model_catalog_json = ' + json.dumps(str(catalog)) + '\n')
        if fixture:
            config += 'openai_base_url = ' + json.dumps(fixture.url) + '\n'
        config += ('[features]\nhooks = true\nmulti_agent = true\nmulti_agent_v2 = false\n'
                   'memories = false\nskip_host_skill_discovery = true\nenable_request_compression = false\n'
                   '[analytics]\nenabled = false\n')
        (self.home / "config.toml").write_text(config)
        self.version = subprocess.check_output(["codex", "--version"], cwd=self.work, env=env, text=True).strip()
        hook = root / "capture_hook.py"
        hook.write_text('import json,sys\nfrom pathlib import Path\np=json.load(sys.stdin)\n'
                        f'with Path({str(root / "hooks.jsonl")!r}).open("a") as f:\n'
                        ' f.write(json.dumps(p)+"\\n")\n')
        command = shlex.join([sys.executable, "-I", "-B", str(hook)])
        write(self.home / "hooks.json", {"hooks": {name: [{"matcher": "*", "hooks": [
            {"type": "command", "command": command, "timeout": 10}]}]
            for name in ("PreToolUse", "PostToolUse", "SubagentStart", "UserPromptSubmit")}})
        self.stderr, self.wire = (root / "stderr.log").open("w"), (root / "events.jsonl").open("w")
        self.proc = subprocess.Popen(["codex", "app-server", "--listen", "stdio://"], cwd=self.work, env=env,
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.stderr,
                                     text=True, bufsize=1, start_new_session=True)
        def read():
            for line in self.proc.stdout:
                self.wire.write(line)
                self.wire.flush()
                self.queue.put(json.loads(line))
            self.queue.put(None)
        self.reader = threading.Thread(target=read, daemon=True)
        self.reader.start()

    def pump(self, predicate, timeout=60):
        deadline = time.monotonic() + timeout
        while not predicate():
            if time.monotonic() >= deadline:
                raise TimeoutError("Native completion deadline")
            try:
                event = self.queue.get(timeout=.1)
            except queue.Empty:
                continue
            if event is None:
                raise RuntimeError("CLI exited before native completion")
            self.events.append(event)
            if "id" in event and not event.get("method"):
                self.replies[event["id"]] = event
            elif event.get("method") == "turn/completed":
                p = event["params"]
                self.terminals[(p["threadId"], p["turn"]["id"])] = p["turn"]
            elif "id" in event:
                self.send({"id": event["id"], "error": {"code": -32601, "message": "Probe forbids client tools"}})

    def send(self, value):
        self.proc.stdin.write(json.dumps(value) + "\n")
        self.proc.stdin.flush()

    def rpc(self, method, params=None, allow_error=False):
        self.serial += 1
        ident = self.serial
        value = {"id": ident, "method": method, "params": params or {}}
        self.requests.append(value)
        self.send(value)
        self.pump(lambda: ident in self.replies)
        reply = self.replies.pop(ident)
        if "error" in reply:
            if allow_error:
                return {"error": reply["error"]}
            raise RuntimeError(method + ": " + json.dumps(reply["error"]))
        return reply.get("result", {})

    def initialize(self):
        self.rpc("initialize", {"clientInfo": {"name": "yaam_catalog_probe", "version": "1.0"},
                                "capabilities": {"experimentalApi": True}})
        self.send({"method": "initialized"})
        sys.path.insert(0, str(PROJECT))
        from engine.codex_permissions import trust_edits
        edits = trust_edits(self.rpc("hooks/list", {"cwds": [str(self.work)]}), str(self.home / "hooks.json"))
        assert edits, "Hook trust unavailable"
        self.rpc("config/batchWrite", {"edits": edits, "filePath": str(self.home / "config.toml")})

    def start(self, config=None):
        return self.rpc("thread/start", {"cwd": str(self.work), "model": MODEL, "modelProvider": "openai",
            "approvalPolicy": "never", "sandbox": "read-only", "historyMode": "paginated",
            "experimentalRawEvents": True, "config": config or {}})["thread"]["id"]

    def turn(self, thread, text):
        reply = self.rpc("turn/start", {"threadId": thread, "effort": EFFORT,
                                         "input": [{"type": "text", "text": text}]})
        key = (thread, reply["turn"]["id"])
        self.pump(lambda: key in self.terminals, timeout=120)
        turn = self.terminals[key]
        assert turn["status"] == "completed", turn
        return "\n".join(i["text"] for i in turn.get("items", []) if i.get("type") == "agentMessage")

    def snapshot(self, thread, label):
        meta = self.rpc("thread/read", {"threadId": thread, "includeTurns": True})["thread"]
        turns, cursor = [], None
        while True:
            params = {"threadId": thread, "sortDirection": "asc", "itemsView": "full", "limit": 100}
            if cursor:
                params["cursor"] = cursor
            page = self.rpc("thread/turns/list", params, allow_error=True)
            if "error" in page:
                turns = meta.get("turns", [])
                break
            turns.extend(page.get("data", []))
            cursor = page.get("nextCursor")
            if not cursor:
                break
        value = {"thread": meta, "turns": turns}
        write(self.root / (label + ".json"), value)
        return value

    def close(self):
        write(self.root / "requests.json", self.requests)
        self.proc.stdin.close()
        forced = False
        try:
            self.proc.wait(timeout=15)
        except subprocess.TimeoutExpired:
            forced = True
            os.killpg(self.proc.pid, signal.SIGTERM)
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(self.proc.pid, signal.SIGKILL)
                self.proc.wait(timeout=5)
        self.reader.join(timeout=3)
        self.wire.close()
        self.stderr.close()
        try:
            os.killpg(self.proc.pid, 0)
            absent = False
        except ProcessLookupError:
            absent = True
        return {"pid": self.proc.pid, "exitCode": self.proc.returncode, "forcedShutdown": forced,
                "processGroupAbsent": absent, "readerTerminated": not self.reader.is_alive()}


def run_probe(session, assignment, tokens):
    session.initialize()
    parent = session.start()
    prompt = ('YAAM_CATALOG_PARENT_INITIAL\nToken privato del padre: ' + tokens["PARENT"] + '. '
              'Crea esattamente un figlio usando lo spawn_agent nativo disponibile. '
              'Messaggio ESATTO: ' + json.dumps(assignment, ensure_ascii=False) + '. '
              'Non impostare modello o effort. Usa fork_context=false oppure fork_turns=none secondo lo schema. '
              'Se necessario usa functions.exec solo per scoprire ALL_TOOLS e chiamare i tool nativi multi_agent_v1. '
              'Attendi il figlio con gli strumenti nativi. Non usare file, shell o altri strumenti; '
              'non creare altri figli. Alla fine rispondi YAAM_CATALOG_PARENT_READY.')
    parent_answer = session.turn(parent, prompt)
    children = set()
    for event in session.events:
        p = event.get("params", {})
        thread, item = p.get("thread", {}), p.get("item", {})
        if event.get("method") == "thread/started" and thread.get("parentThreadId") == parent:
            children.add(thread["id"])
        if item.get("type") == "collabAgentToolCall" and item.get("tool") in ("spawnAgent", "spawn_agent"):
            children.update(item.get("receiverThreadIds", []))
        if item.get("type") == "subAgentActivity" and item.get("kind") == "started":
            children.add(item["agentThreadId"])
    assert len(children) == 1, {"children": sorted(children), "parentAnswer": parent_answer}
    child = children.pop()
    session.pump(lambda: any(t == child for t, _ in session.terminals), timeout=120)
    before = session.snapshot(child, "child-before")
    parent_before = session.snapshot(parent, "parent-before")
    hooks = [json.loads(l) for l in (session.root / "hooks.jsonl").read_text().splitlines()]
    spawns = [h for h in hooks if h.get("hook_event_name") == "PreToolUse"
              and str(h.get("tool_name", "")).endswith("spawn_agent")]
    assert len(spawns) == 1
    hook = spawns[0]
    association = [e["params"]["item"] for e in session.events
                   if e.get("params", {}).get("item", {}).get("type") == "collabAgentToolCall"
                   and e["params"]["item"].get("id") == hook["tool_use_id"]
                   and child in e["params"]["item"].get("receiverThreadIds", [])]
    raw_inputs = []
    for line, event in enumerate(session.events, 1):
        p = event.get("params", {})
        item = p.get("item", {})
        if p.get("threadId") != child:
            continue
        if (item.get("type") == "message" and item.get("role") == "user"
                or item.get("type") in ("agent_message", "userMessage")):
            raw_inputs.append({"eventIndex": line, "method": event.get("method"), "item": item})
    write(session.root / "native-child-input.json", raw_inputs)
    hook_message = hook.get("tool_input", {}).get("message")
    exact = [entry for entry in raw_inputs if assignment in text_parts(entry["item"])]
    history_exact = [item for turn in before["turns"] for item in turn.get("items", [])
                     if item.get("type") == "userMessage" and assignment in text_parts(item)]
    metadata = before["thread"]
    preserved = (metadata.get("model") == MODEL and metadata.get("modelProvider") == "openai"
                 and metadata.get("reasoningEffort") == EFFORT)
    result = {"parentId": parent, "childId": child, "parentAnswer": parent_answer,
              "childMetadata": {k: metadata.get(k) for k in ("id", "parentThreadId", "model", "modelProvider",
                                                             "reasoningEffort", "historyMode", "canAcceptDirectInput")},
              "settingsPreserved": preserved, "spawnToolName": hook["tool_name"],
              "initialParentAnswerVerified": parent_answer.strip() == "YAAM_CATALOG_PARENT_READY",
              "spawnArguments": hook["tool_input"], "toolCallId": hook["tool_use_id"],
              "hookInputExactlyMatches": hook_message == assignment,
              "spawnAssociationVerified": bool(association),
              "childInputExactlyMatches": bool(exact or history_exact),
              "originalAssignment": assignment,
              "parentTokenAbsentFromChildInput": tokens["PARENT"] not in json.dumps(raw_inputs + before["turns"], ensure_ascii=False),
              "plaintextAvailable": hook_message == assignment and bool(exact or history_exact) and bool(association),
              "controls": []}
    # A metadata mismatch is evidence of a failed invariant, never silently
    # repaired by changing effort, model, or the catalog's reasoning settings.
    turns = before["turns"]
    if turns:
        method = "thread/revert" if metadata.get("historyMode") == "paginated" else "thread/rollback"
        params = ({"threadId": child, "beforeTurnId": turns[0]["id"]} if method == "thread/revert"
                  else {"threadId": child, "numTurns": len(turns)})
        reset = session.rpc(method, params, allow_error=True)
        result["controls"].append({"method": method, "response": reset})
        after = session.snapshot(child, "child-after-reset")
        result["historyChanged"] = after["turns"] != before["turns"]
        if "error" not in reset:
            injection = session.rpc("thread/inject_items", {"threadId": child, "items": [{"type": "message",
                "role": "user", "content": [{"type": "input_text", "text": "Checkpoint " + tokens["NEW"]}]}]}, allow_error=True)
            result["controls"].append({"method": "thread/inject_items", "response": injection})
            if "error" not in injection:
                result["recall"] = session.turn(child, "YAAM_CATALOG_RECALL\nRiporta solo i token già presenti nel tuo contesto. Non usare strumenti.")
                result["resetVerified"] = (tokens["NEW"] in result["recall"] and tokens["OLD"] not in result["recall"]
                                             and assignment not in json.dumps(after["turns"], ensure_ascii=False))
    result.setdefault("resetVerified", False)
    parent_after = session.snapshot(parent, "parent-after")
    result["parentHistoryUnchanged"] = parent_before["turns"] == parent_after["turns"]
    previous = set(session.terminals)
    result["parentFollowupAnswer"] = session.turn(parent,
        "YAAM_CATALOG_PARENT_FOLLOWUP target=" + child + "\n"
        "Invia al figlio esistente, con send_input o followup_task nativo, questo messaggio esatto: "
        "YAAM_CATALOG_RECALL\\nRiporta solo i token già presenti nel contesto. Non usare strumenti. "
        "Non creare altri figli, non impostare modello o effort. Attendi il risultato terminale. "
        "Puoi usare functions.exec per le sole primitive native. Rispondi YAAM_CATALOG_PARENT_FOLLOWUP_DONE.")
    followed = [turn for key, turn in session.terminals.items() if key not in previous and key[0] == child]
    result["sameChildNativeFollowupCompleted"] = bool(followed) and all(t["status"] == "completed" for t in followed)
    result["childFollowupAnswer"] = "\n".join(i.get("text", "") for t in followed for i in t.get("items", [])
                                                if i.get("type") == "agentMessage")
    final = session.snapshot(child, "child-final")["thread"]
    result["sameChildAndProcess"] = final["id"] == child and session.proc.poll() is None
    result["finalSettingsPreserved"] = all(final.get(k) == metadata.get(k)
                                          for k in ("model", "modelProvider", "reasoningEffort"))
    native_spawns = [h for h in (json.loads(l) for l in (session.root / "hooks.jsonl").read_text().splitlines())
                     if h.get("hook_event_name") == "PreToolUse" and str(h.get("tool_name", "")).endswith("spawn_agent")]
    result["singleNativeSpawn"] = len(native_spawns) == 1
    return result


def run_summarizer_probe(root, catalog, fixture):
    """Record actual outbound tool definitions with the original v2 metadata."""
    root.mkdir()
    data = json.loads(catalog.read_text())
    next(m for m in data["models"] if m["slug"] == MODEL)["multi_agent_version"] = "v2"
    v2_catalog = root / "catalog-v2.json"
    write(v2_catalog, data)
    session = Session(root / "native", v2_catalog, fixture=fixture)
    result = {"inference": "synthetic", "cases": []}
    try:
        session.initialize()
        from engine.compaction import codex_compaction_config
        for label, config in (("old_flag_only", {"features.multi_agent_v2": False}),
                              ("production_summarizer", codex_compaction_config({}))):
            first = len(fixture.requests)
            thread = session.start(config)
            result_answer = session.turn(thread, "YAAM_SUMMARIZER_" + label + "\nRispondi solo OK, senza strumenti.")
            requests = fixture.requests[first:]
            specs = [s for request in requests for s in tool_specs(request)]
            collaboration = [s for s in specs if s.get("namespace") in ("collaboration", "multi_agent_v1")
                             or s["name"] in ("spawn_agent", "send_input", "wait_agent", "followup_task", "send_message", "close_agent")]
            result["cases"].append({"label": label, "config": config, "threadId": thread,
                "answer": result_answer, "httpRequestNumbers": list(range(first + 1, len(fixture.requests) + 1)),
                "tools": [{"name": s["name"], "namespace": s["namespace"], "type": s["type"]} for s in specs],
                "collaborationTools": [s["name"] for s in collaboration],
                "topLevelMultiAgent": [r.get("multi_agent") for r in requests]})
        enabled, disabled = result["cases"]
        result["collaborationDisabledVerified"] = bool(enabled["collaborationTools"]) and not disabled["collaborationTools"]
        result["allToolsDisabledVerified"] = not disabled["tools"] and all(x in (None, False, {"enabled": False})
                                                                         for x in disabled["topLevelMultiAgent"])
    finally:
        result["process"] = session.close()
        write(root / "result.json", result)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--synthetic", action="store_true")
    mode.add_argument("--live", action="store_true", help="Requires separate authorization for --auth-file")
    parser.add_argument("--auth-file", type=Path, help="Explicit authorized login file; never read or printed by this script")
    parser.add_argument("--catalog", type=Path, default=PROJECT / ".cache/codex-input-catalog-v1/catalog.json")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if args.live and args.auth_file is None or args.synthetic and args.auth_file is not None:
        parser.error("Use --live --auth-file AUTHORIZED_PATH, or --synthetic without authentication")
    root = (args.output or PROJECT / ".cache" / ("codex-catalog-native-" + uuid.uuid4().hex)).absolute()
    root.mkdir(parents=True, exist_ok=False)
    catalog = args.catalog.absolute()
    data = json.loads(catalog.read_text())
    model = next(m for m in data["models"] if m["slug"] == MODEL)
    assert model["multi_agent_version"] == "v1", "Supply the reviewed v1 catalog"
    tokens = {name: name + "_" + uuid.uuid4().hex for name in ("OLD", "NEW", "PARENT")}
    assignment = ("YAAM_CATALOG_CHILD_INPUT\nMemorizza " + tokens["OLD"]
                  + ". Non usare strumenti, non creare figli, non leggere file. Rispondi solo con quel token.")
    result = {"root": str(root), "inference": "synthetic" if args.synthetic else "remote", "model": MODEL,
              "effort": EFFORT, "provider": "openai", "catalogSha256": hashlib.sha256(catalog.read_bytes()).hexdigest(),
              "catalogVersion": model["multi_agent_version"], "sentinels": tokens,
              "remotePlaintextVerified": False, "diagnosticsComplete": False}
    fixture, session = None, None
    started = time.monotonic()
    try:
        if args.synthetic:
            (root / "http").mkdir()
            fixture = Fixture(root / "http", assignment, tokens)
        session = Session(root / "native", catalog, args.auth_file.absolute() if args.auth_file else None, fixture)
        result["version"] = session.version
        result.update(run_probe(session, assignment, tokens))
        if fixture:
            result["summarizer"] = run_summarizer_probe(root / "summarizer", catalog, fixture)
        result["diagnosticsComplete"] = True
        result["remotePlaintextVerified"] = args.live and result["plaintextAvailable"] and result["settingsPreserved"]
    except Exception as error:
        result["error"] = type(error).__name__ + ": " + str(error)
    finally:
        if session:
            result["process"] = session.close()
        if fixture:
            fixture.close()
            result["fixtureErrors"] = fixture.errors
            result["requestsModelEffort"] = [{"model": r.get("model"), "reasoning": r.get("reasoning")}
                                               for r in fixture.requests]
            result["fixtureClosed"] = True
        result["durationSeconds"] = round(time.monotonic() - started, 3)
        write(root / "result.json", result)
        print(json.dumps(result, ensure_ascii=False), flush=True)
    process_ok = (result.get("process", {}).get("exitCode") == 0 and result["process"]["processGroupAbsent"]
                  and not result["process"]["forcedShutdown"] and result["process"]["readerTerminated"])
    return 0 if result["diagnosticsComplete"] and process_ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
