"""Native session creation receives only the selected private MCP catalog."""
import json
import tempfile
import unittest
from pathlib import Path
from engine.mcp_inject import acp_mcp_servers


class ACPMCPPublicationTests(unittest.TestCase):
    def test_qwen_private_file_and_inline_config_publish_the_same_selected_servers(self):
        servers = {"clock": {"command": "python", "args": ["-m", "private.clock"], "env": {"TASK_SCOPE": "child"}},
                   "remote": {"url": "http://127.0.0.1:1234/mcp", "headers": {"X-Scope": "private"}},
                   "disabled": {"command": "must-not-start", "enabled": False}}
        value = json.dumps({"mcpServers": servers})
        expected = [{"name": "clock", "command": "python", "args": ["-m", "private.clock"],
                     "env": [{"name": "TASK_SCOPE", "value": "child"}]},
                    {"name": "remote", "type": "http", "url": "http://127.0.0.1:1234/mcp",
                     "headers": [{"name": "X-Scope", "value": "private"}]}]
        with tempfile.TemporaryDirectory() as root:
            config = Path(root)/"injected.json"
            config.write_text(value)
            self.assertEqual(acp_mcp_servers("qwen", ["--mcp-config", str(config)]), expected)
            self.assertEqual(acp_mcp_servers("qwen", ["--mcp-config", value]), expected)

    def test_grok_uses_private_home_and_preserves_selected_transports(self):
        with tempfile.TemporaryDirectory() as root:
            (Path(root)/"config.toml").write_text('''[mcp_servers.clock]
command = "python"
args = ["-m", "clock"]
[mcp_servers.events]
type = "sse"
url = "http://127.0.0.1:1234/events"
''')
            result = acp_mcp_servers("grok", env={"GROK_HOME": root})
            self.assertEqual(result, [{"name": "clock", "command": "python", "args": ["-m", "clock"], "env": []},
                                      {"name": "events", "type": "sse", "url": "http://127.0.0.1:1234/events", "headers": []}])

    def test_absent_private_config_never_reads_global_provider_configuration(self):
        self.assertEqual(acp_mcp_servers("qwen"), [])
        self.assertEqual(acp_mcp_servers("grok"), [])
        self.assertEqual(acp_mcp_servers("antigravity"), [])


if __name__ == "__main__":
    unittest.main()
