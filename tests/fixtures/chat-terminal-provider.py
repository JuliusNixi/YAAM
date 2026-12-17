"""Real MCP turns with an offline stream-json provider."""
import asyncio
import json
from pathlib import Path
import sys
import traceback
import uuid

from claude_stdio import declare_sources, emit, engine, mcp


async def answer(prompt, record):
    current = prompt.rsplit("Current user message (JSON):", 1)[-1].lstrip()
    question = json.JSONDecoder().raw_decode(current)[0]["content"]
    assert "YAAM_chat_terminal_sys" in sys.argv[sys.argv.index("--append-system-prompt") + 1]
    async with mcp("YAAM_chat_terminal_sys") as call:
        listing = await call("list_terminals", {})
        if question == "APPROVA":
            assert not listing["terminals"], listing
            created = await call("create_terminal", {"title": "Controllo permessi"})
            target = {"terminal_id": created["terminal"]["id"]}
            denial = await call("write_terminal", {**target, "text": "echo DENIED_917"}, expect_error=True)
            assert "not approved" in denial, denial
            changed = await call("write_terminal", {**target, "text": "echo STALE_396"}, expect_error=True)
            assert "changed during approval" in changed, changed
            await call("write_terminal", {**target, "text": "echo ALLOWED_426"})
            page = await call("read_terminal", {**target, "after": 0})
            assert "DENIED_917" not in json.dumps(page), page
            assert "STALE_396" not in json.dumps(page), page
            assert "DURING_621" in json.dumps(page), page
            assert "ALLOWED_426" in json.dumps(page), page
            return "APPROVATO_426"
        if question == "APRI":
            assert not listing["terminals"], listing
            created = await call("create_terminal", {"title": "Sessione condivisa"})
            terminal = created["terminal"]
            assert terminal["shell"] == listing["default"] and terminal["running"], created
            target = {"terminal_id": terminal["id"]}
            record.write_text(json.dumps(terminal))
            await call("write_terminal", {**target, "text": "echo MODEL_", "enter": False})
            written = await call("write_terminal", {**target, "text": "181"})
            cursor, output = written["cursor"], ""
            for _ in range(10):
                page = await call("read_terminal", {**target, "after": cursor, "wait_ms": 1000})
                cursor = page["cursor"]
                output += "".join(e["data"] for e in page["events"] if e["kind"] == "output")
                if "MODEL_181" in output:
                    return "PRONTO_181"
            raise AssertionError(output)
        # Select solely by the name in the message, even after the original
        # name has been reused by a different terminal. Use the ID only to verify.
        verb, title = question.split(" il terminale ")
        assert verb in ("Leggi", "Rileggi"), question
        matched = await call("list_terminals", {"title": title})
        found, = matched["terminals"]
        identity = found["id"]
        assert identity == json.loads(record.read_text())["id"], found
        assert found["running"] == (verb == "Leggi"), found
        assert found["title"] == title, found
        assert [t["id"] for t in listing["terminals"] if t["title"] == title] == [identity], listing
        if verb == "Rileggi":
            other, = [t for t in listing["terminals"] if t["title"] == "Demo YAAM"]
            assert other["id"] != identity, other
        hints = json.JSONDecoder().raw_decode(prompt.rsplit("[YAAM saved terminals]", 1)[1].split("\n", 1)[1])[0]
        assert [(t["title"], t["id"]) for t in hints if t["id"] == identity] == [(title, identity)], hints
        duplicate = await call("create_terminal", {"title": title.upper()}, expect_error=True)
        assert "already has this name" in duplicate, duplicate
        page = await call("read_terminal", {"terminal_id": identity, "after": 0})
        assert any(e["kind"] == "user" for e in page["events"]), page
        output = "".join(e["data"] for e in page["events"] if e["kind"] == "output")
        assert "echo USER_427" in output and output.count("USER_427") >= 2, repr(output)
        if verb == "Leggi":
            await call("write_terminal", {"terminal_id": identity, "text": "echo REPLY_628"})
        return "LETTO_427" if verb == "Leggi" else "RIPRISTINATO_427"


def serve(record):
    session = str(uuid.uuid4())
    for line in sys.stdin:
        event = json.loads(line)
        if event["type"] == "control_request":
            emit(type="control_response", response={"request_id": event["request_id"], "subtype": "success", "response": {}})
        elif event["type"] == "user":
            emit(type="system", subtype="init", session_id=session)
            try:
                reply = asyncio.run(answer(event["message"]["content"], record))
                asyncio.run(declare_sources())
            except Exception:
                record.with_suffix(".error").write_text(traceback.format_exc(), encoding="utf-8")
                raise
            emit(type="assistant", message={"id": str(uuid.uuid4()), "content": [{"type": "text", "text": reply}]})
            emit(type="result", is_error=False, result=reply, session_id=session)


if __name__ == "__main__":
    if sys.argv[1] == "engine":
        raise SystemExit(engine(sys.argv[2], __file__))
    serve(Path(sys.argv[2]))
