"""Carry terminal MCP stdio over the chat's authenticated loopback connection.

The host already imports MCP v2 while checking required servers. Let its SDK
own the wire format, negotiation, cancellation and per-call authorization.
The extra process that each provider launches only has to copy bytes.
"""
import os

ENV = "YAAM_CHAT_TERMINAL_STDIO"


def relay():
    """Return False only before reading provider input, so SDK fallback is safe."""
    if os.environ.get(ENV) != "1":
        return False
    import re
    import socket
    import threading
    # Keep the CLI side free of the MCP, HTTP and routing dependency trees.
    match = re.fullmatch(r"http://127\.0\.0\.1:([1-9]\d{0,4})", os.environ.get("YAAM_NATIVE_MCP_URL", ""))
    token = os.environ.get("YAAM_NATIVE_MCP_TOKEN", "")
    if not match or not re.fullmatch(r"[a-f0-9]{64}", token) or int(match[1]) > 65535:
        raise ValueError("Invalid local terminal transport.")
    with socket.socket() as connection:
        connection.settimeout(8)
        connection.connect(("127.0.0.1", int(match[1])))
        connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        connection.sendall(("POST /terminal-stdio HTTP/1.0\r\nAuthorization: Bearer " + token + "\r\n\r\n").encode("ascii"))
        with connection.makefile("rb") as response:
            status = response.readline(512).split()
            if len(status) < 2 or status[1] != b"200":
                if len(status) >= 2 and status[1] in (b"501", b"503"):
                    return False
                raise OSError("The terminal caller could not be verified.")
            while line := response.readline(4096):
                if line in (b"\n", b"\r\n"):
                    break
            else:
                raise OSError("The terminal host is unavailable.")
        connection.settimeout(None)
        if os.name == "nt":
            # Preserve the SDK's UTF-8 byte stream across Windows pipes.
            import msvcrt
            for fd in (0, 1):
                msvcrt.setmode(fd, os.O_BINARY)

        def upload():
            try:
                while data := os.read(0, 65536):
                    connection.sendall(data)
            except OSError:
                pass  # The host closed the connection.
            finally:
                # stdin may fail instead of returning EOF on a closed pipe.
                try:
                    connection.shutdown(socket.SHUT_WR)
                except OSError:
                    pass

        # Windows anonymous pipes cannot be registered in a socket selector.
        # A blocking read in each direction also avoids idle polling on POSIX.
        threading.Thread(target=upload, daemon=True).start()
        try:
            while data := connection.recv(65536):
                remaining = memoryview(data)
                while remaining:
                    count = os.write(1, remaining)
                    if not count:
                        raise BrokenPipeError
                    remaining = remaining[count:]
        except ConnectionError:
            pass
    return True


def serve(router, handler):
    """The HTTP handler authenticated the stream. Each call still needs its own ticket."""
    connection = handler.connection
    with router.lock:
        streams = router.terminal_streams
        if router.management is None or streams is None or len(streams) >= 16:
            handler.send_error(503)
            return
        streams.add(connection)
    try:
        try:
            import inspect
            import socket
            import anyio
            from mcp.server.stdio import stdio_server
            from engine.chat_terminal_mcp import create_server
            server = create_server(routing_env=router.env())
            # This is the SDK's run_stdio_async, with explicit streams so the
            # chat process keeps its own stdin/stdout. Alternate v2 releases
            # without this interface can still run the standalone MCP.
            core = server._lowlevel_server
            options = core.create_initialization_options()
            inspect.signature(stdio_server).bind(stdin=None, stdout=None)
            inspect.signature(core.run).bind(None, None, options)
        except (ImportError, AttributeError, TypeError, ValueError):
            handler.send_error(501)
            return

        async def run(source, sink):
            async with stdio_server(stdin=anyio.wrap_file(source), stdout=anyio.wrap_file(sink)) as channels:
                await core.run(*channels, options)

        handler.close_connection = True
        connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        handler.send_response(200)
        handler.end_headers()
        # The relay does not send its first byte until the host is ready.
        with connection.makefile("r", encoding="utf-8", errors="replace") as source, \
                connection.makefile("w", encoding="utf-8", newline="\n") as sink:
            anyio.run(run, source, sink)
    finally:
        with router.lock:
            streams.discard(connection)


def close(router):
    with router.lock:
        streams, router.terminal_streams = router.terminal_streams, None
        connections = list(streams or ())
    for connection in connections:
        try:
            connection.shutdown(2)
        except OSError:
            pass
