import hashlib
import io
import json
import os
import tempfile
import unittest

from tests.mcp_inject_util import declare_no_sources
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

from engine.chat_scope import attachment_path_is_authorized, build_chat_scope
from engine.chat_isolation import path_is_readable
from engine.conversation_isolation_mcp import instructions, scope_snapshot
from engine.subagent_memory import history_for_request, subagent_summaries
from engine.subagent_scope import capture_subagent_scope, persist_subagent_scope


class SubagentConversationScopeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()

    def write(self, name, data):
        path = self.root / "YAAM-data/chats" / name / f"{name}.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"id": name, **data}), encoding="utf-8")
        return path

    def file(self, name):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("fixture", encoding="utf-8")
        return path

    def child(self, native="child-uuid", parent="parent", **extra):
        digest = hashlib.sha256(json.dumps([parent, native], ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()[:40]
        identity = "subchat-" + digest
        self.write(identity, {"subagentOrigin": {"chatId": parent, "id": native}, "messages": [], **extra})
        return identity

    def scope(self, identity, **extra):
        return build_chat_scope({"conversationId": identity, "input": "Continue", **extra}, self.root)

    def test_real_child_inherits_snapshot_selections_and_tags_without_parent_transcript(self):
        attachment = self.file("source/report.txt")
        folder_file = self.file("source/folder/nested.txt")
        selected = self.file("kb/selected.md")
        denied = self.file("kb/unselected.md")
        artifact = self.file("YAAM-data/chats/parent/output/result.txt")
        private = self.file("YAAM-data/chats/parent/tmp/native-provider-x/session.json")
        unrelated = self.write("other", {"messages": []})
        parent = self.write("parent", {"messages": [
            {"role": "user", "content": "Read @other", "chatTargets": [{"id": "other"}],
             "attachments": [{"path": str(attachment)}, {"path": str(folder_file.parent), "kind": "folder"}],
             "kb": [{"path": "selected.md", "kind": "file"}]},
            {"role": "assistant", "content": "Done", "subagents": [{"id": "child-uuid"}]},
        ]})
        identity = self.child()
        snapshot = capture_subagent_scope(self.scope("parent"), "child-uuid")
        persist_subagent_scope(self.root, identity, snapshot)
        scope = self.scope(identity)
        self.assertEqual(set(scope["read_chat_ids"]), {identity, "other"})
        for path in [unrelated, selected, attachment, folder_file]:
            self.assertTrue(path_is_readable(path, scope), path)
        for path in [parent, artifact, private, denied]:
            self.assertFalse(path_is_readable(path, scope), path)
        self.assertTrue(attachment_path_is_authorized(attachment, scope))
        self.assertTrue(attachment_path_is_authorized(folder_file, scope))
        self.assertEqual(scope["output_dir"], str(self.root / "YAAM-data/chats" / identity / "output"))
        self.assertEqual(scope_snapshot(scope)["subagentParentChatId"], "parent")
        self.assertIn("This chat continues a subagent of chat parent", instructions(scope))

    def test_forged_payload_missing_agent_root_and_wrong_child_id_do_not_grant_parent(self):
        self.write("parent", {"messages": [{"role": "assistant", "subagents": [{"id": "valid"}, {"id": "root-uuid", "aliases": ["/root"]}]}]})
        for native in ["missing", "root-uuid"]:
            identity = self.child(native)
            self.assertEqual(self.scope(identity)["read_chat_ids"], [identity])
        with self.assertRaisesRegex(ValueError, "verified creation identity"):
            self.scope(self.child("/root"))
        self.write("ordinary", {"messages": [], "subagentOrigin": {"chatId": "parent", "id": "valid"}})
        self.assertEqual(self.scope("ordinary")["read_chat_ids"], ["ordinary"])
        self.write("ordinary", {"messages": []})
        self.assertEqual(self.scope("ordinary", subagentOrigin={"chatId": "parent", "id": "valid"})["read_chat_ids"], ["ordinary"])

    def test_observed_native_alias_is_supported_but_origin_alias_claim_is_not(self):
        self.write("parent", {"messages": [{"role": "assistant", "subagents": [{"id": "call-1", "aliases": ["native-1"]}]}]})
        identity = self.child("native-1")
        self.assertEqual(self.scope(identity)["subagent_parent_chat_id"], "parent")
        self.assertNotIn("parent", self.scope(identity)["read_chat_ids"])
        identity = self.child("missing", subagentOrigin={"chatId": "parent", "id": "missing", "aliases": ["native-1"]})
        self.assertNotIn("parent", self.scope(identity)["read_chat_ids"])

    def test_parent_transcript_symlink_and_recursive_origin_do_not_expand_access(self):
        grand = self.write("grand", {"messages": []})
        self.write("parent", {"subagentOrigin": {"chatId": "grand", "id": "grand-child"},
            "messages": [{"role": "assistant", "subagents": [{"id": "child-uuid"}]}]})
        identity = self.child()
        self.assertNotIn(str(grand), self.scope(identity)["read_paths"])
        (self.root / "YAAM-data/chats/parent/parent.json").unlink()
        (self.root / "YAAM-data/chats/parent/parent.json").symlink_to(grand)
        self.assertNotIn("parent", self.scope(identity)["read_chat_ids"])

    def test_parent_remembers_verified_continuation_without_replaying_native_logs(self):
        identity = self.child(messages=[
            {"role": "user", "content": "Original assignment", "subagentSeed": "assignment"},
            {"role": "assistant", "content": "Original raw output", "subagentSeed": "result"},
            {"role": "user", "content": "Check the corrected report"},
            {"role": "assistant", "status": "complete", "content": "<<<YAAM_THINK>>>\nSECRET_REASONING\n<<<END_YAAM_THINK>>>\n"
             "<<<YAAM_TOOL:Shell>>>\nSECRET_COMMAND\n<<<END_YAAM_TOOL>>>\nReport verified.",
             "answerText": "Report verified. File: /output/report.txt"},
        ])
        record = {"id": "child-uuid", "title": "Review", "status": "failed", "failureReason": "Original failure", "continuationId": identity}
        self.write("parent", {"messages": [{"role": "assistant", "subagents": [record]}]})
        artifact = self.file(f"YAAM-data/chats/{identity}/output/report.txt")
        self.file(f"YAAM-data/chats/{identity}/tmp/native-provider-cli/private.json")
        scope = self.scope("parent")
        self.assertIn(identity, scope["read_chat_ids"])
        self.assertIn(str(artifact), scope["read_paths"])
        self.assertIn("Readable subagent continuations of this chat", instructions(scope))
        summaries = history_for_request({"subagentSummaries": [record]}, scope)
        memory = summaries[0]
        self.assertEqual(memory["status"], "failed")
        self.assertEqual(memory["failureReason"], "Original failure")
        self.assertEqual(memory["continuation"]["path"], f"YAAM-data/chats/{identity}/{identity}.json")
        self.assertEqual([turn["role"] for turn in memory["continuation"]["messages"]], ["user", "assistant"])
        self.assertIn("Report verified", json.dumps(memory))
        self.assertNotIn("SECRET", json.dumps(memory))
        self.assertEqual(subagent_summaries(summaries)[0]["continuation"], memory["continuation"])

    def test_continuation_link_cannot_select_an_unrelated_or_unverified_chat(self):
        other = self.child("different", parent="other-parent")
        self.write("parent", {"messages": [{"role": "assistant", "subagents": [
            {"id": "child-uuid", "continuationId": other, "status": "completed"},
        ]}]})
        self.assertNotIn(other, self.scope("parent")["read_chat_ids"])
        identity = self.child()
        self.write("parent", {"messages": [{"role": "assistant", "subagents": [
            {"id": "wrong-agent", "continuationId": identity, "status": "completed"},
        ]}]})
        self.assertNotIn(identity, self.scope("parent")["read_chat_ids"])

    def test_all_five_providers_receive_metadata_in_chat_and_child_context_for_YAAM_summary(self):
        from engine.chat import main
        identity = self.child(messages=[
            {"role": "user", "content": "Follow-up assignment"},
            {"role": "assistant", "status": "complete", "answerText": "Verified /report/result.txt", "content": "PRIVATE_TOOL_LOG"},
        ])
        self.write("parent", {"messages": [{"role": "assistant", "subagents": [
            {"id": "child-uuid", "title": "Inspect report", "status": "completed", "continuationId": identity},
        ]}]})
        for provider in ("openai", "claude", "grok", "qwen", "antigravity"):
            for mode in ("", "compact"):
                payload = {"conversationId": "parent", "cwd": str(self.root), "provider": provider,
                           "model": "fixture", "prompt": "Continue" if not mode else "Summarize", "mode": mode}
                def invoke(*args, **kwargs):
                    declare_no_sources()
                    self.assertIn("Inspect report", args[3])
                    self.assertIn("child-uuid", args[3])
                    if mode == "compact":
                        self.assertIn("Follow-up assignment", args[3])
                        self.assertIn("Verified /report/result.txt", args[3])
                    else:
                        self.assertNotIn("Follow-up assignment", args[3])
                        self.assertNotIn("Verified /report/result.txt", args[3])
                    self.assertNotIn("PRIVATE_TOOL_LOG", args[3])
                    return {"code": 0, "output": "Recorded", "stdout": "", "stderr": ""}
                with self.subTest(provider=provider, mode=mode), patch.dict(os.environ, dict(os.environ)), \
                     patch("sys.stdin", io.StringIO(json.dumps(payload))), redirect_stdout(io.StringIO()), \
                     patch("engine.chat.run_llm_cli", side_effect=invoke):
                    self.assertEqual(main(), 0)


if __name__ == "__main__":
    unittest.main()
