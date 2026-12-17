"""Per-reply citation receipts, real stdio discovery and the shared chat renderer."""
import asyncio
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

from engine.chat_isolation import chat_isolation
from engine.chat_scope import build_chat_scope
from engine.live_chat import LiveChatSession
from engine.manage_chat_mcp import manage_scope
from engine.mcp_inject import llm_mcp
from engine.provider_registry import SUPPORTED_PROVIDERS
from engine.references_mcp import HINT, MISSING_CALL, MISSING_MARKER, SERVER, ReplyReferences, declare
from engine.rendering import render_output
from tests.mcp_inject_util import injected_servers


class ReferenceTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        source = self.root / "dati [1] & anni.pdf"
        source.touch()
        self.payload = dict(conversationId="example", cwd=str(self.root), requestId="first",
                            input="Sintetizza", attachments=[{"path": str(source)}])
        self.scope = build_chat_scope(self.payload, self.root)
        self.sources = [
            {"kind": "web", "source": "https://example.org/studi/(1)?x=1&y=2", "label": "Archivio [A]"},
            {"kind": "file", "source": str(source)},
            {"kind": "kb", "source": "kb/Fonti interne.md"},
            {"kind": "mcp", "source": "archivio/cerca"},
        ]

    def test_real_stdio_calls_from_all_five_launch_configurations(self):
        async def exercise(spec):
            params = StdioServerParameters(command=spec["command"], args=spec["args"], env=spec["env"],
                                          cwd=str(self.root))
            async with stdio_client(params) as (read, write), ClientSession(read, write) as client:
                init = await client.initialize()
                self.assertEqual((init.server_info.name, init.instructions), (SERVER, HINT))
                self.assertEqual([t.name for t in (await client.list_tools()).tools], ["cite_sources"])
                result = await client.call_tool("cite_sources", {"sources": self.sources})
                self.assertFalse(result.is_error, result.content)
                markers = result.structured_content["citations"]
                self.assertEqual(markers, result.content[0].text.splitlines())
                self.assertEqual(tuple(markers), bridge.references.markers)
                message = "Una frase. " + " ".join(markers[:2]) + "\n\n- Un dato. " + " ".join(markers[2:])
                self.assertFalse(bridge.references.problem({"code": 0, "output": message}))
                html = render_output(message)
                self.assertEqual(html.count('class="markdown-source-citation"'), 4)
                self.assertIn('href="https://example.org/studi/(1)?x=1&amp;y=2"', html)
                self.assertIn(">Archivio [A]</a>", html)
                self.assertIn('data-output-link="kb/Fonti interne.md"', html)
                self.assertIn('title="archivio/cerca"', html)
                self.assertNotIn("markdown-artifact-preview", html)
                empty = await client.call_tool("cite_sources", {"sources": []})
                self.assertFalse(empty.is_error)
                self.assertEqual(bridge.references.markers, ())
                invalid = await client.call_tool("cite_sources", {"sources": [{"kind": "web", "source": "file:///bad"}]})
                self.assertTrue(invalid.is_error)
                self.assertEqual(bridge.references.markers, ())

        # This transport test has one caller. Native caller routing has separate fixtures.
        with (chat_isolation({**self.scope["derived_scope"], "enforce_native_subagent_scope": False}),
              manage_scope("example", Mock()) as bridge,
              patch("engine.mcp_inject.Path.home", return_value=self.root)):
            for provider in SUPPORTED_PROVIDERS:
                with self.subTest(provider=provider), llm_mcp(provider, []) as (argv, env):
                    spec = injected_servers(provider, argv, env)[SERVER]
                    bridge.references.reset()
                    asyncio.run(exercise(spec))

    def test_reply_must_declare_even_without_sources_and_cannot_reuse_previous_receipt(self):
        self.enterContext(chat_isolation(self.scope))
        session = LiveChatSession(self.payload, Mock(), Mock(), self.scope)
        receipt = session.references = ReplyReferences()
        answer = {"code": 0, "output": "Ciao!"}
        self.assertIn(HINT, session.references_continuation(answer)["message"])
        self.assertIsNone(session.references_continuation(answer))
        session.complete_turn(answer)
        self.assertEqual(session.last_result["errorKey"], MISSING_CALL)
        self.assertFalse(session.last_result["ok"])
        session.activate_followup(dict(requestId="second", payload=self.payload, scope=self.scope, message="Ciao"))
        receipt.record([])
        session.complete_turn(answer)
        self.assertTrue(session.last_result["ok"])
        session.activate_followup(dict(requestId="third", payload=self.payload, scope=self.scope, message="Ancora"))
        self.assertEqual(receipt.problem(answer), MISSING_CALL)
        self.assertFalse(receipt.problem({"code": 1}))

    def test_only_citations_in_public_prose_satisfy_the_receipt(self):
        receipt = ReplyReferences()
        marker, = receipt.record(self.sources[:1])["citations"]
        for source in ("", "<<<YAAM_TOOL:cite_sources>>>\n" + marker + "\n<<<END_YAAM_TOOL>>>\nRicevuto.",
                       chr(96) + marker + chr(96), chr(96)*3 + "\n" + marker + "\n" + chr(96)*3):
            with self.subTest(source=source):
                self.assertEqual(receipt.problem({"code": 0, "stdout": source}), MISSING_MARKER)
                self.assertNotIn('class="markdown-source-citation"', render_output(source))
        self.assertFalse(receipt.problem({"code": 0, "output": "Fine."}, {"output": "Un dato. " + marker}))
        for prefix in ("", "Frase senza citazione.\n\n", "Altra frase.\n- "):
            self.assertEqual(receipt.problem({"code": 0, "output": prefix + marker}), MISSING_MARKER)
        extra, = declare(self.sources[1:2])["citations"]
        self.assertEqual(receipt.problem({"code": 0, "output": "Dato. " + marker + " " + extra}), MISSING_MARKER)
        receipt.record([])
        self.assertEqual(receipt.problem({"code": 0, "output": "Dato. " + marker}), MISSING_MARKER)
        receipt.record(self.sources[:1])
        receipt.edited_answer = lambda: "Testo sostitutivo."
        self.assertEqual(receipt.problem({"code": 0, "output": marker}), MISSING_MARKER)
        for args in ({"kind": "web", "source": "javascript:alert(1)"}, {"kind": "file", "source": "//remote/foo"},
                     {"kind": "kb", "source": "kb/../private"}, {"kind": "mcp", "source": "no server"}):
            with self.subTest(args=args), self.assertRaises(ValueError):
                declare([args])
