"""Real installed CLI + production YAAM engine, controlled Responses endpoint.

One native v1 child, authenticated child MCPs, exact assignment, immutable
creation grants, two production NativeContextControl resets and parent followup.
No user credentials, other chats or active YAAM processes are read or changed.
"""
import argparse
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import time
import traceback
import uuid
from unittest.mock import patch

PROJECT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT))
from scripts.probe_codex_catalog_native import Fixture, text_parts, write


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    root = (args.output or PROJECT / ".cache" / ("codex-v1-engine-" + uuid.uuid4().hex)).resolve()
    root.mkdir(parents=True, exist_ok=False)
    home, work, temp, http = [root / p for p in ("source-home", "work", "tmp", "http")]
    for path in (home, work, temp, http):
        path.mkdir()
    for key in list(os.environ):
        if key.startswith("YAAM_") or key in ("CODEX_HOME", "OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_AUTH_TOKEN", "OPENAI_BASE_URL"):
            del os.environ[key]
    os.environ.update(CODEX_HOME=str(home), TMPDIR=str(temp), GROK_HOME=str(root / "empty-grok"),
                      CLAUDE_CONFIG_DIR=str(root / "empty-claude"), CODEX_API_KEY="synthetic-local-only")
    bundled = subprocess.run(["codex", "debug", "models", "--bundled"], cwd=work, text=True,
                             capture_output=True, timeout=30, check=True)
    catalog_path = home / "bundled-models.json"
    catalog_path.write_text(bundled.stdout)
    tokens = {key: key + "_" + uuid.uuid4().hex for key in ("OLD", "SUMMARY1", "SUMMARY2", "PRIVATE")}
    assignment = ("[YAAM task title] Verifica input e scope\nYAAM_V1_CHILD_INITIAL\nMemorizza " + tokens["OLD"]
                  + ". Usa solo get_conversation_scope, list_tasks, create_task, read_authorized_file "
                  "per la verifica assegnata. Nessun figlio, messaggio o file aggiuntivo. Restituisci il token.")
    parent_id = "fixture-parent-" + uuid.uuid4().hex[:12]
    birth_grant, later_grant = work / "birth-grant.txt", work / "later-parent-only.txt"
    birth_grant.write_text("BIRTH_GRANT")
    from engine.project_layout import chat_file
    parent_path = chat_file(work, parent_id)
    parent_path.parent.mkdir(parents=True)
    parent_doc = {"id": parent_id, "messages": [{"role": "user", "content": tokens["PRIVATE"]}],
                  "tasks": [{"id": "parent-only", "text": "PARENT_TASK", "done": False}]}
    write(parent_path, parent_doc)
    result, processes, events, requests, replies, controls, owners = {}, [], [], [], {}, [], []

    class EngineFixture(Fixture):
        def answer(self, body, number):
            inputs = body.get("input", [])
            users = ["\n".join(text_parts(item)) for item in inputs if item.get("role") == "user"]
            user = next((u for u in reversed(users) if "YAAM_V1_" in u), "")
            calls = [item.get("input", "") for item in inputs if item.get("type") == "custom_tool_call"]
            def execute(code):
                return {"type": "custom_tool_call", "id": f"ctc_{number}", "call_id": f"call_{number}",
                        "name": "exec", "namespace": "functions", "input": code, "status": "completed"}
            def done(text):
                return {"type": "message", "id": f"msg_{number}", "role": "assistant", "status": "completed",
                        "phase": "final_answer", "content": [{"type": "output_text", "text": text, "annotations": []}]}
            lookup = 'const call = (suffix,args) => tools[ALL_TOOLS.find(t => t.name.endsWith("__"+suffix)).name](args); '
            if "YAAM_V1_PARENT_FOLLOWUP" in user:
                if not any("V1_FOLLOWUP" in code for code in calls):
                    return execute('/* V1_FOLLOWUP */ ' + lookup
                        + 'text(await call("send_input",' + json.dumps({"target": result["childId"], "message": "YAAM_V1_RECALL"}) + ')); '
                        + 'text(await call("wait_agent",' + json.dumps({"targets": [result["childId"]], "timeout_ms": 10000}) + ')); '
                        + 'text(await call("resolve_subagent",' + json.dumps({"agent_id": result["childId"], "result_summary": "Two context resets verified"}) + '));')
                return done("YAAM_V1_FOLLOWUP_DONE")
            if "YAAM_V1_CHILD_INITIAL" in user:
                if not any("V1_CHILD_SCOPES" in code for code in calls):
                    return execute('/* V1_CHILD_SCOPES */ ' + lookup
                        + 'text({scope:await call("get_conversation_scope",{})}); text({tasks:await call("list_tasks",{})}); '
                        + 'const created=await call("create_task",{text:"CHILD_TASK"}); text({created}); '
                        + 'const data=created.structuredContent || JSON.parse(created.content.find(p=>p.type==="text").text); '
                        + 'text(await call("complete_task",{task_id:data.task.id})); '
                        + 'text({denial:await call("read_authorized_file",' + json.dumps({"path": str(parent_path)}) + ')});')
                return done(tokens["OLD"])
            if "YAAM_V1_PARENT_INITIAL" in user:
                if not any("V1_PARENT_SPAWN" in code for code in calls):
                    return execute('/* V1_PARENT_SPAWN */ ' + lookup
                        + 'text({parentTasks:await call("list_tasks",{})}); '
                        + 'const child=await call("spawn_agent",' + json.dumps({"message": assignment, "fork_context": False}) + '); '
                        + 'text({child}); text(await call("report_subagent_name",{agent_id:child.agent_id,title:"Verifica input e scope",task_summary:"Verifica incarico nativo e isolamento"})); '
                        + 'text(await call("wait_agent",{targets:[child.agent_id],timeout_ms:10000})); '
                        + 'text(await call("read_subagent",{agent_id:child.agent_id})); '
                        + 'text(await call("resolve_subagent",{agent_id:child.agent_id,result_summary:"Initial child completed"}));')
                return done("YAAM_V1_READY")
            if "YAAM_V1_RECALL" in user:
                if not any("V1_LATER_DENY" in code for code in calls):
                    return execute('/* V1_LATER_DENY */ ' + lookup
                        + 'text(await call("read_authorized_file",' + json.dumps({"path": str(later_grant)}) + '));')
                visible = json.dumps(inputs)
                return done(" ".join(token for key, token in tokens.items() if token in visible))
            return done("CHECKPOINT")

    fixture = EngineFixture(http, assignment, tokens)
    (home / "config.toml").write_text(
        'model_catalog_json=' + json.dumps(str(catalog_path)) + '\nopenai_base_url=' + json.dumps(fixture.url)
        + '\nmodel_provider="openai"\nmodel="gpt-6-astra"\nmodel_reasoning_effort="ultra"\n'
          'cli_auth_credentials_store="file"\nproject_root_markers=[]\n[features]\nhooks=true\n'
          'memories=false\nskip_host_skill_discovery=true\nenable_request_compression=false\n[analytics]\nenabled=false\n')
    from engine import codex_permissions, permission_rpc, native_subagent_control
    from engine.chat_isolation import chat_isolation, current_scope, update_live_scope
    from engine.chat_scope import build_chat_scope
    from engine.chat_task_mcp import task_scope
    from engine.providers import run_llm_cli
    from engine.subagent_capabilities import provider_identity
    from engine.subagent_name_mcp import naming_scope
    from engine.subagent_scope import find_native_snapshot
    config = {"conversationId": parent_id, "provider": "openai", "model": "gpt-6-astra", "effort": "ultra",
              "permissionMode": "openai:never:danger-full-access:user"}
    scope = build_chat_scope(config, work)
    scope.setdefault("external_files", []).append(str(birth_grant))
    if isinstance(scope.get("derived_scope"), dict):
        scope["derived_scope"].setdefault("external_files", []).append(str(birth_grant))
    write(root / "scope.json", scope)
    base_process = permission_rpc.JSONLineProcess
    class RecordingProcess(base_process):
        def __enter__(self):
            value = super().__enter__()
            processes.append(self)
            result["pid"] = self.proc.pid
            write(root / "command.json", self.argv)
            return value
        def send(self, value):
            requests.append(value)
            return super().send(value)
        def _read_stdout(self, stream):
            def recorded():
                for line in stream:
                    with (root / "events.jsonl").open("a") as out:
                        out.write(line)
                    value = json.loads(line)
                    events.append(value)
                    if "id" in value and not value.get("method"):
                        replies[value["id"]] = value
                    yield line
            return super()._read_stdout(recorded())
        def __exit__(self, *args):
            try:
                return super().__exit__(*args)
            finally:
                result["cliExitCode"] = self.proc.returncode
                result["shutdownForced"] = self.shutdown_forced
                (root / "stderr.log").write_text(self.stderr_text())

    base_bind = native_subagent_control.bind_native_controls
    def record_bind(*args):
        owner = base_bind(*args)
        owners.append(owner)
        return owner
    base_hook = codex_permissions.install_file_access_hook
    hook_wrapper = root / "record_hook.py"
    hook_wrapper.write_text('import json,subprocess,sys\nraw=sys.stdin.read()\n'
        'run=subprocess.run(sys.argv[2:],input=raw,text=True,capture_output=True)\n'
        'with open(sys.argv[1],"a") as out: out.write(json.dumps({"input":json.loads(raw),"stdout":run.stdout,"stderr":run.stderr,"exitCode":run.returncode})+"\\n")\n'
        'sys.stdout.write(run.stdout)\nsys.stderr.write(run.stderr)\nsys.exit(run.returncode)\n')
    def record_hook(env):
        path = base_hook(env)
        data = json.loads(Path(path).read_text())
        for entries in data["hooks"].values():
            for entry in entries:
                for hook in entry["hooks"]:
                    hook["command"] = shlex.join([sys.executable, "-I", "-B", str(hook_wrapper), str(root / "hooks.jsonl"), *shlex.split(hook["command"])])
        write(Path(path), data)
        return path

    class LiveSession:
        completed = True
        request_id = "fixture-request"
        payload = {}
        subagent_notifications = []
        def __init__(self):
            self.scope, self.cwd, self.round = scope, str(work), 0
        def event(self, value):
            controls.append(value)
        def complete_turn(self, value):
            result.setdefault("parentResults", []).append(value)
        def activate_followup(self, *_args, **_kwargs):
            pass
        def accepted_followup(self, *_args):
            pass
        def poll_followup(self):
            return None
        def wait_followup(self, timeout, on_idle):
            if self.round:
                return None
            self.round += 1
            owner = owners[0]
            def pump(predicate, seconds=45):
                deadline = time.monotonic() + seconds
                while not predicate():
                    assert time.monotonic() < deadline, "Native smoke deadline"
                    assert on_idle(), "Original app-server exited"
                    time.sleep(.01)
                on_idle()
            def rpc(method, params):
                identity = "probe-" + uuid.uuid4().hex
                owner.process.send({"id": identity, "method": method, "params": params})
                pump(lambda: identity in replies)
                assert "error" not in replies[identity], replies[identity]
                return replies[identity]["result"]
            def history(thread, label):
                value = rpc("thread/turns/list", {"threadId": thread, "sortDirection": "asc", "itemsView": "full", "limit": 100})
                assert not value.get("nextCursor"), "Unexpectedly long fixture history"
                write(root / (label + ".json"), value)
                return value
            def turn(thread):
                value = rpc("turn/start", {"threadId": thread, "input": [{"type": "text", "text": "YAAM_V1_RECALL"}]})
                def observed():
                    return next((e["params"]["turn"] for e in events if e.get("method") == "turn/completed"
                                 and e["params"]["threadId"] == thread and e["params"]["turn"]["id"] == value["turn"]["id"]), None)
                pump(observed)
                terminal = observed()
                assert terminal["status"] == "completed", terminal
                return "\n".join(i.get("text", "") for i in terminal.get("items", []) if i.get("type") == "agentMessage")
            child_ids = {receiver for e in events for receiver in e.get("params", {}).get("item", {}).get("receiverThreadIds", [])
                         if e.get("params", {}).get("item", {}).get("tool") == "spawnAgent"}
            assert len(child_ids) == 1, child_ids
            child_id = result["childId"] = next(iter(child_ids))
            parent = result["parentId"] = owner.state["codex_thread_id"]
            child = owner._child(child_id)
            result["inputCapture"] = child.input_capture
            assert child.original_input == assignment
            assert child.input_capture["availability"] == "available"
            snapshot = find_native_snapshot(current_scope(), child_id)
            assert snapshot and snapshot["model"] == config["model"] and snapshot["effort"] == config["effort"]
            write(root / "child-scope-before.json", snapshot)
            scope_before = json.dumps(snapshot, sort_keys=True)
            assert str(birth_grant) in snapshot["scope"]["external_files"]
            later_grant.write_text("LATER_GRANT")
            updated_scope = current_scope()
            updated_scope.setdefault("external_files", []).append(str(later_grant))
            if isinstance(updated_scope.get("derived_scope"), dict):
                updated_scope["derived_scope"].setdefault("external_files", []).append(str(later_grant))
            update_live_scope(updated_scope)
            from engine.chat_access import effective_scope
            from engine.file_access import Policy
            assert Policy(effective_scope(current_scope())).can_read(str(later_grant))
            parent_before = history(parent, "parent-before")
            metadata = rpc("thread/read", {"threadId": child_id, "includeTurns": False})["thread"]
            result["childMetadata"] = {k: metadata.get(k) for k in ("id", "model", "modelProvider", "reasoningEffort", "historyMode", "canAcceptDirectInput")}
            assert metadata["historyMode"] == "paginated" and metadata["canAcceptDirectInput"] is True
            assert metadata["model"] == config["model"] and metadata["reasoningEffort"] == config["effort"]
            for number in (1, 2):
                key = "SUMMARY" + str(number)
                identity = "reset-" + str(number)
                checkpoint = "YAAM_V1_CHECKPOINT Unico token corrente: " + tokens[key] + ". Non usare strumenti."
                owner.context.dispatch({"controlId": identity, "reason": "compaction", "context": checkpoint, "agentId": child_id})
                pump(lambda: any(c.get("controlId") == identity for c in controls))
                outcome = next(c["result"] for c in controls if c.get("controlId") == identity)
                result[identity] = outcome
                assert outcome.get("ok") and outcome.get("contextReplaced"), outcome
                after = history(child_id, "child-after-" + identity)
                encoded = json.dumps(after)
                assert tokens[key] in encoded and tokens["OLD"] not in encoded and tokens["PRIVATE"] not in encoded
                if number == 2:
                    assert tokens["SUMMARY1"] not in encoded
                answer = turn(child_id)
                result[identity + "Recall"] = answer
                assert answer == tokens[key], answer
                assert history(parent, "parent-after-" + identity) == parent_before
                assert json.dumps(find_native_snapshot(current_scope(), child_id), sort_keys=True) == scope_before
            result["staticSnapshotVerified"] = True
            result["parentHistoryUnchanged"] = True
            result["twoSameChildResetsVerified"] = True
            return {"message": "YAAM_V1_PARENT_FOLLOWUP", "automatic": True}

    started = time.monotonic()
    try:
        with ExitStack() as stack:
            stack.enter_context(patch.object(permission_rpc, "JSONLineProcess", RecordingProcess))
            stack.enter_context(patch.object(native_subagent_control, "bind_native_controls", record_bind))
            stack.enter_context(patch.object(codex_permissions, "install_file_access_hook", record_hook))
            stack.enter_context(chat_isolation(scope))
            stack.enter_context(provider_identity("openai", config["model"], config["effort"], config["permissionMode"], []))
            names = stack.enter_context(naming_scope(scope=scope, config=config))
            stack.enter_context(task_scope(parent_doc["tasks"], lambda values: None))
            result["engine"] = run_llm_cli("openai", config["model"], config["effort"],
                "YAAM_V1_PARENT_INITIAL\nPrivate parent token: " + tokens["PRIVATE"], str(work), 120000,
                mcps=[], permission_mode=config["permissionMode"], live_session=LiveSession(), on_subagent=lambda values: None)
            result["records"] = names.records()
            final = owners[0]._child(result["childId"])
            result["finalChildAnswer"] = final.transcript.answer_text()
            assert result["engine"]["code"] == 0, result["engine"]
            assert result["engine"]["output"] == "YAAM_V1_FOLLOWUP_DONE"
            assert final.transcript.answer_text().strip().endswith(tokens["SUMMARY2"])
            result["parentNativeFollowupVerified"] = True
            mcp = [(e["params"]["threadId"], e["params"]["item"]) for e in events
                   if e.get("method") == "item/completed" and e.get("params", {}).get("item", {}).get("type") == "mcpToolCall"]
            child_calls = [i for thread, i in mcp if thread == result["childId"]]
            parent_calls = [i for thread, i in mcp if thread == result["parentId"]]
            assert all(isinstance(i.get("arguments", {}).get("_yaam_call_ticket"), str) for i in child_calls)
            assert any(i.get("tool") == "list_tasks" and i["result"]["structuredContent"]["tasks"] == [] for i in child_calls)
            assert any(i.get("tool") == "list_tasks" and i["result"]["structuredContent"]["tasks"][0]["id"] == "parent-only" for i in parent_calls)
            assert any(i.get("tool") == "complete_task" and i.get("status") == "completed" for i in child_calls)
            for denied_path in (parent_path, later_grant):
                assert any(i.get("tool") == "read_authorized_file" and i["arguments"].get("path") == str(denied_path)
                           and i["status"] == "failed" and "outside the current chat" in json.dumps(i["result"]) for i in child_calls)
            result["authenticatedMcpIsolationVerified"] = True
            result["laterParentGrantDeniedByChildMcp"] = True
    except BaseException as error:
        result["error"] = str(error)
        (root / "exception.txt").write_text(traceback.format_exc())
    finally:
        fixture.close()
        result.update(root=str(root), inference="synthetic", durationSeconds=round(time.monotonic() - started, 3),
                      fixtureErrors=fixture.errors, configuredEffort="ultra", tokens=tokens, assignment=assignment)
        result["wireSettings"] = [{"model": req.get("model"), "effort": req.get("reasoning", {}).get("effort")}
                                  for req in fixture.requests]
        result["liveOwnedPids"] = [p.proc.pid for p in processes if p.proc.poll() is None]
        result["processGroupsAbsent"] = True
        for proc in processes:
            try:
                os.killpg(proc.proc.pid, 0)
                result["processGroupsAbsent"] = False
            except ProcessLookupError:
                pass
        result["passed"] = bool(not result.get("error") and not result["liveOwnedPids"]
                                and result["processGroupsAbsent"] and result.get("parentNativeFollowupVerified"))
        write(root / "requests.json", requests)
        write(root / "controls.json", controls)
        write(root / "result.json", result)
    print(json.dumps({k: result.get(k) for k in ("root", "passed", "pid", "cliExitCode", "shutdownForced", "error", "durationSeconds", "processGroupsAbsent")}), flush=True)
    return 0 if result["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
