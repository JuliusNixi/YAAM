"""Report a broken local MCP runtime before required provider servers launch."""

import os
from pathlib import Path
import shlex
import sys
import tempfile
import unittest
from unittest.mock import patch
import venv

from engine.errors import EngineError
from engine.mcp_inject import _check_yaam_mcp_runtime, _llm_mcp
from tests.mcp_inject_util import injected_servers


class McpRuntimeTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="YAAM MCP runtime ")
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.environment = self.root / "python with spaces"
        builder = venv.EnvBuilder(with_pip=False)
        builder.create(self.environment)
        context = builder.ensure_directories(self.environment)
        self.python = context.env_exe
        self.packages = (self.environment / "Lib/site-packages" if os.name == "nt" else
                         self.environment / "lib" / f"python{sys.version_info.major}.{sys.version_info.minor}" / "site-packages")

    def install_fixture(self, *, compatible=True):
        package = self.packages / "mcp"
        package.mkdir(parents=True, exist_ok=True)
        (package / "__init__.py").write_text("")
        (package / "server.py").write_text("class " + ("MCPServer" if compatible else "FastMCP") + ": pass\n")
        (self.packages / "mcp_types.py").write_text(
            "class CallToolResult: pass\nclass TextContent: pass\nclass ToolAnnotations: pass\n")

    def test_missing_dependency_blocks_provider_configuration_with_actionable_interpreter(self):
        with patch("engine.mcp_inject.engine_python", return_value=self.python), \
                patch("engine.mcp_inject._codex_flags") as configure:
            with self.assertRaises(EngineError) as failed:
                with _llm_mcp("openai", [], chat_preview_root=self.root):
                    self.fail("The provider must not launch with broken required servers")
        configure.assert_not_called()
        detail = str(failed.exception)
        self.assertIn("required MCP servers cannot start", detail)
        self.assertIn(self.python, detail)
        self.assertIn("No module named 'mcp'", detail)
        command = [self.python, "-m", "pip", "install", "mcp>=2,<3"]
        if os.name == "nt":
            self.assertIn('"' + self.python + '"', detail)
        else:
            self.assertIn(shlex.join(command), detail)

    def test_incompatible_sdk_is_rejected_even_when_mcp_package_exists(self):
        self.install_fixture(compatible=False)
        with patch("engine.mcp_inject.engine_python", return_value=self.python):
            with self.assertRaisesRegex(EngineError, "MCP v2 dependency") as failed:
                _check_yaam_mcp_runtime()
        self.assertIn("MCPServer", str(failed.exception))

    def test_fixed_interpreter_is_rechecked_and_retains_required_server_flags(self):
        with patch("engine.mcp_inject.engine_python", return_value=self.python):
            with self.assertRaises(EngineError):
                _check_yaam_mcp_runtime()
            self.install_fixture()
            with _llm_mcp("openai", [], chat_preview_root=self.root) as (argv, _):
                required = [flag for flag in argv if ".required=" in flag]
        self.assertTrue(required)
        self.assertTrue(all(flag.endswith(".required=true") for flag in required))

    def test_current_interpreter_checks_imports_without_spawning_another_python(self):
        with patch("engine.mcp_inject.engine_python", return_value=sys.executable), \
                patch.dict(sys.modules, {"mcp": None, "mcp.server": None}), \
                patch("engine.mcp_inject.subprocess.run") as run:
            with self.assertRaisesRegex(EngineError, "MCP v2 dependency"):
                _check_yaam_mcp_runtime()
        run.assert_not_called()

    def test_launch_without_selected_servers_still_requires_the_references_sdk(self):
        with patch("engine.mcp_inject._check_yaam_mcp_runtime") as check:
            with _llm_mcp("openai", []) as (argv, env):
                servers = injected_servers("openai", argv, env)
                self.assertEqual(set(servers), {"YAAM_references_sys"})
                self.assertEqual(servers["YAAM_references_sys"]["args"], ["-m", "engine.references_mcp"])
                self.assertIn("mcp_servers.YAAM_references_sys.required=true", argv)
        check.assert_called_once_with()


if __name__ == "__main__":
    unittest.main()
