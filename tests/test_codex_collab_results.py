import json
import unittest

from engine.codex_permissions import CodexProtocol
from engine.context import ContextTracker
from engine.stream import Transcript
from engine.subagents import SubagentHub, official_subagent_message
from engine.transcript import answer_text, parse_transcript


CHILD = "01a1040d-7345-7f02-8ee9-7f07c0f0922b"
OTHER = "01a1040d-7345-7f02-8ee9-7f07c0f0922c"
REPORT = "Sono Aspettatore e Salutatore.\n\nPrima: **01:16:03**.\nDopo: **01:17:12**.\n\nAttesa conclusa: **60,0019 secondi**."


def receipt(message=REPORT, status="completed", ident=CHILD):
    return {"agentsStates": {ident: {"status": status, "message": message}}, "receiverThreadIds": [ident]}


class CodexCollabResultTests(unittest.TestCase):
    def protocol(self):
        protocol = CodexProtocol(Transcript(), ContextTracker("openai", "test"), ".")
        protocol.thread_id = "parent"
        protocol.state["subagents"] = SubagentHub()
        protocol.state["subagents"].ensure(CHILD, title="Aspettatore e Salutatore")
        return protocol

    def test_real_wait_receipt_stays_on_parent_and_does_not_duplicate_streamed_answer(self):
        protocol = self.protocol()
        protocol.notification("item/completed", {"threadId": CHILD, "item": {
            "id": "final", "type": "agentMessage", "text": REPORT}})
        protocol.notification("turn/completed", {"threadId": CHILD, "turn": {"status": "completed"}})
        child = protocol.state["subagents"].sessions[CHILD]
        before = child.transcript.text()
        for operation in ("wait", "sendInput", "closeAgent"):
            protocol.apply_item("completed", {"id": "call-" + operation, "type": "collabAgentToolCall",
                "tool": operation, "senderThreadId": "parent", **receipt()})
        self.assertEqual(child.transcript.text(), before)
        self.assertEqual(child.transcript.answer_text(), REPORT)
        self.assertEqual(child.status, "completed")
        self.assertIn('"agentsStates"', protocol.transcript.text())
        self.assertEqual(protocol.transcript.answer_text(), "")
        self.assertFalse(protocol.completed)

    def test_wait_without_child_stream_recovers_each_known_child_message_once(self):
        hub = SubagentHub()
        first, second = hub.ensure(CHILD), hub.ensure(OTHER)
        first.transcript.answer("Progresso del primo.")
        payload = {"agentsStates": {CHILD: {"status": "completed", "message": REPORT},
            OTHER: {"status": "completed", "message": "Risultato secondo."},
            "unknown-child": {"status": "completed", "message": "Non autorizzato."}},
            "receiverThreadIds": [CHILD, OTHER, "unknown-child"]}
        for value in (payload, json.dumps(payload)):
            hub.absorb_result(value, json.dumps(payload))
        self.assertEqual(first.transcript.answer_text(), "Progresso del primo.\n\n" + REPORT)
        self.assertEqual(second.transcript.answer_text(), "Risultato secondo.")
        self.assertEqual(len(hub.snapshots()), 2)
        self.assertNotIn("Risultato secondo", first.transcript.text())
        self.assertNotIn('"agentsStates"', first.transcript.text())
        self.assertEqual(official_subagent_message(payload, json.dumps(payload)), "")

    def test_pending_empty_and_malformed_receipts_never_become_answers(self):
        for payload in (receipt(None, "pendingInit"), receipt("Still working", "running"), receipt(None),
                        receipt({"text": "Wrong shape"}), {"agentsStates": None}, {"agentsStates": []},
                        {"agentsStates": {CHILD: "Wrong shape"}}, {"agentsStates": {}}):
            with self.subTest(payload=payload):
                hub = SubagentHub()
                child = hub.ensure(CHILD)
                hub.absorb_result(payload, json.dumps(payload))
                self.assertEqual(child.transcript.answer_text(), "")
                self.assertEqual(official_subagent_message(payload, json.dumps(payload)), "")

    def test_failure_and_success_receipts_preserve_separate_outputs(self):
        hub = SubagentHub()
        first, second = hub.ensure(CHILD), hub.ensure(OTHER)
        hub.absorb_result({"agentsStates": {CHILD: {"status": "errored", "message": "Connection closed"},
            OTHER: {"status": "completed", "message": REPORT}}, "receiverThreadIds": [CHILD, OTHER]})
        self.assertEqual(first.status, "failed")
        self.assertEqual(first.snapshot()["failureReason"], "Connection closed")
        self.assertEqual(first.transcript.answer_text(), "")
        self.assertEqual(second.transcript.answer_text(), REPORT)

    def test_spawn_completion_recovers_message_without_copying_envelope(self):
        hub = SubagentHub()
        child = hub.ensure(CHILD)
        hub.complete(CHILD, payload=receipt(), output=json.dumps(receipt()))
        self.assertEqual(child.transcript.answer_text(), REPORT)
        self.assertNotIn('"agentsStates"', child.transcript.text())


class LegacyCodexCollabResultTests(unittest.TestCase):
    def test_saved_duplicate_is_hidden_and_real_tools_and_prose_are_preserved(self):
        tool = "<<<YAAM_TOOL:Result · Shell>>>\n`01:17:12`\n<<<END_YAAM_TOOL>>>\n\n"
        source = tool + REPORT + "\n\n" + json.dumps(receipt(), indent=2)
        original = source
        self.assertEqual(answer_text(source), REPORT)
        self.assertEqual([chunk["type"] for chunk in parse_transcript(source)], ["tool", "md"])
        self.assertEqual(source, original)
        self.assertEqual(answer_text(source.replace("\n", "\r\n")), REPORT)
        self.assertNotIn('"agentsStates"', answer_text(source + "\n\n" + REPORT + "\n\n" + json.dumps(receipt())))

    def test_parent_tool_result_remains_a_tool(self):
        source = "<<<YAAM_TOOL:Result · wait>>>\n```\n" + json.dumps(receipt(), indent=2) + "\n```\n<<<END_YAAM_TOOL>>>"
        self.assertEqual(answer_text(source), "")
        chunks = parse_transcript(source)
        self.assertEqual(len(chunks), 1)
        self.assertIn('"agentsStates"', chunks[0]["text"])

    def test_literal_examples_and_unproven_envelopes_remain_visible(self):
        raw = json.dumps(receipt(), indent=2)
        examples = [raw, REPORT + "\n\n```json\n" + raw + "\n```", REPORT + "\n\n> " + raw.replace("\n", "\n> "),
                    REPORT + "\n\n    " + raw.replace("\n", "\n    "), REPORT + "\n\nEsempio:\n" + raw,
                    REPORT + "\n\n" + raw[:-1], "Different report.\n\n" + raw]
        variants = [receipt("Different message"), receipt(REPORT, "running"),
                    {**receipt(), "receiverThreadIds": [OTHER]}, {**receipt(), "extra": "Authored JSON"},
                    {"agentsStates": {CHILD: {"status": "completed", "message": REPORT, "extra": 1}}, "receiverThreadIds": [CHILD]},
                    receipt(REPORT, ident="Not a native UUID"),
                    {"agentsStates": {CHILD: {"status": "completed", "message": REPORT}, OTHER: {"status": "completed", "message": REPORT}}, "receiverThreadIds": [CHILD, OTHER]}]
        examples += [REPORT + "\n\n" + json.dumps(value, indent=2) for value in variants]
        for source in examples:
            with self.subTest(source=source):
                self.assertEqual(answer_text(source), source.strip())

    def test_legacy_explicit_answer_is_cleaned_for_parent_memory(self):
        from engine.subagent_memory import subagent_summaries
        raw = REPORT + "\n\n" + json.dumps(receipt(), indent=2)
        summary = subagent_summaries([{"id": CHILD, "status": "completed", "answerText": raw}])[0]
        self.assertNotIn('"agentsStates"', summary["result"])
        self.assertIn("60,0019", summary["result"])


if __name__ == "__main__":
    unittest.main()
