"""A local Jupyter kernel, owned by one Code document. JSON lines on stdio.

No notebook content is executed when opening a file. Commands originate from
the trusted project page; Jupyter sockets and connection secrets stay here.
"""
import asyncio
import contextlib
import json
import os
import signal
import sys


def emit(**message):
    print(json.dumps(message, ensure_ascii=True, default=str), flush=True)


async def main():
    config = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {"mode": "jupyter"}
    if config["mode"] in ("interpreter", "compiler"):
        from notebook_process import run_process_notebook
        await run_process_notebook(config, emit)
        return
    try:
        from jupyter_client import AsyncKernelManager
        from jupyter_client.kernelspec import KernelSpecManager
    except ImportError:
        emit(type="fatal", errorKey="Notebook execution requires jupyter_client and ipykernel in the YAAM Python environment.")
        return
    if sys.argv[1] == "--list":
        specs = KernelSpecManager().get_all_specs()
        emit(type="kernels", kernels=[dict(name=name, display_name=value["spec"]["display_name"],
             language=value["spec"].get("language", "")) for name, value in specs.items()])
        return

    manager = AsyncKernelManager(kernel_name="python3" if config["mode"] == "python" else sys.argv[1])
    if config["mode"] == "python":
        # Override only this manager's in-memory specification, never an installed kernel.
        manager.kernel_spec.argv = [config["executable"], *config["args"], "-m", "ipykernel_launcher", "-f", "{connection_file}"]
    client = None
    tasks = []
    stopped = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        with contextlib.suppress(NotImplementedError):
            loop.add_signal_handler(sig, stopped.set)
    requests = {}
    active = None
    pending_input = None
    output_bytes = 0
    output_limited = False

    async def messages(channel):
        nonlocal active, pending_input, output_bytes, output_limited
        while not stopped.is_set():
            msg = await getattr(client, f"get_{channel}_msg")()
            parent = msg.get("parent_header", {}).get("msg_id")
            run = requests.get(parent)
            if not run:
                continue
            kind, content = msg["msg_type"], msg["content"]
            if kind == "input_request":
                pending_input = run
            if kind == "status" and content.get("execution_state") == "idle":
                if active == run:
                    active = None
                    pending_input = None
            if kind in ("stream", "display_data", "execute_result", "update_display_data"):
                output_bytes += len(json.dumps(content))
                if output_bytes > 16 * 1024 * 1024:
                    if not output_limited:
                        output_limited = True
                        emit(type="output_limit", run=run)
                        await manager.interrupt_kernel()
                    continue
            if kind in ("status", "execute_input", "execute_reply", "input_request", "stream", "display_data",
                        "execute_result", "update_display_data", "clear_output", "error"):
                emit(type="message", run=run, kind=kind, content=content)

    async def commands():
        nonlocal active, pending_input, output_bytes, output_limited
        while not stopped.is_set():
            line = await asyncio.to_thread(sys.stdin.readline)
            if not line:
                stopped.set()
                return
            try:
                command = json.loads(line)
                op = command.get("op")
                if op == "execute" and not active:
                    active = command["run"]
                    output_bytes = 0
                    output_limited = False
                    msg_id = client.execute(command["code"], allow_stdin=True, stop_on_error=True)
                    requests[msg_id] = active
                    # Keep recent display parents for asynchronous display updates.
                    if len(requests) > 256:
                        requests.pop(next(iter(requests)))
                elif op == "input" and pending_input == command.get("run"):
                    client.input(command.get("value", ""))
                    pending_input = None
                elif op == "interrupt":
                    pending_input = None
                    await manager.interrupt_kernel()
                elif op == "shutdown":
                    stopped.set()
                    return
            except Exception as error:
                emit(type="command_error", detail=str(error), run=active)

    async def watch_kernel():
        while not stopped.is_set():
            await asyncio.sleep(1)
            if not await manager.is_alive():
                emit(type="fatal", errorKey="The notebook kernel stopped unexpectedly.")
                stopped.set()

    try:
        # Kernel stdout is separate from the bridge protocol, even during startup.
        import subprocess
        await manager.start_kernel(cwd=os.getcwd(), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        client = manager.client()
        client.start_channels()
        await client.wait_for_ready(timeout=30)
        emit(type="ready", kernel=sys.argv[1])
        tasks = [asyncio.create_task(messages(channel)) for channel in ("iopub", "stdin", "shell")]
        tasks += [asyncio.create_task(commands()), asyncio.create_task(watch_kernel())]
        waiter = asyncio.create_task(stopped.wait())
        done, _ = await asyncio.wait([*tasks, waiter], return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            if task is not waiter:
                task.result()
        waiter.cancel()
    except Exception as error:
        emit(type="fatal", errorKey="Could not start the notebook kernel.", detail=str(error))
    finally:
        for task in tasks:
            task.cancel()
        with contextlib.suppress(Exception):
            if manager.has_kernel:
                await manager.shutdown_kernel(now=True)
        if client:
            client.stop_channels()
        # A reader thread can still be blocked after a kernel crash or SIGTERM.
        # Kernel cleanup is complete; do not wait for stdin at interpreter exit.
        sys.stdout.flush()
        os._exit(0)


if __name__ == "__main__":
    asyncio.run(main())
