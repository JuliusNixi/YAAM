"""Inspect real Claude/Qwen control protocols without model requests or login.

These fresh, empty CLI processes are probes, not replacement children. Unknown
request names are tested only here, never proposed as production integration.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import subprocess
import tempfile


ROOT = Path(__file__).resolve().parents[1]
SUMMARY = "YAAM exact summary probe"
REQUESTS = (
    {"subtype": "initialize"},
    {"subtype": "compact", "agent_id": "YAAM-probe-child-not-created", "summary": SUMMARY},
    {"subtype": "replace_history", "agent_id": "YAAM-probe-child-not-created", "summary": SUMMARY},
    {"subtype": "set_messages", "agent_id": "YAAM-probe-child-not-created",
     "messages": [{"role": "user", "content": SUMMARY}]},
)


def probe(provider):
    environment = {key: value for key, value in os.environ.items()
                   if key in ("PATH", "TMPDIR", "LANG", "LC_ALL", "SHELL", "USER")}
    with tempfile.TemporaryDirectory(prefix=provider + "-context-probe-", dir=ROOT) as directory:
        environment.update(HOME=directory, XDG_CONFIG_HOME=directory,
                           CLAUDE_CONFIG_DIR=str(Path(directory) / ".claude"),
                           CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1",
                           ANTHROPIC_API_KEY="yaam-protocol-probe-not-a-key",
                           ANTHROPIC_BASE_URL="http://127.0.0.1:9",
                           QWEN_CODE_DISABLE_UPDATE_CHECK="1")
        version = subprocess.run([provider, "--version"], cwd=directory, env=environment,
                                 text=True, capture_output=True, timeout=15, check=True).stdout.strip()
        if provider == "claude":
            arguments = [provider, "--bare", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
                         "--setting-sources", "", "--no-session-persistence", "--verbose", "--print",
                         "--input-format", "stream-json", "--output-format", "stream-json"]
        else:
            arguments = [provider, "--bare", "--input-format", "stream-json", "--output-format", "stream-json",
                         "--auth-type", "openai", "--openai-api-key", "yaam-protocol-probe-not-a-key",
                         "--openai-base-url", "http://127.0.0.1:9/v1", "--model", "qwen3-coder-plus",
                         "--chat-recording=false"]
        payload = "".join(json.dumps({"type": "control_request", "request_id": f"probe-{index}",
                                      "request": request}) + "\n" for index, request in enumerate(REQUESTS))
        process = subprocess.Popen(arguments, cwd=directory, env=environment, text=True,
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        timed_out = False
        try:
            stdout, stderr = process.communicate(payload, timeout=25)
        except subprocess.TimeoutExpired:
            timed_out = True
            process.kill()
            stdout, stderr = process.communicate()
        report = {"provider": provider, "version": version, "pid": process.pid,
                  "exitCode": process.returncode, "timedOut": timed_out,
                  "initialized": False, "controlReplies": [], "compactionCommands": [],
                  "stderr": stderr[:2000]}
        for line in stdout.splitlines():
            try:
                event = json.loads(line)
            except ValueError:
                continue
            commands = event.get("commands", [])
            if event.get("type") == "control_response":
                reply = event.get("response") or {}
                if reply.get("request_id") == "probe-0":
                    report["initialized"] = reply.get("subtype") == "success"
                    detail = reply.get("response") or {}
                    report["capabilities"] = detail.get("capabilities")
                    commands = detail.get("commands", [])
                elif reply.get("request_id") in ("probe-1", "probe-2", "probe-3"):
                    report["controlReplies"].append(reply)
            if event.get("session_id"):
                report["sessionId"] = event["session_id"]
            for command in commands:
                if command.get("name") in ("compact", "compress", "clear"):
                    entry = {key: command[key] for key in ("name", "description", "argumentHint") if key in command}
                    if entry not in report["compactionCommands"]:
                        report["compactionCommands"].append(entry)
        report["controlReplies"].sort(key=lambda reply: reply["request_id"])
        report["observedRejections"] = (report["initialized"] and report["exitCode"] == 0
                                        and len(report["controlReplies"]) == 3
                                        and all(reply.get("subtype") == "error"
                                                and "control request subtype" in reply.get("error", "")
                                                for reply in report["controlReplies"]))
        return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(probe, ("claude", "qwen")))
    report = {"checkedAt": datetime.now(timezone.utc).isoformat(), "results": results,
              "scope": "Real installed CLI control-parser probes; no model turn, no native child created. "
                       "Rejections are not an exhaustive enumeration of private APIs."}
    serialized = json.dumps(report, ensure_ascii=False, indent=2) + "\n"
    if args.report:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(serialized, encoding="utf-8")
    print(serialized, end="")
    return 0 if all(result["observedRejections"] for result in results) else 1


if __name__ == "__main__":
    raise SystemExit(main())
