import asyncio
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import types
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import Mock, patch

from engine import print_dialog, runtime
from engine.ask_dialog import DIALOG_STYLE
from engine.ask_mcp import _enabled_tools
from engine.kb import BUILTIN_MCPS, PRINT_TOOL, mcps_from_kb_refs
from engine.mcp_inject import _YAAM_tools_from_mcps, _servers_from_mcps, llm_mcp
from engine.paths import mcp_server_command
from engine.print_message import print_message_dialog
from engine.providers import _mcp_hints


class PrintMessageTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()

    def tearDown(self):
        runtime.reset()

    def process(self, stdout, stderr="", code=0):
        process = Mock(returncode=code)
        process.communicate.return_value = (stdout, stderr)
        process.poll.return_value = code
        return process

    def test_large_unicode_text_uses_stdin_and_process_registration(self):
        message = "  Caffè 🐬\n</script><img src=x onerror=alert(1)>\n" * 20000
        process = self.process('{"ok":true,"acknowledged":true}\n')
        with patch("engine.print_message.subprocess.Popen", return_value=process) as popen, \
                patch("engine.print_message.engine_python", return_value="/fixture/python"), \
                patch("engine.print_message.runtime.register_proc") as register, \
                patch("engine.print_message.runtime.unregister_proc") as unregister:
            self.assertEqual(print_message_dialog(message), {"ok": True, "acknowledged": True})
        self.assertEqual(popen.call_args.args[0], ["/fixture/python", "-m", "engine.print_dialog"])
        self.assertNotIn("start_new_session", popen.call_args.kwargs)
        self.assertNotIn("creationflags", popen.call_args.kwargs)
        self.assertEqual(popen.call_args.kwargs["encoding"], "utf-8")
        sent = json.loads(process.communicate.call_args.kwargs["input"])
        self.assertEqual(sent["message"], message)
        self.assertIn("chunks", sent)
        register.assert_called_once_with(process)
        unregister.assert_called_once_with(process)

    def test_acknowledgment_dismissal_and_invalid_responses_are_distinct(self):
        cases = [
            ('{"ok":true,"acknowledged":false,"cancelled":true}', 0, {"ok": True, "acknowledged": False, "cancelled": True}),
            ('{"ok":false,"acknowledged":false,"error":"GUI unavailable"}', 1, {"ok": False, "acknowledged": False, "error": "GUI unavailable"}),
            ('{"ok":true,"acknowledged":"yes"}', 0, {"ok": False, "acknowledged": False, "error": "The message window returned invalid data."}),
            ('{"ok":true,"acknowledged":true}', 1, {"ok": False, "acknowledged": False, "error": "The message window returned invalid data."}),
            ('not JSON', 0, {"ok": False, "acknowledged": False, "error": "The message window returned invalid data."}),
        ]
        for stdout, code, expected in cases:
            with self.subTest(stdout=stdout, code=code), patch("engine.print_message.subprocess.Popen", return_value=self.process(stdout, code=code)):
                self.assertEqual(print_message_dialog("message"), expected)

    def test_cancellation_before_launch_does_not_open_a_window(self):
        runtime.request_cancel()
        with patch("engine.print_message.subprocess.Popen") as popen:
            self.assertEqual(print_message_dialog("message"), {"ok": True, "acknowledged": False, "cancelled": True})
            popen.assert_not_called()

    def test_stop_kills_a_real_waiting_child_without_a_gui(self):
        real_popen = subprocess.Popen
        started = threading.Event()
        children = []
        def child(_argv, **kwargs):
            process = real_popen([sys.executable, "-c", "import sys,time; sys.stdin.read(); time.sleep(30)"], **kwargs)
            children.append(process)
            started.set()
            return process
        def stop():
            self.assertTrue(started.wait(3))
            runtime.request_halt()
        stopper = threading.Thread(target=stop)
        stopper.start()
        with patch("engine.print_message.subprocess.Popen", side_effect=child):
            result = print_message_dialog("Large text 🐬" * 30000)
        stopper.join(3)
        self.assertFalse(stopper.is_alive())
        self.assertEqual(result, {"ok": True, "acknowledged": False, "cancelled": True})
        self.assertIsNotNone(children[0].poll())
        self.assertEqual(runtime._procs, set())

    def test_cancel_while_waiting_and_pipe_retries_keep_the_result_cancelled(self):
        process = self.process("")
        def communicate(input=None, timeout=None):
            if timeout is not None:
                runtime.request_cancel()
                raise subprocess.TimeoutExpired("fixture", timeout)
            return "", ""
        process.communicate.side_effect = communicate
        with patch("engine.print_message.subprocess.Popen", return_value=process), patch("engine.print_message.runtime.kill_process") as kill:
            self.assertEqual(print_message_dialog("message"), {"ok": True, "acknowledged": False, "cancelled": True})
        kill.assert_called_once_with(process)
        self.assertEqual(runtime._procs, set())

    def test_launch_failure_and_nontext_fail_without_success(self):
        with patch("engine.print_message.subprocess.Popen", side_effect=OSError("fixture unavailable")):
            result = print_message_dialog("message")
        self.assertFalse(result["ok"])
        self.assertIn("fixture unavailable", result["error"])
        with patch("engine.print_message.subprocess.Popen") as popen:
            self.assertFalse(print_message_dialog({"message": "wrong type"})["ok"])
            popen.assert_not_called()


class _ClosedEvent:
    def __init__(self):
        self.callbacks = []

    def __iadd__(self, callback):
        self.callbacks.append(callback)
        return self


class _GuiExited(BaseException):
    pass


class PrintDialogTests(unittest.TestCase):
    def setUp(self):
        print_dialog._sent.clear()

    def test_shared_style_plaintext_payload_only_ok_and_native_window_options(self):
        window = types.SimpleNamespace(events=types.SimpleNamespace(closed=_ClosedEvent()))
        webview = types.SimpleNamespace(create_window=Mock(return_value=window), start=Mock())
        message = '  Caffè 🐬\n</script><script>alert("x")</script>\u2028'
        with patch.dict(sys.modules, {"webview": webview}):
            self.assertEqual(print_dialog.run_dialog(message), {"ok": True, "acknowledged": False, "cancelled": True})
        options = webview.create_window.call_args.kwargs
        html = options["html"]
        self.assertIn(DIALOG_STYLE, html)
        self.assertIn("prefers-color-scheme: dark", html)
        self.assertIn("host.innerHTML = payload.html", html)
        self.assertNotIn("function renderBlocks", html)
        markup = html.split("<script>", 1)[0]
        self.assertNotIn("<textarea", markup)
        self.assertNotIn("<input", markup)
        self.assertNotIn('id="options"', markup)
        self.assertEqual(markup.count("<button "), 1)
        self.assertIn('id="acknowledge"></button>', html)
        self.assertIn('button.textContent = t("OK")', html)
        catalog = json.loads(html.split('const uiCatalog = ', 1)[1].split(';\n', 1)[0])
        self.assertTrue(catalog['translations']['OK'])
        self.assertNotIn('</script><script>alert', html)
        payload = html.rsplit("const payload = ", 1)[1].split(";\n", 1)[0]
        parsed = json.loads(payload)
        self.assertEqual(parsed["message"], message)
        self.assertTrue(any(chunk.get("type") == "md" and "Caffè" in chunk.get("text", "") for chunk in parsed["chunks"]))
        self.assertEqual((options["width"], options["height"], options["min_size"]), (720, 640, (420, 360)))
        self.assertTrue(options["text_select"])
        self.assertFalse(options["easy_drag"])
        self.assertEqual(len(window.events.closed.callbacks), 1)
        webview.start.assert_called_once_with()

    def test_ok_and_x_emit_one_result_and_exit(self):
        for acknowledge in (True, False):
            print_dialog._sent.clear()
            output = io.StringIO()
            with self.subTest(acknowledge=acknowledge), redirect_stdout(output), \
                    patch("engine.print_dialog.os._exit", side_effect=_GuiExited) as exit_process:
                with self.assertRaises(_GuiExited):
                    print_dialog._Api().acknowledge() if acknowledge else print_dialog._finish(False)
                print_dialog._finish(False)
            expected = {"ok": True, "acknowledged": acknowledge}
            if not acknowledge:
                expected["cancelled"] = True
            self.assertEqual(json.loads(output.getvalue()), expected)
            exit_process.assert_called_once_with(0)

    def test_stdin_entrypoint_preserves_text_and_reports_missing_gui(self):
        message = "  Unicode è\n\nend  "
        for missing in (False, True):
            output = io.StringIO()
            with self.subTest(missing=missing), patch("sys.stdin", io.StringIO(json.dumps({"message": message}))), \
                    redirect_stdout(output), patch("engine.print_dialog.run_dialog", side_effect=ImportError if missing else None,
                                                 return_value={"ok": True, "acknowledged": True}) as dialog:
                self.assertEqual(print_dialog.main(), int(missing))
            dialog.assert_called_once_with(message, None, project_root=None)
            result = json.loads(output.getvalue())
            self.assertEqual(result["ok"], not missing)
            if missing:
                self.assertIn("pywebview", result["error"])


class PrintMcpTests(unittest.TestCase):
    @unittest.skipUnless(importlib.util.find_spec("mcp"), "Run with engine/.venv/bin/python for MCP SDK checks")
    def test_real_mcp_stdio_lists_message_only_schema_and_returns_shared_result(self):
        asyncio.run(self.exercise_stdio())

    async def exercise_stdio(self):
        from mcp.client.session import ClientSession
        from mcp.client.stdio import StdioServerParameters, stdio_client
        root = Path(__file__).resolve().parents[1]
        driver = "\n".join([
            "from unittest.mock import patch",
            "from engine.ask_mcp import main",
            "def dialog(message):",
            "    assert message == 'Caffè 🐬\\n<literal>'",
            "    return {'ok': True, 'acknowledged': True}",
            "with patch('engine.print_message.print_message_dialog', side_effect=dialog):",
            "    main()",
        ])
        params = StdioServerParameters(command=sys.executable, args=["-c", driver], cwd=str(root),
                                       env={**os.environ, "YAAM_MCP_TOOLS": PRINT_TOOL, "PYTHONPATH": str(root)})
        with tempfile.TemporaryFile(mode="w+", encoding="utf-8") as stderr:
            async with stdio_client(params, errlog=stderr) as (reader, writer):
                async with ClientSession(reader, writer, read_timeout_seconds=10) as session:
                    initialized = await session.initialize()
                    self.assertEqual(initialized.server_info.name, "YAAM")
                    available = await session.list_tools()
                    self.assertEqual([tool.name for tool in available.tools], [PRINT_TOOL])
                    schema = available.tools[0].input_schema
                    self.assertEqual(schema["required"], ["message"])
                    self.assertEqual(set(schema["properties"]), {"message"})
                    result = await session.call_tool(PRINT_TOOL, {"message": "Caffè 🐬\n<literal>"})
                    self.assertFalse(result.is_error)
                    self.assertEqual(json.loads(result.content[0].text), {"ok": True, "acknowledged": True})

    def test_tool_is_ordinary_optional_catalog_entry_and_selected_provider_hint(self):
        refs = [{"kind": "mcp", "server": "YAAM", "name": PRINT_TOOL}]
        self.assertIn(refs[0], BUILTIN_MCPS)
        self.assertIn(refs[0], mcps_from_kb_refs([{"kind": "folder", "name": "MCP"}]))
        self.assertEqual(_YAAM_tools_from_mcps(refs), [PRINT_TOOL])
        self.assertEqual(_servers_from_mcps([{"name": PRINT_TOOL}]), {"YAAM"})
        self.assertEqual(mcp_server_command(refs)["env"]["YAAM_MCP_TOOLS"], PRINT_TOOL)
        self.assertIn("YAAM_print(message)", _mcp_hints(refs))
        self.assertNotIn("YAAM_print", _mcp_hints([]))
        self.assertNotIn("YAAM_print", _mcp_hints([{**refs[0], "server": "external"}]))
        with patch.dict(os.environ, {"YAAM_MCP_TOOLS": PRINT_TOOL}):
            self.assertEqual(_enabled_tools(), {PRINT_TOOL})

    def test_all_three_provider_configs_include_only_selected_print_tool(self):
        refs = [{"kind": "mcp", "server": "YAAM", "name": PRINT_TOOL}]
        with tempfile.TemporaryDirectory() as directory, patch("engine.mcp_inject.Path.home", return_value=Path(directory)):
            for provider in ("openai", "claude", "grok"):
                with self.subTest(provider=provider), llm_mcp(provider, refs) as (argv, env):
                    if provider == "claude":
                        spec = json.loads(Path(argv[1]).read_text())["mcpServers"]["YAAM"]
                        self.assertEqual(spec["env"]["YAAM_MCP_TOOLS"], PRINT_TOOL)
                    elif provider == "grok":
                        text = (Path(env["GROK_HOME"]) / "config.toml").read_text()
                        self.assertIn('YAAM_MCP_TOOLS = "YAAM_print"', text)
                    else:
                        self.assertIn('mcp_servers.YAAM.env.YAAM_MCP_TOOLS="YAAM_print"', argv)

    def test_mcp_registration_calls_shared_dialog_only_when_selected(self):
        servers = []
        class Server:
            def __init__(self, name, **kwargs):
                self.tools = {}
                servers.append(self)
            def tool(self):
                def register(function):
                    self.tools[function.__name__] = function
                    return function
                return register
            def run(self):
                pass
        server_module = types.ModuleType("mcp.server")
        server_module.MCPServer = Server
        type_module = types.ModuleType("mcp_types")
        type_module.CallToolResult = type_module.ImageContent = type_module.TextContent = dict
        from engine.ask_mcp import main
        with patch.dict(sys.modules, {"mcp.server": server_module, "mcp_types": type_module}), \
                patch.dict(os.environ, {"YAAM_MCP_TOOLS": PRINT_TOOL}), \
                patch("engine.print_message.print_message_dialog", return_value={"ok": True, "acknowledged": True}) as dialog:
            main()
            self.assertEqual(set(servers[-1].tools), {PRINT_TOOL})
            self.assertEqual(servers[-1].tools[PRINT_TOOL]("Caffè\n🐬"), {"ok": True, "acknowledged": True})
            dialog.assert_called_once_with("Caffè\n🐬")
            with patch.dict(os.environ, {"YAAM_MCP_TOOLS": "YAAM_to_pdf"}):
                main()
                self.assertNotIn(PRINT_TOOL, servers[-1].tools)


if __name__ == "__main__":
    unittest.main()
