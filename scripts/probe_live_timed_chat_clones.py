"""Repeat authorized chat requests with their configured remote models.

Fresh production engine instances and private chat data; no scripted model,
mock tools, credential inspection or writes to the original conversations.
"""
import argparse
import json
import os
from pathlib import Path
import queue
import re
import signal
import subprocess
import sys
import threading
import time

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))


def run(root, seed, timeout):
    from engine.paths import engine_python
    from engine.project_layout import chat_file
    root.mkdir(parents=True, exist_ok=False)
    work = root/"work"
    work.mkdir()
    identity = "live-clone-"+seed["identifier"]
    source = chat_file(work, identity)
    source.parent.mkdir(parents=True)
    source.write_text(json.dumps({**seed, "id": identity, "clonedFrom": seed["id"]}, ensure_ascii=False))
    env = dict(os.environ)
    for key in list(env):
        if key.startswith("YAAM_"):
            del env[key]
    # Authentication is handled normally by the installed provider and engine.
    # Only test outputs and provider session data belong to this private clone.
    temp = root/"tmp"
    temp.mkdir()
    env.update(PYTHONPATH=str(ROOT), TMPDIR=str(temp), PYTHONUNBUFFERED="1")
    err = (root/"engine-stderr.log").open("w")
    process = subprocess.Popen([engine_python(), "-m", "engine.chat"], cwd=ROOT, env=env,
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=err, text=True, start_new_session=True)
    inbox = queue.Queue()
    events, children = [], {}
    def reader():
        for line in process.stdout:
            try:
                event = json.loads(line)
            except ValueError:
                continue
            events.append(event)
            if event.get("type") == "subagent":
                child = event["subagent"]
                children[child["id"]] = child
            with (root/"host-events.jsonl").open("a") as file:
                file.write(json.dumps(event, ensure_ascii=False)+"\n")
            inbox.put(event)
        inbox.put(None)
    thread = threading.Thread(target=reader)
    thread.start()
    def send(value):
        process.stdin.write(json.dumps(value)+"\n")
        process.stdin.flush()
    report = {"identifier": seed["identifier"], "provider": seed["provider"], "model": seed["model"],
              "effort": seed["effort"], "backend": "configured remote model, native CLI, production engine",
              "enginePid": process.pid}
    deadline = time.monotonic()+timeout
    try:
        send({"provider": seed["provider"], "model": seed["model"], "effort": seed["effort"],
              "permissionMode": {"qwen": "qwen:default", "grok": "grok:default:configured", "antigravity": "antigravity:request-review"}[seed["provider"]],
              "conversationId": identity, "requestId": "live-timed", "cwd": str(work), "liveSession": True,
              "holdSession": True, "idleTimeoutMs": 5000, "timeoutMs": timeout*1000,
              "prompt": seed["request"], "sourceText": seed["request"]})
        while time.monotonic()<deadline:
            event = inbox.get(timeout=max(.01,deadline-time.monotonic()))
            if event is None:
                break
            if event.get("type") == "interaction" and event.get("interaction", {}).get("status") == "pending":
                pending = event["interaction"]
                # The user explicitly requested this native child creation.
                # Never approve file, shell, mode changes or child elicitation.
                report.setdefault("parentApprovals", []).append(pending)
                detail = json.dumps(pending).lower()
                approved = any(name in detail for name in ("spawn_subagent", "invoke_subagent", "define_subagent", '"agent"'))
                send({"type": "interaction_response", "interactionId": pending["id"],
                      "decision": "allow" if approved else "deny"})
            if event.get("type") == "result":
                report["result"] = event["result"]
                if not children or all(child.get("status")=="completed" for child in children.values()):
                    break
                if any(child.get("nativeStatus") in ("failed", "cancelled") for child in children.values()):
                    report["blocked"] = True
                    break
            if event.get("type") == "error":
                report["errorEvent"] = event
                break
        send({"type": "close_session", "force": True})
    except (OSError, queue.Empty) as error:
        report["error"] = str(error)
    finally:
        process.stdin.close()
        try:
            process.wait(timeout=15)
        except subprocess.TimeoutExpired:
            report["forcedShutdown"] = True
            os.killpg(process.pid, signal.SIGKILL)
            process.wait(timeout=5)
        thread.join(timeout=3)
        process.stdout.close()
        err.close()
    report["children"] = list(children.values())
    report["globalChats"] = [path.name for path in (work/"YAAM-data/chats").glob("*")
                            if path.is_dir() and path.name!=identity and not path.name.startswith("subchat-")]
    from scripts.timed_subagent_evidence import check
    report.update(check(report))
    (root/"report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2))
    print(json.dumps({key: report[key] for key in ("identifier", "provider", "success", "globalChats")}), flush=True)
    return 0 if report["success"] else 1


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--seeds", type=Path, required=True)
    parser.add_argument("--identifier", required=True)
    parser.add_argument("--timeout", type=int, default=900)
    args = parser.parse_args()
    seed = next(item for item in json.loads(args.seeds.read_text()) if item["identifier"]==args.identifier)
    raise SystemExit(run(args.output, seed, args.timeout))
