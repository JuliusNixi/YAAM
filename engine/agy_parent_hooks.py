"""Native public hook receipts and checkpoint-only tool/stop boundary for TUI.

No hook claims it can suppress PreInvocation. Retired-parent inference must be
prevented by confirmed child retirement and native rewind before checkpoint.
"""
import json
import os
from pathlib import Path
import sys

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from engine.agy_parent_history import digest, read_native


def user_text(row):
    content = row.get("content", "")
    if row.get("type") != "USER_INPUT" or not isinstance(content, str) or not content.startswith("<USER_REQUEST>\n"):
        return None
    payload, delimiter, suffix = content[len("<USER_REQUEST>\n"):].rpartition("\n</USER_REQUEST>")
    if not delimiter or suffix and not suffix.startswith("\n<ADDITIONAL_METADATA>\n"):
        return None
    return payload


def emit(directory, stage, event, home):
    import fcntl
    root = Path(directory)
    identity = event.get("conversationId")
    record = {"stage": stage, "event": event, "nativeId": identity}
    try:
        _path, raw, rows = read_native(home, identity)
        record.update(rows=rows, transcriptSha256=digest(raw), firstRowSha256=digest(
            json.dumps(rows[0], sort_keys=True, ensure_ascii=False).encode()))
    except ValueError as error:
        record["historyError"] = str(error)
        record["historyErrorCode"] = "missing" if isinstance(error.__cause__, FileNotFoundError) else getattr(error, "code", "unknown")
    with (root / "receipts.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        counter = root / "sequence"
        sequence = int(counter.read_text()) + 1 if counter.exists() else 1
        counter.write_text(str(sequence))
        record["sequence"] = sequence
        checkpoint = root / "checkpoint.json"
        try:
            pending = json.loads(checkpoint.read_text())
        except FileNotFoundError:
            pending = None
        # The public PreToolUse contract requires an explicit allow even for
        # an observer. This admits the remaining native permission checks;
        # it does not replace the person's native tool approval.
        output = {"decision": "allow"} if stage == "PreToolUse" else {}
        if pending and pending.get("phase") == "checkpoint":
            first = (record.get("rows") or [{}])[0]
            if (stage == "PreInvocation" and identity != pending["oldParentId"]
                    and len(record.get("rows", [])) == 1 and user_text(first) == pending["checkpoint"]):
                pending["newParentId"] = identity
                record["checkpointAttestation"] = {"controlId": pending["controlId"], "token": pending["token"],
                    "oldParentId": pending["oldParentId"], "newParentId": identity,
                    "firstRowSha256": record["firstRowSha256"], "inputSha256": digest(pending["checkpoint"].encode())}
                stage_path = checkpoint.with_suffix(".tmp")
                stage_path.write_text(json.dumps(pending))
                stage_path.replace(checkpoint)
            if identity == pending.get("newParentId"):
                if stage == "PreToolUse":
                    output = {"decision": "deny", "reason": "YAAM native parent checkpoint cannot use tools."}
                elif stage == "PostInvocation":
                    output = {"terminationBehavior": "terminate"}
        record["output"] = output
        with (root / "receipts.jsonl").open("a") as stream:
            stream.write(json.dumps(record, ensure_ascii=False) + "\n")
            stream.flush()
        return output


if __name__ == "__main__":
    print(json.dumps(emit(sys.argv[1], sys.argv[2], json.load(sys.stdin), os.environ["HOME"])))
