"""Large scope snapshots must not consume native argv or environment space."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from engine.chat_isolation import chat_isolation, current_scope, path_is_readable
from engine.chat_scope import build_chat_scope
from engine.conversation_isolation_mcp import SERVER, create_server, instructions, scope_snapshot
from engine.live_scope import live_scope_bridge, live_scope_env, request_live_scope, URL_ENV, TOKEN_ENV
from engine.mcp_inject import llm_mcp
from engine.project_layout import chat_file
from engine.scope_transport import (
    SCOPE_ENV, SCOPE_FILE_ENV, load_scope_environment, scope_environment,
)
from tests.mcp_inject_util import injected_servers


class ScopeTransportTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix="YAAM-scope-transport-")
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name).resolve()
        # The grants derived from the chat's messages, which the tests extend.
        self.scope = build_chat_scope({"conversationId": "own", "input": "hello"}, self.root)["derived_scope"]

    def test_all_providers_use_one_complete_large_snapshot_with_bounded_metadata(self):
        paths = [str(self.root / "YAAM-data/.attachments" / ("document-" + str(i) + "-" + "é" * 65 + ".txt"))
                 for i in range(7000)]
        self.scope["read_paths"].extend(paths)
        self.scope["attachment_paths"] = paths
        self.assertGreater(len(json.dumps(self.scope).encode()), 2 * 1024 * 1024)
        files = []
        with patch("engine.mcp_inject.Path.home", return_value=self.root), chat_isolation(self.scope):
            expected = current_scope()
            for provider in ("claude", "openai", "grok", "qwen", "antigravity"):
                with self.subTest(provider=provider), llm_mcp(provider, [], chat_preview_root=self.root) as (argv, env):
                    servers = injected_servers(provider, argv, env)
                    isolation = servers[SERVER]["env"]
                    preview = servers["YAAM_file_preview_chat_sys"]["env"]
                    self.assertNotIn(SCOPE_ENV, isolation)
                    self.assertNotIn(SCOPE_ENV, preview)
                    self.assertEqual(isolation[SCOPE_FILE_ENV], preview[SCOPE_FILE_ENV])
                    self.assertEqual(load_scope_environment(isolation, required=True), expected)
                    self.assertEqual(load_scope_environment(preview, required=True), expected)
                    self.assertLess(sum(len(arg.encode()) + 1 for arg in argv), 16 * 1024)
                    for spec in servers.values():
                        self.assertLess(sum(len((key + "=" + value).encode()) + 1
                                            for key, value in spec["env"].items()), 16 * 1024)
                    file = Path(isolation[SCOPE_FILE_ENV])
                    files.append(file)
                    self.assertEqual(file.stat().st_mode & 0o777, 0o600)
                    self.assertFalse(any(file.is_relative_to(path) for path in expected["write_dirs"]))
            # A real process receives only the path, then reads the full UTF-8
            # payload after exec. Output stays small while detecting truncation.
            child_env = {**os.environ, SCOPE_FILE_ENV: str(files[-1])}
            child_env.pop(SCOPE_ENV, None)
            script = (
                "import hashlib,json; from engine.scope_transport import load_scope_environment; "
                "print(hashlib.sha256(json.dumps(load_scope_environment(required=True),"
                "ensure_ascii=False).encode()).hexdigest())"
            )
            result = subprocess.run([sys.executable, "-c", script], env=child_env,
                                    capture_output=True, text=True, timeout=10, check=True)
            digest = hashlib.sha256(json.dumps(expected, ensure_ascii=False).encode()).hexdigest()
            self.assertEqual(result.stdout.strip(), digest)
        self.assertTrue(files)
        self.assertTrue(all(not file.exists() for file in files))

    def test_file_takes_precedence_and_corrupt_file_never_disables_isolation(self):
        path = self.root / "scope.json"
        path.write_text(json.dumps(self.scope), encoding="utf-8")
        env = {SCOPE_FILE_ENV: str(path), SCOPE_ENV: '{"chat_id":"wrong"}'}
        self.assertEqual(load_scope_environment(env), self.scope)
        path.write_text("not json", encoding="utf-8")
        with self.assertRaises(ValueError):
            load_scope_environment(env)
        path.write_text("null", encoding="utf-8")
        with self.assertRaises(ValueError):
            load_scope_environment(env)
        path.unlink()
        with self.assertRaises(OSError):
            load_scope_environment(env)
        with self.assertRaises(ValueError):
            load_scope_environment({SCOPE_FILE_ENV: "scope.json"})

    def test_legacy_environment_remains_supported_without_active_scope(self):
        env = scope_environment(self.scope)
        self.assertEqual(set(env), {SCOPE_ENV})
        self.assertEqual(load_scope_environment(env, required=True), self.scope)
        self.assertIsNone(load_scope_environment({}))
        with self.assertRaises(KeyError):
            load_scope_environment({}, required=True)

    def test_scope_file_is_removed_even_when_provider_setup_fails(self):
        files = []

        def fail(*_args, **kwargs):
            file = Path(kwargs["extra_servers"][SERVER]["env"][SCOPE_FILE_ENV])
            files.append(file)
            self.assertTrue(file.exists())
            raise RuntimeError("fixture setup failure")

        with self.assertRaisesRegex(RuntimeError, "fixture setup failure"):
            with chat_isolation(self.scope), patch("engine.mcp_inject._codex_flags", side_effect=fail):
                with llm_mcp("openai", []):
                    self.fail("Provider setup should have failed.")
        self.assertEqual(len(files), 1)
        self.assertFalse(files[0].exists())

    def test_the_model_can_neither_read_nor_replace_its_scope_snapshot(self):
        from engine.file_access_hook import Call, decide
        with chat_isolation(self.scope):
            scope_env = scope_environment(current_scope())
            file = scope_env[SCOPE_FILE_ENV]
            self.assertEqual(Path(file).stat().st_mode & 0o777, 0o600)
            for command in (f"cat {file}", f"echo '{{}}' > {file}", f"rm {file}"):
                reason, _created = decide(current_scope(), Call("Bash", {"command": command}, str(self.root)))
                self.assertIsNotNone(reason, command)
            self.assertEqual(load_scope_environment(scope_env)["chat_id"], "own")

    def test_isolation_server_accepts_the_new_snapshot_environment(self):
        with chat_isolation(self.scope), patch.dict(os.environ, scope_environment(self.scope)):
            server = create_server()
            self.assertIsNotNone(server)

    def _large_read_scope(self):
        folder = self.root / "YAAM-data/.attachments"
        folder.mkdir(parents=True, exist_ok=True)
        selected = folder / "last-selected.txt"
        selected.write_text("Complete authorized contents", encoding="utf-8")
        secret = folder / "not-selected.txt"
        secret.write_text("Other private contents", encoding="utf-8")
        scope = {**self.scope, "read_paths": [*self.scope["read_paths"],
                    *(str(folder / ("selected-" + str(i) + ".txt")) for i in range(600)), str(selected)]}
        return scope, selected, secret

    def test_large_scope_gets_the_full_host_reader_for_all_providers(self):
        scope, selected, secret = self._large_read_scope()
        self.assertIn("read_authorized_file", instructions(scope))
        with patch("engine.mcp_inject.Path.home", return_value=self.root), chat_isolation(scope):
            self.assertTrue(path_is_readable(selected))
            self.assertFalse(path_is_readable(secret))
            for provider in ("claude", "openai", "grok", "qwen", "antigravity"):
                with self.subTest(provider=provider), llm_mcp(provider, [], chat_preview_root=self.root) as (argv, env):
                    servers = injected_servers(provider, argv, env)
                    bridge_env = servers[SERVER]["env"]
                    self.assertEqual(servers["YAAM_file_preview_chat_sys"]["env"][URL_ENV], bridge_env[URL_ENV])
                    self.assertEqual(servers["YAAM_file_preview_chat_sys"]["env"][TOKEN_ENV], bridge_env[TOKEN_ENV])
                    with patch.dict(os.environ, bridge_env):
                        self.assertEqual(request_live_scope(), current_scope())
                        self.assertEqual(request_live_scope("/read", {"path": str(selected)})["text"],
                                         "Complete authorized contents")
                        with self.assertRaisesRegex(ValueError, "outside"):
                            request_live_scope("/read", {"path": str(secret)})
                self.assertEqual(live_scope_env(), {})
                with patch.dict(os.environ, bridge_env), self.assertRaises(OSError):
                    request_live_scope()

    def test_many_folder_grants_remain_available_through_the_host(self):
        scope, _, secret = self._large_read_scope()
        scope["knowledge_base_dirs"] = [str(self.root / "kb" / ("selected-" + str(i))) for i in range(600)]
        selected_folder = Path(scope["knowledge_base_dirs"][-1])
        selected_folder.mkdir(parents=True)
        selected = selected_folder / "detail.txt"
        selected.write_text("Last authorized KB directory", encoding="utf-8")
        with chat_isolation(scope), llm_mcp("openai", [], chat_preview_root=self.root) as (argv, env):
            self.assertTrue(path_is_readable(selected))
            self.assertEqual(current_scope()["knowledge_base_dirs"], scope["knowledge_base_dirs"])
            bridge_env = injected_servers("openai", argv, env)[SERVER]["env"]
            with patch.dict(os.environ, bridge_env):
                self.assertEqual(request_live_scope("/read", {"path": str(selected)})["text"],
                                 "Last authorized KB directory")
                listing = request_live_scope("/read", {"path": str(selected_folder)})
                self.assertEqual(listing["entries"], [{"name": "detail.txt", "kind": "file"}])
                with self.assertRaisesRegex(ValueError, "outside"):
                    request_live_scope("/read", {"path": str(secret)})

    def test_existing_bridge_is_reused_and_outlives_provider_configuration(self):
        scope, selected, _ = self._large_read_scope()
        with chat_isolation(scope), live_scope_bridge(scope) as bridge:
            with patch("engine.live_scope.live_scope_bridge", side_effect=AssertionError("Must reuse current bridge")):
                with llm_mcp("openai", [], chat_preview_root=self.root) as (argv, env):
                    servers = injected_servers("openai", argv, env)
                    self.assertEqual({key: servers[SERVER]["env"][key] for key in (URL_ENV, TOKEN_ENV)}, bridge.env())
            with patch.dict(os.environ, bridge.env()):
                self.assertEqual(request_live_scope("/read", {"path": str(selected)})["text"],
                                 "Complete authorized contents")

    def test_every_chat_turn_gets_a_host_bridge_for_reads_and_access_requests(self):
        with chat_isolation(self.scope):
            with llm_mcp("openai", [], chat_preview_root=self.root) as (argv, env):
                servers = injected_servers("openai", argv, env)
                self.assertIn(URL_ENV, servers[SERVER]["env"])
            self.assertEqual(live_scope_env(), {})

    def test_automatically_owned_bridge_closes_when_provider_setup_fails(self):
        scope, _, _ = self._large_read_scope()
        bridge_env = {}

        def fail(*_args, **kwargs):
            bridge_env.update(kwargs["extra_servers"][SERVER]["env"])
            self.assertIn(URL_ENV, bridge_env)
            raise RuntimeError("fixture setup failure")

        with chat_isolation(scope):
            with patch("engine.mcp_inject._codex_flags", side_effect=fail):
                with self.assertRaisesRegex(RuntimeError, "fixture setup failure"):
                    with llm_mcp("openai", []):
                        self.fail("Provider setup should have failed.")
            self.assertEqual(live_scope_env(), {})
            with patch.dict(os.environ, bridge_env), self.assertRaises(OSError):
                request_live_scope()

    def test_large_scope_round_trip_through_a_real_process_and_the_host_reader(self):
        scope, selected, secret = self._large_read_scope()
        scope["read_paths"] = [*self.scope["read_paths"],
            *(str(self.root / "YAAM-data/.attachments" / ("selected-" + str(i) + "-" + "é" * 110 + ".txt"))
              for i in range(7000)), str(selected)]
        self.assertGreater(len(json.dumps(scope, ensure_ascii=False).encode()), 2 * 1024 * 1024)
        script = """
import hashlib
import json
import sys
from engine.scope_transport import load_scope_environment
from engine.live_scope import request_live_scope

scope = load_scope_environment(required=True)
selected = request_live_scope('/read', {'path': sys.argv[1]})
try:
    request_live_scope('/read', {'path': sys.argv[2]})
    unrelated_denied = False
except ValueError:
    unrelated_denied = True
print(json.dumps({
    'count': len(scope['read_paths']),
    'digest': hashlib.sha256(json.dumps(scope, ensure_ascii=False).encode()).hexdigest(),
    'selectedText': selected['text'],
    'unrelatedDenied': unrelated_denied,
}))
"""
        with patch("engine.chat_isolation.Path.home", return_value=self.root), chat_isolation(scope):
            expected = current_scope()
            with llm_mcp("openai", [], chat_preview_root=self.root) as (mcp_argv, mcp_env):
                servers = injected_servers("openai", mcp_argv, mcp_env)
                env = {**os.environ, **servers[SERVER]["env"],
                       "PYTHONPATH": str(Path(__file__).resolve().parents[1])}
                argv = [sys.executable, "-c", script, str(selected), str(secret)]
                self.assertLess(sum(len(arg.encode()) + 1 for arg in mcp_argv + argv), 16 * 1024)
                result = subprocess.run(argv, env=env, stdin=subprocess.DEVNULL,
                                        capture_output=True, text=True, timeout=30, check=True)
                actual = json.loads(result.stdout)
                self.assertEqual(actual, {
                    "count": len(expected["read_paths"]),
                    "digest": hashlib.sha256(json.dumps(expected, ensure_ascii=False).encode()).hexdigest(),
                    "selectedText": selected.read_text(encoding="utf-8"),
                    "unrelatedDenied": True,
                })

if __name__ == "__main__":
    unittest.main()
