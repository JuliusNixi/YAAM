"""Exercise the real MCP transport and the composer CLI's shared ASR contract.

ASR decoding is deliberately stubbed here: these tests check transport, language
and error semantics without downloading a model or recording the user's mic.
"""

import asyncio
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from engine.cli import main


ROOT = Path(__file__).resolve().parents[1]
SERVER = r'''
import json
from pathlib import Path
import time
import engine.audio_to_text as audio

active = 0

def transcribe(source, dest=None, language=None):
    global active
    print("ASR initialization diagnostic; never a JSON-RPC message")
    if source.startswith("concurrent-"):
        active += 1
        try:
            time.sleep(0.05)
            return {"text": "active:" + str(active), "path": None, "noSpeech": False}
        finally:
            active -= 1
    if source == "invalid.wav":
        raise ValueError("The input audio could not be decoded.")
    if source == "silent.wav":
        return {"text": "", "path": None, "noSpeech": True}
    return {"text": json.dumps({"source": source, "language": language}, ensure_ascii=False),
            "path": dest, "noSpeech": False}

audio.audio_to_text = transcribe
from engine.ask_mcp import main
main()
'''


@unittest.skipUnless(importlib.util.find_spec("mcp"), "Run with engine/.venv/bin/python for MCP checks")
class AudioMcpContractTests(unittest.TestCase):
    def test_real_stdio_language_save_silence_error_and_recovery(self):
        asyncio.run(self._exercise())

    async def _exercise(self):
        from mcp.client.session import ClientSession
        from mcp.client.stdio import StdioServerParameters, stdio_client

        params = StdioServerParameters(
            command=sys.executable, args=["-c", SERVER], cwd=str(ROOT),
            env={**os.environ, "PYTHONPATH": str(ROOT), "YAAM_MCP_TOOLS": "YAAM_audio_to_text"},
        )
        with tempfile.TemporaryFile(mode="w+", encoding="utf-8") as stderr:
            async with stdio_client(params, errlog=stderr) as (reader, writer):
                async with ClientSession(reader, writer, read_timeout_seconds=15) as session:
                    initialized = await session.initialize()
                    self.assertEqual(initialized.server_info.name, "YAAM")
                    tools = (await session.list_tools()).tools
                    self.assertEqual([tool.name for tool in tools], ["YAAM_audio_to_text"])
                    self.assertEqual(tools[0].input_schema["required"], ["source"])
                    self.assertIn("language", tools[0].input_schema["properties"])
                    self.assertIn("local Whisper large-v3-turbo", tools[0].description)
                    for language in ("it", "en", None):
                        args = {"source": "recording caffè.wav"}
                        if language:
                            args["language"] = language
                        response = await session.call_tool("YAAM_audio_to_text", args)
                        self.assertFalse(response.is_error)
                        self.assertEqual(json.loads(response.content[0].text),
                                         {"source": args["source"], "language": language})

                    saved = await session.call_tool("YAAM_audio_to_text", {
                        "source": "recording.wav", "path": "trascrizione.txt", "language": "it",
                    })
                    self.assertFalse(saved.is_error)
                    self.assertTrue(saved.content[0].text.endswith("\n\nSaved transcript: trascrizione.txt"))

                    cancelled = await session.call_tool("YAAM_audio_to_text", {
                        "source": "", "stream": {"streamId": "fixture-mic", "cancel": True},
                    })
                    self.assertFalse(cancelled.is_error)
                    self.assertTrue(cancelled.structured_content["cancelled"])
                    silent = await session.call_tool("YAAM_audio_to_text", {
                        "source": "silent.wav", "path": "unused.txt", "language": "en",
                    })
                    self.assertFalse(silent.is_error)
                    self.assertEqual(silent.content[0].text, "No speech detected.")
                    denied = await session.call_tool("YAAM_audio_to_text", {"source": "invalid.wav"})
                    self.assertTrue(denied.is_error, "An ASR failure must not be reported as a successful transcription")
                    self.assertIn("could not be decoded", denied.content[0].text)

                    # The same server remains usable after decoding failures.
                    recovered = await session.call_tool("YAAM_audio_to_text", {"source": "valid.wav", "language": "it"})
                    self.assertFalse(recovered.is_error)
                    self.assertEqual(json.loads(recovered.content[0].text)["language"], "it")
                    concurrent = await asyncio.gather(*[
                        session.call_tool("YAAM_audio_to_text", {"source": f"concurrent-{index}.wav"})
                        for index in range(3)
                    ])
                    self.assertEqual([response.content[0].text for response in concurrent], ["active:1"] * 3,
                                     "Concurrent MCP calls must not interleave process-wide stdout redirection")
            stderr.seek(0)
            diagnostics = stderr.read()
            self.assertIn("ASR initialization diagnostic", diagnostics)
            self.assertNotIn("Failed to parse JSONRPC", diagnostics)


class AudioCliContractTests(unittest.TestCase):
    def test_loop_recovers_from_malformed_requests_and_keeps_each_language(self):
        requests = ["{broken", json.dumps({"source": "one.wav", "language": "it"}),
                    json.dumps({"source": "two.wav", "language": "en"})]
        output = io.StringIO()

        def transcribe(source, language=None):
            if not source:
                raise ValueError("No input file configured.")
            return {"text": "caffè" if language == "it" else "coffee", "path": None,
                    "noSpeech": False, "language": language, "backend": "test", "device": "cpu"}

        with patch("engine.audio_to_text.audio_to_text", side_effect=transcribe) as shared, \
                patch("sys.stdin", io.StringIO("\n".join(requests) + "\n")), \
                patch("sys.stdout", output):
            self.assertEqual(main(["transcribe-loop"]), 0)
        results = [json.loads(line) for line in output.getvalue().splitlines()]
        self.assertEqual([result["ok"] for result in results], [False, True, True])
        self.assertEqual([result["text"] for result in results], ["", "caffè", "coffee"])
        self.assertEqual([result["language"] for result in results[1:]], ["it", "en"])
        self.assertEqual([result["device"] for result in results[1:]], ["cpu", "cpu"])
        self.assertEqual([call.kwargs["language"] for call in shared.call_args_list], ["it", "en"])

    def test_attached_desktop_audio_uses_a_private_engine_file_and_cleans_it(self):
        import base64
        sources = []
        def transcribe(source, language=None):
            sources.append(Path(source))
            self.assertEqual(sources[-1].read_bytes(), b"remote recording")
            return {"text": "hello", "language": language}
        request = {"audioBase64": base64.b64encode(b"remote recording").decode(), "language": "en"}
        output = io.StringIO()
        with patch("engine.audio_to_text.audio_to_text", side_effect=transcribe), \
                patch("sys.stdin", io.StringIO(json.dumps(request))), patch("sys.stdout", output):
            self.assertEqual(main(["transcribe-loop"]), 0)
        self.assertEqual(json.loads(output.getvalue())["text"], "hello")
        self.assertFalse(sources[0].exists())

    def test_silence_never_inserts_a_placeholder_into_the_composer(self):
        output = io.StringIO()
        with patch("engine.audio_to_text.audio_to_text", return_value={
                "text": "", "path": None, "noSpeech": True, "language": "it"}), \
                patch("sys.stdin", io.StringIO(json.dumps({"source": "silent.wav", "language": "it"}))), \
                patch("sys.stdout", output):
            self.assertEqual(main(["transcribe"]), 0)
        result = json.loads(output.getvalue())
        self.assertTrue(result["ok"])
        self.assertEqual(result["text"], "")
        self.assertEqual(result["errors"], [])
        self.assertTrue(result["noSpeech"])
        self.assertEqual(result["language"], "it")


if __name__ == "__main__":
    unittest.main()
