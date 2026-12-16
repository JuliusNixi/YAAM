"""Read the same effective context breakdown as Claude Code's /context."""
import time
import uuid


class ClaudeUsage:
    def __init__(self, tracker):
        self.tracker = tracker
        self.request_id = None
        self.supported = False
        self.initial = False
        self.window_only = False

    def request(self, process, *, initial=False):
        self.initial = initial
        if initial:
            self.supported = False
        self.window_only = False
        self.request_id = "YAAM-claude-usage-" + uuid.uuid4().hex
        process.send({"type": "control_request", "request_id": self.request_id,
                      "request": {"subtype": "get_context_usage"}})

    def consume(self, event):
        if event.get("type") != "control_response" or self.request_id is None:
            return False
        reply = event.get("response") or {}
        if not isinstance(reply, dict) or reply.get("request_id") != self.request_id:
            return False
        self.request_id = None
        data = reply.get("response")
        if not isinstance(data, dict):
            data = {}
        used, window = data.get("totalTokens"), data.get("maxTokens")
        self.supported = (reply.get("subtype") == "success" and type(used) is int and used >= 0
                          and type(window) is int and window > 0)
        if self.supported:
            self.tracker.claude_context_window = window
            stale = self.window_only or self.initial and self.tracker.used_known
            self.tracker.observe_usage(None if stale else {"total_tokens": used}, window)
        return True

    def refresh(self, process, on_event):
        """Bound the final sample's latency. The live reader still accepts a late reply."""
        deadline = time.monotonic() + 3
        turn_deadline = getattr(process, "_deadline", None)
        if turn_deadline is not None:
            # A receive can block for 100 ms. Keep metering inside the turn deadline.
            deadline = min(deadline, turn_deadline - 0.15)
        if time.monotonic() >= deadline:
            return None
        try:
            self.request(process)
            while time.monotonic() < deadline:
                event = process.receive()
                if event is not None:
                    if self.consume(event):
                        return self.tracker.snapshot() if self.supported else None
                    on_event(event)
        except (OSError, EOFError):
            pass
        return None
