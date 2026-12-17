"""Audit the isolated native TUI serialization probe from terminal evidence.

The model fixture is an observation point, never the source of imported history.
This audit distinguishes exported content from omitted native frame metadata.
"""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess


def read_lines(path):
    return [json.loads(line) for line in path.read_text().splitlines()]


def parts(body):
    return [part for entry in body.get("contents", []) for part in entry.get("parts", [])]


def conversation_id(body):
    value = "\n".join(x.get("text", "") for x in body["systemInstruction"]["parts"])
    return re.search(r"Conversation ID: ([0-9a-f-]+)", value)[1]


def transcript_content(rows):
    projected = []
    for row in rows:
        if row.get("tool_calls"):
            for call in row["tool_calls"]:
                projected.append({"call": {"name": call["name"], "args": call["args"]}})
        if "content" in row:
            projected.append({"output" if row["type"] == "GENERIC" else "text": row["content"]})
    return projected


def wire_content(body, final_text):
    projected = []
    for part in parts(body):
        if "text" in part:
            projected.append({"text": part["text"]})
        if "functionCall" in part:
            call = part["functionCall"]
            projected.append({"call": {"name": call["name"], "args": call["args"]}})
        if "functionResponse" in part:
            response = part["functionResponse"]["response"]
            projected.append({"output": response["output"] if "output" in response else response["error"]})
    projected.append({"text": final_text})
    return projected


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("fixture", type=Path)
    args = parser.parse_args()
    root = args.fixture.resolve()
    report = json.loads((root / "report.json").read_text())
    rows = read_lines(root / "model.jsonl")
    hooks = read_lines(root / "hooks.jsonl")
    mcp = read_lines(root / "mcp.jsonl")
    mcp_results = read_lines(root / "mcp-results.jsonl")
    exports = json.loads((root / "exports.json").read_text())
    children = {int(k): v for k, v in report["childIds"].items()}
    checks, details = {}, {}
    originals = "UNSUMMARIZED_TOOL_DETAIL_f372ae: 719-Cobalt-42"
    child_rows = {phase: [x for x in rows if x["child"] and x["phase"] == phase] for phase in range(3)}
    parent_rows = {phase: [x for x in rows if not x["child"] and x["phase"] == phase and x["body"].get("tools")] for phase in range(3)}
    parents = {phase: conversation_id(values[0]["body"]) for phase, values in parent_rows.items()}
    checks["three_distinct_children_and_parents"] = len(set(children.values())) == len(set(parents.values())) == 3
    checks["same_cli_pid_all_snapshots"] = all(x["pid"] == report["pid"] and x["alive"] for x in report["snapshots"])
    checks["terminal_cleanup"] = report["exitCode"] == 0 and report["error"] is None and not report["remainingProcesses"] and report["threadsClosed"]
    checks["two_exports_from_native_host_transcripts"] = len(exports) == 2
    checks["two_tui_rewinds"] = sum(x.get("keys") == "/rewind\r" for x in report["commands"]) == 2
    checks["hooks_are_observers_only"] = all(x["output"] == {} for x in hooks)
    checks["no_model_effort_cli_overrides"] = report["argv"][1] == "--log-file" and len(report["argv"]) == 3
    settings = json.loads((root / "profile/.gemini/antigravity-cli/settings.json").read_text())
    checks["native_request_review_observed"] = sum("needs approval for historyprobe/receipt" in x["screen"] for x in report["snapshots"]) == 6
    checks["six_separate_native_approvals"] = sum(x.get("keys") == "\x0b" for x in report["commands"]) == 6
    calls = [x for x in mcp if x["request"].get("method") == "tools/call"]
    checks["six_mcp_calls_same_process"] = len(calls) == 6 and len({x["pid"] for x in calls}) == 1
    checks["new_mcp_results_cannot_recover_original_detail"] = len(mcp_results) == 6 and all(
        (originals in json.dumps(x["result"], ensure_ascii=False)) == (x["generation"] == 0) for x in mcp_results)
    baseline = child_rows[0][0]["body"]
    omissions = []
    for phase in range(3):
        prefix = f"generation_{phase}_"
        first, last = child_rows[phase][0], child_rows[phase][-1]
        child_id = children[phase]
        native_path = root / "profile/.gemini/antigravity-cli/brain" / child_id / ".system_generated/logs/transcript_full.jsonl"
        native_raw = native_path.read_bytes()
        native_rows = [json.loads(x) for x in native_raw.decode().splitlines()]
        (root / f"child-first-{phase}.json").write_text(json.dumps(first["body"], ensure_ascii=False, indent=2) + "\n")
        checks[prefix + "all_message_call_args_and_output_contents_equal_wire"] = transcript_content(native_rows) == wire_content(last["body"], last["step"]["text"])
        checks[prefix + "native_rows_complete_contiguous"] = all(x["status"] == "DONE" for x in native_rows) and [x["step_index"] for x in native_rows] == list(range(len(native_rows)))
        checks[prefix + "native_chunks_equal_export"] = b"".join(x.read_bytes() for x in sorted((native_path.parent / "chunks/transcript_full").glob("*.jsonl"))) == native_raw
        checks[prefix + "all_final_text_omits_original_detail"] = all(originals not in x["content"] for x in native_rows if x["type"] == "PLANNER_RESPONSE" and "content" in x)
        checks[prefix + "native_message_continuation"] = any(
            x["action"] == "VERIFY" and x["step"] == {"text": "MEMORY_PRESENT"} for x in child_rows[phase])
        checks[prefix + "tools_and_generation_settings_identical"] = first["body"]["tools"] == baseline["tools"] and first["body"]["generationConfig"] == baseline["generationConfig"]
        checks[prefix + "model_path_identical"] = first["path"] == child_rows[0][0]["path"]
        system = first["body"]["systemInstruction"]["parts"][0]["text"]
        reference = baseline["systemInstruction"]["parts"][0]["text"]
        checks[prefix + "native_system_preserved_except_current_ids"] = system.replace(child_id, "CHILD").replace(parents[phase], "PARENT") == reference.replace(children[0], "CHILD").replace(parents[0], "PARENT")
        checks[prefix + "native_parent_reminder"] = "<subagent_reminder>" in system and f'id: "{parents[phase]}"' in system
        own_calls = [x for x in calls if x["request"]["params"]["_meta"]["antigravity.google/conversation_id"] == child_id]
        checks[prefix + "native_mcp_parent_identity"] = len(own_calls) == 2 and all(x["request"]["params"]["_meta"].get("antigravity.google/parent_conversation_id") == parents[phase] for x in own_calls)
        native_responses = [p["functionResponse"] for x in parent_rows[phase] for p in parts(x["body"]) if "functionResponse" in p]
        list_receipts = [x["response"]["output"] for x in native_responses if x["name"] == "manage_subagents" and "You have 1 active subagent(s)" in x["response"].get("output", "")]
        checks[prefix + "listed_as_direct_native_child"] = bool(list_receipts) and all(child_id in x for x in list_receipts)
        checks[prefix + "native_send_message_receipt"] = any(x["name"] == "send_message" and f'Message sent to "{child_id}".' in x["response"].get("output", "") for x in native_responses)
        killed = [x for x in parent_rows[phase] if x["action"] == "KILL" and any(
            p.get("functionResponse", {}).get("name") == "manage_subagents" and "Successfully killed 1 subagent(s)" in p["functionResponse"]["response"].get("output", "") for p in parts(x["body"]))]
        checks[prefix + "native_kill_receipt"] = bool(killed)
        kill_time = killed[0]["observedNs"] if killed else 0
        checks[prefix + "child_fully_idle_before_kill"] = any(x["stage"] == "Stop" and x["event"].get("fullyIdle") and x["event"]["conversationId"] == child_id and x["observedNs"] < kill_time for x in hooks)
        ids = [p["functionCall"]["id"] for p in parts(last["body"]) if "functionCall" in p]
        omissions.append({"generation": phase, "nativeToolIdsOmittedByJsonl": [x for x in ids if x.encode() not in native_raw],
                          "nativeTranscriptRows": len(native_rows), "nativeTranscriptBytes": len(native_raw),
                          "systemInstructionExported": False})
        if phase:
            envelope_text = first["body"]["contents"][0]["parts"][0]["text"].split("\nHISTORY_JSON=\n", 1)[1].split("\nEND_HISTORY_JSON", 1)[0]
            envelope = json.loads(envelope_text)
            exported = exports[phase - 1]
            old_raw = Path(exported["source"]).read_bytes()
            checks[prefix + "prompt_contains_exact_native_export"] = envelope["transcript_jsonl"].encode() == old_raw and envelope["source_sha256"] == hashlib.sha256(old_raw).hexdigest() == exported["sha256"]
            checks[prefix + "host_prompt_exactly_received_by_child"] = (root / f"child-prompt-{phase}.txt").read_text() in first["body"]["contents"][0]["parts"][0]["text"]
            checks[prefix + "original_detail_present_before_new_mcp"] = originals in json.dumps(first["body"]["contents"], ensure_ascii=False) and not any("functionResponse" in p for p in parts(first["body"]))
            checkpoint = parent_rows[phase][0]
            expected = f"AGY_SERIAL_PARENT_PHASE_{phase} CHECKPOINT_EXACT_" + ("ONE" if phase == 1 else "TWO")
            content = checkpoint["body"]["contents"]
            checks[prefix + "first_parent_request_exact_checkpoint_only"] = len(content) == 1 and content[0]["parts"][0]["text"].split("<USER_REQUEST>\n", 1)[1].split("\n</USER_REQUEST>", 1)[0] == expected
            boundary = checkpoint["observedNs"]
            checks[prefix + "no_retired_parent_inference_after_reset"] = not any(x["observedNs"] >= boundary and not x["child"] and x["phase"] < phase for x in rows)
            checks[prefix + "no_retired_parent_preinvocation_after_reset"] = not any(x["stage"] == "PreInvocation" and x["observedNs"] >= boundary and x["event"]["conversationId"] in [parents[q] for q in range(phase)] for x in hooks)
            checks[prefix + "retired_parent_idle_before_reset"] = any(x["stage"] == "Stop" and x["event"]["conversationId"] == parents[phase - 1] and x["event"].get("fullyIdle") and exported["observedNs"] > x["observedNs"] and x["observedNs"] > parent_rows[phase - 1][-1]["observedNs"] for x in hooks)
            checks[prefix + "no_old_parent_prompt_in_any_later_input"] = all(f"AGY_SERIAL_PARENT_PHASE_{phase - 1}" not in json.dumps(x["body"]["contents"], ensure_ascii=False) for x in rows if x["observedNs"] >= boundary)
    relevant_pids = {report["pid"]} | {x["pid"] for x in mcp}
    ps = subprocess.check_output(["ps", "-axo", "pid=,ppid=,pgid=,command="], text=True).splitlines()
    residues = [x for x in ps if len(x.split(None, 3)) == 4 and (int(x.split(None, 3)[0]) in relevant_pids or x.split(None, 3)[2] == str(report["pid"]))]
    checks["independent_pid_and_process_group_audit_empty"] = not residues
    details.update(cliPid=report["pid"], mcpPids=sorted({x["pid"] for x in mcp}), parents=parents, children=children,
                   modelRequestCount=len(rows), contentOnlyTransportDemonstrated=all(checks.values()), twoCycles=True,
                   exactOriginalModelContextPreserved=False, nativeFrameIdsTransferred=False,
                   yaamProductionGrantContinuityVerified=False, productionAdapterImplemented=False,
                   omissions=omissions, processResidues=residues)
    result = {"fixture": str(root), "checks": checks, "details": details, "allChecksPassed": all(checks.values())}
    (root / "audit.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if all(checks.values()) else 1


if __name__ == "__main__":
    raise SystemExit(main())
