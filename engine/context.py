import math
import uuid


def _nonneg_int(value):
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, int) and value >= 0:
        return value
    if isinstance(value, float) and value >= 0 and math.isfinite(value):
        return int(value)
    return None


def _first(data, *keys):
    if not isinstance(data, dict):
        return None
    for key in keys:
        if key in data:
            number = _nonneg_int(data.get(key))
            if number is not None:
                return number
    return None


def usage_used(usage):
    if not isinstance(usage, dict):
        return None
    total = _first(usage, "total_tokens", "totalTokens")
    if total is not None:
        return total
    inp = _first(usage, "input_tokens", "inputTokens")
    cache_read = _first(
        usage,
        "cache_read_input_tokens",
        "cacheReadInputTokens",
    )
    # Codex's cached_input_tokens is a subset of input_tokens. Claude's
    # cache_read_input_tokens / cache_creation_input_tokens are separate input.
    cached = _first(usage, "cached_input_tokens", "cachedInputTokens")
    cache_create = _first(
        usage,
        "cache_creation_input_tokens",
        "cacheCreationInputTokens",
    )
    if inp is None and cache_read is None and cache_create is None and cached is None:
        return None
    output = _first(usage, "output_tokens", "outputTokens")
    reasoning = _first(
        usage,
        "reasoning_tokens",
        "reasoningTokens",
        "reasoning_output_tokens",
    ) or 0
    # Reported output_tokens already includes its reasoning-token breakdown.
    return (inp if inp is not None else cached or 0) + (cache_read or 0) + (cache_create or 0) + (output if output is not None else reasoning)


def usage_window(payload, model=""):
    if not isinstance(payload, dict):
        return None
    direct = _first(
        payload,
        "context_window_size",
        "contextWindow",
        "context_window",
        "model_context_window",
        "modelContextWindow",
    )
    if direct:
        return direct
    nested = payload.get("context_window")
    if isinstance(nested, dict):
        size = _first(nested, "context_window_size", "size", "total", "contextWindow")
        if size:
            return size
        if isinstance(nested.get("context_window_size"), (int, float)):
            size = _nonneg_int(nested.get("context_window_size"))
            if size:
                return size
    info = payload.get("info")
    if isinstance(info, dict):
        size = _first(info, "model_context_window", "context_window_size", "contextWindow")
        if size:
            return size
    model_usage = payload.get("modelUsage") or payload.get("model_usage")
    if isinstance(model_usage, dict):
        rows = [model_usage[model]] if model in model_usage else list(model_usage.values()) if len(model_usage) == 1 else []
        for row in rows:
            if not isinstance(row, dict):
                continue
            size = _first(row, "contextWindow", "context_window", "context_window_size")
            if size:
                return size
    return None


def context_window_for_model(provider, model):
    name = (model or "").lower()
    if "1m" in name or "1000k" in name:
        return 1_000_000
    if "2m" in name:
        return 2_000_000
    provider = (provider or "").strip().lower()
    if provider == "claude":
        return 200_000
    if provider == "grok":
        return 256_000
    if provider == "openai":
        return 256_000
    return 0


class ContextTracker:
    def __init__(self, provider="", model="", on_context=None, on_snapshot=None):
        self.provider = (provider or "").strip().lower()
        self.model = model
        self.used = 0
        self.total = context_window_for_model(provider, model)
        self.used_known = False
        self.total_estimated = True
        self.on_context = on_context
        self.on_snapshot = on_snapshot
        self._message_usage = {}
        self._message_id = None
        self._has_step_usage = False
        self.session_id = None
        self.compactions = []
        self._compaction_keys = set()

    def snapshot(self):
        return {"used": self.used, "total": self.total,
                "usedKnown": self.used_known, "totalEstimated": self.total_estimated,
                **({"compactions": [dict(item) for item in self.compactions]} if self.compactions else {})}

    def _compact(self, phase, identity=None, before=None, after=None, trigger=None):
        key = (str(identity), phase) if identity else None
        if key and key in self._compaction_keys:
            return
        if key:
            self._compaction_keys.add(key)
        pending = next((item for item in reversed(self.compactions) if item["status"] == "started"), None)
        if phase != "started" and pending:
            item = pending
        else:
            item = {"id": str(identity or uuid.uuid4()), "provider": self.provider}
            self.compactions.append(item)
        item["status"] = phase
        if trigger in ("auto", "manual"):
            item["trigger"] = trigger
        for name, value in (("beforeTokens", before), ("afterTokens", after)):
            number = _nonneg_int(value)
            if number is not None:
                item[name] = number
        self._emit()

    def observe_usage(self, usage, window=None):
        changed = False
        used = usage_used(usage)
        if used is not None and (used != self.used or not self.used_known):
            self.used = used
            self.used_known = True
            changed = True
        window = _nonneg_int(window)
        if window:
            if window != self.total or self.total_estimated:
                self.total = window
                self.total_estimated = False
                changed = True
        if changed:
            self._emit()

    def feed(self, event):
        if not isinstance(event, dict):
            return
        if self.provider == "claude" and (event.get("parent_tool_use_id") or event.get("historical")
                or event.get("isReplay") or event.get("local_command_run")
                or (self.session_id and event.get("session_id") and event["session_id"] != self.session_id)):
            return
        kind = event.get("type")
        # ACP updates may be carried directly or inside JSON-RPC notifications.
        if self.provider == "grok":
            if event.get("method") in ("session/update", "_x.ai/session/update", "x.ai/session/update"):
                params = event.get("params")
                if isinstance(params, dict) and isinstance(params.get("update"), dict):
                    if self.session_id and params.get("sessionId") and params["sessionId"] != self.session_id:
                        return
                    self.feed(params["update"])
                return
            kind = event.get("sessionUpdate") or kind
            if kind in ("auto_compact_failed", "auto_compact_cancelled"):
                self._compact("failed" if kind.endswith("failed") else "cancelled", event.get("id"), trigger="auto")
                return
            if kind in ("auto_compact_started", "auto_compact_completed"):
                self._compact("completed" if kind.endswith("completed") else "started",
                              event.get("id"), before=_first(event, "tokens_before", "tokens_used"),
                              after=_first(event, "tokens_after"), trigger="auto")
                used = _first(event, "tokens_after" if kind.endswith("completed") else "tokens_used")
                self.observe_usage({"total_tokens": used}, usage_window(event))
                return
            if kind == "usage_update":
                self.observe_usage({"total_tokens": _first(event, "used")}, _first(event, "size"))
                return
        if self.provider == "openai":
            params = event.get("params") or {}
            item = params.get("item") or event.get("item") or {}
            method = event.get("method") or kind
            if item.get("type") in ("contextCompaction", "context_compaction") and method in (
                    "item/started", "item/completed", "item.started", "item.completed"):
                self._compact("started" if method.endswith("started") else "completed", item.get("id"))
                return
            if method in ("thread/compacted", "context_compacted"):
                # Current servers also emit the legacy notification for the
                # same item. Prefer the item lifecycle and avoid two notices.
                if not self.compactions or self.compactions[-1]["status"] != "completed":
                    self._compact("completed", params.get("turnId") or event.get("id"))
                return
        if self.provider == "claude" and kind == "system":
            if event.get("subtype") == "compact_boundary":
                metadata = event.get("compact_metadata") or {}
                self._compact("completed", event.get("uuid"),
                              before=metadata.get("pre_tokens"), after=metadata.get("post_tokens"),
                              trigger=metadata.get("trigger"))
                self._message_usage = {}
                self._message_id = None
                return
            if event.get("subtype") == "status" and event.get("status") == "compacting":
                if not self.compactions or self.compactions[-1]["status"] != "started":
                    self._compact("started")
                return
        if self.provider == "openai" and event.get("method") == "thread/tokenUsage/updated":
            params = event.get("params")
            usage = params.get("tokenUsage") if isinstance(params, dict) else None
            if isinstance(usage, dict):
                self.observe_usage(usage.get("last"), usage_window(usage))
            return
        if kind == "event_msg":
            payload = event.get("payload")
            if isinstance(payload, dict):
                self.feed(payload)
            return
        if kind == "stream_event":
            inner = event.get("event")
            if isinstance(inner, dict):
                self.feed(inner)
            return
        message = event.get("message")
        if self.provider == "claude" and kind in ("message_start", "assistant") and (
                event.get("error") or isinstance(message, dict) and message.get("model") == "<synthetic>"):
            return
        if self.provider == "claude" and kind in ("message_start", "assistant") and isinstance(message, dict) and message.get("model"):
            self.model = message["model"]
        window = usage_window(event, self.model)
        usage = event.get("usage")
        if self.provider == "claude":
            if kind in ("message_start", "message_delta", "assistant"):
                message_id = message.get("id") if isinstance(message, dict) else event.get("message_id")
                if kind == "message_start" or (message_id and message_id != self._message_id):
                    self._message_usage = {}
                    self._message_id = message_id
                # Claude's /context uses the current request's input and both
                # cache buckets. Output enters the meter with the next request.
                for block in (message.get("usage") if isinstance(message, dict) else None, usage):
                    if not isinstance(block, dict):
                        continue
                    for key, alias in (("input_tokens", "inputTokens"), ("cache_read_input_tokens", "cacheReadInputTokens"),
                                       ("cache_creation_input_tokens", "cacheCreationInputTokens")):
                        value = _first(block, key, alias)
                        if value is not None:
                            self._message_usage[key] = value
                if self._message_usage:
                    self._has_step_usage = True
                    self.observe_usage(self._message_usage, window or usage_window(message))
                # Partial usage belongs to the current request and must be
                # merged with its input/cache counts before it is measured.
                usage = None
                message = None
            elif kind == "result":
                # A session bill does not measure the latest prompt's context,
                # even when no per-request usage was provided.
                usage = None
                window = getattr(self, "claude_context_window", None) or window
        elif self.provider == "grok" and kind in ("end", "result", "turn_completed", "error"):
            usage = None
        elif self.provider == "openai" and kind == "turn.completed":
            usage = None
        if isinstance(usage, dict):
            self.observe_usage(usage, window)
        if isinstance(message, dict):
            msg_usage = message.get("usage")
            if isinstance(msg_usage, dict):
                self.observe_usage(msg_usage, window or usage_window(message))
        info = event.get("info")
        if isinstance(info, dict):
            info_window = usage_window(info) or window
            # Never substitute the cumulative session bill for current context.
            block = info.get("last_token_usage")
            if isinstance(block, dict):
                self.observe_usage(block, info_window)
            if info_window:
                self.observe_usage(None, info_window)
        if window:
            self.observe_usage(None, window)

    def _emit(self):
        if not callable(self.on_context) and not callable(self.on_snapshot):
            return
        try:
            if callable(self.on_snapshot):
                self.on_snapshot(self.snapshot())
            elif callable(self.on_context):
                self.on_context(self.used, self.total)
        except Exception:
            pass
