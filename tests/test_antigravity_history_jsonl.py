"""JSONL framing must not interpret Unicode inside native text as new rows."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from engine.agy_parent_history import HistoryUnavailable, digest, prepare_history, read_native
from engine.agy_parent_hooks import emit
from engine.antigravity_tui import AGYTUIProcess


ROOT = Path(__file__).resolve().parents[1]
ID = "11111111-2222-3333-4444-555555555555"
SEPARATORS = "\u0085\u2028\u2029"


class NativeJSONLTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name).resolve()
        self.path = self.home / ".gemini/antigravity-cli/brain" / ID / ".system_generated/logs/transcript_full.jsonl"
        self.path.parent.mkdir(parents=True)
        self.receipts = self.home / "yaam-tui"
        self.receipts.mkdir()

    def write_rows(self, rows, newline="\n"):
        raw = (newline.join(json.dumps(row, ensure_ascii=False) for row in rows) + newline).encode("utf-8")
        self.path.write_bytes(raw)
        return raw

    def test_unicode_line_separators_preserve_every_field_and_original_bytes(self):
        for separator in SEPARATORS:
            for newline in ("\n", "\r\n"):
                with self.subTest(separator=ascii(separator), newline=ascii(newline)):
                    rows = [{"step_index": 0, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                             "content": f"prima{separator}dopo", "thinking": f"a{separator}b",
                             "error": f"c{separator}d", "tool_calls": [{"name": "example", "args": {
                                 f"key{separator}": [f"arg{separator}value", {"nested": separator}]}}]},
                            {"step_index": 1, "source": "MODEL", "type": "GENERIC", "status": "DONE", "content": "finale"}]
                    raw = self.write_rows(rows, newline)
                    path, observed, parsed = read_native(self.home, ID)
                    self.assertEqual(path, self.path)
                    self.assertEqual(observed, raw)
                    self.assertEqual(parsed, rows)

    def test_pdf_binary_dump_reproduces_the_unterminated_string_error_without_data_loss(self):
        row = {"step_index": 0, "source": "MODEL", "type": "GENERIC", "status": "DONE",
               "created_at": "2026-11-14", "content": "PDF output: " + bytes(range(256)).decode("latin1")}
        raw = self.write_rows([row])
        self.assertEqual(json.loads(raw), row)
        # The old framing splits at U+0085 inside an otherwise valid JSON string.
        with self.assertRaisesRegex(json.JSONDecodeError, "Unterminated string starting at: line 1 column 114"):
            [json.loads(line) for line in raw.decode("utf-8").splitlines()]
        self.assertEqual(read_native(self.home, ID)[1:], (raw, [row]))

    def test_integral_checkpoint_preserves_unicode_and_raw_hash(self):
        rows = [{"step_index": 0, "source": "SYSTEM", "type": "SYSTEM_MESSAGE", "status": "DONE",
                 "content": "originale" + SEPARATORS},
                {"step_index": 1, "source": "MODEL", "type": "GENERIC", "status": "DONE",
                 "content": bytes(range(256)).decode("latin1") + SEPARATORS}]
        raw = self.write_rows(rows)
        origin = {"nativeId": ID, "spawnObserved": True, "sequence": 1,
                  "firstRowSha256": digest(json.dumps(rows[0], sort_keys=True, ensure_ascii=False).encode())}
        latest = {"nativeId": ID, "stage": "Stop", "sequence": 2, "fullyIdle": True,
                  "terminationReason": "NO_TOOL_CALL", "transcriptSha256": digest(raw)}
        result = prepare_history(self.home, ID, origin, latest, self.home / "history.json", "child", {})
        saved = json.loads(Path(result.durable_path).read_text(encoding="utf-8"))
        self.assertEqual(saved["history"]["transcript_jsonl"].encode(), raw)
        self.assertEqual(result.source_sha256, digest(raw))
        self.assertEqual(result.row_count, len(rows))

    def test_real_hook_process_and_transport_complete_then_resume_existing_history(self):
        # A separate hook process reads a synthetic native profile. No provider,
        # application process, credentials or real chat data are used.
        rows = []
        transport = AGYTUIProcess(["unused"], self.home, extra_env={"HOME": str(self.home)})
        for turn in range(2):
            prompt = f"continua {turn}" + SEPARATORS
            minimum = len(rows)
            transport._turn = {"text": prompt, "inputObserved": False, "minimumStep": minimum}
            rows.append({"step_index": minimum, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE",
                         "content": "<USER_REQUEST>\n" + prompt + "\n</USER_REQUEST>"})
            self.write_rows(rows)
            emit(self.receipts, "PreInvocation", {"conversationId": ID, "initialNumSteps": minimum, "invocationNum": turn}, self.home)
            transport._read_receipts()
            self.assertEqual(transport.native_id, ID)
            self.assertTrue(transport._turn["inputObserved"])
            output = f"PDF {turn}: " + bytes(range(256)).decode("latin1") + SEPARATORS
            answer = f"finito {turn}" + SEPARATORS
            rows.extend([
                {"step_index": minimum + 1, "source": "MODEL", "type": "GENERIC", "status": "DONE", "content": output},
                {"step_index": minimum + 2, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE", "content": answer}])
            self.write_rows(rows)
            hook = "import json,sys;from engine.agy_parent_hooks import emit;print(json.dumps(emit(sys.argv[1], 'PostToolUse', json.load(sys.stdin), sys.argv[2])))"
            result = subprocess.run([sys.executable, "-c", hook, str(self.receipts), str(self.home)], cwd=ROOT,
                                    input=json.dumps({"conversationId": ID, "stepIdx": minimum + 1,
                                                      "toolCall": {"name": "run_command", "args": {"CommandLine": "fixture"}}}),
                                    capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(json.loads(result.stdout), {})
            emit(self.receipts, "Stop", {"conversationId": ID, "executionNum": turn, "fullyIdle": True,
                                         "terminationReason": "NO_TOOL_CALL"}, self.home)
            transport._read_receipts()
            events = []
            while not transport._events.empty():
                events.append(transport._events.get_nowait())
            self.assertEqual([e["result"]["status"] for e in events if e["event"] == "result"], ["SUCCESS"])
            steps = [e["step_update"] for e in events if e["event"] == "step_update"]
            self.assertEqual([s["tool_info"]["output"] for s in steps if s.get("tool_info")], [output])
            self.assertEqual([s["text_delta"] for s in steps if s.get("step_type") == "agent_response"], [answer])
            self.assertEqual(transport.histories[ID], rows)
            self.assertIsNone(transport._turn)
            transport._read_receipts()
            self.assertTrue(transport._events.empty())

    def test_invalid_json_incomplete_files_and_invalid_utf8_still_fail_closed(self):
        cases = [b"", b'{"content":"incomplete"}', b'{"content":"broken}\n', b'{} {}\n',
                 b'{}\n\n', b'{"content":"\xff"}\n', b'[]\n', b'{}\x85{}\n',
                 b'{"content":"literal\x0bcontrol"}\n']
        for raw in cases:
            with self.subTest(raw=raw):
                self.path.write_bytes(raw)
                with self.assertRaises(HistoryUnavailable):
                    read_native(self.home, ID)


if __name__ == "__main__":
    unittest.main()
