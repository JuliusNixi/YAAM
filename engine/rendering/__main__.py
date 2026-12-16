"""Bounded JSON-lines interface. The long-lived process has no chat context."""
import json
import sys

from engine.rendering import render_content


def handle_request(payload):
    try:
        if payload.get("op") in ("artifact", "authorize_preview"):
            from engine.rendering.artifacts import preview_file, preview_location, source_path
            from engine.chat_scope import build_chat_scope
            from engine.chat_isolation import chat_isolation
            # main supplies the chat ID and, during a running user turn,
            # its original selection snapshot. This handles a publication
            # racing the asynchronous chat save. Preview options and tool
            # results cannot supply grants; saved selections remain the
            # authority once the run ends.
            live = payload.get("scopeRequest")
            request = {key: live[key] for key in (
                "input", "sourceText", "attachments", "kb", "chatTargets", "chatMentionTargets"
            ) if isinstance(live, dict) and key in live}
            request["conversationId"] = payload.get("conversationId")
            root = payload.get("root")
            _, candidate = preview_location(root, payload.get("source"))
            scope = build_chat_scope(request, root, artifact_path=candidate.resolve())
            if payload['op'] == 'artifact':
                from engine.i18n import ui_catalog
                catalog = ui_catalog()
            with chat_isolation(scope):
                if payload["op"] == "authorize_preview":
                    import stat
                    _, _, target = source_path(payload.get("root"), payload.get("source"))
                    if not stat.S_ISREG(target.stat().st_mode):
                        raise ValueError("Not a regular file")
                    return {"ok": True, "path": str(target)}
                else:
                    return preview_file(payload.get("root"), payload.get("source"), payload.get("options") or {}, catalog=catalog)
        elif payload.get("op") == "media_preview":
            import base64
            from engine.rendering.media_preview import playback, MediaPreviewError
            source = base64.b64decode(payload["bytes"], validate=True)
            try:
                mime, data, error_key = playback(payload["extension"], source)
            except MediaPreviewError as error:
                return {"ok": True, "kind": "limited", "noticeKey": str(error)}
            result = {"ok": True, "kind": "media", "mime": mime, "playbackErrorKey": error_key}
            if source is not data:
                result["bytes"] = base64.b64encode(data).decode("ascii")
            return result
        elif payload.get("op") == "document":
            import base64
            from engine.rendering.artifacts import parse_document
            return {"ok": True, "value": parse_document(payload.get("extension"), base64.b64decode(payload.get("bytes", ""), validate=True))}
        else:
            return render_content(payload)
    except Exception as error:
        missing = isinstance(payload, dict) and payload.get('op') in ('artifact', 'authorize_preview') and isinstance(error, (FileNotFoundError, NotADirectoryError))
        return {"ok": False, "errorKey": "File not found. It may have been deleted, renamed or moved." if missing else "Could not load the preview.", "detail": str(error)[:500]}


def main():
    while True:
        line = sys.stdin.buffer.readline(64 * 1024 * 1024 + 1)
        if not line:
            break
        if len(line) > 64 * 1024 * 1024:
            return 1
        try:
            result = handle_request(json.loads(line))
        except (ValueError, UnicodeError) as error:
            result = {"ok": False, "errorKey": "Could not load the preview.", "detail": str(error)[:500]}
        sys.stdout.write(json.dumps(result, ensure_ascii=True) + "\n")
        sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
