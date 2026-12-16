"""Run independent notebook cells through an interpreter or a C/C++ compiler.

Uses the same event protocol as the Jupyter bridge. No shell interpolation;
temporary sources and binaries are removed after execution, including interrupts.
"""
import asyncio
import codecs
import contextlib
import os
import signal
import tempfile
from pathlib import Path


async def run_process_notebook(config, emit):
    stopped = asyncio.Event()
    active = None
    process = None
    interrupted = False
    count = 0
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        with contextlib.suppress(NotImplementedError):
            loop.add_signal_handler(sig, stopped.set)

    def kill(sig=signal.SIGKILL):
        if process is not None:
            with contextlib.suppress(ProcessLookupError, PermissionError):
                if os.name == "posix":
                    os.killpg(process.pid, sig)
                else:
                    process.kill()

    def message(kind, **content):
        emit(type="message", run=active, kind=kind, content=content)

    def ask_input():
        message("input_request", prompt="stdin", password=False)

    async def execute(command):
        nonlocal process, active, count, interrupted
        active = command["run"]
        interrupted = False
        count += 1
        output_bytes = 0
        limited = False
        message("status", execution_state="busy")
        message("execute_input", execution_count=count)

        async def stream(reader, name):
            nonlocal output_bytes, limited
            decoder = codecs.getincrementaldecoder("utf-8")("replace")
            while True:
                chunk = await reader.read(8192)
                text = decoder.decode(chunk, final=not chunk)
                output_bytes += len(chunk)
                if output_bytes > 16 * 1024 * 1024:
                    if not limited:
                        limited = True
                        emit(type="output_limit", run=active)
                        kill()
                    if not chunk:
                        return
                    continue
                if text:
                    message("stream", name=name, text=text)
                if not chunk:
                    return

        async def launch(argv, interactive):
            nonlocal process
            if interrupted or stopped.is_set():
                raise RuntimeError("Execution interrupted")
            process = await asyncio.create_subprocess_exec(
                *argv, stdin=asyncio.subprocess.PIPE if interactive else asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
                start_new_session=os.name == "posix", cwd=os.getcwd())
            if interrupted or stopped.is_set():
                kill()
            if interactive:
                ask_input()
            try:
                await asyncio.gather(stream(process.stdout, "stdout"), stream(process.stderr, "stderr"), process.wait())
                return process.returncode
            finally:
                kill()  # also close descendants which outlive their parent
                process = None

        ok = False
        try:
            with tempfile.TemporaryDirectory(prefix="yaam-cell-") as directory:
                source = Path(directory) / ("cell" + config["extension"])
                source.write_text(command["code"], encoding="utf-8")
                argv = [config["executable"], *config["args"], str(source)]
                if config["mode"] == "compiler":
                    binary = Path(directory) / ("cell.exe" if os.name == "nt" else "cell")
                    result = await launch([*argv, "-o", str(binary)], False)
                    if result != 0:
                        raise RuntimeError(f"Compiler exited with status {result}")
                    argv = [str(binary)]
                result = await launch(argv, True)
                if result != 0 or interrupted or limited:
                    raise RuntimeError("Execution interrupted" if interrupted else f"Process exited with status {result}")
                ok = True
        except Exception as error:
            message("error", ename=type(error).__name__, evalue=str(error), traceback=[str(error)])
        finally:
            kill()
            message("execute_reply", status="ok" if ok else "error", execution_count=count)
            message("status", execution_state="idle")
            active = None

    async def commands():
        nonlocal interrupted
        import json
        import sys
        execution = None
        try:
            while not stopped.is_set():
                line = await asyncio.to_thread(sys.stdin.readline)
                if not line:
                    return
                command = json.loads(line)
                if command.get("op") == "shutdown":
                    return
                if command.get("op") == "execute" and (execution is None or execution.done()):
                    execution = asyncio.create_task(execute(command))
                elif command.get("op") == "interrupt":
                    interrupted = True
                    kill()
                elif command.get("op") == "input" and command.get("run") == active and process and process.stdin:
                    try:
                        process.stdin.write((command.get("value", "") + "\n").encode("utf-8"))
                        await process.stdin.drain()
                        ask_input()
                    except (BrokenPipeError, ConnectionResetError):
                        pass
        finally:
            interrupted = True
            kill()
            if execution:
                await execution

    emit(type="ready", kernel=config["mode"])
    reader = asyncio.create_task(commands())
    waiter = asyncio.create_task(stopped.wait())
    try:
        await asyncio.wait([reader, waiter], return_when=asyncio.FIRST_COMPLETED)
    finally:
        stopped.set()
        reader.cancel()
        waiter.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await reader
        kill()
        # Do not await the blocking stdin reader thread when the owner exits.
        os._exit(0)
