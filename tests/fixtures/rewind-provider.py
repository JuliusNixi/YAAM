"""Peer Claude stream-json offline per chat-message-rewind.electron.cjs."""
import asyncio
import json
from pathlib import Path
import sys
import uuid

from claude_stdio import declare_sources, emit, engine, mcp


async def task():
    async with mcp("YAAM_task_chat_sys") as call:
        created = await call("create_task", {"text": "TASK_RAMO_SCARTATO"})
        await call("complete_task", {"task_id": created["task"]["id"]})


def report_child():
    fields = {"task_id": "native-rewind-figlio", "tool_use_id": "tool-rewind-figlio"}
    emit(type="system", subtype="task_started", task_type="local_agent",
         description="FIGLIO_RAMO_SCARTATO", prompt="FIGLIO_RAMO_SCARTATO", **fields)
    emit(type="system", subtype="task_notification", status="completed", summary="ESITO_FIGLIO_SCARTATO", **fields)


def serve(capture):
    session = str(uuid.uuid4())
    replies = {"DOMANDA_ORIGINALE_481": "RISPOSTA_ORIGINALE_713", "DOMANDA_CODA_835": "RISPOSTA_CODA_547",
               "DOMANDA_NUOVA_894": "RISPOSTA_NUOVA_192", "DOMANDA_VERIFICA_339": "RISPOSTA_VERIFICA_315"}
    for line in sys.stdin:
        event = json.loads(line)
        if event["type"] == "control_request":
            emit(type="control_response", response={"request_id": event["request_id"], "subtype": "success", "response": {}})
        elif event["type"] == "user":
            prompt = event["message"]["content"]
            notice = prompt.startswith("[YAAM subagent state changes]")
            if notice:
                marker, answer = "", "ESITO_FIGLIO_SCARTATO"
            else:
                current = prompt.rsplit("Current user message (JSON):", 1)[-1].lstrip()
                request, _ = json.JSONDecoder().raw_decode(current)
                marker = request["content"].split()[0]
                answer = replies[marker]
            # Fotografa il record prima di rispondere, per osservare l'ordine
            # fra il commit del backend e la consegna al modello.
            transcript = Path.cwd() / "YAAM-data/chats/chat-rewind-owner/chat-rewind-owner.json"
            record = json.loads(transcript.read_text())
            with capture.open("a", encoding="utf-8") as log:
                log.write(json.dumps({"session": session, "childNotice": notice, "prompt": prompt,
                                      "messages": record["messages"], "tasks": record.get("tasks", [])}) + "\n")
            emit(type="system", subtype="init", session_id=session)
            if marker == "DOMANDA_CODA_835":
                asyncio.run(task())
                report_child()
            asyncio.run(declare_sources())
            emit(type="assistant", message={"id": str(uuid.uuid4()), "content": [{"type": "text", "text": answer}]})
            emit(type="result", is_error=False, result=answer, session_id=session)


if __name__ == "__main__":
    if sys.argv[1] == "engine":
        raise SystemExit(engine(sys.argv[2], __file__))
    serve(Path(sys.argv[2]))
