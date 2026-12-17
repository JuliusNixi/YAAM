import io
import json
import tempfile
import threading
import unittest
from http.client import HTTPConnection
from pathlib import Path
from unittest.mock import patch

from engine import knowledge, service
from engine.service_http import EngineServer


class ServiceTests(unittest.TestCase):
    def test_invalid_request_does_not_poison_stream(self):
        output = io.StringIO()
        service.serve(io.BytesIO(b'garbage\n{"id":NaN}\n{"id":4,"method":"unknown"}\n{"id":"next","method":"service.describe"}\n'), output)
        replies = [json.loads(line) for line in output.getvalue().splitlines()]
        self.assertEqual([r["id"] for r in replies], [None, None, 4, "next"])
        self.assertTrue(all("error" in reply for reply in replies[:3]))
        self.assertIn("project.open", replies[3]["result"]["methods"])

    def test_study_trace_and_clipboard_roundtrip_without_a_window(self):
        import base64
        import hashlib
        import hmac
        import struct
        import zlib
        def chunk(kind, data):
            return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
        png = (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 6, 0, 0, 0))
               + chunk(b"IDAT", zlib.compress(bytes(5))) + chunk(b"IEND", b""))
        secret, chat = "ab" * 32, "study"
        auth = "Bearer " + hmac.new(bytes.fromhex(secret), chat.encode(), hashlib.sha256).hexdigest()
        body = dict(chatId=chat, page=2, name="deck", image=base64.b64encode(png).decode())
        decoded = service.dispatch("study.trace", dict(secret=secret, authorization=auth, body=body))
        self.assertEqual(decoded["request"]["mime"], "image/png")
        with tempfile.TemporaryDirectory() as directory:
            params = dict(directory=directory, id="clip", name="deck.png", data=decoded["bytes"])
            saved = service.dispatch("media.storePng", params)
            self.assertEqual(Path(saved["file"]["path"]).read_bytes(), png)
            self.assertFalse(service.dispatch("media.storePng", params)["ok"])
            cancel = dict(directory=directory, id="clip")
            self.assertFalse(service.dispatch("media.discardPng", dict(**cancel, expectedRevision="stale"))["ok"])
            self.assertTrue(service.dispatch("media.discardPng", dict(**cancel, expectedRevision=saved["revision"]))["ok"])
            self.assertFalse(list(Path(directory).iterdir()))

    def test_headless_question_keeps_literal_question_ids_and_checks_every_answer(self):
        identity = "a" * 32
        form = service.dispatch("interaction.request", {"value": {"id": identity, "kind": "question",
            "questions": [{"id": "__proto__", "question": "Scegli"}, {"id": "text", "question": "Scrivi"}]}})
        def answer(answers):
            return service.dispatch("interaction.reply", {"interaction": form, "payload": {"decision": "allow", "answers": answers}})
        self.assertIsNone(answer({"__proto__": ["a"]}))
        self.assertIsNone(answer({"__proto__": ["a", "b"], "text": ["c"]}))
        accepted = {"__proto__": ["a"], "text": ["☕"]}
        self.assertEqual(answer(accepted)["answers"], accepted)

    def test_framed_client_can_navigate_while_remote_io_is_pending(self):
        release = threading.Event()
        entered = threading.Event()
        def slow():
            entered.set()
            self.assertTrue(release.wait(3))
            return "done"
        def navigate():
            self.assertTrue(entered.wait(3))
            release.set()
            return "open"
        requests = [dict(id=id, method=method) for id, method in enumerate(("jupyter.test", "project.test"))]
        source = io.BytesIO("".join(json.dumps(r) + "\n" for r in requests).encode())
        output = io.BytesIO()
        with patch.dict(service.METHODS, {"jupyter.test": slow, "project.test": navigate}):
            service.serve_frames(source, output)
        replies = {item["id"]: item["result"] for item in map(json.loads, output.getvalue().splitlines())}
        self.assertEqual(replies, {0: "done", 1: "open"})

    def test_http_clients_share_project_without_electron(self):
        token = "a" * 40
        with tempfile.TemporaryDirectory() as folder, EngineServer(0, token) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                def call(method, args, auth=token, origin=None):
                    client = HTTPConnection("127.0.0.1", server.server_port, timeout=5)
                    headers = {"Authorization": "Bearer " + auth, "Content-Type": "application/json"}
                    if origin:
                        headers["Origin"] = origin
                    try:
                        client.request("POST", "/rpc", json.dumps(dict(id=1, method=method, params=args)), headers)
                        response = client.getresponse()
                        return json.load(response) if response.status == 200 else response.status
                    finally:
                        client.close()
                self.assertEqual(call("project.create", {"root": folder}, auth="wrong"), 403)
                self.assertEqual(call("project.create", {"root": folder}, origin="null"), 403)
                self.assertFalse((Path(folder) / "YAAM-data").exists())
                self.assertEqual(call("project.create", {"root": folder})["result"], folder)
                self.assertTrue(call("project.open", {"root": folder})["result"]["ok"])
                self.assertTrue(call("kb.create-folder", {"root": folder, "payload": "Studies"})["result"]["ok"])
                resources = call("kb.tree", {"root": folder})["result"]
                self.assertIn("Studies", [item["name"] for item in resources])
            finally:
                server.shutdown()
                thread.join(5)

    def test_stale_desktop_snapshot_cannot_undo_another_clients_chat_edit(self):
        from engine import chat_records
        with tempfile.TemporaryDirectory() as directory:
            file = chat_records.location(directory, "sample")
            file.parent.mkdir()
            file.write_text('{"id":"sample","messages":[{"content":"original"}]}')
            before = chat_records.revision(file)
            staged = file.with_name(".sample.json.01234567-89ab-cdef-abcd-0123456789ab.tmp")
            staged.write_bytes(file.read_bytes())
            changed = service.dispatch("records.change", dict(directory=directory, id="sample", action="pin", value=True))
            self.assertTrue(changed["ok"])
            result = chat_records.commit(directory, "sample", staged.name, before)
            self.assertTrue(result["conflict"])
            record = json.loads(file.read_bytes())
            self.assertTrue(record["pinned"])
            self.assertEqual(record["messages"], [{"content": "original"}])

    def test_editor_revalidates_open_file_before_reusing_text(self):
        from engine import codebase
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "file"
            path.write_text("first")
            opened = codebase.read(directory, "file", previousRevision="")
            revision = opened["revision"]
            self.assertTrue(codebase.read(directory, "file", revision)["unchanged"])
            other = path.with_name("new")
            other.write_text("other")
            other.replace(path)
            self.assertEqual(codebase.read(directory, "file", revision)["content"], "other")
            path.unlink()
            self.assertTrue(codebase.read(directory, "file", revision)["missing"])

    def test_preferences_preserve_another_clients_deletion(self):
        from engine.preferences import merge_snapshot
        self.assertEqual(merge_snapshot({"theme": "dark"}, {"theme": "dark", "extra": 1},
                                        {"theme": "light", "extra": 1}), {"theme": "light"})

    def test_two_editors_cannot_both_overwrite_the_same_version(self):
        from concurrent.futures import ThreadPoolExecutor
        from engine import codebase
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder) / "codebase"
            root.mkdir()
            (root / "edit.txt").write_text("initial")
            version = codebase.read(root, "edit.txt")["version"]
            gate = threading.Barrier(2)
            def update(content):
                gate.wait(timeout=5)
                return codebase.write(root, "edit.txt", content, expectedVersion=version)
            with ThreadPoolExecutor(2) as pool:
                results = list(pool.map(update, ["first", "second"]))
            self.assertEqual(sum(item["ok"] for item in results), 1)
            self.assertEqual(sum(item.get("conflict", False) for item in results), 1)
            self.assertIn((root / "edit.txt").read_text(), ("first", "second"))

    def test_mailbox_commit_failure_is_retryable(self):
        from engine import mailbox
        with tempfile.TemporaryDirectory() as folder:
            chats = Path(folder) / "chats"
            for identity in ("sender", "receiver"):
                directory = chats / identity
                directory.mkdir(parents=True)
                (directory / (identity + ".json")).write_text(json.dumps({"id": identity}))
            data = dict(sourceId="sender", targetId="receiver", content="message", sourceRequestId="req1")
            first = mailbox.execute("send", chats, data)["transfer"]
            ledger = chats / mailbox.FILE
            before = ledger.read_bytes()
            claim = {"id": first["id"], "requestId": "receiving"}
            with patch("pathlib.Path.replace", side_effect=OSError("disk full")):
                self.assertFalse(mailbox.execute("claim", chats, claim)["ok"])
            self.assertEqual(ledger.read_bytes(), before)
            self.assertEqual(sorted(p.name for p in chats.iterdir()), [mailbox.FILE, "receiver", "sender"])
            self.assertTrue(mailbox.execute("claim", chats, claim)["claimed"])

    def test_folder_authorization_is_bound_to_the_snapshot_revision(self):
        from engine.chat_folders import execute
        with tempfile.TemporaryDirectory() as directory:
            parent = execute("create", directory, name="Archive")["folder"]["id"]
            revision = execute("snapshot", directory)["revision"]
            child = execute("create", directory, name="Another client", parentId=parent)["folder"]["id"]
            self.assertTrue(execute("remove", directory, id=parent, revision=revision)["conflict"])
            self.assertEqual([f["id"] for f in execute("list", directory)["folders"]], [parent, child])

    def test_folder_edit_retries_after_failed_replace(self):
        from engine import chat_folders
        with tempfile.TemporaryDirectory() as project:
            directory = Path(project) / "YAAM-data" / "chats"
            folder = chat_folders.execute("create", str(directory), name="First")["folder"]
            index = directory.parent / ".chat-metadata" / chat_folders.FILE_NAME
            original = index.read_bytes()
            with patch("pathlib.Path.replace", side_effect=OSError("disk full")):
                self.assertFalse(chat_folders.execute("rename", str(directory), id=folder["id"], name="Next")["ok"])
            self.assertEqual(index.read_bytes(), original)
            self.assertTrue(chat_folders.execute("rename", str(directory), id=folder["id"], name="Next")["ok"])
            self.assertEqual(chat_folders.execute("list", str(directory))["folders"][0]["name"], "Next")
            self.assertEqual(list(directory.iterdir()), [])

    def test_failed_import_preserves_existing_files(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "kb").mkdir()
            existing = root / "kb" / "Notes.md"
            existing.write_text("keep")
            source = root / "Notes.md"
            source.write_text("copy")
            with patch("engine.knowledge.shutil.copyfileobj", side_effect=OSError("disk full")):
                result = knowledge.import_files([str(source)], root=root)
            self.assertEqual(result["imported"], [])
            self.assertEqual(result["rejected"][0]["reason"], "unreadable")
            self.assertEqual(list(existing.parent.iterdir()), [existing])
            self.assertEqual(existing.read_text(), "keep")
