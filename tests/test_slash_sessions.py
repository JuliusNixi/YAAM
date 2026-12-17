"""Own-chat native command routing and anchored exports; no global history."""
from contextlib import redirect_stdout
import gzip
import io
import json
import os
from pathlib import Path
import shlex
import sys
import tempfile
import unittest
from unittest.mock import patch

from engine.chat_isolation import chat_isolation, provider_runtime_env
from engine.errors import EngineError
from engine.project_layout import chat_tmp_dir
from engine.provider_sessions import save_provider_session, load_provider_session
from engine.slash_sessions import retained_slash_session, execute_retained_slash, _capture_trace


class RetainedSlashTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="slash-session-", dir=os.environ.get("YAAM_TEST_TMP"))
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name).resolve()
        self.root, self.user = self.base / "project", self.base / "user"
        self.root.mkdir()
        self.user.mkdir()
        self.parent = chat_tmp_dir(self.root, "own")
        self.output = self.root / "YAAM-data/chats/own/output"
        self.metadata = self.parent / "provider-session.json"
        self.environment = patch.dict(os.environ, {"HOME": str(self.user),
            "CODEX_HOME": str(self.user / ".codex"), "GROK_HOME": str(self.user / ".grok"),
            "CLAUDE_CONFIG_DIR": str(self.user / ".claude")}, clear=True)
        self.environment.start()
        self.addCleanup(self.environment.stop)
        from engine import runtime
        runtime.reset()
        self.addCleanup(runtime.reset)

    def scope(self, identity="own"):
        return {"root": str(self.root), "chat_id": identity, "read_paths": [], "read_chat_ids": [identity],
                "output_dir": str(self.root / "YAAM-data/chats" / identity / "output"),
                "temp_dir": str(self.root / "YAAM-data/chats" / identity / "tmp"),
                "media_dir": str(self.root / "YAAM-data/chats" / identity / "media"),
                "write_dirs": [str(self.root / "YAAM-data/chats" / identity / name) for name in ("output", "tmp")]}

    def save(self, provider="grok"):
        with chat_isolation(self.scope()):
            env = provider_runtime_env()
            key = {"openai": "CODEX_HOME", "claude": "CLAUDE_CONFIG_DIR", "grok": "GROK_HOME"}[provider]
            source = Path(env[key])
            (source / "sessions").mkdir(exist_ok=True)
            (source / "sessions/native-own.json").write_text('{"text":"own fixture"}')
            public = save_provider_session(provider, "chosen", "native-own", env)
            saved = load_provider_session(provider, "chosen", public)[1]
        return public, saved

    def invocation(self, name, args=()):
        return {"name": name, "args": list(args), "raw": "/" + shlex.join([name, *args])}

    def test_read_commands_bind_only_the_exact_saved_home_and_restore_environment(self):
        for provider, name, key in (("grok", "usage", "GROK_HOME"),
                ("claude", "logs", "CLAUDE_CONFIG_DIR"), ("openai", "agents", "CODEX_HOME")):
            public, saved = self.save(provider)
            with self.subTest(provider=provider), chat_isolation(self.scope()):
                with retained_slash_session(provider, "chosen", self.invocation(name), public) as state:
                    self.assertEqual(provider_runtime_env()[key], str(saved))
                    self.assertTrue(state["usesSnapshot"])
                    if name != "agents":
                        self.assertEqual(state["source"], f"/{name} native-own")
                self.assertNotEqual(provider_runtime_env()[key], str(saved))
                self.assertEqual(state["providerSession"], public)
                self.assertTrue(self.metadata.is_file())

    def test_grok_sessions_read_subcommands_keep_their_query_and_snapshot(self):
        public, saved = self.save()
        with chat_isolation(self.scope()):
            for args in ([], ["list"], ["search", "a phrase"]):
                original = self.invocation("sessions", args)
                with retained_slash_session("grok", "chosen", original, public) as state:
                    self.assertTrue(state["usesSnapshot"])
                    self.assertEqual(shlex.split(state["source"][1:]), ["sessions", *args])
                    self.assertEqual(provider_runtime_env()["GROK_HOME"], str(saved))
            with retained_slash_session("grok", "chosen", self.invocation("sessions", ["delete", "native-own"]), public) as state:
                self.assertFalse(state["usesSnapshot"])

    def test_non_session_commands_preserve_metadata_without_binding_old_state(self):
        public, saved = self.save()
        with chat_isolation(self.scope()):
            with retained_slash_session("grok", "chosen", self.invocation("doctor"), public) as state:
                self.assertFalse(state["usesSnapshot"])
                self.assertNotEqual(provider_runtime_env()["GROK_HOME"], str(saved))
            self.assertEqual(state["providerSession"], public)
            with retained_slash_session("grok", "other-model", self.invocation("doctor"), public) as stale:
                self.assertIsNone(stale["providerSession"])
            self.assertTrue(saved.exists())

    def test_no_snapshot_or_help_never_discovers_a_latest_or_global_session(self):
        self.save()
        with chat_isolation(self.scope()), patch("engine.slash_sessions.load_provider_session") as load:
            with retained_slash_session("grok", "chosen", self.invocation("usage"), None) as state:
                self.assertEqual(state["source"], "/usage")
                self.assertFalse(state["usesSnapshot"])
            load.assert_not_called()
        with chat_isolation(self.scope()):
            with retained_slash_session("grok", "wrong", self.invocation("usage", ["--help"]), {}) as state:
                self.assertEqual(state["source"], "/usage --help")
                self.assertFalse(state["usesSnapshot"])

    def test_wrong_provider_model_scope_and_generation_fail_before_native_dispatch(self):
        public, _ = self.save()
        attempts = [("claude", "chosen", public, self.scope()),
                    ("grok", "wrong", public, self.scope()),
                    ("grok", "chosen", {**public, "sessionId": "foreign"}, self.scope()),
                    ("grok", "chosen", public, self.scope("other"))]
        for provider, model, expected, scope in attempts:
            name = "logs" if provider == "claude" else "usage"
            with self.subTest(provider=provider, model=model, expected=expected), chat_isolation(scope):
                with self.assertRaises(EngineError):
                    with retained_slash_session(provider, model, self.invocation(name), expected):
                        self.fail("must not dispatch")
        (self.parent / "provider-session-generation").write_text("deleted")
        with chat_isolation(self.scope()), self.assertRaises(EngineError):
            with retained_slash_session("grok", "chosen", self.invocation("usage"), public):
                self.fail("must not dispatch")

    def test_explicit_identifiers_cannot_select_another_saved_or_global_session(self):
        public, _ = self.save()
        with chat_isolation(self.scope()):
            for name in ("usage", "export", "trace"):
                for args in (["foreign"], ["../foreign"], ["--debug-file", "debug.log", "foreign"]):
                    with self.subTest(name=name, args=args), self.assertRaises(EngineError):
                        with retained_slash_session("grok", "chosen", self.invocation(name, args), public):
                            self.fail("must not dispatch")

    def test_explicit_usage_turn_and_flags_are_preserved(self):
        public, _ = self.save()
        with chat_isolation(self.scope()):
            invocation = self.invocation("usage", ["--debug-file", "a log.txt", "native-own", "2"])
            with retained_slash_session("grok", "chosen", invocation, public) as state:
                self.assertEqual(shlex.split(state["source"][1:]), ["usage", *invocation["args"]])
                self.assertEqual(invocation["args"], ["--debug-file", "a log.txt", "native-own", "2"])

    def test_generation_change_during_read_does_not_republish_stale_metadata(self):
        public, _ = self.save()
        with chat_isolation(self.scope()):
            with retained_slash_session("grok", "chosen", self.invocation("usage"), public) as state:
                (self.parent / "provider-session-generation").write_text("deleted-mid-command")
            self.assertIsNone(state["providerSession"])

    def test_command_failure_keeps_valid_retained_metadata(self):
        public, _ = self.save()
        with chat_isolation(self.scope()):
            with self.assertRaisesRegex(EngineError, "native error"):
                with retained_slash_session("grok", "chosen", self.invocation("usage"), public) as state:
                    raise EngineError("native error")
            self.assertEqual(state["providerSession"], public)

    def test_export_uses_native_stdout_then_creates_requested_file_in_own_output(self):
        public, _ = self.save()
        calls, display = [], io.StringIO()
        def execute(source):
            calls.append(source)
            print("# native private content")
            return {"code": 0, "stdout": "# native private content\n", "stderr": ""}
        with chat_isolation(self.scope()), redirect_stdout(display):
            with retained_slash_session("grok", "chosen", self.invocation("export", ["native-own", "nested/report.md"]), public) as state:
                result = execute_retained_slash(state, execute, self.root)
        self.assertEqual(calls, ["/export native-own"])
        self.assertEqual(display.getvalue(), "")
        self.assertEqual((self.output / "nested/report.md").read_text(), "# native private content\n")
        self.assertEqual(result["code"], 0)
        self.assertNotIn("# native", result["output"])

    def test_export_rejects_external_traversal_symlink_and_existing_targets(self):
        public, _ = self.save()
        outside = self.base / "outside"
        outside.mkdir()
        with chat_isolation(self.scope()):
            (self.output / "link").symlink_to(outside, target_is_directory=True)
            (self.output / "existing.md").write_text("keep")
            for value in (str(outside / "file.md"), "../other.md", "link/file.md", "existing.md"):
                with self.subTest(value=value):
                    with retained_slash_session("grok", "chosen", self.invocation("export", ["native-own", value]), public) as state:
                        with self.assertRaises((EngineError, OSError)):
                            execute_retained_slash(state, lambda _: {"code": 0, "stdout": "native"}, self.root)
            self.assertEqual((self.output / "existing.md").read_text(), "keep")
            self.assertEqual(list(outside.iterdir()), [])

    def test_export_writer_rejects_a_directory_replaced_after_validation(self):
        public, _ = self.save()
        outside = self.base / "outside"
        outside.mkdir()
        with chat_isolation(self.scope()):
            nested = self.output / "nested"
            nested.mkdir()
            def replace(_):
                nested.rmdir()
                nested.symlink_to(outside, target_is_directory=True)
                return {"code": 0, "stdout": "native"}
            with retained_slash_session("grok", "chosen", self.invocation("export", ["native-own", "nested/report.md"]), public) as state:
                with self.assertRaises(OSError):
                    execute_retained_slash(state, replace, self.root)
            self.assertFalse((outside / "report.md").exists())

    def test_trace_captures_native_gzip_and_persists_only_verified_local_archive(self):
        public, _ = self.save()
        archive = gzip.compress(b"native trace archive fixture")
        wire = archive + json.dumps({"session_id": "native-own", "status": "exported", "local_path": "/dev/stdout"}).encode()
        with chat_isolation(self.scope()), patch("engine.providers.resolve_binary", return_value="/native/grok"), \
                patch("engine.slash_sessions._capture_trace", return_value=(io.BytesIO(wire), 0, "")) as capture:
            with retained_slash_session("grok", "chosen", self.invocation("trace", ["native-own", "-o", "nested/trace.tar.gz"]), public) as state:
                result = execute_retained_slash(state, lambda _: self.fail("text runner would corrupt gzip"), self.root)
        argv = capture.call_args.args[0]
        self.assertIn("--local", argv)
        self.assertIn("--json", argv)
        self.assertEqual(argv[-2:], ["--output", "/dev/stdout"])
        self.assertNotIn("nested/trace.tar.gz", argv)
        self.assertEqual((self.output / "nested/trace.tar.gz").read_bytes(), archive)
        self.assertEqual(result["code"], 0)

    def test_trace_cannot_publish_a_partial_archive_or_foreign_metadata(self):
        public, _ = self.save()
        for wire in (b"not a gzip", gzip.compress(b"partial")[:-2],
                gzip.compress(b"valid") + b'{"status":"exported","session_id":"foreign"}'):
            with self.subTest(wire=wire[:10]), chat_isolation(self.scope()), \
                    patch("engine.providers.resolve_binary", return_value="/native/grok"), \
                    patch("engine.slash_sessions._capture_trace", return_value=(io.BytesIO(wire), 0, "")):
                with retained_slash_session("grok", "chosen", self.invocation("trace"), public) as state:
                    with self.assertRaises(EngineError):
                        execute_retained_slash(state, None, self.root)
                self.assertEqual(list(self.output.iterdir()), [])

    def test_binary_capture_uses_real_descriptor_and_runtime_cleanup(self):
        from engine import runtime
        with chat_isolation(self.scope()), patch("engine.chat_isolation.prepare_provider_launch", side_effect=lambda argv, env: (argv, env)):
            stream, code, stderr = _capture_trace([sys.executable, "-c", "import sys;sys.stdout.buffer.write(b'\\x00\\xffgzip');sys.stderr.write('diagnostic')"], self.root, 2000, self.scope())
            with stream:
                self.assertEqual(stream.read(), b"\x00\xffgzip")
            self.assertEqual(code, 0)
            self.assertEqual(stderr, "diagnostic")
            self.assertFalse(runtime._procs)
            self.assertFalse(list(self.parent.glob("native-trace-*")))

    def test_binary_capture_timeout_and_prelaunch_stop_leave_no_process_or_file(self):
        from engine import runtime
        with chat_isolation(self.scope()), patch("engine.chat_isolation.prepare_provider_launch", side_effect=lambda argv, env: (argv, env)):
            with self.assertRaisesRegex(EngineError, "timed out"):
                _capture_trace([sys.executable, "-c", "import time;time.sleep(10)"], self.root, 30, self.scope())
            self.assertFalse(runtime._procs)
            self.assertFalse(list(self.parent.glob("native-trace-*")))
            runtime.request_halt()
            with patch("engine.slash_sessions.subprocess.Popen") as launch:
                stream, code, _ = _capture_trace(["unused"], self.root, 100, self.scope())
                stream.close()
                self.assertLess(code, 0)
                launch.assert_not_called()

    def run_chat(self, provider, prompt, public, execute=None, llm=None):
        from engine.chat import main
        from engine.slash import parse_help
        payload = {"conversationId": "own", "cwd": str(self.root), "provider": provider,
                   "model": "chosen", "providerSession": public, "input": prompt, "prompt": prompt}
        output = io.StringIO()
        with patch("sys.stdin", io.StringIO(json.dumps(payload))), redirect_stdout(output), \
                patch("engine.chat.signal.signal"), patch("engine.chat.build_chat_scope", return_value=self.scope()), \
                patch("engine.slash.list_commands", return_value={"commands": parse_help("/usage  Native usage\n/doctor  Native diagnostics\n/exec [prompt]  Run prompt")}), \
                patch("engine.slash.execute_slash", side_effect=execute or (lambda *a, **k: {"code": 0, "stdout": "ok"})) as command, \
                patch("engine.chat.run_llm_cli", side_effect=llm or EngineError("ordinary fixture failure")) as ordinary:
            main()
        return json.loads(output.getvalue().splitlines()[-1])["result"], command, ordinary

    def test_chat_routes_usage_before_invalidation_and_returns_session(self):
        public, saved = self.save()
        def execute(*args, **kwargs):
            self.assertEqual(args[1], "/usage native-own")
            self.assertEqual(provider_runtime_env()["GROK_HOME"], str(saved))
            self.assertTrue(self.metadata.exists())
            return {"code": 0, "stdout": "native usage"}
        result, command, ordinary = self.run_chat("grok", "/usage", public, execute=execute)
        self.assertTrue(result["ok"])
        self.assertTrue(result["sessionClosed"])
        self.assertEqual(result["providerSession"], public)
        self.assertTrue(self.metadata.exists())
        ordinary.assert_not_called()

    def test_failed_slash_keeps_session_but_plain_prompt_invalidates_it(self):
        public, _ = self.save()
        result, _, ordinary = self.run_chat("grok", "/doctor", public,
            execute=lambda *a, **k: (_ for _ in ()).throw(EngineError("diagnostic failure")))
        self.assertFalse(result["ok"])
        self.assertTrue(result["sessionClosed"])
        self.assertEqual(result["providerSession"], public)
        self.assertTrue(self.metadata.exists())
        ordinary.assert_not_called()
        result, _, _ = self.run_chat("grok", "hello", public)
        self.assertFalse(result["ok"])
        self.assertFalse(self.metadata.exists())

    def test_plain_codex_exec_is_a_normal_turn_and_invalidates_old_session(self):
        public, _ = self.save("openai")
        result, command, ordinary = self.run_chat("openai", "/exec reply OK", public)
        command.assert_not_called()
        ordinary.assert_called_once()
        self.assertFalse(self.metadata.exists())
        self.assertNotIn("providerSession", result)
        self.assertNotIn("sessionClosed", result)

    def test_invalid_slash_parameters_still_return_the_valid_retained_session(self):
        public, _ = self.save()
        result, command, ordinary = self.run_chat("grok", "/usage foreign-id", public)
        self.assertFalse(result["ok"])
        self.assertEqual(result["providerSession"], public)
        self.assertTrue(result["sessionClosed"])
        command.assert_not_called()
        ordinary.assert_not_called()


if __name__ == "__main__":
    unittest.main()
