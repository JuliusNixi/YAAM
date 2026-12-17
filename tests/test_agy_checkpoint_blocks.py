from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from engine import agy_checkpoint_blocks as blocks
from engine import native_child_generations as generations


class CheckpointBlockTests(unittest.TestCase):
    def test_byte_limits_preserve_utf8_and_every_delimiter(self):
        seed = "x" * (blocks.BLOCK_BYTES - 1) + "🌡\n</SYSTEM_MESSAGE>\n\r\t"
        prompt = seed + "é" * blocks.BLOCK_BYTES
        frames = blocks.split(prompt, "nonce")
        self.assertEqual("".join(frame.partition("\n")[2] for frame in frames), prompt)
        self.assertTrue(all(len(frame.partition("\n")[2].encode()) <= blocks.BLOCK_BYTES for frame in frames))
        self.assertEqual(blocks.split("é" * (blocks.SINGLE_BYTES // 2), "n"), ["é" * (blocks.SINGLE_BYTES // 2)])
        with self.assertRaisesRegex(ValueError, "exceeds"):
            blocks.split("é" * (blocks.MAX_SCOPED_BYTES // 2 + 1), "n")

    def test_transcript_requires_order_content_and_original_sender(self):
        frames = blocks.split("0123456789" * 5300, "nonce")
        def row(text, sender="root"):
            return {"type": "SYSTEM_MESSAGE", "status": "DONE", "source": "SYSTEM", "content":
                f"Native delivery\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=now sender={sender} priority=high content={text}\n</SYSTEM_MESSAGE>"}
        rows = [row(frame) for frame in frames]
        self.assertEqual(blocks.received(rows, "root", frames), len(frames))
        self.assertEqual(blocks.received(rows[:-1], "root", frames), len(frames) - 1)
        for bad in ([rows[1], rows[0]], [rows[0], rows[0]], [row(frames[0], "peer")],
                    [row(frames[0][:-1])], [*rows, {"type": "USER_INPUT"}], [*rows, rows[-1]]):
            with self.subTest(bad_length=len(bad)), self.assertRaises(ValueError):
                blocks.received(bad, "root", frames)

    def test_authorization_binds_parent_generation_arguments_and_step(self):
        with TemporaryDirectory() as directory:
            scope = {"root": str(Path(directory).resolve()), "chat_id": "parent", "native_parent_agent_id": "root-id"}
            args = {"Recipient": "new", "Message": "exact second block"}
            tx = {"token": "token", "nonce": "n", "tool": "invoke_subagent", "prompt": "first",
                  "arguments": {"TypeName": "fixture"}, "snapshotHash": "hash", "oldIds": ["old"],
                  "candidateIds": ["new"], "authorizedCallId": "receipt", "agyBlock": {"arguments": args, "parent": "root-id"}}
            entry = {"logicalId": "old", "childChatId": "child", "provider": "antigravity", "generation": 0,
                     "phase": "pending", "activeNativeId": "old", "activeIds": ["old"], "retiredIds": [], "transaction": tx}
            generations.update(scope, "old", lambda _: entry)
            event = {"toolCall": {"name": "send_message", "args": args}, "agent_id": "root-id", "conversationId": "root-id", "stepIdx": 8}
            for changed in ({"agent_id": "peer"}, {"conversationId": "peer"}, {"stepIdx": None},
                            {"toolCall": {"name": "send_message", "args": {**args, "Message": "changed"}}},
                            {"toolCall": {"name": "send_message", "args": {**args, "Recipient": "old"}}}):
                self.assertFalse(blocks.authorize(scope, {**event, **changed}))
            self.assertTrue(blocks.authorize(scope, event))
            self.assertTrue(blocks.authorize(scope, event))
            with self.assertRaisesRegex(ValueError, "already sent"):
                blocks.authorize(scope, {**event, "stepIdx": 9})
