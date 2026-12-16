"""Run one user-selected chat code block, streaming its output to a trusted client."""
import codecs
from contextlib import contextmanager
import json
import os
from pathlib import Path
import queue
import re
import signal
import subprocess
import sys
import tempfile
import threading
import time

from engine.shells import list_shells

MAX_CODE = 128 * 1024
MAX_OUTPUT = 1024 * 1024
TIMEOUT = 300
REQUEST_ID = re.compile(r"[A-Za-z0-9_.:-]{1,128}")


def language_map(platform, catalog):
    shells = {s["id"]: s for s in catalog.get("shells", [])
              if isinstance(s, dict) and isinstance(s.get("id"), str) and s.get("path")}
    if platform == "win32":
        groups = [(("cmd", "dos", "bat", "batch"), ["cmd"]),
                  (("powershell", "ps1"), ["powershell", "pwsh"]), (("pwsh",), ["pwsh"])]
    else:
        ids = ("bash", "sh", "zsh")
        preferred = catalog.get("default")
        groups = [((key,), [key]) for key in ids]
        groups.append((("shell", "shellscript"), ([preferred] if preferred in ids else []) + list(ids)))
    result = {}
    for languages, choices in groups:
        shell = next((shells[key] for key in choices if key in shells), None)
        if shell:
            result.update(dict.fromkeys(languages, shell))
    return result


def capabilities(platform=None, catalog=None):
    platform = platform or sys.platform
    languages = language_map(platform, list_shells() if catalog is None else catalog)
    shells = {}
    for language, shell in languages.items():
        shells.setdefault(shell["id"], dict(id=shell["id"], name=shell.get("name") or shell["id"], languages=[]))["languages"].append(language)
    return dict(ok=True, platform=platform, languages=list(languages), shells=list(shells.values()))


def script(shell, code, filename):
    source = code.replace("\r\n", "\n").replace("\r", "\n")
    if shell == "cmd":
        return dict(source="@chcp 65001 >nul\r\n@echo off\r\n" + source.replace("\n", "\r\n") + "\r\n",
                    args=["/d", "/q", "/v:off", "/s", "/c", '""%YAAM_CHAT_CODE_FILE%""'],
                    setFile=True, windowsVerbatimArguments=True)
    if shell in ("powershell", "pwsh"):
        bootstrap = str(Path(filename).with_name("launch.ps1"))
        setup = "\r\n".join((
            "\ufeff$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
            "$global:LASTEXITCODE = 0", "try {", "  & $env:YAAM_CHAT_CODE_FILE", "  $YAAMCodeSucceeded = $?",
            "} catch { throw }", "if (-not $YAAMCodeSucceeded) {", "  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
            "  exit 1", "}", "exit 0", ""))
        return dict(source="\ufeff" + source + "\n", setFile=True, bootstrap=dict(filename=bootstrap, source=setup),
                    args=["-NoLogo", "-NoProfile", "-NonInteractive", "-File", bootstrap])
    flags = {"bash": ["--noprofile", "--norc"], "zsh": ["-f"]}.get(shell, [])
    return dict(source=source + "\n", args=[*flags, filename])


@contextmanager
def launch(args, options):
    if os.name == "nt":
        from engine.snippet_job import launch as windows_job
        with windows_job(args, options) as process:
            yield process
        return
    proc = subprocess.Popen(args, **options, start_new_session=True)
    def terminate():
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    try:
        yield proc, terminate
    finally:
        terminate()
        proc.wait()


def execute(spec, controls, emit):
    language = spec.get("language")
    language = language.strip().lower() if isinstance(language, str) else ""
    identity, code, root = spec.get("requestId"), spec.get("code"), spec.get("root")
    result = dict(ok=False, requestId=identity, language=language, shellId=None, stdout="", stderr="",
                  exitCode=None, signal=None, cancelled=False, timedOut=False, truncated=False)
    if not isinstance(identity, str) or not REQUEST_ID.fullmatch(identity) or not language or not isinstance(code, str) or not code.strip() or "\0" in code or len(code.encode("utf-8")) > MAX_CODE:
        return dict(result, errorKey="Invalid code block.")
    if not isinstance(root, str) or not Path(root).is_absolute() or not Path(root).is_dir():
        return dict(result, errorKey="No project is open.")
    shell = language_map(sys.platform, list_shells()).get(language)
    if shell is None:
        return dict(result, errorKey="The requested shell is not available.")
    if controls.is_set():
        return dict(result, cancelled=True)
    result["shellId"] = shell["id"]
    streams = ("stdout", "stderr")
    chunks = {s: [] for s in streams}
    decoders = {s: codecs.getincrementaldecoder("utf-8")("replace") for s in streams}
    events = queue.Queue(maxsize=32)
    sequence, remaining, text_remaining = 0, MAX_OUTPUT, MAX_OUTPUT

    def pipe(name, reader):
        try:
            while data := reader.read(8192):
                events.put((name, data))
        finally:
            reader.close()
            events.put((name, b""))

    with tempfile.TemporaryDirectory(prefix="YAAM-chat-code-", dir=spec.get("tempRoot")) as folder:
        suffix = {"cmd": ".cmd", "powershell": ".ps1", "pwsh": ".ps1"}.get(shell["id"], ".sh")
        file = Path(folder, "snippet" + suffix)
        plan = script(shell["id"], code, str(file))
        file.write_bytes(plan["source"].encode())
        if "bootstrap" in plan:
            Path(plan["bootstrap"]["filename"]).write_bytes(plan["bootstrap"]["source"].encode())
        env = os.environ.copy()
        if plan.get("setFile"):
            env["YAAM_CHAT_CODE_FILE"] = str(file)
        else:
            env.pop("BASH_ENV", None)
            env.pop("ENV", None)
        args = [shell["path"], *plan["args"]]
        if plan.get("windowsVerbatimArguments"):
            args = subprocess.list2cmdline([shell["path"]]) + " " + " ".join(plan["args"])
        options = dict(executable=shell["path"], cwd=root, env=env, stdin=subprocess.DEVNULL,
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0)
        with launch(args, options) as (proc, terminate):
            threads = [threading.Thread(target=pipe, args=(name, getattr(proc, name)), daemon=True) for name in streams]
            for thread in threads:
                thread.start()
            deadline = time.monotonic() + TIMEOUT
            stopped, closed = False, set()
            try:
                while len(closed) < 2 or proc.poll() is None:
                    if not stopped and (controls.is_set() or time.monotonic() >= deadline or result["truncated"] or proc.poll() is not None):
                        result["cancelled"] = controls.is_set()
                        result["timedOut"] = not result["cancelled"] and time.monotonic() >= deadline
                        terminate()
                        stopped = True
                    try:
                        name, raw = events.get(timeout=0.02)
                    except queue.Empty:
                        continue
                    if not raw:
                        closed.add(name)
                    data = raw[:remaining]
                    remaining -= len(data)
                    if len(raw) > len(data):
                        result["truncated"] = True
                    value = decoders[name].decode(data, final=not raw and not result["truncated"])
                    encoded = value.encode()
                    if len(encoded) > text_remaining:
                        result["truncated"] = True
                        value = encoded[:text_remaining].decode("utf-8", "ignore")
                    if value:
                        chunks[name].append(value)
                        text_remaining -= len(value.encode())
                        sequence += 1
                        emit(dict(requestId=identity, sequence=sequence, stream=name, text=value))
            finally:
                terminate()
                proc.wait()
        for name in streams:
            result[name] = "".join(chunks[name])
        if proc.returncode < 0:
            result["signal"] = signal.Signals(-proc.returncode).name
        else:
            result["exitCode"] = proc.returncode
        if result["timedOut"]:
            result["errorKey"] = "Code execution timed out."
        elif result["truncated"]:
            result["errorKey"] = "Code output exceeded the limit."
        elif not result["cancelled"]:
            result["ok"] = proc.returncode == 0
            if not result["ok"]:
                result["errorKey"] = "The code exited with an error."
    return result


def main():
    source = open(os.dup(0), "rb")
    controls = threading.Event()
    def emit(record):
        print(json.dumps(record, ensure_ascii=True), flush=True)
    def monitor():
        # A close or a stop command from the owning client cancels this run.
        source.readline(1024)
        controls.set()
    try:
        line = source.readline(MAX_CODE * 7)
        if not line.endswith(b"\n"):
            raise ValueError("Invalid code block.")
        spec = json.loads(line)
        if not isinstance(spec, dict):
            raise ValueError("Invalid code block.")
        signal.signal(signal.SIGTERM, lambda *_: controls.set())
        threading.Thread(target=monitor, daemon=True).start()
        result = execute(spec, controls, emit)
    except Exception as error:
        result = dict(ok=False, errorKey="Could not run the code.", detail=str(error))
    emit({"result": result})


if __name__ == "__main__":
    main()
