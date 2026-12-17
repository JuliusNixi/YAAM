"""Audit recorded real AGY TUI resets without launching providers or models."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess


def audit(root):
    report = json.loads((root / "report.json").read_text())
    rows = [json.loads(line) for line in (root / "model.jsonl").read_text().splitlines()]
    markers = report["markers"]
    child_id = report["childId"]
    brain = root / "profile/.gemini/antigravity-cli/brain"
    transcripts = {
        path.parents[2].name: [json.loads(line) for line in path.read_text().splitlines()]
        for path in brain.glob("*/.system_generated/logs/transcript.jsonl")
    }
    child = transcripts[child_id]
    first_message = child[0]["content"]
    resumed_message = next(row["content"] for row in child if "RESUME_CHILD" in row.get("content", ""))
    original_parent = re.search(r"sender=([0-9a-f-]{36})", first_message).group(1)
    replacement_parent = re.search(r"sender=([0-9a-f-]{36})", resumed_message).group(1)
    checkpoint_requests = [
        (index, row) for index, row in enumerate(rows)
        if row["body"].get("tools") and markers["checkpoint"] in json.dumps(row["body"].get("contents"))
    ]
    initial_checkpoint = checkpoint_requests[0][1]["body"]["contents"]
    first_text = initial_checkpoint[0]["parts"][0]["text"]
    checkpoint_payload = re.search(r"<USER_REQUEST>\n(.*?)\n</USER_REQUEST>", first_text, re.S).group(1)
    lists = [
        response["response"]["output"]
        for _, row in checkpoint_requests for response in row["nativeResponses"]
        if response["name"] == "manage_subagents"
    ]
    child_resumed = any(row.get("content") == "CHILD_RESUMED_" + markers["child"] for row in child)
    stale_parent_requests = [
        index for index, row in enumerate(rows)
        if markers["old"] in json.dumps(row["body"].get("contents"))
        and "CHILD_RESUMED_" + markers["child"] in json.dumps(row["body"].get("contents"))
    ]
    tools = {
        declaration["name"]: declaration
        for row in rows for group in row["body"].get("tools", [])
        for declaration in group.get("functionDeclarations", [])
    }
    snapshots = report["snapshots"]
    raw_delta = (root / "stage-2.terminal").read_bytes()[len((root / "stage-1.terminal").read_bytes()):]
    checks = {
        "same_process_throughout": all(snapshot["pid"] == report["pid"] for snapshot in snapshots),
        "native_exit_zero": report["exitCode"] == 0,
        "terminal_and_threads_clean": not report["remainingProcesses"] and report["threadsClosed"],
        "optional_data_collection_deselected": b" ]" in raw_delta and report["commands"][1]["keys"] == " ",
        "child_idle_before_reset": any(
            "has gone idle" in row.get("content", "") and "CHILD_READY" in row.get("content", "")
            and row["created_at"] < transcripts[replacement_parent][0]["created_at"]
            for row in transcripts[original_parent]
        ),
        "new_conversation_created": original_parent != replacement_parent,
        "checkpoint_payload_exact": checkpoint_payload == markers["checkpoint"],
        "initial_checkpoint_history_one_entry": len(initial_checkpoint) == 1,
        "old_marker_absent_from_new_parent_requests": all(markers["old"] not in json.dumps(row["body"]) for _, row in checkpoint_requests),
        "new_parent_native_registry_empty": bool(lists) and all("You have 0 active subagent(s):\n[]" in value for value in lists),
        "original_child_memory_and_identity_survive": child_resumed and markers["child"] in first_message,
        "old_parent_reactivated_with_old_history": bool(stale_parent_requests),
        "no_native_compaction_tool_observed": not any(re.search(r"compact|compress|rewind|reset.*context", name) for name in tools),
        "no_native_reattach_action": tools["manage_subagents"]["parametersJsonSchema"]["properties"]["Action"]["enum"] == ["list", "kill", "kill_all"],
    }
    checks_passed = all(checks.values())
    files = [root / name for name in ("report.json", "model.jsonl", "terminal.bin", "stage-1.terminal", "stage-2.terminal")]
    files.extend(brain.glob("*/.system_generated/logs/transcript.jsonl"))
    result = {
        "fixture": str(root), "nativePid": report["pid"],
        "originalParentId": original_parent, "replacementParentId": replacement_parent,
        "childId": child_id, "modelCalls": len(rows), "checks": checks,
        "auditPassed": checks_passed,
        "requirementFulfilled": False,
        "blocker": "Reset switches parent conversation; native child registry is empty and child completion reactivates old parent history.",
        "checkpointRequestIndices": [index for index, _ in checkpoint_requests],
        "oldParentReactivatedRequestIndices": stale_parent_requests,
        "nativeToolNames": sorted(tools), "manageSubagentsSchema": tools["manage_subagents"],
        "optionalDataCollectionToggleBytes": repr(raw_delta),
        "sha256": {str(path.relative_to(root)): hashlib.sha256(path.read_bytes()).hexdigest() for path in files},
    }
    (root / "audit.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directories", nargs="+", type=Path)
    args = parser.parse_args()
    reports = [audit(directory.resolve()) for directory in args.directories]
    process_rows = subprocess.check_output(["ps", "-axo", "pid=,ppid=,pgid=,command="], text=True).splitlines()
    pids = {str(report["nativePid"]) for report in reports}
    remaining = [row for row in process_rows if len(row.split(None, 3)) == 4 and pids.intersection(row.split(None, 3)[:3])]
    print(json.dumps({"audits": [{key: value for key, value in report.items() if key not in ("sha256", "manageSubagentsSchema")} for report in reports], "remainingProcesses": remaining}, ensure_ascii=False, indent=2))
    return int(bool(remaining) or not all(report["auditPassed"] for report in reports))


if __name__ == "__main__":
    raise SystemExit(main())
