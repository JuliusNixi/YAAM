"""Desktop dictation client. One MCP session and one ASR model per idle worker."""
import base64
import json
import os
from pathlib import Path
import sys
import tempfile

from engine.kb import AUDIO_TOOL
from engine.paths import ENGINE_ROOT, audio_python


async def transcribe_loop():
    from mcp.client import Client
    from mcp.client.stdio import StdioServerParameters
    from engine.ask_mcp import create_server

    python = audio_python(sys.executable)
    if python == sys.executable:
        server = create_server({AUDIO_TOOL})
    else:
        server = StdioServerParameters(command=python, args=["-m", "engine.ask_mcp"],
            cwd=os.getcwd(), env={**os.environ, "PYTHONPATH": str(ENGINE_ROOT), "YAAM_MCP_TOOLS": AUDIO_TOOL})
    # The regular server also handles file attachments for provider CLIs.
    async with Client(server, read_timeout_seconds=900) as client:
        for line in sys.stdin:
            if not line.strip():
                continue
            try:
                payload = json.loads(line)
                args = {"source": payload.get("source", "")}
                if payload.get("language"):
                    args["language"] = payload["language"]
                if "streamId" in payload:
                    args["stream"] = {k: payload[k] for k in ("streamId", "sequence", "final", "cancel") if k in payload}
                encoded = payload.get("audioBase64")
                if encoded is None:
                    response = await client.call_tool(AUDIO_TOOL, args)
                else:
                    # An attached desktop and its engine can have separate filesystems.
                    if not isinstance(encoded, str) or len(encoded) > 32 * 1024 * 1024:
                        raise ValueError("The recording is too large.")
                    with tempfile.TemporaryDirectory(prefix="YAAM-dictation-") as directory:
                        source = Path(directory) / "recording"
                        source.write_bytes(base64.b64decode(encoded, validate=True))
                        response = await client.call_tool(AUDIO_TOOL, {**args, "source": str(source)})
                if response.is_error or response.structured_content is None:
                    raise ValueError(response.content[0].text if response.content else "Invalid audio tool response.")
                metadata = response.structured_content
                text = "" if metadata.get("noSpeech") else response.content[0].text
                result = {**metadata, "text": text, "ok": True, "errors": []}
            except Exception as error:
                result = {"ok": False, "text": "", "detail": str(error),
                          "errors": [{"key": "Could not transcribe the audio.", "vars": {}}]}
            print(json.dumps(result, ensure_ascii=False), flush=True)
