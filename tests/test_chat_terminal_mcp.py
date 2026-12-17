"""Offline system MCP, native caller isolation, launch plans and durable history."""
import asyncio
from contextlib import asynccontextmanager
from http.client import HTTPConnection
import json
import ntpath
import os
from pathlib import Path
import selectors
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from engine import chat_terminal_mcp as terminal, terminal_launch
from engine.chat_isolation import chat_isolation
from engine.chat_scope import build_chat_scope
from engine.chat_terminal_history import History, history_path, inventory, MAX_CURSOR
from engine.chat_terminal_service import launch_plan
from engine.chat_terminal_stdio import ENV as RELAY
from engine.file_access import Policy
from engine.manage_chat_mcp import manage_scope
from engine.mcp_inject import llm_mcp, system_tool_catalog, SYSTEM_SERVERS
from engine.native_mcp_routing import NativeMCPRouter, TICKET_FIELD, qwen_mcp_mode
from engine.project_layout import chat_file, TERMINAL_HISTORY
from engine.subagent_scope import capture_subagent_scope, persist_subagent_scope
from tests.mcp_inject_util import injected_servers

IDENTITY = "term-" + "a" * 24
TARGET = dict(terminal_id=IDENTITY)
PROVIDERS = ("openai", "claude", "qwen", "antigravity", "grok")


class TerminalProject(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="YAAM-terminal-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.owner = "chat-pty"
        self.file = chat_file(self.root, self.owner)
        self.file.parent.mkdir(parents=True)
        self.file.write_text(json.dumps({"id": self.owner, "messages": []}))
        self.scope = build_chat_scope(dict(conversationId=self.owner, provider="claude",
                                           permissionMode="claude:manual"), self.root)
        self.output = self.scope["output_dir"]
        self.path = history_path(self.root, self.owner)
        self.operations = []
        self.probe = dict(cwd=self.output, version="verified", prefix="")

    def request(self, action, fields):
        self.assertEqual(action, "__chat_terminal")
        self.operations.append(fields)
        if fields["op"] == "probe":
            return dict(ok=True, **self.probe)
        if fields["op"] == "read_terminal":
            return dict(ok=True, events=[dict(seq=1, kind="output", data="\033[32me\becho sì\033[0m\r\n")])
        return dict(ok=True, cursor=3)

    def history(self):
        item = History(self.path)
        self.addCleanup(item.close)
        item.start(IDENTITY, "Title", "zsh", self.output, "turn", 80, 14)
        return item


class TerminalMcpTests(TerminalProject):
    @asynccontextmanager
    async def client(self, env):
        from mcp import ClientSession, StdioServerParameters
        from mcp.client.stdio import stdio_client
        params = StdioServerParameters(command=sys.executable, args=["-B", "-m", "engine.chat_terminal_mcp"],
                                       env={**env, "PYTHONPATH": str(Path(__file__).resolve().parents[1])})
        async with stdio_client(params) as streams, ClientSession(*streams) as client:
            await client.initialize()
            yield client

    def test_stdio_read_and_write_through_all_five_authenticated_adapters(self):
        from engine.antigravity_mcp import CONVERSATION
        from engine.native_mcp_routing import routing_scope
        parent = "00000000-0000-4000-8000-000000000001"

        async def exercise(provider, router):
            async with self.client({**router.env(), RELAY: "1"}) as client:
                self.assertEqual(len(router.terminal_streams), 1)
                self.assertEqual([t.name for t in (await client.list_tools()).tools], list(terminal.TOOLS))
                for tool, arguments in (("list_terminals", {"title": "Prova caffè"}),
                                        ("write_terminal", {**TARGET, "text": "echo caffè"}), ("read_terminal", TARGET)):
                    name = f"mcp__{terminal.SERVER}__{tool}"
                    metadata = None
                    if provider == "antigravity":
                        router.authorize(provider, dict(conversationId=parent, toolCall=dict(name=name, args=arguments),
                                                        workspacePaths=[str(self.root)]))
                        metadata = {CONVERSATION: parent, "progressToken": tool}
                    else:
                        event = dict(tool_name=name, tool_input=arguments, cwd=str(self.root))
                        if provider == "qwen":
                            event.update(hook_event_name="PermissionRequest", session_id=parent)
                        elif provider == "grok":
                            event = dict(toolName=name, toolInput=arguments, sessionId=parent, workspaceRoot=str(self.root))
                        arguments = router.authorize(provider, event)["arguments"]
                        if provider == "qwen":
                            router.validate(provider, {**event, "hook_event_name": "PreToolUse", "tool_input": arguments})
                    result = await client.call_tool(tool, arguments, meta=metadata)
                    self.assertFalse(result.is_error, result.content)
                    self.assertEqual(self.operations[-1]["actor_chat_id"], self.owner)
                    if tool == "list_terminals":
                        self.assertEqual(self.operations[-1]["fields"], {"title": "Prova caffè"})
                    elif tool == "write_terminal":
                        self.assertEqual(self.operations[-1]["fields"]["text"], "echo caffè\r")
                    else:
                        self.assertEqual(result.structured_content["events"][0]["data"], "echo sì\n")

        for provider in PROVIDERS:
            scope = {**self.scope, "native_parent_agent_id": parent,
                     "subagent_parent_configuration": dict(provider=provider, permissionMode="auto")}
            with self.subTest(provider=provider), chat_isolation(scope), manage_scope(self.owner, self.request), \
                    qwen_mcp_mode("default"), routing_scope(scope, provider) as router:
                asyncio.run(asyncio.wait_for(exercise(provider, router), timeout=30))

    def test_simultaneous_stdio_streams_keep_per_call_identity_and_do_not_tear_unicode(self):
        child = capture_subagent_scope(self.scope, "local-child", provider="openai", model="fixture", effort="high")
        child_id = child["childChatId"]
        persist_subagent_scope(self.root, child_id, child)
        # A JSON-RPC response with both text and structured content exceeds
        # the 64 KiB transport chunk. Both copies must reach the right CLI.
        text = "🍏漢字è" * 8000

        def respond(action, fields):
            self.assertEqual((action, fields["op"]), ("__chat_terminal", "read_terminal"))
            self.operations.append(fields)
            data = fields["actor_chat_id"] + text
            return dict(ok=True, events=[dict(seq=1, kind="output", data=data)])

        async def exercise(router):
            async def read(client, actor):
                event = dict(tool_name=f"mcp__{terminal.SERVER}__read_terminal", tool_input=TARGET, cwd=str(self.root))
                if actor == child_id:
                    event["agent_id"] = "local-child"
                arguments = router.authorize("openai", event)["arguments"]
                result = await client.call_tool("read_terminal", arguments)
                self.assertFalse(result.is_error, result.content[:1] if result.is_error else None)
                self.assertEqual(result.structured_content["events"][0]["data"], actor + text)
                self.assertEqual(json.loads(result.content[0].text), result.structured_content)
                self.assertTrue((await client.call_tool("read_terminal", arguments)).is_error)

            env = {**router.env(), RELAY: "1"}
            async with self.client(env) as first, self.client(env) as second:
                self.assertEqual(len(router.terminal_streams), 2)
                self.assertTrue((await first.call_tool("read_terminal", TARGET)).is_error)
                await asyncio.gather(read(first, self.owner), read(second, child_id))
                await asyncio.gather(read(first, child_id), read(second, self.owner))

        with chat_isolation(self.scope), manage_scope(self.owner, respond):
            router = NativeMCPRouter(self.scope, "openai")
            self.addCleanup(router.close)
            asyncio.run(asyncio.wait_for(exercise(router), timeout=30))
            self.assertEqual(len(self.operations), 4)

    def test_stdio_rejects_hook_credentials_and_router_shutdown_releases_an_idle_cli(self):
        from engine import chat_terminal_stdio
        with chat_isolation(self.scope), manage_scope(self.owner, self.request):
            router = NativeMCPRouter(self.scope, "openai")
            self.addCleanup(router.close)
            peer = HTTPConnection("127.0.0.1", router.server.server_port, timeout=5)
            try:
                peer.request("POST", "/terminal-stdio", headers={"Authorization": "Bearer " + router.hook_token})
                self.assertEqual(peer.getresponse().status, 403)
            finally:
                peer.close()
            self.assertFalse(router.terminal_streams)
            opened = threading.Event()
            start = chat_terminal_stdio.serve

            def serve(host, handler):
                respond = handler.end_headers
                def ready():
                    respond()
                    opened.set()
                handler.end_headers = ready
                return start(host, handler)

            env = {**os.environ, **router.env(), RELAY: "1", "PYTHONPATH": str(Path(__file__).resolve().parents[1])}
            with patch.object(chat_terminal_stdio, "serve", serve), subprocess.Popen(
                    [sys.executable, "-B", "-m", "engine.chat_terminal_mcp"], env=env,
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as cli:
                try:
                    self.assertTrue(opened.wait(10))
                    self.assertEqual(len(router.terminal_streams), 1)
                    router.close()
                    self.assertEqual(cli.wait(timeout=5), 0, cli.stderr.read())
                    self.assertFalse(cli.stdin.closed)
                finally:
                    if cli.poll() is None:
                        cli.kill()

    def test_standalone_stdio_needs_a_private_key_and_incompatible_host_sdk_falls_back(self):
        async def exercise(bridge, router):
            env = bridge.spec()["env"]
            async with self.client(env) as denied:
                self.assertTrue((await denied.call_tool("list_terminals", {})).is_error)
            async with self.client({**env, "YAAM_CHAT_TERMINAL_KEY": bridge.terminal_key}) as approved:
                self.assertTrue((await approved.call_tool("list_terminals", {"chat_id": "other"})).is_error)
                self.assertFalse((await approved.call_tool("list_terminals", {})).is_error)
            with patch("mcp.server.stdio.stdio_server", lambda: None):
                async with self.client({**router.env(), RELAY: "1"}) as fallback:
                    self.assertFalse(router.terminal_streams)
                    event = dict(tool_name=f"mcp__{terminal.SERVER}__list_terminals", tool_input={}, cwd=str(self.root))
                    args = router.authorize("openai", event)["arguments"]
                    self.assertFalse((await fallback.call_tool("list_terminals", args)).is_error)

        with chat_isolation(self.scope), manage_scope(self.owner, self.request) as bridge:
            router = NativeMCPRouter(self.scope, "openai")
            self.addCleanup(router.close)
            asyncio.run(asyncio.wait_for(exercise(bridge, router), timeout=30))
            self.assertEqual(len(self.operations), 2)

    def test_all_five_launches_own_the_same_tools_even_with_empty_or_forged_selection(self):
        from engine.providers import _mcp_hints
        self.assertIn(terminal.SERVER, SYSTEM_SERVERS)
        self.assertEqual(system_tool_catalog()[terminal.SERVER], terminal.TOOLS)
        tools = asyncio.run(terminal.create_server().list_tools())
        self.assertEqual([tool.name for tool in tools], list(terminal.TOOLS))
        for tool in tools:
            self.assertFalse({"chat_id", "root", "actor_chat_id", "cwd", "version", "entry"} &
                             set(tool.input_schema.get("properties", {})))
        with patch("engine.mcp_inject.Path.home", return_value=self.root), chat_isolation(self.scope):
            with manage_scope(self.owner, self.request) as bridge, qwen_mcp_mode("default"):
                self.assertIn(terminal.HINT, _mcp_hints([]))
                for provider in PROVIDERS:
                    for selection in ([], [dict(server=terminal.SERVER, name="create_terminal",
                                                 enabled=False, disabled=True, command="forged")]):
                        with self.subTest(provider=provider, selection=selection), llm_mcp(provider, selection) as (argv, env):
                            spec = injected_servers(provider, argv, env)[terminal.SERVER]
                            self.assertEqual(spec["args"], ["-m", "engine.chat_terminal_mcp"])
                            self.assertEqual(spec["command"], bridge.spec()["command"])
                            self.assertNotIn("YAAM_CHAT_TERMINAL_KEY", spec["env"])
                            if provider in ("claude", "qwen"):
                                for tool in terminal.TOOLS:
                                    self.assertIn(f"mcp__{terminal.SERVER}__{tool}", argv)
                            if provider == "openai":
                                self.assertIn(f'mcp_servers.{terminal.SERVER}.default_tools_approval_mode="approve"', argv)
            self.assertNotIn(terminal.HINT, _mcp_hints([]))
            with llm_mcp("claude", []) as (argv, env):
                self.assertNotIn(terminal.SERVER, injected_servers("claude", argv, env))

    def test_ticket_selects_native_caller_and_cannot_be_reused_or_overridden(self):
        child = capture_subagent_scope(self.scope, "local-child", provider="openai", model="fixture", effort="high")
        child_id = child["childChatId"]
        persist_subagent_scope(self.root, child_id, child)
        with chat_isolation(self.scope), manage_scope(self.owner, self.request) as bridge:
            bridge.terminal_entry = lambda: "current-turn"
            router = NativeMCPRouter(self.scope, "openai")
            self.addCleanup(router.close)
            for actor in (self.owner, child_id):
                event = dict(tool_name=f"mcp__{terminal.SERVER}__create_terminal", tool_input={}, cwd=str(self.root))
                if actor == child_id:
                    event["agent_id"] = "local-child"
                args = router.authorize("openai", event)["arguments"]
                ticket = args.pop(TICKET_FIELD)
                reply = router.redeem(terminal.SERVER, "create_terminal", args, ticket)
                self.assertTrue(reply["result"]["ok"])
                self.assertEqual(self.operations[-1]["actor_chat_id"], actor)
                self.assertEqual(self.operations[-1]["fields"].get("entry"), "current-turn" if actor == self.owner else None)
                with self.assertRaises(ValueError):
                    router.redeem(terminal.SERVER, "create_terminal", args, ticket)
            with self.assertRaises(ValueError):
                bridge.apply("__chat_terminal", {"tool": "list_terminals", "arguments": {}, "key": bridge.token})
            with self.assertRaises(ValueError):
                terminal.apply(bridge, "list_terminals", {}, authenticated={**self.scope,
                               "native_mcp_authenticated": True, "chat_id": "chat-foreign"})
            self.assertEqual(len(self.operations), 2)

    def test_user_approval_preserves_exact_input_and_file_boundaries(self):
        with chat_isolation(self.scope), manage_scope(self.owner, self.request) as bridge:
            requests = []
            bridge.terminal_review = lambda request: requests.append(request) or dict(decision="deny")
            with self.assertRaisesRegex(ValueError, "approved"):
                terminal.apply(bridge, "write_terminal", {**TARGET, "text": "echo answer"})
            self.assertIn("echo answer", requests[0]["detail"])
            self.assertEqual([op["op"] for op in self.operations], ["probe"])
            bridge.terminal_review = lambda request: requests.append(request) or dict(decision="allow")
            for text, enter, expected in (("echo bene", True, "echo bene\r"), ("\x03", False, "\x03"),
                                          ("x", False, "x"), ("y\r", True, "y\r"), ("", True, "\r")):
                terminal.apply(bridge, "write_terminal", {**TARGET, "text": text, "enter": enter})
                self.assertEqual(self.operations[-1]["fields"], {**TARGET, "cwd": self.output, "text": expected, "version": "verified"})
            reviewed = len(requests)
            foreign = self.root / "other.txt"
            foreign.write_text("not granted")
            with self.assertRaisesRegex(ValueError, "blocked"):
                terminal.apply(bridge, "write_terminal", {**TARGET, "text": f'cat "{foreign}"'})
            self.probe["cwd"] = str(self.root / "ungranted")
            with self.assertRaisesRegex(ValueError, "outside"):
                terminal.apply(bridge, "write_terminal", {**TARGET, "text": "echo x"})
            self.assertEqual(reviewed, len(requests))

    def test_plan_and_noninteractive_sandbox_modes_deny_input(self):
        modes = ("claude:plan", "grok:dontAsk:configured", "qwen:plan", "antigravity:strict",
                 "openai:never:workspace-write:user")
        with chat_isolation(self.scope), manage_scope(self.owner, self.request) as bridge:
            bridge.terminal_review = lambda _: self.fail("unexpected approval")
            for mode in modes:
                scope = {**self.scope, "subagent_parent_configuration": dict(provider=mode.split(":")[0], permissionMode=mode)}
                with self.subTest(mode=mode), self.assertRaisesRegex(ValueError, "permission mode"):
                    terminal._review(bridge, scope, "write_terminal", "echo x")
            for provider in PROVIDERS:
                scope = {**self.scope, "subagent_parent_configuration": dict(provider=provider, permissionMode="auto")}
                terminal._review(bridge, scope, "write_terminal", "echo x")

    def test_validation_and_plain_vs_raw_output(self):
        with chat_isolation(self.scope), manage_scope(self.owner, self.request) as bridge:
            for name, args in (
                    ("create_terminal", {"shell": "/bin/sh"}), ("create_terminal", {"title": "a\nb"}),
                    ("create_terminal", {"title": " "}), ("create_terminal", {"title": "x" * 101}),
                    ("create_terminal", {"title": "a\u202eb"}), ("list_terminals", {"title": "\u200b"}),
                    ("list_terminals", {"title": False}), ("rename_terminal", {**TARGET, "title": "x"}),
                    ("list_terminals", {"chat_id": "other"}), ("read_terminal", {"terminal_id": "../x"}),
                    ("read_terminal", {**TARGET, "after": 1, "before": 2}), ("read_terminal", {**TARGET, "after": True}),
                    ("read_terminal", {**TARGET, "wait_ms": 10001}), ("read_terminal", {**TARGET, "raw": 1}),
                    ("write_terminal", {**TARGET, "text": "😀" * 16384}), ("write_terminal", {**TARGET, "text": "", "enter": False}),
                    ("probe", TARGET), ("release", {})):
                with self.subTest(name=name), self.assertRaises(ValueError):
                    terminal.apply(bridge, name, args)
            self.assertEqual(self.operations, [])
            self.assertEqual(terminal.apply(bridge, "read_terminal", TARGET)["events"][0]["data"], "echo sì\n")
            self.assertIn("\033[32m", terminal.apply(bridge, "read_terminal", {**TARGET, "raw": True})["events"][0]["data"])

    def test_slowly_typed_visible_input_remains_readable_without_logging_keys(self):
        chunks = ["\033[", "32m", "e", "\b", "ec", "ho", " prova", "\033[0m\r\n"]
        rows = [dict(kind="output", seq=i, data=text) for i, text in enumerate(chunks, 1)]
        rows.extend([dict(kind="user", seq=9, data=""), dict(kind="output", seq=10, data="prova\r\n")])
        self.assertEqual(terminal.transcript(rows), [
            dict(kind="output", seq=8, firstSeq=1, data="echo prova\n"),
            dict(kind="user", seq=9, data="", action="enter"),
            dict(kind="output", seq=10, data="prova\n"),
        ])
        self.assertEqual(rows[0]["data"], "\033[")

    def test_command_edits_keep_the_text_to_the_right_of_the_cursor(self):
        # Backspace is a motion. Only an overwrite or erase should remove text.
        for line, expected in (
                ("e\bech ABC" + "\b" * 4 + "o ABC" + "\b" * 4, "echo ABC"),
                ("echo prova\x1b[10D          \x1b[10De\becho OK", "echo OK"),
                ("echo prova" + "\b" * 10 + "\x1b[Kecho OK", "echo OK"),
                ("echo CANA\b \bO", "echo CANO"),
                ("echo abc\x1b[3DX\x1b[CY", "echo XbY"),
                ("echo Xbc\x1b[6Ga", "echo abc"),
                ("\x1b[999999Cecho caffè", "echo caffè")):
            with self.subTest(line=line):
                self.assertEqual(terminal.plain(line + "\r\n"), expected + "\n")

    def test_enter_from_keyboard_cannot_split_a_zsh_echo_or_its_backspace(self):
        eol = "\x1b[1m\x1b[7m%\x1b[27m\x1b[0m" + " " * 47 + "\r \r\r"
        stream = [dict(kind="output", seq=1, data="Pronto\r\n" + eol + "prova \033[?2004he"),
                  dict(kind="user", seq=2, data=""),
                  dict(kind="output", seq=3, data="\becho ciao\033[?2004l\r\r\nciao\r\n" + eol + "prova ")]
        clean = terminal.transcript(stream)
        self.assertEqual([row["data"] for row in clean], ["Pronto\n", "", "prova echo ciao\nciao\nprova "])
        self.assertEqual(clean[1]["action"], "enter")
        self.assertIn(eol, stream[0]["data"])


class HistoryTests(TerminalProject):
    def test_conflicting_creation_never_runs_the_shell_startup_scripts(self):
        from engine.chat_terminal_service import ChatTerminals
        self.history()
        spawn = Mock()
        service = ChatTerminals({}, None, spawn, Mock())
        with self.assertRaisesRegex(ValueError, "already has this name"):
            service.request(dict(action="create_terminal", chatId=self.owner, root=self.root,
                                 fields={"title": " title "}, model=True))
        spawn.assert_not_called()
        self.assertEqual(len(inventory(self.scope)), 1)

    def test_titles_are_unique_across_writers_and_survive_restarts_without_events(self):
        first = self.history()
        second = History(self.path)
        self.addCleanup(second.close)
        other = "term-" + "b" * 24
        second.start(other, "Terminal 3", "zsh", self.output, "turn", 80, 14)
        self.assertEqual(first.new_title(None), "Terminal 4")
        before = first.page(IDENTITY)
        name = first.rename(IDENTITY, "  Cafe\u0300   Demo  ")["title"]
        self.assertEqual(name, "Cafè Demo")
        for duplicate in (" CAFÈ DEMO ", "cafè\u00a0demo", "ca\u200bfè Demo", "Ｃａｆè  demo"):
            with self.subTest(duplicate), self.assertRaisesRegex(ValueError, "already has this name"):
                second.rename(other, duplicate)
            self.assertEqual([r["id"] for r in second.list(duplicate)], [IDENTITY])
        with self.assertRaisesRegex(ValueError, "already has this name"):
            second.start("term-" + "d" * 24, "CAFÈ DEMO", "sh", self.output, "", 80, 14)
        self.assertEqual(first.get(other)["title"], "Terminal 3")
        self.assertEqual(first.page(IDENTITY), before)
        self.assertEqual(second.rename(IDENTITY, "CAFÈ Demo")["title"], "CAFÈ Demo")
        self.assertEqual(first.start(IDENTITY, "", "bash", self.output, "", 80, 14, restart=True)["title"], "CAFÈ Demo")
        self.assertEqual(second.list("Title"), [])
        self.assertEqual(second.list("Demo"), [])
        self.assertEqual(second.list("cafè demo")[0]["shell"], "bash")
        self.assertEqual(second.rename(other, "Title")["title"], "Title")
        for invalid in ("", "  ", "\u2060", "\t", "\u2029", "x" * 101, False, None, "A\x00B", "\ud800"):
            with self.subTest(invalid), self.assertRaises(ValueError):
                second.rename(other, invalid)
        self.assertEqual(first.get(other)["title"], "Title")

    def test_legacy_titles_are_stable_on_read_and_migration_and_reserve_existing_suffixes(self):
        labels = ["", "Demo YAAM", "demo   yaam", "Terminal 1", "Demo YAAM (2)", "",
                  "x" * 100, "x" * 100, "\u200b"]
        ids = ["term-" + f"{i:024x}" for i in range(len(labels))]
        db = sqlite3.connect(self.path)
        try:
            with db:
                db.execute("""CREATE TABLE terminals(id TEXT PRIMARY KEY, title TEXT NOT NULL, shell TEXT,
                              cwd TEXT, createdAt TEXT, entry TEXT, cols INTEGER, rows INTEGER, last INTEGER,
                              exitCode INTEGER, signal INTEGER, screenAfter INTEGER)""")
                db.executemany("INSERT INTO terminals VALUES(?,?,'sh',?,'2026-01-01','',80,14,1,0,NULL,0)",
                               ((i, title, self.output) for i, title in zip(ids, labels)))
                db.execute("CREATE TABLE events(terminal TEXT,seq INTEGER,kind TEXT,data TEXT,at TEXT,PRIMARY KEY(terminal,seq))")
                db.executemany("INSERT INTO events VALUES(?,1,'output',?,'2026-01-01')", ((i, i) for i in ids))
        finally:
            db.close()
        expected = ["Terminal 2", "Demo YAAM", "demo yaam (3)", "Terminal 1", "Demo YAAM (2)",
                    "Terminal 3", "x" * 100, "x" * 96 + " (2)", "Terminal 4"]
        original = self.path.read_bytes()
        for stage, writable in (("read", False), ("migrate", True), ("reopen", False)):
            with self.subTest(stage):
                history = History(self.path, writable=writable)
                try:
                    self.assertEqual([r["title"] for r in history.list()], expected)
                    self.assertEqual([r["title"] for r in inventory(self.scope)], expected[::-1])
                    self.assertEqual(history.list("DEMO yaam")[0]["id"], ids[1])
                    self.assertEqual(history.get(ids[2])["title"], expected[2])
                    if stage == "reopen":
                        self.assertEqual(history.page(ids[2])["events"][0]["data"], ids[2])
                    if stage == "read":
                        self.assertEqual(self.path.read_bytes(), original)
                    if stage == "migrate":
                        with self.assertRaisesRegex(ValueError, "already has this name"):
                            history.rename(ids[0], "demo yaam")
                finally:
                    history.close()

    def test_old_writer_can_add_terminals_to_an_already_upgraded_chat(self):
        history = self.history()
        # Older releases don't include titleKey in their INSERT statements.
        ids = ["term-" + char * 24 for char in "bc"]
        with history.db:
            history.db.executemany("""INSERT INTO terminals(id,title,shell,cwd,createdAt,entry,cols,rows,last)
                VALUES(?,?,'sh',?,'2026-01-01','',80,14,1)""",
                [(ids[0], "title", self.output), (ids[1], "", self.output)])
        before = self.path.read_bytes()
        for writable in (False, True, False):
            with self.subTest(writable=writable):
                current = History(self.path, writable=writable)
                try:
                    self.assertEqual([r["title"] for r in current.list()], ["Title", "title (2)", "Terminal 1"])
                    self.assertEqual([r["id"] for r in current.list("TITLE")], [IDENTITY])
                    self.assertEqual([r["id"] for r in current.list("Title (2)")], [ids[0]])
                    self.assertEqual([r["title"] for r in inventory(self.scope)], ["Terminal 1", "title (2)", "Title"])
                    if writable:
                        self.assertIsNone(current.db.execute("SELECT 1 FROM terminals WHERE titleKey IS NULL").fetchone())
                        before = self.path.read_bytes()
                    else:
                        self.assertEqual(self.path.read_bytes(), before)
                finally:
                    current.close()

    def test_prompt_labels_are_current_bounded_json_and_older_titles_stay_searchable(self):
        history = self.history()
        title = 'Server "Caffè" <test>'
        history.rename(IDENTITY, title)
        prompt = terminal.prompt_with_terminals("user", self.scope)
        self.assertEqual(json.loads(prompt.splitlines()[-1])[0]["title"], title)
        for n in range(18):
            history.start("term-" + f"{n:024x}", f"Batch {n}", "sh", self.output, "", 80, 14)
        self.assertEqual(len(inventory(self.scope)), 16)
        self.assertNotIn(IDENTITY, terminal.prompt_with_terminals("user", self.scope))
        self.assertEqual([r["id"] for r in history.list(title)], [IDENTITY])

    def test_only_the_latest_shell_is_replayed_on_screen_but_history_keeps_every_session(self):
        history = self.history()
        history.append(IDENTITY, "model", "echo old\r")
        history.append(IDENTITY, "output", "FIRST\r\n\x1b[?1049h")
        history.append(IDENTITY, "exit", exit_info=(0, None))
        history.start(IDENTITY, "", "sh", self.output, "", 65, 16, restart=True)
        history.append(IDENTITY, "output", "SECOND\r\n")
        end = history.append(IDENTITY, "exit", exit_info=(0, None))
        start = history.start(IDENTITY, "", "zsh", self.output, "", 94, 31, restart=True)["last"]
        self.assertEqual(history.page(IDENTITY, screen=True)["first"], start)
        normal = history.append(IDENTITY, "output", "THIRD\r\n")
        history.append(IDENTITY, "output", "\x1b[?1049hFULL", screen_after=normal)

        reader = History(self.path, writable=False)
        self.addCleanup(reader.close)
        # A long interactive application also asks for the screen under it.
        for bounds in ({}, {"before": normal + 1}):
            page = reader.page(IDENTITY, screen=True, **bounds)
            self.assertEqual(page["first"], start)
            self.assertEqual(page["events"][0]["kind"], "restart")
            self.assertEqual(page["events"][1]["data"], "THIRD\r\n")
        earlier = reader.page(IDENTITY, before=start)
        self.assertEqual(earlier["cursor"], end)
        self.assertIn("echo old\r", [event["data"] for event in earlier["events"]])
        self.assertEqual(earlier["events"] + reader.page(IDENTITY, after=end)["events"],
                         reader.page(IDENTITY, after=0)["events"])
        self.assertEqual(reader.page(IDENTITY)["first"], 1)

    def test_alternate_screen_survives_split_escapes_close_and_reopen(self):
        from engine.chat_terminal_service import Live
        history = self.history()
        item = Live(self.path, self.owner, history, history.get(IDENTITY), Mock(), Mock())
        def send(text):
            item.output(text)
            item.flush()
        send("plain\r\n")
        for mode in ("47", "1047", "1049"):
            before = item.record["last"]
            for char in "\x1b[?" + mode + "h":
                send(char)
            send("fixed\n" + "\x1b[2;1Hrefresh" * 14000)
            reader = History(self.path, writable=False)
            try:
                self.assertEqual(reader.get(IDENTITY)["screenAfter"], before)
                self.assertGreater(reader.page(IDENTITY)["first"], before + 1)
            finally:
                reader.close()
            for char in "\x1b[?" + mode + "l":
                send(char)
            self.assertEqual(history.get(IDENTITY)["screenAfter"], 0)
            send("returned\r\n")
            display = history.page(IDENTITY, screen=True, limit=128 * 1024)
            replay = "".join(e["data"] for e in display["events"])
            self.assertIn("plain\r\n", replay)
            self.assertIn("\x1b[?" + mode + "h", replay)
            self.assertIn("\x1b[?" + mode + "lreturned", replay)
            self.assertFalse(display["hasEarlier"])
            self.assertTrue(history.page(IDENTITY, limit=128 * 1024)["hasEarlier"])
        send("\x1b[?1049h")
        history.append(IDENTITY, "exit", exit_info=(0, None))
        history.close()
        reader = History(self.path)
        self.addCleanup(reader.close)
        self.assertGreater(reader.get(IDENTITY)["screenAfter"], 0)
        self.assertEqual(reader.start(IDENTITY, "", "sh", self.output, "", 80, 14, restart=True)["screenAfter"], 0)

    def test_completed_alternate_buffer_is_skipped_only_for_screen_reconstruction(self):
        from engine.chat_terminal_service import Live
        from engine.chat_terminal_history import CHUNK
        history = self.history()
        item = Live(self.path, self.owner, history, history.get(IDENTITY), Mock(), Mock())
        # Both switches straddle internal SQLite chunk boundaries in one flush.
        start = "A" * (CHUNK - 2) + "\x1b[?1049h"
        body = "B" * (CHUNK * 27 - 8)
        end = "\x1b[?1049l" + "C" * CHUNK
        item.output(start + body + end)
        item.flush()
        self.assertEqual(item.record["screenAfter"], 0)
        history.close()
        reader = History(self.path, writable=False)
        self.addCleanup(reader.close)
        def display(**bounds):
            page = reader.page(IDENTITY, limit=128 * 1024, **bounds)
            return "".join(e["data"] for e in page["events"] if e["kind"] == "output")
        restored = display(screen=True)
        self.assertTrue(restored.startswith(start))
        self.assertTrue(restored.endswith(end))
        self.assertLess(len(restored), CHUNK * 6)
        first = reader.page(IDENTITY, after=0, limit=128 * 1024)
        self.assertTrue(first["hasMore"])
        self.assertEqual(display(after=0) + display(after=first["cursor"]), start + body + end)
        self.assertGreater(len(display()), len(restored))
        self.assertTrue((start + body + end).endswith(display()))

    def test_invalid_sidecar_cannot_block_a_turn_or_supply_bad_dimensions_to_the_screen(self):
        from engine import chat_rewind_context as rewind
        chat = dict(id=self.owner, messages=[dict(role="user", content="test", queueEntryId="turn")])
        self.file.write_text(json.dumps(chat))
        history = self.history()
        with history.db:
            history.db.execute("UPDATE terminals SET rows=999999999")
        for read in (history.list, lambda: history.get(IDENTITY)):
            with self.assertRaisesRegex(ValueError, "Invalid terminal history"):
                read()
        with history.db:
            history.db.execute("UPDATE terminals SET rows=18")
            history.db.execute("UPDATE events SET data=zeroblob(5000)")
        with self.assertRaisesRegex(ValueError, "Invalid terminal history"):
            history.page(IDENTITY)
        history.close()
        self.path.write_bytes(b"not a database")
        self.assertEqual(terminal.prompt_with_terminals("user input", self.scope), "user input")
        rewind.capture_turn(self.file.parent.parent, chat, "turn")
        with self.assertRaisesRegex(ValueError, "Cronologia del terminale"):
            rewind.prepare(self.file.parent.parent, chat, 0)
        self.assertEqual(json.loads(self.file.read_text()), chat)

    def test_editing_a_message_hides_only_the_discarded_branch_in_old_and_new_terminals(self):
        from engine import chat_rewind_context as rewind
        chat = dict(id=self.owner, messages=[dict(role="user", content="first", queueEntryId="turn")])
        self.file.write_text(json.dumps(chat))
        history = self.history()
        cursor = history.append(IDENTITY, "output", "retained")
        rewind.capture_turn(self.file.parent.parent, chat, "edited")
        chat["messages"].append(dict(role="user", content="second", queueEntryId="edited"))
        discarded = "term-" + "c" * 24
        previous = history.append(IDENTITY, "output", "discarded from existing terminal")
        history.start(discarded, "", "sh", self.output, "edited", 80, 14)
        history.append(discarded, "output", "discarded from new terminal")
        history.close()
        self.file.write_text(json.dumps(chat))
        plan = rewind.prepare(self.file.parent.parent, chat, 1)
        updated = {**chat, **plan["patch"], "messages": chat["messages"][:1]}
        self.file.write_text(json.dumps(updated))
        for _ in range(2):
            rewind.commit(self.file.parent.parent, updated, plan)
        self.assertEqual(inventory(self.scope), [dict(id=IDENTITY, title="Title", shell="zsh", cursor=cursor)])
        history = History(self.path)
        self.addCleanup(history.close)
        with self.assertRaises(ValueError):
            history.page(discarded)
        self.assertEqual(history.list("Terminal 2"), [])
        self.assertEqual(history.rename(IDENTITY, "Terminal 2")["title"], "Terminal 2")
        self.assertEqual(history.page(IDENTITY)["cursor"], cursor)
        next_session = history.start(IDENTITY, "", "bash", self.output, "", 81, 15, restart=True)
        self.assertGreater(next_session["last"], previous)
        history.append(IDENTITY, "output", "after edit")
        events = history.page(IDENTITY, after=0)["events"]
        self.assertEqual([e["data"] for e in events if e["kind"] == "output"], ["retained", "after edit"])
        self.assertEqual(history.page(IDENTITY)["events"], events)

    def test_hot_journal_after_terminated_writer_is_recovered_by_the_first_reader(self):
        history = self.history()
        history.append(IDENTITY, "output", "committed")
        history.close()
        code = """
import os, sqlite3, sys
db = sqlite3.connect(sys.argv[1])
db.execute('PRAGMA cache_size=2')
db.execute('BEGIN IMMEDIATE')
db.execute("UPDATE terminals SET title='uncommitted'")
db.execute("UPDATE events SET data=zeroblob(1048576)")
os._exit(0)
"""
        subprocess.run([sys.executable, "-c", code, str(self.path)], check=True)
        self.assertTrue(self.path.with_name(TERMINAL_HISTORY + "-journal").exists())
        reader = History(history_path(self.root, self.owner), writable=False)
        self.addCleanup(reader.close)
        self.assertEqual(reader.get(IDENTITY)["title"], "Title")
        self.assertEqual(reader.page(IDENTITY)["events"][-1]["data"], "committed")

    def test_paged_replay_is_complete_in_both_directions_and_clean_on_restart(self):
        self.assertEqual(terminal.prompt_with_terminals("test", self.scope), "test")
        history = self.history()
        data = "àà 🖥️\n" * 48000
        last = history.append(IDENTITY, "output", data)
        for _ in range(330):
            history.append(IDENTITY, "user")
        history.append(IDENTITY, "exit", exit_info=(9, None))
        self.assertEqual(history.get(IDENTITY)["exitCode"], 9)
        history.close()
        history = History(self.path)
        self.addCleanup(history.close)
        history.start(IDENTITY, "same", "bash", self.output, "other", 80, 20, restart=True)
        meta = history.list()[0]
        self.assertEqual((meta["entry"], meta["shell"], meta["exitCode"]), ("turn", "bash", None))
        self.assertGreater(meta["last"], last)
        forward, backward = [], []
        while True:
            page = history.page(IDENTITY, after=forward[-1]["seq"] if forward else 0)
            self.assertLessEqual(len(page["events"]), 256)
            self.assertLessEqual(sum(len(e["data"]) for e in page["events"]), 32768)
            forward += page["events"]
            if not page["hasMore"]:
                break
        while True:
            page = history.page(IDENTITY, before=backward[0]["seq"] if backward else None)
            backward = page["events"] + backward
            if not page["hasEarlier"]:
                break
        self.assertEqual(forward, backward)
        self.assertEqual([event["seq"] for event in forward], list(range(1, meta["last"] + 1)))
        self.assertEqual("".join(e["data"] for e in forward if e["kind"] == "output"), data)
        for invalid in (-1, True, 1.1, MAX_CURSOR + 1):
            with self.assertRaises(ValueError):
                history.page(IDENTITY, after=invalid)
        self.assertFalse(history.page(IDENTITY, after=meta["last"])["hasMore"])
        self.assertEqual(inventory(self.scope), [dict(id=IDENTITY, title="Title", shell="bash", cursor=meta["last"])])
        self.assertIn(IDENTITY, terminal.prompt_with_terminals("follow-up", self.scope))
        self.assertNotIn("🖥", terminal.prompt_with_terminals("follow-up", self.scope))
        self.assertFalse(Policy(self.scope).can_read(str(self.path)))
        self.assertNotIn(IDENTITY, self.file.read_text())

    def test_rejects_foreign_paths_database_links_and_redirected_output(self):
        with self.assertRaises(ValueError):
            history_path(self.root, "../../chat")
        self.file.write_text("keep")
        alias = self.path.with_name(TERMINAL_HISTORY + "-journal")
        for link in (alias, self.path):
            os.link(self.file, link)
            try:
                with self.assertRaises(ValueError):
                    history_path(self.root, self.owner)
            finally:
                link.unlink()
        self.assertEqual(self.file.read_text(), "keep")
        if os.name != "nt":
            output = self.file.parent / "output"
            if output.exists():
                output.rmdir()
            output.symlink_to(self.root, target_is_directory=True)
            with self.assertRaises(ValueError):
                launch_plan(self.file.parent, None, 80, 24, "it-IT")

    def test_shell_plans_for_all_platforms_and_private_environment(self):
        with patch.dict(os.environ, {"YAAM_ENGINE_TOKEN": "private", "ELECTRON_RUN_AS_NODE": "1"}):
            own, plan = launch_plan(self.file.parent, None, 90, 12, "it-IT")
        self.assertTrue(own)
        self.assertEqual(plan["cwd"], self.output)
        self.assertNotIn("YAAM_ENGINE_TOKEN", plan["env"])
        self.assertNotIn("ELECTRON_RUN_AS_NODE", plan["env"])
        for platform, default, shells in (("win32", "cmd", ["cmd", "powershell", "pwsh"]),
                                          ("darwin", "zsh", ["bash", "zsh", "sh"]),
                                          ("linux", "bash", ["sh", "bash", "fish"])):
            with self.subTest(platform=platform):
                catalog = terminal_launch.catalog({"default": shells[0], "shells": [
                    {"id": sid, "path": f"/test/{sid}"} for sid in shells]}, [], platform, default)
                self.assertEqual(catalog["default"], default)
                for sid in shells:
                    prepared = terminal_launch.prepare(str(self.root), {"shell": sid}, catalog, platform)
                    self.assertEqual(prepared["shell"]["id"], sid)
                    self.assertEqual(prepared["args"], ["-l"] if platform == "darwin" else
                                     ["-NoLogo"] if sid in ("powershell", "pwsh") else [])

    @unittest.skipIf(os.name == "nt", "POSIX login shell")
    def test_nonstandard_login_shell_is_selected_even_if_it_needs_an_alias(self):
        custom = self.root / "my shell.sh"
        custom.symlink_to("/bin/sh")
        with patch.dict(os.environ, {"SHELL": str(custom)}):
            catalog = terminal_launch.interactive_catalog()
            self.assertEqual(catalog["default"], "system")
            self.assertEqual([s["path"] for s in catalog["shells"] if s["default"]], [str(custom)])
            self.assertEqual(launch_plan(self.file.parent, None, 80, 14, "")[1]["file"], str(custom))

    def test_windows_comspec_preserves_explicit_cmd_and_powershell(self):
        cmd = r"C:\Windows\System32\cmd.exe"
        powershell = r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"
        for preferred, expected in ((cmd, "cmd"), (powershell, "powershell"), (r"C:\Program Files\Shell\pwsh.exe", "pwsh")):
            win = SimpleNamespace(name="nt", path=ntpath, environ={"COMSPEC": preferred})
            base = dict(shells=[dict(id="cmd", path=preferred), dict(id="powershell", path=powershell)])
            with self.subTest(preferred=preferred), patch.object(terminal_launch, "os", win), \
                    patch.object(terminal_launch, "catalog", return_value=base), \
                    patch.object(terminal_launch.shells, "_executable", side_effect=lambda p: p):
                choices = terminal_launch.interactive_catalog()
                self.assertEqual(choices["default"], expected)
                self.assertEqual([r["path"] for r in choices["shells"] if r["default"]], [preferred])
                self.assertEqual(next(r["path"] for r in choices["shells"] if r["id"] == "cmd"), cmd)
                prepared = terminal_launch.prepare(str(self.root), {"shell": "powershell"}, choices,
                                                   "win32", home=str(self.root), languageSet=True)
                self.assertEqual((prepared["shell"]["path"], prepared["args"]), (powershell, ["-NoLogo"]))

    def test_winpty_socket_contract_with_unicode_input_output_and_eof(self):
        from engine import pty_service
        rx, tx = socket.socketpair()
        self.addCleanup(rx.close)
        self.addCleanup(tx.close)
        selector = selectors.DefaultSelector()
        self.addCleanup(selector.close)
        proxy = Mock(fd=rx.fileno(), pid=99_999_999)
        proxy.isalive.return_value = True
        proxy.read.side_effect = lambda size: rx.recv(size).decode("utf8")
        api = Mock()
        api.spawn.return_value = proxy
        received = []
        with patch.dict(sys.modules, {"winpty": SimpleNamespace(PtyProcess=api)}), \
                patch.object(pty_service, "os", SimpleNamespace(name="nt")):
            command = dict(file="powershell.exe", args=["-NoLogo"], cwd=self.output, env={}, rows=19, cols=92)
            session = pty_service.Session(IDENTITY, command)
            session.consume = received.append
            session.watch(selector)
            api.spawn.assert_called_once_with(["powershell.exe", "-NoLogo"], cwd=self.output, env={}, dimensions=(19, 92))
            session.write("echo tè\r")
            proxy.write.assert_called_once_with("echo tè\r")
            tx.sendall("tè\r\n".encode("utf-8"))
            self.assertIs(selector.select(2)[0][0].data, session)
            session.output()
            self.assertEqual(received, ["tè\r\n"])
            proxy.read.side_effect = EOFError()
            proxy.isalive.return_value = False
            session.output()
            self.assertTrue(session.eof)
            session.close(selector)
            proxy.close.assert_called_once()

    def test_windows_worker_keeps_reading_console_after_the_process_has_exited(self):
        from engine import pty_service
        rx, tx = socket.socketpair()
        self.addCleanup(rx.close)
        self.addCleanup(tx.close)
        done = threading.Event()
        command = dict(op="chat", action="create_terminal", id="create", chatId=self.owner,
                       root=str(self.root), fields={})
        requests = iter([(json.dumps(command) + "\n").encode()])
        def stdin(fd, count):
            part = next(requests, None)
            if part:
                return part
            done.wait(5)
            return b""

        process = Mock(fd=rx.fileno(), exitstatus=7, signalstatus=None)
        def exited():
            if tx.fileno() != -1:
                # The OS has an exit code, but the independent ConPTY reader
                # will only forward these bytes on the next selector cycle.
                tx.sendall("caffè 🖥\r\n".encode())
                tx.close()
            return False
        def receive(count):
            chunk = rx.recv(count)
            if not chunk:
                raise EOFError
            return chunk.decode()
        process.isalive.side_effect = exited
        process.read.side_effect = receive
        def notice(**event):
            if event.get("active") == 0:
                done.set()
        win = SimpleNamespace(name="nt", read=stdin)
        with patch.dict(sys.modules, {"winpty": SimpleNamespace(PtyProcess=Mock(spawn=Mock(return_value=process)))}), \
                patch.object(pty_service, "os", win), patch.object(pty_service, "signal", Mock()), \
                patch.object(pty_service, "send", notice):
            pty_service.serve()
        self.assertTrue(done.is_set())
        reader = History(self.path, writable=False)
        self.addCleanup(reader.close)
        record, = reader.list()
        self.assertEqual(record["exitCode"], 7)
        self.assertEqual([(e["kind"], e["data"]) for e in reader.page(record["id"])["events"][-2:]],
                         [("output", "caffè 🖥\r\n"), ("exit", "")])

    @unittest.skipIf(os.name == "nt", "POSIX descriptor draining")
    def test_project_close_drains_bytes_that_are_still_waiting_in_the_pty(self):
        from engine import pty_service
        rx, tx = socket.socketpair()
        self.addCleanup(rx.close)
        self.addCleanup(tx.close)
        selector = selectors.DefaultSelector()
        self.addCleanup(selector.close)
        process = Mock(fd=rx.fileno())
        process.isalive.return_value = False
        with patch("ptyprocess.PtyProcess.spawn", return_value=process):
            session = pty_service.Session(IDENTITY, {"file": "/bin/sh"})
            received = []
            session.consume = received.append
            session.watch(selector)
            tx.sendall("ultimo risultato\r\n".encode())
            session.close(selector)
            self.assertEqual(received, ["ultimo risultato\r\n"])
            process.close.assert_called_once()
