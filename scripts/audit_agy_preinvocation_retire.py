"""Audit whether recorded AGY PreInvocation candidates stop old-parent inference."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess


def read_rows(path):
    return [json.loads(line) for line in path.read_text().splitlines()]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    args = parser.parse_args()
    root = args.directory.resolve()
    report = json.loads((root / "report.json").read_text())
    models = read_rows(root / "model.jsonl")
    hooks = read_rows(root / "hooks.jsonl")
    retirements = read_rows(root / "retirements.jsonl")
    old_id = retirements[0]["retired"][0]
    child_id = report["childId"]
    expected = {"terminate": ({"terminationBehavior": "terminate"}, 0),
                "force-stop": ({"forceStop": True}, 0), "exit-2": ({}, 2)}
    scenarios = {}
    checks = {}
    for index, retirement in enumerate(retirements):
        candidate = retirement["candidate"]
        start = retirement["observedNs"]
        end = retirements[index + 1]["observedNs"] if index + 1 < len(retirements) else float("inf")
        events = [row for row in hooks if start < row["observedNs"] < end]
        selected = [row for row in events if row["stage"] == "PreInvocation" and row["selected"]]
        stale = [(i, row) for i, row in enumerate(models)
                 if start < row["observedNs"] < end and report["markers"]["old"] in json.dumps(row["body"])]
        pre = selected[0]
        model_index, model = stale[0]
        post = next(row for row in events if row["stage"] == "PostInvocation" and row["selected"])
        stop = next(row for row in events if row["stage"] == "Stop" and row["selected"])
        checkpoint = next(row for row in models if start < row["observedNs"] < end
                          and row["body"].get("tools") and report["markers"]["checkpoint"] in json.dumps(row["body"]))
        first_history = checkpoint["body"]["contents"]
        payload = re.search(r"<USER_REQUEST>\n(.*?)\n</USER_REQUEST>", first_history[0]["parts"][0]["text"], re.S).group(1)
        child_models = [row for row in models if start < row["observedNs"] < end and row["child"]]
        checks[candidate + ":targeted_native_hook"] = len(selected) == 1 and pre["event"]["conversationId"] == old_id
        checks[candidate + ":exact_candidate_output"] = (pre["output"], pre["exitCode"]) == expected[candidate]
        checks[candidate + ":old_history_reaches_model_after_hook"] = len(stale) == 1 and pre["observedNs"] < model["observedNs"]
        checks[candidate + ":native_receipts_confirm_inference"] = (
            model["observedNs"] < post["observedNs"] < stop["observedNs"]
            and post["event"]["conversationId"] == old_id and stop["event"]["conversationId"] == old_id
            and stop["event"]["terminationReason"] == "NO_TOOL_CALL"
            and stop["event"]["fullyIdle"] is True and stop["event"]["error"] == "")
        checks[candidate + ":new_parent_exact_checkpoint"] = len(first_history) == 1 and payload == report["markers"]["checkpoint"]
        checks[candidate + ":child_resumes_original_memory"] = len(child_models) == 1 and child_models[0]["step"] == {"text": "CHILD_RESUMED_" + report["markers"]["child"]}
        checks[candidate + ":child_hook_not_retired"] = any(row["stage"] == "PreInvocation" and row["event"]["conversationId"] == child_id and not row["selected"] and row["output"] == {} for row in events)
        scenarios[candidate] = {"oldParentId": old_id, "childId": child_id,
            "preInvocation": pre, "modelRequestIndex": model_index,
            "modelObservedNs": model["observedNs"],
            "hookToModelMs": round((model["observedNs"] - pre["observedNs"]) / 1_000_000, 3),
            "postInvocation": post, "stop": stop, "retirementSucceeded": False}
    children = root / "profile/.gemini/antigravity-cli/brain" / child_id / ".system_generated/logs/transcript.jsonl"
    child_steps = read_rows(children)
    checks["same_child_three_resumptions"] = sum(row.get("content") == "CHILD_RESUMED_" + report["markers"]["child"] for row in child_steps) == 3
    checks["same_pid_three_rewinds"] = all(row["pid"] == report["pid"] for row in report["snapshots"]) and sum(row.get("keys") == "/rewind\r" for row in report["commands"]) == 3
    checks["native_and_driver_clean_exit"] = report["exitCode"] == 0 and report["error"] is None and not report["remainingProcesses"] and report["threadsClosed"]
    checks["model_and_effort_unchanged"] = {row["event"]["modelName"] for row in hooks} == {"gemini-3.1-pro-low"}
    checks["child_idle_before_each_retirement"] = all(
        (lambda event: event["stage"] == "Stop" and event["event"]["fullyIdle"] is True)(
            [row for row in hooks if row["event"]["conversationId"] == child_id
             and row["observedNs"] < retirement["observedNs"]][-1])
        for retirement in retirements)
    checks["no_retired_custom_hook_terminal"] = not any(row["stage"] == "Stop" and row["selected"] and row["event"]["terminationReason"] == "TERMINAL_CUSTOM_HOOK" for row in hooks)
    files = [root / name for name in ("report.json", "model.jsonl", "hooks.jsonl", "retirements.jsonl", "retirement.json", "terminal.bin", "probe-source.py")]
    files.extend((root / "profile/.gemini/antigravity-cli/brain").glob("*/.system_generated/logs/transcript.jsonl"))
    process_rows = subprocess.check_output(["ps", "-axo", "pid=,ppid=,pgid=,command="], text=True).splitlines()
    remaining = [row for row in process_rows if len(row.split(None, 3)) == 4 and str(report["pid"]) in row.split(None, 3)[:3]]
    checks["final_process_audit_empty"] = not remaining
    result = {"nativePid": report["pid"], "modelRequests": len(models), "scenarios": scenarios,
        "checks": checks, "auditPassed": all(checks.values()), "requirementFulfilled": False,
        "mcpGrantContinuityTested": False, "productionAdapterImplemented": False,
        "remainingProcesses": remaining,
        "limitations": ["Early snapshots share final retirement metadata; authoritative phase history comes from immutable retirements.jsonl, hooks.jsonl and model.jsonl.",
            "Only inference endpoints are recorded; countTokens requests receive a fixed synthetic count and are not part of the inference request tally.",
            "MCP and grant continuity were not tested because every retirement candidate already failed before inference."],
        "sha256": {str(path.relative_to(root)): hashlib.sha256(path.read_bytes()).hexdigest() for path in files}}
    (root / "audit.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({key: value for key, value in result.items() if key not in ("scenarios", "sha256")}, ensure_ascii=False, indent=2))
    return int(not result["auditPassed"])


if __name__ == "__main__":
    raise SystemExit(main())
