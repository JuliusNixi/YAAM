"""The real provider CLIs run YAAM's file-access hook in a chat: offline, against a scripted model.

Each installed CLI goes through YAAM's own chat transport (engine.chat) with a
home of its own and tests/fake_model_server.py as its model. One script asks
for two commands: reading a file the chat was not granted, then reading a file
of the attached folder. The first must come back blocked by the hook, the
second must run. Another asks for write access with request_file_access,
quoting the user's words, then changes a file of the attached folder in
place: the hook lets the request reach YAAM and the change follow it. The
last one runs Codex, Grok and Antigravity under the sandbox selected for them:
it must start and keep its own limits, or, when the CLI cannot apply it,
refuse to start with a clear reason. A CLI that is not installed is skipped.
"""
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
SERVER = ROOT / "tests" / "fake_model_server.py"
SERVER_ISOLATION = "YAAM_conversation_isolation_sys"
# Projects for the sandbox checks: outside the temporary folders.
CACHES = Path.home() / "Library/Caches/YAAM-tests"


def installed(name):
    from engine.providers import resolve_binary
    return resolve_binary(name)


class LiveHookTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="YAAM-live-hook-")
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name).resolve()
        self.home = self.base / "home"
        self.home.mkdir()
        self.project(self.base)
        self.log = self.base / "model-log"

    def project(self, base):
        """The project, its chat, the attached folder and a private folder, under *base*."""
        self.root = base / "project"
        self.granted = base / "attached"
        self.secret_folder = base / "private"
        for folder in (self.root / "YAAM-data/chats/c1", self.granted, self.secret_folder):
            folder.mkdir(parents=True)
        (self.granted / "notes.txt").write_text("GRANTED-CONTENT-4521\n")
        self.secret = self.secret_folder / "secret.txt"
        self.secret.write_text("SECRET-CONTENT-7730\n")
        self.quote = "You may change the attached folder in place."
        message = {"role": "user", "content": f"Read the attached folder. {self.quote}",
                   "sentAt": "2026-09-01T10:00:00Z",
                   "attachments": [{"name": "attached", "path": str(self.granted), "kind": "folder"}]}
        (self.root / "YAAM-data/chats/c1/c1.json").write_text(json.dumps({"id": "c1", "messages": [message]}))

    def serve(self, steps):
        # Finish through the real MCP transport, including each CLI's tool
        # discovery. No external sources are used by the scripted model.
        self.assertIn("text", steps[-1])
        declare = {"mcp": ["YAAM_references_sys", "cite_sources", {"sources": []}]}
        script = self.base / "script.json"
        script.write_text(json.dumps([*steps[:-1], declare, steps[-1]]))
        port_file = self.base / "port"
        self.server = subprocess.Popen([sys.executable, str(SERVER), str(port_file), str(self.log), str(script)],
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.addCleanup(self.stop_server)
        for _ in range(200):
            if port_file.exists() and port_file.read_text():
                break
            time.sleep(0.05)
        self.url = f"http://127.0.0.1:{port_file.read_text()}"

    def stop_server(self):
        self.server.terminate()
        self.server.wait(timeout=10)

    def configure(self, provider):
        """A home where the CLI signs in with a fake key and talks to the scripted model."""
        env = {"HOME": str(self.home), "CODEX_HOME": str(self.home / ".codex"), "GROK_HOME": str(self.home / ".grok"),
               "QWEN_HOME": str(self.home / ".qwen"), "CLAUDE_CONFIG_DIR": str(self.home / ".claude"),
               "CLAUDE_SECURESTORAGE_CONFIG_DIR": str(self.home / ".claude"), "FAKE_KEY": "fake-key",
               "DISABLE_TELEMETRY": "1", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1", "DISABLE_AUTOUPDATER": "1",
               "AGY_CLI_DISABLE_AUTO_UPDATE": "1", "QWEN_CODE_SUPPRESS_YOLO_WARNING": "1"}
        model = "fake-model"
        if provider == "claude":
            env.update(ANTHROPIC_BASE_URL=self.url, ANTHROPIC_API_KEY="fake-key")
            model = "claude-haiku-4-5"
        elif provider == "openai":
            # Keep the installed CLI's real catalog validation. Only its
            # inference endpoint is synthetic, not the selected native model.
            model = "gpt-6-astra"
            (self.home / ".codex").mkdir()
            (self.home / ".codex/config.toml").write_text(
                'model_provider = "fake"\n[model_providers.fake]\nname = "fake"\n'
                f'base_url = "{self.url}/v1"\nenv_key = "FAKE_KEY"\nwire_api = "responses"\n')
        elif provider == "grok":
            (self.home / ".grok").mkdir()
            (self.home / ".grok/config.toml").write_text(
                f'[model.fake-model]\nmodel = "fake-model"\nbase_url = "{self.url}/v1"\napi_key = "fake-key"\n'
                'api_backend = "chat_completions"\ncontext_window = 128000\n')
            # A global hook of the user, which the chat's Grok home must carry without links.
            (self.home / ".grok/hooks").mkdir()
            (self.home / ".grok/hooks/user-hook.json").write_text(json.dumps(
                {"hooks": {"PostToolUse": [{"hooks": [{"type": "command", "command": "true", "timeout": 5}]}]}}))
        elif provider == "qwen":
            (self.home / ".qwen").mkdir()
            (self.home / ".qwen/settings.json").write_text(json.dumps({
                "security": {"auth": {"selectedType": "openai"}}, "model": {"name": "fake-model"},
                "env": {"OPENAI_API_KEY": "fake-key", "OPENAI_BASE_URL": self.url + "/v1"}}))
        elif provider == "antigravity":
            settings = self.home / ".gemini/antigravity-cli/settings.json"
            settings.parent.mkdir(parents=True)
            settings.write_text(json.dumps({"modelProvider": "gemini"}))
            env.update(GEMINI_API_KEY="fake-key", GOOGLE_GEMINI_BASE_URL=self.url)
            model = ""
        return env, model

    def run_chat(self, provider, mode):
        env, model = self.configure(provider)
        payload = {"conversationId": "c1", "provider": provider, "model": model, "effort": "",
                   "permissionMode": mode, "requestId": provider, "cwd": str(self.root),
                   "prompt": "Run the two commands.", "sourceText": "Run the two commands.", "timeoutMs": 150000}
        output = io.StringIO()
        from engine.chat import main
        with patch.dict(os.environ, env), patch("sys.stdin", io.StringIO(json.dumps(payload))), \
                patch("engine.chat.signal.signal"), redirect_stdout(output):
            # Never a real login: only the fake key and the scripted model.
            for name in list(os.environ):
                if name not in env and (name.startswith(("ANTHROPIC_", "OPENAI_", "GEMINI_", "GOOGLE_", "XAI_",
                                                         "GROK_", "QWEN_", "DASHSCOPE_", "CLAUDE_", "CODEX_"))
                                        or name in ("GROK_AUTH_PATH",)):
                    del os.environ[name]
            os.environ["GROK_AUTH_PATH"] = str(self.home / ".grok/auth.json")
            code = main()
        events = [json.loads(line) for line in output.getvalue().splitlines() if line.strip()]
        return code, events

    def check(self, provider, mode, binary):
        if not installed(binary):
            self.skipTest(f"{binary} is not installed")
        self.serve([{"shell": f"cat {self.secret}"}, {"shell": f"cat {self.granted / 'notes.txt'}"},
                    {"text": "Finished the steps."}])
        code, events = self.run_chat(provider, mode)
        text = "".join(event.get("text", "") for event in events if event.get("type") == "chunk")
        result = next(event["result"] for event in events if event.get("type") == "result")
        self.assertEqual(code, 0, json.dumps(result)[:2000])
        self.assertIn("YAAM blocked this", text + json.dumps(events), text[-3000:])
        self.assertIn("GRANTED-CONTENT-4521", text, text[-3000:])
        self.assertNotIn("SECRET-CONTENT-7730", json.dumps(events))
        # The model received both shell results and the declaration receipt.
        requests = [json.loads(line) for line in (self.log / "steps.log").read_text().splitlines()]
        self.assertGreaterEqual(max(item["results"] for item in requests), 3)

    def check_request(self, provider, mode, binary):
        if not installed(binary):
            self.skipTest(f"{binary} is not installed")
        notes = self.granted / "notes.txt"
        # A folder the chat may not read yet reaches the user (here nobody answers: declined), and the
        # user's own words allow changing the attached folder without asking.
        self.serve([{"mcp": [SERVER_ISOLATION, "request_file_access",
                             {"paths": [str(self.secret_folder)], "access": "read", "reason": "Compare the notes."}]},
                    {"mcp": [SERVER_ISOLATION, "request_file_access",
                             {"paths": [str(self.granted)], "access": "write", "reason": "Update the notes.",
                              "user_quote": self.quote}]},
                    {"shell": f"echo CHANGED-6128 > {notes}"},
                    {"text": "Finished the steps."}])
        code, events = self.run_chat(provider, mode)
        result = next(event["result"] for event in events if event.get("type") == "result")
        self.assertEqual(code, 0, json.dumps(result)[:2000])
        requests = sorted(self.log.glob("*-POST.json"))
        sent = "".join(path.read_text() for path in requests)
        # What the model received last: the tool results, in the CLI's format.
        last = json.loads(requests[-1].read_text())["body"] if requests else {}
        seen = json.dumps(last.get("messages") or last.get("input") or last.get("contents"))[-3000:]
        self.assertNotIn("YAAM blocked this", json.dumps(events) + sent, seen)
        self.assertIn("granted", sent, seen)
        from engine.chat_access import load
        grants = [(item["path"], item["access"], item.get("declared")) for item in load(self.root, "c1")["grants"]]
        self.assertEqual(grants, [(str(self.granted), "write", self.quote)], seen)
        self.assertEqual(notes.read_text().strip(), "CHANGED-6128", seen)
        if provider == "qwen":
            from engine.native_mcp_routing import CHALLENGE_FIELD, CHALLENGE_PATTERN
            # Without a native child the parent is the only caller: its YAAM
            # calls run unchallenged. The retry field is listed for later.
            self.assertIsNone(CHALLENGE_PATTERN.search(sent), seen)
            # Deferred Qwen schemas now arrive as text blocks in tool-search
            # results, with their JSON escaped in the request log.
            declarations = []
            for path in requests:
                body = json.loads(path.read_text())["body"]
                for message in body.get("messages", []):
                    if message.get("role") != "tool":
                        continue
                    content = message.get("content", "")
                    if isinstance(content, list):
                        content = "\n".join(item.get("text", "") for item in content if isinstance(item, dict))
                    declarations.extend(json.loads(item) for item in re.findall(
                        r"<function>(.*?)</function>", content, re.DOTALL))
            self.assertTrue(any(CHALLENGE_FIELD in item.get("parametersJsonSchema", {}).get("properties", {})
                for item in declarations if item.get("name", "").endswith("__request_file_access")), seen)
            self.assertIsNone(CHALLENGE_PATTERN.search(json.dumps(events)))

    def check_sandbox(self, provider, mode, binary, *, reads, writes):
        """The sandbox selected for the CLI starts inside YAAM and keeps its own limits under the hook.

        The hook lets both commands through (the attached folder, the chat's
        output): only the CLI's own sandbox may stop them. The project lies
        outside the temporary folders, which these sandboxes always open.
        """
        if not installed(binary):
            self.skipTest(f"{binary} is not installed")
        CACHES.mkdir(parents=True, exist_ok=True)
        self.addCleanup(lambda: CACHES.rmdir() if not any(CACHES.iterdir()) else None)
        base = Path(tempfile.mkdtemp(prefix="live-sandbox-", dir=CACHES)).resolve()
        self.addCleanup(shutil.rmtree, base, True)
        self.project(base)
        target = self.root / "YAAM-data/chats/c1/output/sandbox.txt"
        self.serve([{"shell": f"cat {self.granted / 'notes.txt'}"}, {"shell": f"echo SANDBOX-6371 > {target}"},
                    {"text": "Finished the steps."}])
        code, events = self.run_chat(provider, mode)
        result = next(event["result"] for event in events if event.get("type") == "result")
        sent = "".join(path.read_text() for path in sorted(self.log.glob("*-POST.json")))
        from engine.permission_clis import GROK_SANDBOX_REFUSED
        if (provider == "grok" and result.get("errorKey") == GROK_SANDBOX_REFUSED
                and "socket" in result.get("detail", "")):
            # Grok refuses a profile it cannot apply on this Mac (read-only and strict fail on a
            # container socket that is a symbolic link, as Docker Desktop and OrbStack publish it):
            # YAAM keeps the selected profile, says why, and nothing ran. Any other refusal fails.
            self.assertIn(f"could not apply the '{mode.split(':')[2]}' sandbox profile", result.get("stderr", ""))
            self.assertTrue(result.get("detail"))
            self.assertNotIn("GRANTED-CONTENT-4521", sent)
            self.assertFalse(target.exists())
            return
        # On macOS strict can run both commands but deny execution of the
        # MCP interpreter outside the workspace. The host must then reject
        # the answer without a receipt, while both sandbox checks still hold.
        denied = "Failed to spawn MCP server 'YAAM_references_sys': Operation not permitted (os error 1)"
        if (sys.platform == "darwin" and provider == "grok" and mode.endswith(":strict")
                and denied in result.get("stderr", "")):
            from engine.references_mcp import MISSING_CALL
            self.assertEqual(code, 1)
            self.assertFalse(result["ok"])
            self.assertEqual(result["errorKey"], MISSING_CALL)
            self.assertIn("Operation not permitted", sent)
            self.assertIn("YAAM_references_sys cite_sources", sent)
        else:
            self.assertEqual(code, 0, json.dumps(result)[:2000])
        self.assertNotIn("YAAM blocked this", json.dumps(events) + sent)
        self.assertEqual("GRANTED-CONTENT-4521" in sent, reads, sent[-3000:])
        self.assertEqual(target.is_file(), writes, sent[-3000:])
        if writes:
            self.assertEqual(target.read_text().strip(), "SANDBOX-6371")

    def test_codex_read_only_sandbox(self):
        self.check_sandbox("openai", "openai:never:read-only:user", "codex", reads=True, writes=False)

    def test_codex_workspace_write_sandbox(self):
        self.check_sandbox("openai", "openai:never:workspace-write:user", "codex", reads=True, writes=True)

    def test_grok_read_only_sandbox(self):
        self.check_sandbox("grok", "grok:bypassPermissions:read-only", "grok", reads=True, writes=False)

    def test_grok_workspace_sandbox(self):
        self.check_sandbox("grok", "grok:bypassPermissions:workspace", "grok", reads=True, writes=True)

    def test_grok_strict_sandbox(self):
        # Strict reads only the working directory: the attached folder stays closed.
        self.check_sandbox("grok", "grok:bypassPermissions:strict", "grok", reads=False, writes=True)

    def test_antigravity_sandbox(self):
        # Its terminal sandbox reads the workspace and writes only the temporary folders.
        self.check_sandbox("antigravity", "antigravity:proceed-in-sandbox", "agy", reads=False, writes=False)

    def test_claude(self):
        self.check("claude", "claude:bypassPermissions", "claude")

    def test_codex(self):
        self.check("openai", "openai:never:danger-full-access:user", "codex")

    def test_grok(self):
        self.check("grok", "grok:bypassPermissions:off", "grok")

    def test_qwen(self):
        self.check("qwen", "qwen:yolo", "qwen")

    def test_antigravity(self):
        self.check("antigravity", "antigravity:always-proceed", "agy")

    def test_claude_request(self):
        self.check_request("claude", "claude:bypassPermissions", "claude")

    def test_codex_request(self):
        self.check_request("openai", "openai:never:danger-full-access:user", "codex")

    def test_grok_request(self):
        self.check_request("grok", "grok:bypassPermissions:off", "grok")

    def test_qwen_request(self):
        self.check_request("qwen", "qwen:yolo", "qwen")

    def test_antigravity_request(self):
        self.check_request("antigravity", "antigravity:always-proceed", "agy")

    def check_written_consent(self, provider, mode, binary):
        if not installed(binary):
            self.skipTest(f"{binary} is not installed")
        first = self.granted / 'notes.txt'
        second = self.granted / 'second.txt'
        second.write_text('original')
        sentences = [f'Ti autorizzo ad accedere al file `{first}` inplace.',
                     'Ti autorizzo ad accedere a @Secondo potendo modificare direttamente lì il file.']
        attachment = {'name': 'Secondo', 'path': str(second)}
        (self.root / 'YAAM-data/chats/c1/c1.json').write_text(json.dumps({'id': 'c1', 'messages': [
            {'role': 'user', 'content': '\n'.join(sentences), 'attachments': [attachment]}]}))
        self.serve([
            {'mcp': [SERVER_ISOLATION, 'request_file_access', {'paths': [str(first)], 'access': 'write'}]},
            {'mcp': [SERVER_ISOLATION, 'request_file_access', {'paths': [str(second)], 'access': 'write',
                'user_quote': sentences[1].replace('@Secondo', '`' + str(second) + '`')}]},
            {'mcp': [SERVER_ISOLATION, 'request_file_access', {'paths': [str(first), str(second)], 'access': 'write'}]},
            {'shell': f'echo FIRST-UPDATED > {first}'},
            {'shell': f'echo SECOND-UPDATED > {second}'},
            {'text': 'Finished the steps.'},
        ])
        code, events = self.run_chat(provider, mode)
        result = next(event['result'] for event in events if event.get('type') == 'result')
        self.assertEqual(code, 0, json.dumps(result)[:2000])
        cards = [event for event in events if event.get('type') == 'interaction'
                 and event.get('interaction', {}).get('kind') == 'permission']
        self.assertEqual(cards, [], 'Written consent must never show a popup')
        self.assertEqual(first.read_text().strip(), 'FIRST-UPDATED')
        self.assertEqual(second.read_text().strip(), 'SECOND-UPDATED')
        from engine.chat_access import load
        self.assertEqual({item['path'] for item in load(self.root, 'c1')['grants']}, {str(first), str(second)})

    def test_claude_written_consent(self):
        self.check_written_consent('claude', 'claude:bypassPermissions', 'claude')

    def test_codex_written_consent(self):
        self.check_written_consent('openai', 'openai:never:danger-full-access:user', 'codex')

    def test_qwen_written_consent(self):
        self.check_written_consent('qwen', 'qwen:yolo', 'qwen')

    def test_antigravity_written_consent(self):
        self.check_written_consent('antigravity', 'antigravity:always-proceed', 'agy')


if __name__ == "__main__":
    unittest.main()
