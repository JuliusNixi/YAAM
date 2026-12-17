"""Audit native AGY kill/rewind/resume/fork evidence without provider calls."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess


def read_rows(path):
    return [json.loads(line) for line in path.read_text().splitlines()]


def text_parts(value):
    return "\n".join(part.get("text", "") for part in value.get("parts", []))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    root = parser.parse_args().directory.resolve()
    report = json.loads((root / "report.json").read_text())
    models = read_rows(root / "model.jsonl")
    hooks = read_rows(root / "hooks.jsonl")
    mcp = read_rows(root / "mcp.jsonl")
    calls = [row for row in mcp if row["request"].get("method") == "tools/call"]
    original_meta, fork_meta = [row["request"]["params"]["_meta"] for row in calls]
    old_parent = original_meta["antigravity.google/parent_conversation_id"]
    old_child = original_meta["antigravity.google/conversation_id"]
    fork_id = fork_meta["antigravity.google/conversation_id"]
    parent_ids = [row["event"]["conversationId"] for row in hooks if row["event"]["conversationId"] not in (old_parent, old_child, fork_id)]
    new_parent = parent_ids[0]
    original = json.loads((root / "original-child-request.json").read_text())
    fork_index, fork = next((index, row) for index, row in enumerate(models) if "VERIFY_FORK" in json.dumps(row["body"].get("contents")))
    expected_history = original["contents"] + [{"parts": [{"text": "CHILD_READY"}], "role": "model"}]
    full_log = (root / "original-child-transcript_full.jsonl").read_text()
    old_call_id = original["contents"][1]["parts"][0]["functionCall"]["id"]
    before_system = text_parts(original["systemInstruction"])
    after_system = text_parts(fork["body"]["systemInstruction"])
    detail = "UNSUMMARIZED_TOOL_DETAIL_f372ae: 719-Cobalt-42"
    checkpoint_index, checkpoint = next((index, row) for index, row in enumerate(models)
        if row["body"].get("tools") and report["markers"]["checkpoint"] in json.dumps(row["body"]))
    checkpoint_payload = re.search(r"<USER_REQUEST>\n(.*?)\n</USER_REQUEST>", checkpoint["body"]["contents"][0]["parts"][0]["text"], re.S).group(1)
    kill = next(row for row in models if row["step"].get("tool", [None, {}])[0] == "manage_subagents" and row["step"]["tool"][1].get("Action") == "kill")
    receipt = next(response for row in models for response in row["nativeResponses"]
        if "Successfully killed 1 subagent(s)" in response.get("response", {}).get("output", ""))
    child_stop = next(row for row in hooks if row["stage"] == "Stop" and row["event"]["conversationId"] == old_child and row["event"]["fullyIdle"])
    parent_stops = [row for row in hooks if row["stage"] == "Stop" and row["event"]["conversationId"] == old_parent and row["event"]["fullyIdle"]]
    schemas = json.loads((root / "native-schemas.json").read_text())
    child_fields = schemas["invoke_subagent"]["parametersJsonSchema"]["properties"]["Subagents"]["items"]
    checks = {
        "same_native_process": all(row["pid"] == report["pid"] for row in report["snapshots"]),
        "child_idle_before_kill": child_stop["observedNs"] < kill["observedNs"],
        "native_kill_receipt": receipt["name"] == "manage_subagents",
        "old_parent_fully_idle_after_kill_before_checkpoint": any(kill["observedNs"] < row["observedNs"] < checkpoint["observedNs"] for row in parent_stops),
        "checkpoint_exact_with_one_history_entry": len(checkpoint["body"]["contents"]) == 1 and checkpoint_payload == report["markers"]["checkpoint"],
        "no_old_parent_inference_after_checkpoint_observed": not any(report["markers"]["old"] in json.dumps(row["body"]) for row in models[checkpoint_index:]),
        "no_old_parent_preinvocation_after_checkpoint": not any(row["stage"] == "PreInvocation" and row["event"]["conversationId"] == old_parent and row["observedNs"] > checkpoint["observedNs"] for row in hooks),
        "fork_has_new_native_identity": fork_id != old_child,
        "entire_prior_conversation_history_prefix_preserved": fork["body"]["contents"][:len(expected_history)] == expected_history,
        "unsummarized_tool_detail_preserved": detail in json.dumps(fork["body"]["contents"]),
        "original_final_omits_detail": models[next(i for i, row in enumerate(models) if row["body"] == original)]["step"] == {"text": "CHILD_READY"},
        "tool_schema_preserved": original["tools"] == fork["body"]["tools"],
        "generation_config_preserved": original["generationConfig"] == fork["body"]["generationConfig"],
        "model_effort_preserved": {row["event"]["modelName"] for row in hooks} == {"gemini-3.1-pro-low"},
        "same_mcp_server_process": len({row["pid"] for row in calls}) == 1,
        "fork_loses_native_parent_metadata": "antigravity.google/parent_conversation_id" not in fork_meta,
        "fork_loses_subagent_system_role": "<subagent_reminder>" in before_system and "<subagent_reminder>" not in after_system,
        "full_log_omits_native_call_identity": old_call_id not in full_log,
        "full_log_not_system_prompt_export": before_system not in full_log and "systemInstruction" not in full_log,
        "native_invoke_schema_has_no_history_import": set(child_fields["properties"]) == {"TypeName", "Role", "Prompt", "Model", "Workspace"} and child_fields["additionalProperties"] is False,
        "native_manage_schema_has_no_adoption": schemas["manage_subagents"]["parametersJsonSchema"]["properties"]["Action"]["enum"] == ["list", "kill", "kill_all"],
        "cli_exit_zero_and_threads_closed": report["exitCode"] == 0 and report["threadsClosed"] and not report["remainingProcesses"],
    }
    injection_errors = [row for row in hooks if row["stage"] == "Stop" and "unknown injected step type" in row["event"].get("error", "")]
    pids = {str(report["pid"])} | {str(row["pid"]) for row in mcp}
    process_rows = subprocess.check_output(["ps", "-axo", "pid=,ppid=,pgid=,command="], text=True).splitlines()
    remaining = [row for row in process_rows if len(row.split(None, 3)) == 4 and pids.intersection(row.split(None, 3)[:3])]
    checks["final_native_and_mcp_process_audit_empty"] = not remaining
    paths = [root / name for name in ("report.json", "model.jsonl", "hooks.jsonl", "mcp.jsonl", "native.log", "terminal.bin", "native-schemas.json", "original-child-request.json", "original-child-transcript_full.jsonl", "fork-first-request.json", "system-context.diff")]
    result = {"nativePid": report["pid"], "mcpPids": sorted({row["pid"] for row in mcp}),
        "oldParentId": old_parent, "newParentId": new_parent, "originalChildId": old_child, "forkId": fork_id,
        "modelRequests": len(models), "forkFirstRequestIndex": fork_index, "checkpointFirstPlannerRequestIndex": checkpoint_index,
        "checks": checks, "auditPassed": all(checks.values()), "requirementFulfilled": False,
        "blocker": "Native fork preserves prior conversational history but creates an independent conversation: subagent system instructions and native parent metadata disappear. No supported child history-import/adoption control was found.",
        "killReceipt": receipt, "originalMcpMetadata": original_meta, "forkMcpMetadata": fork_meta,
        "postForkListAttempt": {"succeeded": False, "nativeErrors": injection_errors, "reason": "Documented PreInvocation tool injection shape failed; not counted as a native list result."},
        "secondCycleTested": False, "yaamGrantContinuityVerified": False,
        "remainingProcesses": remaining,
        "sha256": {str(path.relative_to(root)): hashlib.sha256(path.read_bytes()).hexdigest() for path in paths}}
    (root / "audit.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({key: value for key, value in result.items() if key not in ("sha256", "postForkListAttempt", "originalMcpMetadata", "forkMcpMetadata", "killReceipt")}, ensure_ascii=False, indent=2))
    return int(not result["auditPassed"])


if __name__ == "__main__":
    raise SystemExit(main())
