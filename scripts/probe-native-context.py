"""Opt-in real Codex history probe, in a fresh isolated test project."""
import json
import tempfile
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from engine.chat_isolation import chat_isolation
from engine.chat_scope import build_chat_scope
from engine.permission_rpc import JSONLineProcess
from engine.providers import resolve_binary


def main():
    with tempfile.TemporaryDirectory(prefix="context-probe-", dir=Path(__file__).resolve().parents[1]) as directory:
        root = Path(directory)
        scope = build_chat_scope({"conversationId": "probe-context", "provider": "openai",
                                  "model": "gpt-6-astra", "permissionMode": "dontAsk",
                                  "cwd": str(root), "sourceText": "Verify isolated history controls"}, root)
        with chat_isolation(scope), JSONLineProcess([resolve_binary("codex"), "app-server", "--listen", "stdio://"], root, 90000) as process:
            sequence = 0
            def rpc(method, params):
                nonlocal sequence
                sequence += 1
                process.send({"id": sequence, "method": method, "params": params})
                while True:
                    event = process.receive()
                    if event is None:
                        continue
                    if event.get("id") == sequence:
                        print(json.dumps({"method": method, "response": event}, ensure_ascii=False), flush=True)
                        return event.get("result") or {}
                    if "id" in event:
                        process.send({"id": event["id"], "error": {"code": -32601, "message": "Probe forbids tools"}})
            rpc("initialize", {"clientInfo": {"name": "yaam-context-probe", "version": "1.0"}, "capabilities": {"experimentalApi": True}})
            process.send({"method": "initialized"})
            thread = rpc("thread/start", {"cwd": str(root), "model": "gpt-6-astra", "approvalPolicy": "never", "sandbox": "read-only", "ephemeral": False})["thread"]["id"]
            first = rpc("turn/start", {"threadId": thread, "effort": "ultra", "input": [{"type": "text", "text": "Memorizza il codice VIOLET741 poi rispondi solo OK. Non usare strumenti."}]})
            while True:
                event = process.receive()
                if event and event.get("method") == "turn/completed":
                    break
            rpc("thread/turns/list", {"threadId": thread, "itemsView": "full", "sortDirection": "asc"})
            rpc("thread/revert", {"threadId": thread, "beforeTurnId": first["turn"]["id"]})
            checkpoint = rpc("turn/start", {"threadId": thread, "input": [{"type": "text", "text": "[YAAM checkpoint] NEW_SUMMARY_SENTINEL. Store context only; do not use tools or respond."}]})
            rpc("turn/interrupt", {"threadId": thread, "turnId": checkpoint["turn"]["id"]})
            while True:
                event = process.receive()
                if event and event.get("method") == "turn/completed":
                    break
            rpc("thread/items/list", {"threadId": thread, "sortDirection": "asc"})
            second = rpc("turn/start", {"threadId": thread, "effort": "ultra", "input": [{"type": "text", "text": "Quale codice ti ho chiesto di memorizzare? Se non è nel contesto rispondi UNKNOWN. Poi riporta il marcatore SUMMARY_SENTINEL se presente. Non usare strumenti."}]})
            while True:
                event = process.receive()
                if event and event.get("method") in ("item/completed", "turn/completed"):
                    print(json.dumps(event, ensure_ascii=False), flush=True)
                if event and event.get("method") == "turn/completed":
                    break
            rpc("thread/revert", {"threadId": thread, "beforeTurnId": checkpoint["turn"]["id"]})
            rpc("thread/inject_items", {"threadId": thread, "items": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "SECOND_CHECKPOINT"}]}]})
            rpc("turn/start", {"threadId": thread, "effort": "ultra", "input": [{"type": "text", "text": "Riporta tutti i marcatori di testo precedenti a questo messaggio. Non usare strumenti."}]})
            while True:
                event = process.receive()
                if event and event.get("method") in ("item/completed", "turn/completed"):
                    print(json.dumps(event, ensure_ascii=False), flush=True)
                if event and event.get("method") == "turn/completed":
                    break
            process.finish()


if __name__ == "__main__":
    main()
