"""Exercise the chat RDP tools against a fake desktop over the real MCP transports."""
import asyncio
import base64
import io
import json
import random
import struct
import tempfile
import unittest

from tests.mcp_inject_util import declare_no_sources
import uuid
import zlib
from pathlib import Path
from unittest.mock import Mock, patch

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

from engine import rdp_client_mcp as rdp
from engine.antigravity_mcp import CONVERSATION, PARENT
from engine.chat_isolation import chat_isolation
from engine.chat_scope import build_chat_scope
from engine.manage_chat_mcp import _bridge_request
from engine.native_mcp_routing import qwen_mcp_mode, routing_scope
from engine.project_layout import chat_file
from engine.subagent_scope import capture_subagent_scope, persist_subagent_scope


def screenshot(width=1, height=1):
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    rng = random.Random(1)
    rows = b"".join(b"\0" + rng.randbytes(width * 3) for _ in range(height))
    header = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b"")
    return {"ok": True, "width": width, "height": height, "mimeType": "image/png",
            "data": base64.b64encode(png).decode("ascii")}


async def native_call(session, router, actor, tool, arguments):
    """Build the caller envelope normally supplied by each provider."""
    provider = router.provider
    parent = router.scope["native_parent_agent_id"]
    if provider == "antigravity":
        meta = {CONVERSATION: actor, "progressToken": str(uuid.uuid4())}
        if actor != parent:
            meta[PARENT] = parent
        return await session.call_tool(tool, arguments, meta=meta)
    if provider == "grok":
        target = f"{rdp.SERVER}__{tool}"
        event = {"sessionId": actor, "toolName": target, "toolInput": {"tool_name": target, "tool_input": arguments}}
        if actor != parent:
            event["subagentType"] = "worker"
        authorized = router.authorize(provider, event)["arguments"]["tool_input"]
    else:
        event = {"tool_name": f"mcp__{rdp.SERVER}__{tool}", "tool_input": arguments, "agent_id": actor,
                 "cwd": router.scope["root"]}
        if provider == "qwen":
            event.update(hook_event_name="PermissionRequest", session_id=parent)
        authorized = router.authorize(provider, event)["arguments"]
        if provider == "qwen":
            router.validate(provider, {**event, "hook_event_name": "PreToolUse", "tool_input": authorized})
    return await session.call_tool(tool, authorized)


class RdpTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.scope = build_chat_scope({"conversationId": "parent", "input": "hello", "kb": [rdp.RDP_MCP]}, self.root)
        self.desktop = Mock(return_value={"ok": True})

    def fields(self, op, actor="parent", **extra):
        return {"actor_chat_id": actor, "actor_project_root": str(self.root), "op": op, **extra}

    def run_client(self, spec, exercise):
        async def run():
            async with stdio_client(StdioServerParameters(**spec)) as (reader, writer):
                async with ClientSession(reader, writer) as session:
                    await session.initialize()
                    await exercise(session)
        asyncio.run(asyncio.wait_for(run(), timeout=30))

    def assert_screen(self, result, frame):
        self.assertFalse(result.is_error)
        images = [item for item in result.content if item.type == "image"]
        self.assertEqual(len(images), 1)
        self.assertEqual((images[0].mime_type, images[0].data), ("image/png", frame["data"]))
        self.assertEqual(result.structured_content, {k: v for k, v in frame.items() if k != "data"})
        self.assertTrue(all(frame["data"] not in item.text for item in result.content if item.type == "text"))
        from engine.stream import Transcript, _tool_result
        out = Transcript()
        _tool_result(out, {}, "screen-call", f"mcp__{rdp.SERVER}__screen",
                     result.model_dump(mode="json", by_alias=True, exclude_none=True), {})
        self.assertNotIn(frame["data"], out.text())
        self.assertEqual(out.context_answer_text(), "")

    def test_chat_entry_point_uses_the_turns_own_desktop_callback(self):
        from engine.chat import main
        from engine.providers import _mcp_hints

        def fake_provider(*args, **kwargs):
            declare_no_sources()
            bridge = rdp.current_bridge()
            selected = rdp.RDP_MCP in kwargs["mcps"]
            self.assertEqual(bridge is not None, selected)
            self.assertEqual(rdp.HINT in _mcp_hints(kwargs["mcps"]), selected)
            if selected:
                bridge.apply("status", {"action": "status"})
            return {"code": 0, "output": "done"}

        request = {"conversationId": "parent", "provider": "claude", "prompt": "hello", "cwd": str(self.root)}
        for selected in ([], [rdp.RDP_MCP], []):
            payload = {**request, "input": "hello", "currentKb": selected, "kb": [rdp.RDP_MCP]}
            with (patch("sys.stdin", io.StringIO(json.dumps(payload))), patch("sys.stdout", io.StringIO()),
                  patch("engine.chat.run_llm_cli", side_effect=fake_provider),
                  patch("engine.chat.ChatInteractions.request_manage", self.desktop)):
                self.assertEqual(main(), 0)
        self.desktop.assert_called_once_with("__rdp_client", self.fields("status"))
        self.assertIsNone(rdp.current_bridge())

    def test_ordinary_stdio_session_and_large_screenshot(self):
        frame = screenshot(640, 480)
        self.assertGreater(len(frame["data"]), 1024 * 1024)
        actions = [{"type": "move", "x": 0, "y": 0}, {"type": "click", "x": 639, "y": 479, "button": "right"},
                   {"type": "keys", "keys": ["CTRL", "A"]}, {"type": "text", "text": "città\n"}]
        offline = {"ok": False, "error": "Session closed"}
        diagnostic = {"operation": "input", "errorCode": "RDP_INPUT", "error": "The remote desktop rejected the input."}
        self.desktop.side_effect = [{"ok": True, "connected": True, "lastError": {**diagnostic, "password": "hidden"}},
                                    frame, {"ok": True}, offline]

        async def exercise(session):
            tools = {tool.name: tool for tool in (await session.list_tools()).tools}
            self.assertEqual(set(tools), {"status", "screen", "input", "open_desktop", "connect_desktop", "disconnect"})
            for name in ("status", "screen", "open_desktop", "disconnect"):
                self.assertFalse(tools[name].input_schema.get("properties"))
            self.assertEqual(set(tools["input"].input_schema["properties"]), {"actions"})
            self.assertIn("original screenshot", tools["input"].description)
            status = (await session.call_tool("status", {})).structured_content
            self.assertTrue(status["connected"])
            self.assertEqual(status["lastError"], diagnostic)
            self.assert_screen(await session.call_tool("screen", {}), frame)
            self.assertFalse((await session.call_tool("input", {"actions": actions})).is_error)
            error = await session.call_tool("screen", {})
            self.assertTrue(error.is_error)
            self.assertEqual(error.structured_content, offline)

        with chat_isolation(self.scope), rdp.rdp_scope(self.scope, self.desktop) as bridge:
            self.run_client(bridge.spec(routed=False), exercise)
        self.assertIsNone(rdp.current_bridge())
        self.assertEqual([call.args for call in self.desktop.call_args_list], [
            ("__rdp_client", self.fields("status")), ("__rdp_client", self.fields("screen")),
            ("__rdp_client", self.fields("input", actions=actions)), ("__rdp_client", self.fields("screen")),
        ])

    def test_private_connection_form_and_disconnect_over_ordinary_stdio(self):
        private = {"host": "private.example", "username": "private-user", "password": "private-password"}
        inactive = {"ok": False, "state": "chat_inactive", "error": "Open this chat to use the remote desktop."}
        panel = {"ok": True, "state": "panel_open"}
        offline = {"ok": True, "state": "disconnected"}
        self.desktop.side_effect = [{**reply, **private, "form": private} for reply in (inactive, panel, offline, offline)]

        async def exercise(session):
            for name in ("open_desktop", "disconnect", "status", "screen", "input"):
                args = {"actions": [{"type": "click", "x": 0, "y": 0}]} if name == "input" else {}
                rejected = await session.call_tool(name, {**args, **private})
                self.assertTrue(rejected.is_error, name)
                self.assertNotIn(private["password"], rejected.content[0].text)
            self.desktop.assert_not_called()
            for name, expected in (("open_desktop", inactive), ("open_desktop", panel),
                                   ("status", offline), ("disconnect", offline)):
                reply = await session.call_tool(name, {})
                self.assertEqual(reply.is_error, not expected["ok"])
                self.assertEqual(reply.structured_content, expected)
                self.assertEqual(json.loads(reply.content[0].text), expected)

        with chat_isolation(self.scope), rdp.rdp_scope(self.scope, self.desktop) as bridge:
            self.run_client(bridge.spec(routed=False), exercise)
        self.assertEqual([call.args for call in self.desktop.call_args_list], [
            ("__rdp_client", self.fields(op)) for op in ("open", "open", "status", "disconnect")
        ])

    def test_invalid_requests_never_reach_desktop(self):
        good = {"type": "click", "x": 42, "y": 5}
        invalid = [
            [], "input", [good] * 65, [good, {"type": "shell"}],
            [dict(good, x=True)], [dict(good, y=1.5)], [dict(good, y=-1)], [dict(good, x=65536)],
            [dict(good, button="middle")], [dict(good, path="/remote")], [{"type": "move", "x": 1}],
            [{"type": "keys", "keys": "CTRL"}], [{"type": "keys", "keys": [""]}],
            [{"type": "keys", "keys": [1]}], [{"type": "keys", "keys": ["A"] * 9}],
            [{"type": "keys", "keys": ["NO_SUCH_KEY"]}], [{"type": "text", "text": "è" * 1025}],
            [{"type": "text", "text": "è" * 1024}] * 3,
            [dict(good, type="button", pressed=True)], [{"type": "key", "code": "KeyA", "pressed": True}],
        ]
        with chat_isolation(self.scope), rdp.rdp_scope(self.scope, self.desktop) as bridge:
            env = bridge.spec(routed=False)["env"]
            url, token = env[rdp.URL_ENV], env[rdp.TOKEN_ENV]
            for actions in invalid:
                with self.subTest(invalid=str(actions)[:64]), self.assertRaises(OSError):
                    _bridge_request(url, token, {"action": "input", "actions": actions})
            for name in ("host", "password", "actor_chat_id", "actor_project_root", "op"):
                with self.subTest(field=name), self.assertRaises(OSError):
                    _bridge_request(url, token, {"action": "screen", name: "forged"})
            for forbidden in ("connect", "open"):
                with self.assertRaises(OSError):
                    _bridge_request(url, token, {"action": forbidden})
            with self.assertRaises(OSError):
                _bridge_request(url, "0" * 64, {"action": "status"})
            for changed in ({"chat_id": ""}, {"chat_id": "other"}, {"root": "/other"}, {"mcp_servers": []}):
                bridge.context = lambda: ({**self.scope, **changed}, [])
                with self.assertRaises(OSError):
                    _bridge_request(url, token, {"action": "status"})
        self.desktop.assert_not_called()

    def test_connect_submits_login_and_keeps_secrets_out_of_results_and_display(self):
        login = {"host": "desk.invalid", "username": "test-user", "password": "fixture-secret"}
        self.desktop.return_value = {"ok": True, "state": "connecting", **login}

        async def exercise(session):
            for extra in ({"remember": True}, {"actor_chat_id": "elsewhere"}, {"port": -1}):
                rejected = await session.call_tool("connect_desktop", {**login, **extra})
                self.assertTrue(rejected.is_error)
                self.assertNotIn(login["password"], rejected.content[0].text)
            self.desktop.assert_not_called()
            started = await session.call_tool("connect_desktop", login)
            self.assertEqual(started.structured_content, {"ok": True, "state": "connecting"})
            self.assertNotIn(login["password"], started.content[0].text)

        with chat_isolation(self.scope), rdp.rdp_scope(self.scope, self.desktop) as bridge:
            self.run_client(bridge.spec(routed=False), exercise)
        self.desktop.assert_called_once_with("__rdp_client", self.fields(
            "connect_desktop", port=3389, domain="", certificateSha256="", **login))
        from engine.stream import Transcript, _tool_call
        transcript = Transcript()
        _tool_call(transcript, {}, "fixture", f"mcp__{rdp.SERVER}__connect_desktop", login)
        self.assertNotIn(login["password"], transcript.text())

    def test_invalid_desktop_screenshot_is_an_error(self):
        frame = screenshot()
        for changes in ({"width": 2}, {"height": True}, {"data": "!"}, {"data": "YWJj"},
                        {"mimeType": "image/jpeg"}, {"ok": None}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                rdp.tool_result("screen", {**frame, **changes})

    def test_native_ticket_and_metadata_route_each_actor_on_one_mcp_connection(self):
        frame = screenshot(640, 480)
        parent_native = str(uuid.uuid4())
        self.scope["native_parent_agent_id"] = parent_native
        for provider in ("openai", "claude", "qwen", "grok", "antigravity"):
            child_native = str(uuid.uuid4())
            snapshot = capture_subagent_scope(self.scope, child_native, provider=provider)
            child = snapshot["childChatId"]
            persist_subagent_scope(self.root, child, snapshot)
            path = chat_file(self.root, child)
            path.write_text(json.dumps({"id": child, "subagentOrigin": {"chatId": "parent", "id": child_native}}))
            self.desktop.reset_mock()
            connected = {"parent", child}

            def desktop(_action, fields):
                actor = fields["actor_chat_id"]
                if fields["op"] == "open":
                    return {"ok": True, "state": "panel_open"}
                if fields["op"] == "connect_desktop":
                    return {"ok": True, "state": "connecting"}
                if fields["op"] == "disconnect":
                    connected.discard(actor)
                if fields["op"] in ("status", "disconnect"):
                    return {"ok": True, "state": "connected" if actor in connected else "disconnected"}
                if actor not in connected:
                    return {"ok": False, "error": "Session closed"}
                return frame if fields["op"] == "screen" else {"ok": True}

            self.desktop.side_effect = desktop
            with (self.subTest(provider=provider), chat_isolation(self.scope), qwen_mcp_mode("default"),
                  rdp.rdp_scope(self.scope, self.desktop) as bridge, routing_scope(self.scope, provider) as router):
                spec = bridge.spec(routed=True)
                self.assertNotIn(rdp.TOKEN_ENV, spec["env"])
                spec["env"].update(router.env())

                async def exercise(session):
                    self.assertTrue((await session.call_tool("status", {})).is_error)
                    actions = [{"type": "text", "text": "child input"}]
                    login = {"host": "desk.invalid", "username": "fixture", "password": "fixture", "port": 3390}
                    result = await native_call(session, router, child_native, "connect_desktop", login)
                    self.assertEqual(result.structured_content, {"ok": True, "state": "connecting"})
                    opened = await native_call(session, router, child_native, "open_desktop", {})
                    self.assertEqual(opened.structured_content["state"], "panel_open")
                    self.assert_screen(await native_call(session, router, child_native, "screen", {}), frame)
                    self.assertFalse((await native_call(session, router, parent_native, "status", {})).is_error)
                    self.assertFalse((await native_call(session, router, child_native, "input", {"actions": actions})).is_error)
                    spoof = await native_call(session, router, child_native, "input",
                                              {"actions": actions, "actor_chat_id": "parent"})
                    self.assertTrue(spoof.is_error)
                    for name in ("open_desktop", "disconnect"):
                        forged = await native_call(session, router, child_native, name,
                                                   {"actor_chat_id": "parent", "host": "private.example"})
                        self.assertTrue(forged.is_error)
                    closed = await native_call(session, router, child_native, "disconnect", {})
                    self.assertEqual(closed.structured_content["state"], "disconnected")
                    self.assertTrue((await native_call(session, router, child_native, "screen", {})).is_error)
                    parent = await native_call(session, router, parent_native, "status", {})
                    self.assertEqual(parent.structured_content["state"], "connected")
                    self.assertEqual([c.args for c in self.desktop.call_args_list], [
                        ("__rdp_client", self.fields("connect_desktop", child, **login)),
                        ("__rdp_client", self.fields("open", child)),
                        ("__rdp_client", self.fields("screen", child)), ("__rdp_client", self.fields("status")),
                        ("__rdp_client", self.fields("input", child, actions=actions)), ("__rdp_client", self.fields("disconnect", child)),
                        ("__rdp_client", self.fields("screen", child)), ("__rdp_client", self.fields("status")),
                    ])
                self.run_client(spec, exercise)
