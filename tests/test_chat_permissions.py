"""Chat input must never enter the permission-less legacy workflow transport."""
import io
import json
import tempfile
import unittest
from contextlib import ExitStack, redirect_stdout
from unittest.mock import patch

from engine.chat import main
from engine.providers import run_llm_cli


class ChatPermissionInputTests(unittest.TestCase):
    def test_missing_null_legacy_and_native_permissions_reach_interactive_adapters_canonical(self):
        selections = {
            "openai": (
                "openai:on-request:read-only:user",
                "openai:never:danger-full-access:user",
                "openai:on-request:workspace-write:auto_review",
            ),
            "claude": ("claude:manual", "claude:bypassPermissions", "claude:auto"),
            "grok": ("grok:default:configured", "grok:bypassPermissions:off", "grok:auto:strict"),
        }
        adapters = {
            "openai": "engine.codex_permissions.run_codex_interactive",
            "claude": "engine.permission_clis.run_claude_interactive",
            "grok": "engine.permission_clis.run_grok_interactive",
        }
        for provider, (default, bypass, native) in selections.items():
            cases = (
                ("missing", {}, default),
                ("null", {"permissionMode": None}, default),
                ("legacy ask", {"permissionMode": "ask"}, default),
                ("legacy auto", {"permissionMode": "auto"}, bypass),
                ("native", {"permissionMode": native}, native),
            )
            for case, selection, expected in cases:
                with self.subTest(provider=provider, case=case), tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
                    payload = {"requestId": "permission-fixture", "provider": provider,
                               "model": "selected-model", "effort": "high", "prompt": "Fixture prompt",
                               "cwd": directory, **selection}
                    output = io.StringIO()
                    stack.enter_context(patch("sys.stdin", io.StringIO(json.dumps(payload) + "\n")))
                    stack.enter_context(redirect_stdout(output))
                    stack.enter_context(patch("engine.chat.signal.signal"))
                    transport = stack.enter_context(patch("engine.chat.run_llm_cli", wraps=run_llm_cli))
                    selected_adapters = {
                        name: stack.enter_context(patch(target, return_value={
                            "code": 0, "stdout": "Fixture answer", "output": "Fixture answer", "stderr": "",
                        })) for name, target in adapters.items()
                    }
                    legacy = [stack.enter_context(patch("engine.providers." + name, side_effect=AssertionError(
                        "Chat must not fall back to a workflow transport")))
                        for name in ("_run_codex", "_run_claude", "_run_grok")]

                    self.assertEqual(main(), 0)
                    transport.assert_called_once()
                    self.assertEqual(transport.call_args.kwargs["permission_mode"], expected)
                    self.assertFalse(transport.call_args.kwargs["compaction"])
                    selected_adapters[provider].assert_called_once()
                    self.assertEqual(selected_adapters[provider].call_args.args[8], expected)
                    self.assertEqual(selected_adapters[provider].call_args.args[:2], ("selected-model", "high"))
                    for name, adapter in selected_adapters.items():
                        if name != provider:
                            adapter.assert_not_called()
                    for adapter in legacy:
                        adapter.assert_not_called()
                    result = json.loads(output.getvalue().splitlines()[-1])["result"]
                    self.assertTrue(result["ok"])
                    self.assertEqual(result["requestId"], "permission-fixture")


if __name__ == "__main__":
    unittest.main()
