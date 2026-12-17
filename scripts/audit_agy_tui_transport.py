"""Audit native TUI transport evidence, including unsupported production paths."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from engine.agy_parent_history import HistoryUnavailable, validate_rows
from engine.agy_parent_hooks import user_text
from audit_agy_serialized_child_history import conversation_id, parts, transcript_content, wire_content


def lines(path):
    return [json.loads(x) for x in path.read_text().splitlines()] if path.exists() else []


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", type=Path, default=ROOT / ".cache/parent-reset-native-review")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    base, checks, hashes, pids = args.base.resolve(), {}, {}, set()
    def read(name):
        root = base / name
        report = json.loads((root / "report.json").read_text())
        pids.add(report["pid"])
        calls = lines(root / "mcp.jsonl")
        pids.update(x["pid"] for x in calls)
        checks[name + "/cleanup"] = report["exitCode"] == 0 and report["error"] is None and not report["remainingProcesses"] and report["threadsClosed"]
        for filename in ("report.json", "model.jsonl", "hooks.jsonl", "transport-events.jsonl", "mcp.jsonl", "mcp-results.jsonl"):
            path = root / filename
            if path.exists(): hashes[str(path.relative_to(ROOT))] = hashlib.sha256(path.read_bytes()).hexdigest()
        return root, report, lines(root / "model.jsonl"), calls
    root, report, wire, calls = read("agy-tui-transport-6")
    receipts = lines(root / "profile/yaam-tui/receipts.jsonl")
    events = lines(root / "transport-events.jsonl")
    children = {int(k): v for k, v in report["childIds"].items()}
    parents = {phase: conversation_id(next(r["body"] for r in wire if not r["child"] and r["phase"] == phase and r["body"].get("tools"))) for phase in range(3)}
    checks["two_resets/same_pid"] = all(s["pid"] == report["pid"] and s["alive"] for s in report["snapshots"])
    checks["two_resets/native_identities"] = len(set(children.values())) == len(set(parents.values())) == 3
    checks["two_resets/private_definitions_only"] = all(p["functionCall"]["args"]["Subagents"][0]["TypeName"] == "yaam_history_worker" for r in wire if not r["child"] for p in parts(r["body"]) if p.get("functionCall", {}).get("name") == "invoke_subagent")
    checks["two_resets/checkpoint_receipts"] = sum(e.get("phase") == "checkpoint_ready" for e in events) == 2
    checks["two_resets/private_parent_handoffs"] = sum(e.get("phase") == "new_parent" for e in events) == 2 and sum(e.get("event") == "init" for e in events) == 1
    checks["two_resets/no_false_terminal"] = all(e["result"]["fully_idle"] is True for e in events if e.get("event") == "result")
    checks["two_resets/no_snapshot_secrets_on_wire"] = all("DO_NOT_SEND_TO_MODEL" not in json.dumps(r["body"]) for r in wire)
    original = "UNSUMMARIZED_TOOL_DETAIL_f372ae: 719-Cobalt-42"
    results = lines(root / "mcp-results.jsonl")
    checks["two_resets/detail_not_obtainable_again"] = all((original in json.dumps(r["result"], ensure_ascii=False)) == (r["generation"] == 0) for r in results)
    baseline = next(r for r in wire if r["child"] and r["phase"] == 0)
    for phase, identity in children.items():
        prefix = f"generation_{phase}/"
        requests = [r for r in wire if r["child"] and r["phase"] == phase]
        first, last = requests[0], requests[-1]
        path = root / "profile/.gemini/antigravity-cli/brain" / identity / ".system_generated/logs/transcript_full.jsonl"
        raw, native = path.read_bytes(), lines(path)
        validate_rows(native)
        checks[prefix + "all_native_contents_equal_wire"] = transcript_content(native) == wire_content(last["body"], last["step"]["text"])
        checks[prefix + "original_detail_absent_from_final"] = all(original not in r.get("content", "") for r in native if r["type"] == "PLANNER_RESPONSE")
        checks[prefix + "model_tools_effort_unchanged"] = first["path"] == baseline["path"] and first["body"]["tools"] == baseline["body"]["tools"] and first["body"]["generationConfig"] == baseline["body"]["generationConfig"]
        own_calls = [c for c in calls if c["request"].get("method") == "tools/call" and c["request"]["params"]["_meta"].get("antigravity.google/conversation_id") == identity]
        checks[prefix + "native_mcp_parent"] = bool(own_calls) and all(c["request"]["params"]["_meta"].get("antigravity.google/parent_conversation_id") == parents[phase] for c in own_calls)
        system = json.dumps(first["body"]["systemInstruction"])
        checks[prefix + "native_child_reminder"] = "subagent_reminder" in system and parents[phase] in system
        if phase:
            stored_path = root / f"durable-history-{phase}.json"
            stored = json.loads(stored_path.read_text())
            old_path = root / "profile/.gemini/antigravity-cli/brain" / children[phase-1] / ".system_generated/logs/transcript_full.jsonl"
            old_raw = old_path.read_bytes()
            checks[prefix + "durable_integral_native_export"] = stored["history"]["transcript_jsonl"].encode() == old_raw and stored["history"]["sourceSha256"] == hashlib.sha256(old_raw).hexdigest()
            checks[prefix + "exact_export_received_in_native_child"] = (root / f"child-prompt-{phase}.txt").read_text() in first["body"]["contents"][0]["parts"][0]["text"]
            checks[prefix + "detail_present_before_mcp"] = original in json.dumps(first["body"]["contents"], ensure_ascii=False) and not any("functionResponse" in p for p in parts(first["body"]))
            checks[prefix + "parent_controls_child_after_reset"] = any(r["action"] == "VERIFY" and r["step"].get("text") == "MEMORY_PRESENT" for r in requests)
            kill = next(r for r in wire if not r["child"] and r["phase"] == phase-1 and r["step"].get("tool", [None, {}])[0] == "manage_subagents" and r["step"]["tool"][1].get("Action") == "kill")
            checks[prefix + "durable_copy_precedes_kill"] = stored_path.stat().st_mtime_ns < kill["observedNs"]
            first_parent = next(r for r in wire if not r["child"] and r["phase"] == phase and r["body"].get("tools"))
            checkpoint = f"AGY_SERIAL_PARENT_PHASE_{phase} CHECKPOINT_EXACT_" + ("ONE" if phase == 1 else "TWO")
            checks[prefix + "exact_new_parent_checkpoint_only"] = len(first_parent["body"]["contents"]) == 1 and user_text({"type": "USER_INPUT", "content": first_parent["body"]["contents"][0]["parts"][0]["text"]}) == checkpoint
            boundary = first_parent["observedNs"]
            checks[prefix + "retired_parents_never_infer"] = not any(not r["child"] and r["phase"] < phase and r["observedNs"] >= boundary for r in wire)
            original_id = children[phase-1]
            pre = next(r for r in receipts if r["nativeId"] == original_id and r["stage"] == "PreInvocation")
            stopped = [r for r in receipts if r["nativeId"] == original_id and r["stage"] == "Stop" and r["event"].get("fullyIdle") is True]
            checks[prefix + "origin_and_idle_distinct"] = bool(stopped) and pre["sequence"] < stopped[-1]["sequence"]
            hashes[str(stored_path.relative_to(ROOT))] = hashlib.sha256(stored_path.read_bytes()).hexdigest()
    for name in ("agy-tui-boundary-before-1", "agy-tui-boundary-after-1"):
        path, rep, requests, _calls = read(name)
        receipt_path = path / "work/YAAM-data/chats/fixture/tmp/provider-antigravity-fixture/yaam-tui/receipts.jsonl"
        native_receipts = lines(receipt_path)
        outputs = [p["functionResponse"]["response"].get("output", "") for r in requests for p in parts(r["body"]) if "functionResponse" in p]
        checks[name + "/authoritative_deny_survives_observer_allow"] = any("tool call denied by pre-tool hook: YAAM blocked this:" in x and "receipts.jsonl is managed by YAAM" in x for x in outputs)
        checks[name + "/receipt_file_not_overwritten"] = bool(native_receipts) and all(isinstance(r, dict) and "stage" in r and "nativeId" in r for r in native_receipts)
        checks[name + "/no_permission_override"] = not rep["reviews"]
    for name in ("agy-history-image-1", "agy-history-large-1"):
        path, rep, _requests, _calls = read(name)
        native_paths = list((path / "profile/.gemini/antigravity-cli/brain").glob("*/.system_generated/logs/transcript_full.jsonl"))
        rejected = []
        for native_path in native_paths:
            native = lines(native_path)
            if not native or native[0].get("type") != "SYSTEM_MESSAGE": continue
            try: validate_rows(native)
            except HistoryUnavailable as error: rejected.append(error.code)
        checks[name + "/native_format_refused_before_mutation"] = ("media" if "image" in name else "external-output") in rejected
    allow_path, allow, allow_wire, allow_mcp = read("agy-tui-root-allow-2")
    checks["root_approval/executed_once"] = len(allow["reviews"]) == 1 and sum(c["request"].get("method") == "tools/call" for c in allow_mcp) == 1
    intended = next(c["send"] for c in allow["commands"] if "send" in c and "quoted" in c["send"])
    native_rows = lines(next((allow_path / "profile/.gemini/antigravity-cli/brain").glob("*/.system_generated/logs/transcript_full.jsonl")))
    checks["root_approval/nested_user_tags_round_trip"] = intended in [user_text(r) for r in native_rows]
    deny_path, deny, deny_wire, deny_mcp = read("agy-tui-root-deny-2")
    checks["root_denial/no_mcp_execution"] = len(deny["reviews"]) == 1 and not any(c["request"].get("method") == "tools/call" for c in deny_mcp)
    checks["root_denial/no_false_result_without_native_stop"] = not any(e.get("event") == "result" for e in lines(deny_path / "transport-events.jsonl"))
    checks["root_denial/native_terminal_receipt_absent_observed_blocker"] = not any(r["stage"] == "Stop" for r in lines(deny_path / "profile/yaam-tui/receipts.jsonl"))
    checks["root_denial/interrupted_ui_observed"] = "User declined the tool call" in deny["snapshots"][-1]["screen"]
    context_screen = next(s["screen"] for s in allow["snapshots"] if "Context Usage" in s["screen"])
    checks["capacity/current_context_panel_only"] = "1.0M tokens" in context_screen
    compaction_path, _rep, _requests, _calls = read("agy-tui-compaction-report-1")
    compaction_types = {r["type"] for p in (compaction_path / "profile/.gemini/antigravity-cli/brain").glob("*/.system_generated/logs/transcript_full.jsonl") for r in lines(p)}
    checks["compaction/high_fixture_usage_does_not_prove_native_compaction"] = "COMPACTION" not in compaction_types
    ps = subprocess.check_output(["ps", "-axo", "pid=,ppid=,pgid=,command="], text=True).splitlines()
    residue = [row for row in ps if len(row.split(None, 3)) == 4 and (int(row.split(None, 3)[0]) in pids or int(row.split(None, 3)[2]) in pids)]
    checks["all_processes_reaped"] = not residue
    details = {"samePidTwoCycles": report["pid"], "parents": parents, "children": children,
        "nativeModelRequests": len(wire), "productionResetEnabled": False, "capacityVerified": False,
        "nativeCompactionFormatVerified": False, "allPermissionModesVerified": False,
        "binaryResourcesRestored": False, "nativeToolFrameIdsPreserved": False, "processResidues": residue}
    result = {"checks": checks, "details": details, "sha256": hashes, "allChecksPassed": all(checks.values())}
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({"checks": len(checks), "failed": [name for name, ok in checks.items() if not ok], "details": details}, indent=2))
    return int(not result["allChecksPassed"])


if __name__ == "__main__":
    raise SystemExit(main())
