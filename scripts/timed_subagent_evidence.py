"""Validate a timed child against captured production-engine transcripts."""
import re
from engine.subagent_memory import normalize_resolution
from engine.transcript import parse_transcript

TIME_TOOLS = {"get_current_time", "wait_seconds"}


def check(report):
    children = report.get("children", [])
    output = "\n".join(child.get("output", "") for child in children)
    chunks = parse_transcript(output)
    def calls(values):
        return [chunk.get("title", "").split("__")[-1] for chunk in values
                if chunk["type"] == "tool" and not chunk.get("title", "").startswith("Result")
                and chunk.get("title", "").split("__")[-1] in TIME_TOOLS]
    first_wait = next((i for i, chunk in enumerate(chunks) if chunk["type"] == "tool"
                       and chunk.get("title", "").endswith("__wait_seconds")
                       and not chunk["title"].startswith("Result")), None)
    date_pattern = r"\b[0-9]{4}-[0-9]{2}-[0-9]{2}(?:T|\s+)[0-9]{2}:[0-9]{2}"
    before = first_wait is not None and any(re.search(date_pattern, chunk["text"])
        for chunk in chunks[:first_wait] if chunk["type"] == "md")
    after = first_wait is not None and any(re.search(date_pattern, chunk["text"])
        for chunk in chunks[first_wait+1:] if chunk["type"] == "md")
    times = list(dict.fromkeys(float(value) for value in re.findall(r'\\*"unixSeconds\\*"\s*:\s*([0-9.]+)', output)))
    waits = [float(value) for value in re.findall(r'\\*"elapsedSeconds\\*"\s*:\s*([0-9.]+)', output)]
    parent = report.get("result", {})
    parent_calls = calls(parse_transcript(parent.get("stdout", "")))
    evidence = {"timeReadings": times, "completedWaits": waits,
                "firstDateWrittenBeforeWait": bool(before), "updatedDateWrittenAfterWait": bool(after),
                "childTimeCalls": calls(chunks), "parentTimeCalls": parent_calls,
                "parentVerifiedTerminalResult": len(children) == 1 and bool(normalize_resolution(children[0].get("resolution"), children[0])),
                "parentReturnedConfirmation": bool(parent.get("contextAnswer") or parent.get("output"))}
    evidence["success"] = bool(len(children) == 1 and children[0].get("status") == "completed"
        and children[0].get("title") == "Aspettatore e Salutatore"
        and evidence["parentVerifiedTerminalResult"] and evidence["parentReturnedConfirmation"] and parent.get("code") == 0
        and evidence["childTimeCalls"] == ["get_current_time", "wait_seconds", "get_current_time"] and not parent_calls
        and len(times) == 2 and times[1]-times[0] >= 60 and waits and min(waits) >= 60 and before and after
        and not report.get("globalChats") and not report.get("error") and not report.get("errorEvent"))
    return evidence
