"""Cold starts, review order and idle retention through the engine's stdio entry point."""
import contextlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch


def peer(mode, root):
    from urllib.request import Request, urlopen

    def log(event):
        with (root / "peer.jsonl").open("a") as stream:
            stream.write(json.dumps([os.getpid(), time.monotonic(), event]) + "\n")

    def emit(message):
        print(json.dumps(message), flush=True)

    def bridge(route, **body):
        url = os.environ["YAAM_SUBAGENT_NAME_URL"].rsplit("/", 1)[0] + "/" + route
        req = Request(url, data=json.dumps(body).encode(), headers={
            "Authorization": "Bearer " + os.environ["YAAM_SUBAGENT_NAME_TOKEN"]})
        with urlopen(req, timeout=3) as response:
            return json.load(response)

    def finish_child(child):
        emit({"type": "system", "subtype": "task_notification", "task_id": child,
              "tool_use_id": child, "status": "completed", "result": "Verified " + child})

    log("start")
    turn = 0
    sid = "parent-cli"
    for line in sys.stdin:
        event = json.loads(line)
        if event["type"] == "control_request":
            emit({"type": "control_response", "response": {"request_id": event["request_id"],
                  "subtype": "success", "response": {}}})
            if event["request"]["subtype"] == "interrupt" and mode == "queue":
                emit({"type": "result", "user_message_uuid": checkpoint, "is_error": False, "session_id": sid})
            continue
        if event["type"] != "user":
            continue
        turn += 1
        prompt = event["message"]["content"]
        if mode == "queue":
            if prompt == "/clear":
                emit({"type": "conversation_reset", "trigger": "clear", "session_id": sid})
                sid = "after-clear"
                emit({"type": "result", "local_command": "clear", "is_error": False,
                      "user_message_uuid": event["uuid"], "session_id": sid})
                continue
            if event.get("uuid") and "COMMITTED-CHECKPOINT" in prompt:
                checkpoint = event["uuid"]
                emit({"type": "system", "subtype": "task_started", "task_type": "local_agent",
                      "task_id": "checkpoint-child", "description": "Check checkpoint"})
                finish_child("checkpoint-child")
                emit({**event, "isReplay": True})
                continue
            if "[YAAM subagent state changes]" in prompt and '"status": "waiting"' in prompt:
                log("notification-start")
                until = time.monotonic() + 8
                while not (root / "release-review").exists() and time.monotonic() < until:
                    time.sleep(.01)
                bridge("read", agent_id="checkpoint-child")
                bridge("resolve", agent_id="checkpoint-child", result_summary="Parent verified checkpoint output.")
            elif "QUEUED-INPUT-" in prompt:
                import re
                assert event["session_id"] == sid == "after-clear"
                log(re.search(r"QUEUED-INPUT-\d+", prompt).group())
            emit({"type": "system", "subtype": "init", "session_id": sid})
            emit({"type": "result", "uuid": str(turn), "session_id": sid, "is_error": False, "result": "response"})
            continue
        if "[YAAM parent recovery]" in prompt:
            assert "PRIVATE-NEW-REQUEST" not in prompt
            assert event.get("uuid"), "A recovery review needs a native input UUID"
            for unrelated in ({}, {"user_message_uuid": "different-input"}):
                emit({"type": "result", "session_id": "parent-cli", "is_error": False,
                      "result": "unrelated internal turn", **unrelated})
            log("review")
            if mode != "skip":
                for item in bridge("summaries")["summaries"]:
                    if item.get("needsReview"):
                        record = bridge("read", agent_id=item["id"])
                        evidence = "Verified maint-child" if mode.startswith("maintenance") else "Check"
                        assert any(evidence in row["content"] for row in record["messages"])
                        if mode not in ("read-only", "maintenance-read-only"):
                            bridge("resolve", agent_id=item["id"], result_summary="The assignment is no longer needed.")
                        log("reviewed-" + item["id"])
        elif "PRIVATE-NEW-REQUEST" in prompt:
            log("delivered")
        elif mode.startswith("maintenance") and turn == 1:
            emit({"type": "system", "subtype": "task_started", "task_type": "local_agent",
                  "task_id": "maint-child", "description": "Check maintenance"})
            finish_child("maint-child")
            log("resume-confirmed")
            until = time.monotonic() + 6
            while not (root / "received-followup").exists() and time.monotonic() < until:
                time.sleep(.01)
            assert (root / "received-followup").exists(), "Follow-up must arrive inside the maintenance turn"
        elif "[YAAM subagent state changes]" in prompt:
            changes = json.loads(prompt.split("[YAAM subagent state changes]\n", 1)[1].splitlines()[0])
            for change in changes:
                if change["status"] == "waiting":
                    child = change["id"]
                    record = bridge("read", agent_id=child)
                    assert "Verified " + child in json.dumps(record)
                    bridge("resolve", agent_id=child, result_summary="Parent checked the requested result.")
                    log("resolved-" + child)
        else:
            log("assignment")
            for child in ("first-child", "last-child"):
                emit({"type": "assistant", "message": {"id": "start-" + child, "content": [
                    {"type": "tool_use", "id": child, "name": "Agent", "input": {
                        "description": "Check " + child, "prompt": "Check " + child, "run_in_background": True}}]}})
            if mode in ("normal", "watchdog"):
                last_delay = 2.8 if mode == "watchdog" else .75
                for delay, child in ((.25, "first-child"), (last_delay, "last-child")):
                    threading.Timer(delay, finish_child, args=(child,)).start()
            elif mode == "crash":
                os._exit(23)
            elif mode in ("stop", "app-crash", "index-crash"):
                continue
        emit({"type": "result", "uuid": "result-" + str(turn), "session_id": "parent-cli",
              **({"user_message_uuids": [event["uuid"]]} if event.get("uuid") else {}),
              "is_error": mode == "error", "result": "fixture response"})


def engine(mode, root):
    from engine.chat import main
    from engine.chat_interactions import ChatInteractions
    from engine.references_mcp import ReplyReferences
    from engine.subagent_name_mcp import current_bridge
    from engine.subagent_store import child_id
    from tests.mcp_inject_util import OfflinePeer

    class LifecyclePeer(OfflinePeer):
        def receive(self, timeout=0.1):
            return self.with_sources(super().receive(timeout))

        def poll(self):
            return self.with_sources(super().poll())

        @staticmethod
        def with_sources(event):
            # Only a child that actually replied in this scripted scenario
            # declares its own empty sources. Do not pre-populate other tasks.
            if event and event.get("subtype") == "task_notification" and event.get("status") == "completed":
                names = current_bridge()
                identity = child_id(names.scope, {"id": event["task_id"]})
                receipt = ReplyReferences()
                receipt.record([])
                with names.lock:
                    names.child_references[identity] = receipt
            return event

    def process(argv, cwd, timeout_ms=0, extra_env=None):
        return LifecyclePeer([sys.executable, __file__, "peer", mode, str(root)], cwd, 3000,
                             {**(extra_env or {}), **current_bridge().spec()["env"]})

    receive = ChatInteractions.receive_message
    def receive_observed(interactions, *args, **kwargs):
        item = receive(interactions, *args, **kwargs)
        if item and item.get("type") == "followup":
            if mode == "queue":
                (root / "release-review").touch()
            elif mode.startswith("maintenance"):
                (root / "received-followup").touch()
        return item

    from engine import subagent_store
    write_native = subagent_store._write_native

    def persist(scope, record, session, path):
        if mode == "index-crash" and record["id"] == "last-child":
            os._exit(27)
        return write_native(scope, record, session, path)

    with patch.object(subagent_store, "_write_native", side_effect=persist), \
         patch.object(ChatInteractions, "receive_message", receive_observed), \
         patch("engine.providers.resolve_binary", return_value=sys.executable), \
         patch("engine.mcp_inject.llm_mcp", return_value=contextlib.nullcontext(([], {}))), \
         patch("engine.permission_clis.JSONLineProcess", side_effect=process):
        return main()


class ParentLifecycleTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()

    def run_engine(self, mode, *, automatic=False):
        from engine.project_layout import chat_dir
        prompt = "PRIVATE-NEW-REQUEST" if mode in ("recover", "skip", "read-only") else "Start delegated checks"
        payload = dict(requestId="turn-" + mode, conversationId="parent", cwd=str(self.root),
                       prompt=prompt, provider="claude", model="fixture", idleTimeoutMs=30, liveSession=True)
        if automatic:
            payload.update(sourceQueueEntryId="mail", linkedChatReply=True)
        if mode.startswith("maintenance"):
            payload["checkpointMaintenance"] = True
        home = self.root / "home"
        home.mkdir(exist_ok=True)
        env = {k: os.environ[k] for k in ("PATH", "SYSTEMROOT", "TMPDIR") if k in os.environ}
        env.update(HOME=str(home), USERPROFILE=str(home), PYTHONPATH=str(Path(__file__).resolve().parents[1]),
                   PYTHONDONTWRITEBYTECODE="1")
        with tempfile.TemporaryFile(mode="w+") as output, subprocess.Popen(
                [sys.executable, __file__, "engine", mode, str(self.root)],
                stdin=subprocess.PIPE, stdout=output, stderr=subprocess.PIPE, text=True,
                cwd=self.root, env=env) as process:
            try:
                process.stdin.write(json.dumps(payload) + "\n")
                process.stdin.flush()
                if mode.startswith("maintenance"):
                    until = time.monotonic() + 8
                    while time.monotonic() < until:
                        if (self.root / "peer.jsonl").exists() and any(row[2] == "resume-confirmed" for row in self.log()):
                            break
                        time.sleep(.01)
                    followup = {**payload, "requestId": "new-user", "prompt": "PRIVATE-NEW-REQUEST"}
                    followup.pop("checkpointMaintenance")
                    process.stdin.write(json.dumps({"type": "followup", "payload": followup}) + "\n")
                    process.stdin.flush()
                if mode in ("stop", "app-crash"):
                    index = chat_dir(self.root, "parent") / "subagent-index.json"
                    until = time.monotonic() + 8
                    while time.monotonic() < until:
                        if index.exists() and "last-child" in json.loads(index.read_text())["agents"]:
                            break
                        time.sleep(.02)
                    else:
                        self.fail("The engine did not persist both running children")
                    if mode == "stop":
                        process.terminate()
                    else:
                        process.kill()
                # Keep the input open through the idle grace. communicate() would send EOF.
                process.wait(timeout=12)
            except subprocess.TimeoutExpired:
                output.seek(0)
                self.fail(f"{mode} timed out: {self.log()!r}\n{output.read()[-4000:]}")
            finally:
                if process.poll() is None:
                    process.kill()
                _, stderr = process.communicate(timeout=4)
            output.seek(0)
            stdout = output.read()
            self.assertTrue(stdout.strip(), stderr)
            return process.returncode, [json.loads(line) for line in stdout.splitlines()]

    def log(self):
        return [json.loads(line) for line in (self.root / "peer.jsonl").read_text().splitlines()]

    def test_same_cli_outlives_grace_until_both_children_are_reviewed(self):
        code, events = self.run_engine("normal")
        self.assertEqual(code, 0, events[-3:])
        rows = self.log()
        self.assertEqual(len({row[0] for row in rows}), 1)
        self.assertEqual([row[2] for row in rows], ["start", "assignment", "resolved-first-child", "resolved-last-child"])
        self.assertGreater(rows[-1][1] - rows[-2][1], .15)
        for child in ("first-child", "last-child"):
            states = [item["status"] for event in events if event["type"] == "subagent_notification"
                      for item in event["events"] if item["id"] == child]
            self.assertEqual(states, ["running", "waiting", "completed"])

    def check_interrupted(self, mode):
        code, events = self.run_engine(mode)
        self.assertNotEqual(code, 0, events[-3:])
        self.assertEqual([row[2] for row in self.log()], ["start", "assignment"])
        for child in ("first-child", "last-child"):
            states = [item["status"] for event in events if event["type"] == "subagent_notification"
                      for item in event["events"] if item["id"] == child]
            if mode not in ("app-crash", "index-crash"):
                self.assertEqual(states, ["running", "waiting" if mode == "stop" else "failed"])
        self.assertNotEqual(self.run_engine("recover", automatic=True)[0], 0)
        self.assertEqual(len(self.log()), 2, "An automatic envelope must not start the native CLI")
        self.assertNotEqual(self.run_engine("skip")[0], 0)
        self.assertNotIn("delivered", [row[2] for row in self.log()])
        code, events = self.run_engine("recover")
        self.assertEqual(code, 0, events[-3:])
        tail = [row[2] for row in self.log()][-5:]
        self.assertEqual(tail[:2], ["start", "review"])
        self.assertCountEqual(tail[2:4], ["reviewed-first-child", "reviewed-last-child"])
        self.assertEqual(tail[-1], "delivered")

    def test_read_only_after_cold_start_keeps_user_message_held(self):
        self.run_engine("error")
        code, events = self.run_engine("read-only")
        self.assertNotEqual(code, 0)
        self.assertIn("A parent decision is required", json.dumps(events))
        self.assertNotIn("delivered", [row[2] for row in self.log()])

    def test_first_maintenance_followup_waits_for_its_own_native_recovery_result(self):
        code, events = self.run_engine("maintenance")
        self.assertEqual(code, 0, events[-3:])
        self.assertEqual([row[2] for row in self.log()],
                         ["start", "resume-confirmed", "review", "reviewed-maint-child", "delivered"])
        user = [e for e in events if e.get("requestId") == "new-user" and e["type"] == "result"
                and not e["result"].get("subagentNotification")]
        self.assertEqual(len(user), 1)
        self.assertTrue(user[0]["result"]["ok"])
        ack, = [e for e in events if e["type"] == "followup_ack" and e.get("requestId") == "new-user"]
        self.assertTrue(ack["accepted"])
        self.assertGreater(events.index(ack), next(i for i, e in enumerate(events) if e["type"] == "subagent_resolution"))

    def test_first_maintenance_followup_needs_a_decision_after_read(self):
        code, events = self.run_engine("maintenance-read-only")
        self.assertNotEqual(code, 0)
        ack, = [e for e in events if e["type"] == "followup_ack" and e.get("requestId") == "new-user"]
        self.assertFalse(ack["accepted"])
        self.assertNotIn("deliveryUncertain", ack)
        self.assertIn("A parent decision is required", json.dumps(events))
        self.assertNotIn("delivered", [row[2] for row in self.log()])

    def test_explicit_stop_requires_new_user_input(self):
        self.check_interrupted("stop")

    def test_provider_failure_requires_new_user_input(self):
        self.check_interrupted("error")

    def test_native_crash_requires_new_user_input(self):
        self.check_interrupted("crash")

    def test_abrupt_engine_exit_recovers_index_before_transcript_save(self):
        self.check_interrupted("app-crash")

    def test_crash_during_first_child_snapshot_recovers_assignment_from_seed(self):
        self.check_interrupted("index-crash")

    def test_queued_user_input_receives_explicit_rejection_if_review_fails(self):
        from engine.live_chat import LiveChatSession
        from types import SimpleNamespace
        sent = []
        live = LiveChatSession({"requestId": "previous"}, SimpleNamespace(), sent.append, None)
        live.boundary_followups.append({"type": "followup", "payload": {"requestId": "queued"}})
        live.finish({"code": 1, "errorKey": "review failed"})
        acks = [event for event in sent if event["type"] == "followup_ack"]
        self.assertEqual(len(acks), 1)
        self.assertEqual(acks[0]["requestId"], "queued")
        self.assertIs(acks[0]["accepted"], False)
        self.assertNotIn("deliveryUncertain", acks[0])

    def test_recovery_requires_a_reviewed_decision_for_each_child_and_the_owning_turn(self):
        from engine.subagent_name_mcp import naming_scope
        from engine.subagents import SubagentHub
        with naming_scope() as names:
            hub = SubagentHub()
            first = hub.ensure("resume", prompt="Work")
            hub.complete(first.id, failed=True, error="Interrupted")
            second = hub.ensure("choice", prompt="Select format")
            hub.complete(second.id, output="Which output format do you want?")
            names.read(first.id)
            names.prepare_request("Private message", {"requestId": "user"})
            with self.assertRaisesRegex(ValueError, "Read all"):
                names.wait_for_user(second.id, "Choose the output format")
            names.read(first.id)
            names.read(second.id)
            with self.assertRaisesRegex(ValueError, "no outstanding request"):
                names.wait_for_user(first.id, "Just wait")
            names.wait_for_user(second.id, "Please choose CSV or JSON.")
            self.assertIsNone(names.reviewed_request("previous-turn"))
            with self.assertRaisesRegex(ValueError, "decision is required"):
                names.reviewed_request("user")
            hub.record_input(first.id, "Resume the interrupted check", sender="parent")
            message = names.reviewed_request("user")
            self.assertIn("Private message", message)
            self.assertIn("Please choose CSV or JSON.", message)
            self.assertTrue(hub.has_unresolved())

    def test_review_covers_contiguous_pages_and_expires_when_inputs_or_results_change(self):
        from engine.subagent_name_mcp import naming_scope
        from engine.subagents import SubagentHub
        with naming_scope() as names:
            hub = SubagentHub()
            child = hub.ensure("child", prompt="Check the result")
            hub.complete(child.id, output="Original result")
            summary = "Parent verified the result elsewhere."
            names.read(child.id, offset=1, limit=1)
            with self.assertRaisesRegex(ValueError, "Read all current pages"):
                names.resolve(child.id, summary)
            names.read(child.id, offset=0, limit=1)
            with self.assertRaisesRegex(ValueError, "Read all current pages"):
                names.resolve(child.id, summary)
            names.read(child.id, offset=1)
            hub.record_input(child.id, "Additional check", sender="user")
            hub.complete(child.id, failed=True, error="New failure")
            with self.assertRaisesRegex(ValueError, "Read all current pages"):
                names.resolve(child.id, summary)
            reviewed = names.read(child.id)
            self.assertIn("Additional check", json.dumps(reviewed["messages"]))
            self.assertEqual(reviewed["failureReason"], "New failure")
            self.assertTrue(names.resolve(child.id, summary)["accepted"])

    def test_native_final_after_permission_denial_wins_live_and_on_reopen(self):
        from engine.chat_scope import build_chat_scope
        from engine.child_permission_requests import deny_child_request
        from engine.subagent_memory import history_for_request
        from engine.subagent_name_mcp import naming_scope
        from engine.subagent_store import folder, atomic_json
        from engine.subagents import SubagentHub

        for mode in ("live", "reopen", "legacy"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory(dir=self.root) as project:
                scope = build_chat_scope({"conversationId": "parent"}, Path(project))
                config = {"provider": "claude", "model": "fixture", "permissionMode": "ask"}
                final = "Entrambe le ricevute sono state verificate."
                summary = "Ho verificato entrambe le ricevute prodotte dal figlio."
                with naming_scope(scope=scope, config=config) as names:
                    hub = SubagentHub()
                    child = hub.spawn("worker", "Agent", {"description": "Controlla le ricevute", "prompt": "Verifica"})
                    deny_child_request(child.creation_snapshot["scope"], {"detail": "accesso allo strumento"})
                    denied = names.read(child.id)
                    self.assertEqual(denied["messages"][-1]["sender"], "host")
                    if mode != "legacy":
                        child.transcript.answer(denied["permissionRequest"]["message"])
                    hub.complete(child.id, output=final)
                    with self.assertRaisesRegex(ValueError, "Read all current pages"):
                        names.resolve(child.id, summary)
                    reviewed = names.read(child.id)
                    self.assertNotIn("permissionRequest", reviewed)
                    self.assertIn("previousPermissionRequest", reviewed)
                    self.assertEqual(reviewed["terminalAnswer"], final)
                    self.assertEqual(child.snapshot()["answerText"].strip(), final)
                    self.assertTrue(reviewed["messages"][-1]["content"].endswith(final))
                    if mode == "live":
                        self.assertTrue(names.resolve(child.id, summary)["accepted"])
                        continue
                    native_path = folder(scope, child.snapshot()) / "native.json"
                if mode == "legacy":
                    # Older native records kept the true answer separately from
                    # the host's waiting notice, without timestamping the final.
                    native = json.loads(native_path.read_text())
                    native.pop("terminalAnswer")
                    native.pop("terminalAnswerAt")
                    atomic_json(native_path, native)
                history = history_for_request({"subagentSummaries": [
                    {"id": "worker", "status": "waiting", "answerText": denied["messages"][-1]["content"]}
                ]}, scope, fresh_parent=True)
                with naming_scope(history=history, scope=scope, config=config) as reopened:
                    reviewed = reopened.read("worker")
                    self.assertTrue(reviewed["messages"][-1]["content"].endswith(final))
                    self.assertTrue(reopened.resolve("worker", summary)["accepted"])
                    self.assertEqual(reopened.find("worker")["status"], "completed")

    def test_later_permission_need_or_incomplete_native_final_still_requires_external_closure(self):
        from engine.chat_scope import build_chat_scope
        from engine.child_permission_requests import deny_child_request
        from engine.subagent_name_mcp import naming_scope
        from engine.subagents import SubagentHub

        scope = build_chat_scope({"conversationId": "parent"}, self.root)
        with naming_scope(scope=scope, config={"provider": "claude", "model": "fixture"}) as names:
            hub = SubagentHub()
            for ident in ("incomplete", "later-request"):
                child = hub.spawn(ident, "Agent", {"description": ident, "prompt": "Verifica"})
                if ident == "incomplete":
                    deny_child_request(child.creation_snapshot["scope"], {"detail": "accesso alla cartella"})
                    hub.complete(ident, output="Necessito di accesso alla cartella.")
                else:
                    hub.complete(ident, output="Controllo concluso.")
                    deny_child_request(child.creation_snapshot["scope"], {"detail": "un nuovo accesso"})
                self.assertIn("permissionRequest", names.read(ident))
                with self.assertRaisesRegex(ValueError, "incomplete"):
                    names.resolve(ident, "Ho verificato il lavoro del figlio.")
                self.assertTrue(names.resolve(ident, "Ho verificato il lavoro completato altrove.")["accepted"])

    def test_explicit_assignment_closure_after_incomplete_child_output(self):
        from engine.subagent_name_mcp import naming_scope
        for reason in ("Il padre ha verificato il lavoro completato altrove.",
                       "L'assegnazione non è più necessaria per decisione dell'utente."):
            with self.subTest(reason=reason), naming_scope(history=[{
                    "id": "child", "status": "failed", "answerText": "Necessito di informazioni."}]) as names:
                names.read("child")
                self.assertTrue(names.resolve("child", reason)["accepted"])


if __name__ == "__main__":
    if sys.argv[1:2] == ["engine"]:
        raise SystemExit(engine(sys.argv[2], Path(sys.argv[3])))
    if sys.argv[1:2] == ["peer"]:
        peer(sys.argv[2], Path(sys.argv[3]))
    else:
        unittest.main()
