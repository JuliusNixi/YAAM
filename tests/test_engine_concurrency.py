import json
import secrets
import select
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor, wait
from contextlib import contextmanager
from http.client import HTTPConnection
from pathlib import Path
from unittest.mock import patch

from engine import chat_records, history_index, project_layout, project_service, service, session_stream
from engine.service_http import EngineServer


class DaemonConcurrencyTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.project = Path(temporary.name) / "project"
        self.token = secrets.token_urlsafe(32)
        self.server = EngineServer(0, self.token)
        self.listener = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01})
        self.listener.start()
        self.addCleanup(self.close_server)
        self.call("project.create", root=str(self.project))

    def close_server(self):
        self.server.shutdown()
        self.listener.join(5)
        self.server.server_close()

    def waiting_request(self, pool, submit, *args, **kwargs):
        entered = threading.Event()
        dispatch = service.dispatch

        def observe(method, params):
            entered.set()
            return dispatch(method, params)

        with patch.object(service, "dispatch", observe):
            future = pool.submit(submit, *args, **kwargs)
            self.assertTrue(entered.wait(5))
            self.assertFalse(wait([future], timeout=0.05).done)
        return future

    def call(self, method, *, framed=False, **params):
        client = HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        try:
            body = json.dumps(dict(id=7, method=method, params=params)).encode()
            media = "application/x-yaam-frame" if framed else "application/json"
            client.request("POST", "/rpc", body + (b"\n" if framed else b""),
                           {"Authorization": "Bearer " + self.token, "Content-Type": media})
            reply = client.getresponse()
            self.assertEqual(reply.status, 200)
            raw = reply.read()
            if framed:
                header, _, data = raw.partition(b"\n")
                value = json.loads(header)
                if data:
                    self.assertEqual(len(data), value["bodyBytes"])
            else:
                value = json.loads(raw)
            self.assertEqual(value["id"], 7)
            self.assertNotIn("error", value)
            return value["result"]
        finally:
            client.close()

    @contextmanager
    def clock(self):
        sock = socket.create_connection(self.server.server_address, timeout=5)
        with sock, sock.makefile("rb") as stream:
            body = json.dumps(dict(service="clock", cwd=str(self.project))).encode()
            sock.sendall((
                "POST /session HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer " + self.token +
                "\r\nConnection: Upgrade\r\nUpgrade: yaam-stdio-v1\r\nContent-Type: application/json\r\n" +
                f"Content-Length: {len(body)}\r\n\r\n").encode() + body)
            self.assertIn(b" 101 ", stream.readline())
            while (line := stream.readline()) != b"\r\n":
                self.assertTrue(line)
            yield sock, stream

    def test_overlapping_renames_keep_both_documents(self):
        for domain in ("code", "kb"):
            with self.subTest(domain=domain):
                folder = self.project / ("codebase" if domain == "code" else "kb")
                for name in ("a.md", "b.md"):
                    (folder / name).write_text(name)
                entered, release = threading.Event(), threading.Event()
                original = Path.rename

                def pause_first(path, target):
                    if path == folder / "a.md":
                        entered.set()
                        self.assertTrue(release.wait(5))
                    return original(path, target)

                def rename(name, framed):
                    if domain == "code":
                        spelling = folder.with_name(folder.name.upper())
                        root = spelling if framed and spelling.is_dir() and spelling.samefile(folder) else folder
                        return self.call("code.rename", root=str(root), rel=name, name="winner.md", framed=framed)
                    return self.call("kb.rename-file", root=str(self.project),
                                     payload={"from": name, "to": "winner.md"}, framed=framed)

                with patch.object(Path, "rename", pause_first), ThreadPoolExecutor(2) as pool:
                    first = pool.submit(rename, "a.md", False)
                    try:
                        self.assertTrue(entered.wait(5))
                        second = self.waiting_request(pool, rename, "b.md", True)
                        # A real read in a different domain of this project can finish.
                        self.assertTrue(self.call("project.load", root=str(self.project))["ok"])
                    finally:
                        release.set()
                    self.assertTrue(first.result()["ok"])
                    self.assertFalse(second.result()["ok"])
                self.assertEqual((folder / "winner.md").read_text(), "a.md")
                self.assertEqual((folder / "b.md").read_text(), "b.md")

    def test_concurrent_openers_restore_only_missing_items(self):
        project = self.project
        file = project_layout.workflow_dir(project) / "workflow.json"
        saved = {"workflow": {"agents": [], "edges": []}, "label": "keep"}
        file.write_text(json.dumps(saved))
        (project_layout.editor_dir(project) / "code-editor.json").unlink()
        gate = threading.Barrier(6)

        def open_project(_):
            gate.wait(5)
            return self.call("project.open", root=str(project))

        with ThreadPoolExecutor(6) as pool:
            self.assertTrue(all(row["ok"] for row in pool.map(open_project, range(6))))
        self.call("project.create", root=str(project))
        self.assertEqual(self.call("project.load", root=str(project))["data"]["label"], "keep")

    def test_project_reader_sees_complete_directory_import(self):
        source = self.project.parent / "fixture.md"
        source.write_bytes(b"first\nsecond\n")
        entered, release = threading.Event(), threading.Event()
        copy = shutil.copyfileobj

        def pause_copy(src, dest):
            dest.write(src.readline())
            dest.flush()
            entered.set()
            self.assertTrue(release.wait(5))
            copy(src, dest)

        with patch.object(shutil, "copyfileobj", pause_copy), ThreadPoolExecutor(2) as pool:
            imported = pool.submit(self.call, "kb.import", directory=str(self.project / "kb"), sources=[str(source)])
            try:
                self.assertTrue(entered.wait(5))
                reader = self.waiting_request(pool, self.call, "kb.read-file", root=str(self.project),
                                              payload=source.name, framed=True)
                self.assertTrue(self.call("code.list", root=str(self.project / "codebase"))["ok"])
            finally:
                release.set()
            self.assertEqual(len(imported.result()["imported"]), 1)
            self.assertEqual(reader.result()["content"], source.read_text())

    def test_first_version_is_retained_across_concurrent_openers(self):
        project = self.project.parent / "versioned"
        entered, release = threading.Event(), threading.Event()
        write = project_service.atomic_json

        def pause_first(path, data, **options):
            if data.get("version") == "1.0.0":
                entered.set()
                self.assertTrue(release.wait(5))
            write(path, data, **options)

        with patch.object(project_service, "atomic_json", pause_first), ThreadPoolExecutor(2) as pool:
            first = pool.submit(self.call, "project.create", root=str(project), version="1.0.0")
            try:
                self.assertTrue(entered.wait(5))
                second = self.waiting_request(pool, self.call, "project.create", root=str(project), version="2.0.0")
                self.assertTrue(self.call("project.open", root=str(self.project))["ok"])
            finally:
                release.set()
            self.assertEqual(first.result(), second.result())
        self.assertEqual(json.loads((project_layout.data_dir(project) / "version.json").read_text()), {"version": "1.0.0"})

    def test_short_search_progresses_while_another_search_uses_all_workers(self):
        self.check_overlapping_searches(8)

    def test_three_requested_search_workers_run_concurrently_under_load(self):
        self.check_overlapping_searches(3)

    def check_overlapping_searches(self, requested):
        workers = min(requested, history_index.MAX_WORKERS)
        full = project_layout.chats_dir(self.project)
        small = self.project.parent / "small" / "chats"
        for folder, count in ((full, 80), (small, 1)):
            for index in range(count):
                record = folder / f"fixture-{index}"
                record.mkdir(parents=True)
                (record / (record.name + ".json")).write_text('{"title":"fixture"}')
        occupied, queued, finish = threading.Event(), threading.Event(), threading.Event()
        lock = threading.Lock()
        seen = 0
        scan = history_index.Search.scan

        def gated_scan(job, path, identity):
            nonlocal seen
            if job.directory == full.resolve() and path.name == identity + ".json":
                with lock:
                    seen += 1
                    position = seen
                    if seen == workers:
                        occupied.set()
                if position <= workers:
                    self.assertTrue(queued.wait(5))
                elif position > workers * history_index.SEARCH_BATCH:
                    self.assertTrue(finish.wait(5))
            scan(job, path, identity)

        def completed(ticket):
            deadline = time.monotonic() + 4
            while time.monotonic() < deadline:
                result = self.call("history.status", ticket=ticket)
                if result["done"]:
                    return result
                time.sleep(0.005)
            self.fail("Search did not finish")

        with patch.object(history_index.Search, "scan", gated_scan):
            large = self.call("history.start", folder=str(full), query="fixture", threads=requested, idleMs=20)["ticket"]
            try:
                self.assertTrue(occupied.wait(5))
                little = self.call("history.start", folder=str(small), query="fixture", idleMs=20)["ticket"]
                queued.set()
                self.assertEqual(completed(little)["ids"], ["fixture-0"])
                self.assertFalse(self.call("history.status", ticket=large)["done"])
            finally:
                queued.set()
                finish.set()
            result = completed(large)
            self.assertEqual((result["scanned"], len(result["ids"]), result["threads"]), (80, 80, workers))

    def test_abandoned_search_expires_without_another_request(self):
        folder = project_layout.chats_dir(self.project)
        (folder / "fixture").mkdir()
        with patch.object(history_index, "TICKET_TTL", 0.15):
            ticket = self.call("history.start", folder=str(folder), query="fixture", idleMs=20)["ticket"]
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline:
                with history_index._guard:
                    if ticket not in history_index._jobs:
                        self.assertIsNone(history_index._pool)
                        return
                time.sleep(0.01)
            self.fail("Idle search retained the abandoned ticket")

    def test_removal_waits_for_a_checkpoint_on_an_existing_chat(self):
        store = str(project_layout.chats_dir(self.project))
        row = self.call("records.create", directory=store, spec=dict(title="Fixture", provider="openai", model="fixture", effort=""))
        self.assertTrue(row["ok"], row)
        params = dict(directory=store, id=row["id"])
        entered, release = threading.Event(), threading.Event()
        original = chat_records._write

        def pause_write(*args):
            entered.set()
            self.assertTrue(release.wait(5))
            return original(*args)

        with patch.object(chat_records, "_write", pause_write), ThreadPoolExecutor(2) as pool:
            saving = pool.submit(self.call, "records.save", **params, payload={"messages": []})
            try:
                self.assertTrue(entered.wait(5))
                removing = self.waiting_request(pool, self.call, "records.remove", **params)
                self.assertTrue(self.call("project.load", root=str(self.project))["ok"])
            finally:
                release.set()
            self.assertTrue(saving.result()["ok"])
            self.assertTrue(removing.result()["ok"])
        self.assertTrue(self.call("records.save", **params, payload={"messages": []})["deleted"])
        self.assertFalse((Path(store) / row["id"]).exists())

    def test_server_close_drains_a_disconnected_clients_admitted_write(self):
        entered, release, closed = threading.Event(), threading.Event(), threading.Event()
        file = self.project / "codebase" / "receipt"

        def commit():
            entered.set()
            self.assertTrue(release.wait(5))
            file.write_text("committed")

        def close():
            self.close_server()
            closed.set()

        with patch.dict(service.METHODS, {"test.commit": commit}), ThreadPoolExecutor(1) as pool:
            client = HTTPConnection(*self.server.server_address, timeout=5)
            try:
                client.request("POST", "/rpc", json.dumps(dict(id=1, method="test.commit")),
                               {"Authorization": "Bearer " + self.token, "Content-Type": "application/json"})
                self.assertTrue(entered.wait(5))
            finally:
                client.close()
            self.assertTrue(self.call("project.load", root=str(self.project))["ok"])
            closer = pool.submit(close)
            try:
                self.assertFalse(closed.wait(0.15))
            finally:
                release.set()
            closer.result(5)
            self.assertEqual(file.read_text(), "committed")

    def test_disconnecting_one_clock_leaves_the_other_session_and_rpc_live(self):
        frame = session_stream.HEADER
        with self.clock() as (live, stream):
            with self.clock() as (leaving, _):
                arm = b'{"command":"arm","id":"fixture","at":9999999999999}\n'
                leaving.sendall(frame.pack(1, len(arm)) + arm)
            with self.server.streams.lock:
                self.assertTrue(self.server.streams.lock.wait_for(lambda: len(self.server.streams.sessions) == 1, 5))
            self.assertTrue(self.call("project.load", root=str(self.project))["ok"])
            padding = b" " * session_stream.CHUNK
            live.sendall((frame.pack(1, len(padding)) + padding) * 4)
            arm = b'{"command":"arm","id":"fixture","at":0}\n'
            live.sendall(frame.pack(1, len(arm)) + arm)
            # A stdout packet can end anywhere in the child's JSON line.
            line = bytearray()
            while not line.endswith(b"\n"):
                kind, count = frame.unpack(stream.read(frame.size))
                self.assertEqual(kind, 1)
                self.assertGreater(count, 0)
                line.extend(stream.read(count))
            self.assertEqual(json.loads(line), {"id": "fixture"})
            live.sendall(frame.pack(2, 0))
            kind, count = frame.unpack(stream.read(frame.size))
            self.assertEqual((kind, json.loads(stream.read(count))), (3, {"code": 0, "signal": None}))

    @unittest.skipUnless(hasattr(select, "kqueue") or hasattr(select, "POLLRDHUP"), "pipe hangup notification")
    def test_disconnect_reaps_child_with_stalled_stdin(self):
        spawned = []
        blocked = threading.Event()
        launch = subprocess.Popen
        wait = session_stream.wait_for_stdin

        def busy_child(_args, **kwargs):
            child = launch([sys.executable, "-c", "import time; time.sleep(12)"], **kwargs)
            spawned.append(child)
            return child

        def full_pipe(fd, sock):
            blocked.set()
            return wait(fd, sock)

        with patch.object(subprocess, "Popen", busy_child), patch.object(session_stream, "wait_for_stdin", full_pipe):
            with self.clock() as (client, _):
                size = session_stream.CHUNK
                client.sendall((session_stream.HEADER.pack(1, size) + bytes(size)) * 4)
                self.assertTrue(blocked.wait(5))
                self.assertTrue(self.call("project.load", root=str(self.project))["ok"])
            with self.server.streams.lock:
                self.assertTrue(self.server.streams.lock.wait_for(lambda: not self.server.streams.sessions, 5))
            self.assertIsNotNone(spawned[0].poll())
