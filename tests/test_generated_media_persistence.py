"""Provider-generated media must outlive the provider's per-turn directories.

Codex, Grok and Antigravity save generated images inside isolated homes or
temporary directories that YAAM deletes when the response completes. The saved
message must reference a durable copy in the project's media cache instead.
"""
import base64
import json
import os
import re
import tempfile
import time
import unittest
from unittest.mock import patch
from pathlib import Path
from urllib.parse import unquote, urlsplit

from engine.antigravity import apply_antigravity_event
from engine.chat_isolation import chat_isolation, provider_runtime_env
from engine.errors import EngineError
from engine.prompt_media import store_media_file
from engine.stream import (
    Transcript, _MAX_TRANSCRIPT_DATA_URI, _encoded_cwd, _persist_provider_media, apply_grok_event,
    attach_generated_media,
)


PIXEL = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=")
# Large enough that the transcript keeps the image on disk instead of inline base64.
LARGE = PIXEL + bytes(range(256)) * 400
DISK_IMAGE = re.compile(r'!\[([^\]]*)\]\(<([^>]+)> "([^"]+)"\)')


def scope_for(root, chat="current"):
    home = root / "YAAM-data" / "chats" / chat
    return {"root": str(root), "chat_id": chat, "read_paths": [],
            "write_dirs": [str(home / "output"), str(home / "tmp"), str(home / "media")]}


def write(path, data=LARGE, mtime=None):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    if mtime is not None:
        os.utime(path, (mtime, mtime))
    return path


def disk_references(transcript):
    return [(match.group(1), match.group(2), match.group(3)) for match in DISK_IMAGE.finditer(transcript.answer_text())]


class StoreMediaFileTests(unittest.TestCase):
    def test_copy_keeps_the_stem_adds_the_content_hash_and_reuses_identical_files(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            source = write(root / "provider" / "probe_circle_1790104844064.jpg")
            project = root / "project"
            project.mkdir()
            copied = store_media_file(source, project)
            self.assertEqual(copied.parent, project / "YAAM-data" / "media")
            self.assertRegex(copied.name, r"^probe_circle_1790104844064-[0-9a-f]{16}\.jpg$")
            self.assertEqual(copied.read_bytes(), LARGE)
            self.assertEqual(store_media_file(source, project), copied)
            self.assertEqual(sorted(copied.parent.iterdir()), [copied])
            other = write(root / "provider" / "other.jpg", LARGE + b"x")
            self.assertNotEqual(store_media_file(other, project).name, copied.name)
            self.assertEqual(len(list(copied.parent.iterdir())), 2)
            self.assertFalse(list(copied.parent.glob(".media-*")))

    def test_symlinks_empty_oversized_and_tampered_files_are_refused(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            project = root / "project"
            project.mkdir()
            source = write(root / "provider" / "image.png")
            link = root / "provider" / "link.png"
            link.symlink_to(source)
            with self.assertRaises(EngineError):
                store_media_file(link, project)
            with self.assertRaises(EngineError):
                store_media_file(write(root / "provider" / "empty.png", b""), project)
            with patch("engine.prompt_media.MAX_MEDIA_FILE_BYTES", 16), self.assertRaises(EngineError):
                store_media_file(source, project)
            copied = store_media_file(source, project)
            copied.write_bytes(b"tampered")
            with self.assertRaises(EngineError):
                store_media_file(source, project)
            self.assertEqual(copied.read_bytes(), b"tampered")
            self.assertFalse(list(copied.parent.glob(".media-*")))


class GeneratedMediaPersistenceTests(unittest.TestCase):
    def test_turn_files_include_new_and_rewritten_artifacts_only(self):
        from engine.chat_scope import build_chat_scope
        from engine.conversation_context import artifact_versions, attach_turn_files
        with tempfile.TemporaryDirectory() as folder:
            scope = build_chat_scope({"conversationId": "chat-test"}, Path(folder).resolve())
            output = Path(scope["output_dir"])
            prior = write(output / "draft.txt", b"first turn")
            write(output / "unchanged.txt", b"keep")
            before = artifact_versions(scope)
            prior.write_bytes(b"edited on second turn")
            added = write(output / "nested" / "new.csv", b"a,b")
            result = {}
            attach_turn_files(result, scope, before)
            self.assertEqual({row["path"] for row in result["generatedFiles"]}, {str(prior), str(added)})

    def test_codex_image_saved_in_the_per_turn_home_is_copied_into_the_chat_media_cache(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            with chat_isolation(scope_for(root)):
                codex_home = Path(provider_runtime_env({})["CODEX_HOME"])
                self.assertIn(root / "YAAM-data" / "chats" / "current" / "tmp", codex_home.parents)
                original = write(codex_home / "generated_images" / "thread" / "exec-1.png", mtime=time.time())
                out = Transcript()
                state = {"thread_id": "thread", "codex_thread_id": "thread", "since": time.time() - 60, "generated_media": True}
                self.assertEqual(attach_generated_media(out, cwd=root, extra_env={}, state=state), 1)
                references = disk_references(out)
                self.assertEqual(len(references), 1)
                label, target, title = references[0]
                self.assertEqual(label, "exec-1")
                self.assertEqual(target, title)
                copy = Path(target)
                self.assertEqual(copy.parent, root / "YAAM-data" / "chats" / "current" / "media")
                self.assertRegex(copy.name, r"^exec-1-[0-9a-f]{16}\.png$")
                self.assertEqual(copy.read_bytes(), LARGE)
                self.assertNotIn(str(original), out.answer_text())
                self.assertIn(str(original.resolve()), out._image_files)
                self.assertIn(str(copy), out._image_files)
                # Neither the original nor the copy is published a second time.
                self.assertEqual(attach_generated_media(out, cwd=root, extra_env={}, state=state), 0)
                self.assertEqual(len(disk_references(out)), 1)

    def test_grok_image_edit_result_in_the_isolated_home_is_copied_and_the_encoded_path_is_kept_literal(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            grok_home = root / "YAAM-data" / "chats" / "current" / "tmp" / "YAAM-grok-home-abc"
            session = grok_home / "sessions" / _encoded_cwd(root) / "thread-1"
            original = write(session / "images" / "1.jpg", mtime=time.time())
            self.assertIn("%2F", str(original))
            out, state = Transcript(), {"since": time.time() - 60}
            env = {"GROK_HOME": str(grok_home)}
            with chat_isolation(scope_for(root)):
                apply_grok_event(out, {"type": "tool_call", "toolCallId": "edit", "toolName": "image_edit",
                                       "rawInput": {"prompt": "helmet"}}, cwd=root, extra_env=env, state=state)
                output = {"content": [{"type": "text", "text": f"{original}\n" + json.dumps(
                    {"type": "ImageEdit", "filename": "1.jpg", "session_folder": "images"})}]}
                apply_grok_event(out, {"type": "tool_call_update", "toolCallId": "edit", "toolName": "image_edit",
                                       "status": "completed", "rawOutput": output}, cwd=root, extra_env=env, state=state)
                references = disk_references(out)
                self.assertEqual(len(references), 1)
                copy = Path(references[0][1])
                self.assertEqual(copy.parent, root / "YAAM-data" / "chats" / "current" / "media")
                self.assertRegex(copy.name, r"^1-[0-9a-f]{16}\.jpg$")
                self.assertEqual(copy.read_bytes(), LARGE)
                self.assertNotIn("%2F", out.answer_text())
                self.assertIn("Result · image_edit", out.text())

    def test_antigravity_generate_image_without_an_output_path_is_published_from_the_brain_directory(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            project, home = root / "project", root / "home"
            project.mkdir()
            brain = home / ".gemini" / "antigravity-cli" / "brain"
            now = time.time()
            generated = write(brain / "session-1" / "probe_circle_1790104844064.jpg", mtime=now)
            write(brain / "session-1" / "screenshot_1.png", LARGE + b"s", mtime=now)
            write(brain / "session-1" / ".system_generated" / "probe_circle_2.png", LARGE + b"n", mtime=now)
            write(brain / "session-2" / "probe_circle_3.png", LARGE + b"o", mtime=now)
            env = {"HOME": str(home), "YAAM_ANTIGRAVITY_LIFECYCLE_FILE": str(home / "lifecycle.jsonl")}
            out, state = Transcript(), {"since": now - 60}
            apply_antigravity_event(out, {"event": "init", "conversation_id": "session-1"}, state, cwd=project, extra_env=env)
            step = {"conversation_id": "session-1", "step_index": 4, "step_type": "tool", "tool_name": "generate_image",
                    "tool_info": {"name": "generate_image", "parameters": {"ImageName": "probe_circle", "Prompt": "A red circle"}}}
            apply_antigravity_event(out, {"event": "step_update", "step_update": {**step, "state": "ACTIVE"}}, state,
                                    cwd=project, extra_env=env)
            self.assertEqual(disk_references(out), [])
            apply_antigravity_event(out, {"event": "step_update", "step_update": {**step, "state": "DONE", "duration_seconds": 8.6}},
                                    state, cwd=project, extra_env=env)
            references = disk_references(out)
            self.assertEqual(len(references), 1)
            label, target, title = references[0]
            self.assertEqual(label, "probe_circle_1790104844064")
            copy = Path(target)
            self.assertEqual(copy.parent, project / "YAAM-data" / "media")
            self.assertRegex(copy.name, r"^probe_circle_1790104844064-[0-9a-f]{16}\.jpg$")
            self.assertEqual(copy.read_bytes(), LARGE)
            self.assertNotIn(str(generated), out.answer_text())
            self.assertNotIn("screenshot", out.answer_text())
            # The end-of-turn pass finds nothing new and publishes nothing twice.
            self.assertEqual(attach_generated_media(out, cwd=project, extra_env=env, state=state), 0)
            self.assertEqual(len(disk_references(out)), 1)
            self.assertEqual(len(list((project / "YAAM-data" / "media").iterdir())), 1)

    def test_antigravity_brain_directory_is_only_read_from_the_isolated_home(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            project, home = root / "project", root / "home"
            project.mkdir()
            now = time.time()
            write(home / ".gemini" / "antigravity-cli" / "brain" / "session-1" / "picture_1.jpg", mtime=now)
            state = {"since": now - 60, "generated_media": True, "session_id": "session-1"}
            out = Transcript()
            self.assertEqual(attach_generated_media(out, cwd=project, extra_env={"HOME": str(home)}, state=state), 0)
            out = Transcript()
            env = {"HOME": str(home), "YAAM_ANTIGRAVITY_LIFECYCLE_FILE": str(home / "lifecycle.jsonl")}
            self.assertEqual(attach_generated_media(out, cwd=project, extra_env=env, state={**state, "session_id": "../session-1"}), 0)
            self.assertEqual(attach_generated_media(out, cwd=project, extra_env=env, state={**state, "generated_media": False}), 0)
            self.assertEqual(attach_generated_media(out, cwd=project, extra_env=env, state=state), 1)

    def test_assistant_link_to_a_large_volatile_image_becomes_a_durable_disk_reference(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            large = write(root / "YAAM-data" / "chats" / "current" / "tmp" / "render.png")
            small = write(root / "YAAM-data" / "chats" / "current" / "tmp" / "pixel.png", PIXEL)
            out = Transcript()
            out.media_context = {"cwd": root, "extra_env": {}}
            out.answer(f"Ecco il grafico:\n\n![Chart]({large})\n\n![Pixel]({small})\n")
            out.close()
            answer = out.answer_text()
            references = disk_references(out)
            self.assertEqual(len(references), 1)
            label, target, title = references[0]
            self.assertEqual(label, "Chart")
            self.assertEqual(Path(target).parent, root / "YAAM-data" / "media")
            self.assertEqual(Path(target).read_bytes(), LARGE)
            self.assertNotIn(str(large), answer)
            self.assertNotIn(base64.b64encode(LARGE).decode("ascii"), answer)
            self.assertIn("![Pixel](data:image/png;base64," + base64.b64encode(PIXEL).decode("ascii"), answer)
            self.assertGreater(len("data:image/png;base64," + base64.b64encode(LARGE).decode("ascii")), _MAX_TRANSCRIPT_DATA_URI)

    def test_durable_project_files_and_files_outside_volatile_stores_are_referenced_in_place(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            chart = write(root / "YAAM-data" / "chats" / "current" / "output" / "chart.png")
            with chat_isolation(scope_for(root)):
                out = Transcript()
                out.media_context = {"cwd": root, "extra_env": {}}
                self.assertTrue(out.image("data:image/png;base64," + base64.b64encode(LARGE).decode("ascii"), "chart", str(chart)))
                self.assertEqual(disk_references(out), [("chart", str(chart), str(chart))])
                media = root / "YAAM-data" / "chats" / "current" / "media"
                self.assertEqual([path for path in media.rglob("*") if path.is_file()], [])
                other = write(root / "elsewhere" / "photo.png")
                with patch("engine.stream._volatile_media_roots", return_value=[]):
                    self.assertIsNone(_persist_provider_media(str(other), {"cwd": str(root / "project")}))
                    self.assertIsNone(_persist_provider_media(str(chart), {"cwd": str(root)}))
                # Another chat's temporary file is not readable here and is left alone.
                foreign = write(root / "YAAM-data" / "chats" / "other" / "tmp" / "secret.png")
                self.assertIsNone(_persist_provider_media(str(foreign), {"cwd": str(root)}))
                self.assertIsNone(_persist_provider_media(str(root / "YAAM-data" / "chats" / "current" / "tmp" / "missing.png"), {"cwd": str(root)}))
                self.assertEqual([path for path in media.rglob("*") if path.is_file()], [])

    def test_large_inline_image_without_a_path_is_kept_on_disk_instead_of_being_dropped(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            uri = "data:image/png;base64," + base64.b64encode(LARGE).decode("ascii")
            out = Transcript()
            self.assertFalse(out.image(uri, "generated"))  # no project: nothing to keep it in
            out = Transcript()
            out.media_context = {"cwd": root, "extra_env": {}}
            self.assertTrue(out.image(uri, "generated"))
            references = disk_references(out)
            self.assertEqual(len(references), 1)
            label, target, title = references[0]
            self.assertEqual(label, "generated")
            self.assertEqual(Path(target).parent, root / "YAAM-data" / "media")
            self.assertRegex(Path(target).name, r"^[0-9a-f]{64}\.png$")
            self.assertEqual(Path(target).read_bytes(), LARGE)
            self.assertNotIn(uri, out.answer_text())
            # The same bytes reported again by a tool or the answer are not shown twice.
            self.assertFalse(out.image(uri, "again"))
            out.answer(f"![Again]({target})")
            out.close()
            self.assertEqual(len(disk_references(out)), 1)

    def test_volatile_roots_never_create_the_isolated_provider_runtime(self):
        from engine.chat_isolation import _ACTIVE
        from engine.stream import _volatile_media_roots
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            with chat_isolation(scope_for(root)):
                roots = _volatile_media_roots({"CODEX_HOME": str(root / "codex-home")})
                self.assertIn(root / "codex-home", roots)
                self.assertIn(Path(tempfile.gettempdir()).resolve(), roots)
                self.assertIsNone(_ACTIVE.get()["temp"])
                self.assertEqual(list((root / "YAAM-data" / "chats" / "current" / "tmp").glob("provider-*")), [])

    def test_generated_video_in_the_isolated_home_gets_a_durable_file_reference(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            video = write(root / "YAAM-data" / "chats" / "current" / "tmp" / "YAAM-grok-home-x" / "sessions" / "s" / "videos" / "1.mp4", b"\x00\x00\x00\x18ftypmp42" + bytes(64))
            out = Transcript()
            out.media_context = {"cwd": root, "extra_env": {}}
            self.assertTrue(out.file(video.as_uri(), "1.mp4"))
            answer = out.answer_text()
            self.assertNotIn(str(video), answer)
            self.assertNotIn(video.as_uri(), answer)
            uri = re.search(r"`(file://[^`]+)`", answer).group(1)
            copy = Path(unquote(urlsplit(uri).path))
            self.assertEqual(copy.parent, root / "YAAM-data" / "media")
            self.assertRegex(copy.name, r"^1-[0-9a-f]{16}\.mp4$")
            self.assertEqual(copy.read_bytes(), video.read_bytes())


if __name__ == "__main__":
    unittest.main()
