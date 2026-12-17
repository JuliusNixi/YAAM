import base64
import hashlib
import io
import json
import os
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch
from urllib.parse import unquote, urlsplit

from engine import runtime
from engine.errors import EngineError
from engine.prompt_media import MAX_MEDIA_BYTES, normalize_prompt_media
from engine.providers import CHAT_PREVIEW_HINT, SUBAGENT_NAME_HINT, run_llm_cli
from engine.conversation_language import RESPONSE_LANGUAGE_HINT
from engine.references_mcp import HINT as REFERENCES_HINT
from engine.stream import _MAX_EMBED_BYTES


ROOT = Path(__file__).resolve().parents[1]
FAKE = ROOT / "tests" / "fixtures" / "fake_llm.py"
PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aV7UAAAAASUVORK5CYII=")


def data_uri(content=PNG, mime="image/png"):
    return f"data:{mime};base64," + base64.b64encode(content).decode("ascii")


def local_file(uri):
    return Path(unquote(urlsplit(uri).path))


class PromptMediaTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()

    def tearDown(self):
        runtime.reset()

    def test_three_million_character_image_becomes_readable_file_without_losing_context(self):
        image = PNG + bytes(range(256)) * 9000
        history = [
            {"role": "user", "content": "Genera un delfino felice"},
            {"role": "assistant", "content": f"Ecco il delfino!\n\n![Delfino]({data_uri(image)})"},
        ]
        request = {"role": "user", "content": "Genera un'altra immagine, grazie."}
        original = json.dumps({"history": history, "current": request}, ensure_ascii=False)
        self.assertGreater(len(original), 3000000)
        with tempfile.TemporaryDirectory(prefix='YAAM spazi " caffè ') as directory:
            compact = normalize_prompt_media(original, directory)
            self.assertLess(len(compact), 1000)
            parsed = json.loads(compact)
            self.assertEqual(parsed["current"], request)
            self.assertEqual(parsed["history"][0], history[0])
            answer = parsed["history"][1]["content"]
            uri = answer.split("](", 1)[1][:-1]
            self.assertEqual(answer, f"Ecco il delfino!\n\n![Delfino]({uri})")
            self.assertTrue(uri.startswith("file://"))
            self.assertIn("%20", uri)
            self.assertIn("%22", uri)
            self.assertEqual(local_file(uri).read_bytes(), image)
            self.assertEqual(local_file(uri).parent, Path(directory).resolve() / "YAAM-data" / "media")
        self.assertIn("data:image/png;base64,", original)

    def test_repeated_images_reuse_one_persistent_content_addressed_file(self):
        uri = data_uri()
        with tempfile.TemporaryDirectory() as directory:
            first = normalize_prompt_media(uri, directory)
            path = local_file(first)
            timestamp = path.stat().st_mtime_ns
            second = normalize_prompt_media(f"![first]({uri})\n![second]({uri})", directory)
            self.assertEqual(second, f"![first]({first})\n![second]({first})")
            self.assertEqual(path.name, hashlib.sha256(PNG).hexdigest() + ".png")
            self.assertEqual(path.stat().st_mtime_ns, timestamp)
            self.assertEqual(list(path.parent.iterdir()), [path])

    def test_audio_video_and_image_bytes_and_order_survive(self):
        media = [("audio/mpeg", b"audio contents", ".mp3"), ("video/mp4", b"video contents", ".mp4"), ("image/png", PNG, ".png")]
        with tempfile.TemporaryDirectory() as directory:
            prompt = json.dumps([data_uri(content, mime) for mime, content, _ in media])
            result = json.loads(normalize_prompt_media(prompt, directory))
            for uri, (_, content, extension) in zip(result, media):
                self.assertEqual(local_file(uri).read_bytes(), content)
                self.assertEqual(local_file(uri).suffix, extension)

    def test_no_media_prompt_is_completely_unchanged_and_creates_no_cache(self):
        prompt = "```python\nprint('caffè ☕')\n```\n$E=mc^2$\n" * 10000
        with tempfile.TemporaryDirectory() as directory:
            self.assertIs(normalize_prompt_media(prompt, directory), prompt)
            self.assertFalse((Path(directory) / ".YAAM").exists())
            self.assertFalse((Path(directory) / "YAAM-data").exists())

    def test_json_solidus_escaping_and_html_attributes_remain_valid(self):
        prompt = json.dumps({"answer": '<img alt="test" src="' + data_uri() + '">'}).replace("/", r"\/")
        with tempfile.TemporaryDirectory() as directory:
            result = json.loads(normalize_prompt_media(prompt, directory))
            uri = result["answer"].split('src="', 1)[1].split('"', 1)[0]
            self.assertEqual(local_file(uri).read_bytes(), PNG)
            self.assertEqual(result["answer"], f'<img alt="test" src="{uri}">')

    def test_sentence_punctuation_outside_bare_uri_is_preserved(self):
        with tempfile.TemporaryDirectory() as directory:
            compact = normalize_prompt_media("Image: " + data_uri() + ". Next request!", directory)
            uri = compact.removeprefix("Image: ").removesuffix(". Next request!")
            self.assertEqual(local_file(uri).read_bytes(), PNG)
            self.assertTrue(compact.endswith(". Next request!"))

    def test_literal_code_and_math_are_preserved_in_plain_and_json_prompts(self):
        uri = data_uri()
        cases = [
            f"`{uri}`",
            f"```html\n<img src=\"{uri}\">\n```",
            f"~~~html\n<img src=\"{uri}\">\n~~~",
            f"${uri}$",
            f"$$\n{uri}\n$$",
            rf"\[{uri}\]",
            rf"\({uri}\)",
        ]
        for literal in cases:
            for as_json in (False, True):
                with self.subTest(literal=literal[:15], as_json=as_json), tempfile.TemporaryDirectory() as directory:
                    text = 'Prima ☕ "ciao" 😀\\cartella\n\n' + literal + "\n\nDopo"
                    prompt = json.dumps({"content": text}) if as_json else text
                    result = normalize_prompt_media(prompt, directory)
                    self.assertEqual(result, prompt)
                    self.assertFalse((Path(directory) / ".YAAM").exists())
                    self.assertFalse((Path(directory) / "YAAM-data").exists())

    def test_literal_in_one_json_turn_does_not_hide_image_in_another(self):
        uri = data_uri()
        prompt = json.dumps([
            {"role": "user", "content": f"~~~html\n<img src=\"{uri}\">\n~~~"},
            {"role": "assistant", "content": f"![Actual image]({uri})"},
            {"role": "user", "content": "Generane un'altra"},
        ])
        with tempfile.TemporaryDirectory() as directory:
            parsed = json.loads(normalize_prompt_media(prompt, directory))
            self.assertEqual(parsed[0], json.loads(prompt)[0])
            self.assertIn("file://", parsed[1]["content"])
            self.assertNotIn("data:", parsed[1]["content"])
            self.assertEqual(parsed[2], json.loads(prompt)[2])

    def test_unmatched_backticks_in_separate_turns_do_not_hide_image_between_them(self):
        turns = ["Example starts with `", f"![Actual image]({data_uri()})", "Another `"]
        with tempfile.TemporaryDirectory() as directory:
            result = json.loads(normalize_prompt_media(json.dumps(turns), directory))
            self.assertEqual(result[0], turns[0])
            self.assertEqual(result[2], turns[2])
            self.assertIn("file://", result[1])

    def test_empty_or_malformed_media_fails_before_provider_dispatch(self):
        for payload in ("", "invalid!data", "a", "AA==BAD", "%%%" * 400000):
            with self.subTest(length=len(payload)), tempfile.TemporaryDirectory() as directory, patch("engine.providers._run_codex") as dispatch:
                with self.assertRaisesRegex(EngineError, "embedded media file"):
                    run_llm_cli("openai", "", "", "![image](data:image/png;base64," + payload + ")", directory)
                dispatch.assert_not_called()

    def test_wrapped_base64_cannot_materialize_only_a_valid_prefix(self):
        for separator in ("\n", "\r\n", " ", r"\n", r"\u000a"):
            for wrapper in (lambda value: value, lambda value: "![image](" + value + ")", json.dumps):
                with self.subTest(separator=separator, wrapper=wrapper), tempfile.TemporaryDirectory() as directory:
                    prompt = wrapper("data:image/png;base64,QUJD" + separator + "REVG")
                    with self.assertRaisesRegex(EngineError, "wrapped base64"):
                        normalize_prompt_media(prompt, directory)
                    self.assertFalse((Path(directory) / ".YAAM").exists())
                    self.assertFalse((Path(directory) / "YAAM-data").exists())

    def test_media_size_limit_matches_transcript_and_does_not_create_partial_file(self):
        self.assertEqual(MAX_MEDIA_BYTES, _MAX_EMBED_BYTES)
        with tempfile.TemporaryDirectory() as directory, patch("engine.prompt_media.MAX_MEDIA_BYTES", 12):
            with self.assertRaisesRegex(EngineError, "exceeds"):
                normalize_prompt_media(data_uri(b"x" * 13), directory)
            self.assertFalse((Path(directory) / ".YAAM").exists())
            self.assertFalse((Path(directory) / "YAAM-data").exists())

    def test_existing_corrupt_cache_file_is_never_overwritten(self):
        with tempfile.TemporaryDirectory() as directory:
            cached = local_file(normalize_prompt_media(data_uri(), directory))
            wrong = b"x" * len(PNG)
            cached.write_bytes(wrong)
            with self.assertRaisesRegex(EngineError, "invalid file"):
                normalize_prompt_media(data_uri(), directory)
            self.assertEqual(cached.read_bytes(), wrong)
            self.assertEqual(list(cached.parent.iterdir()), [cached])

    @unittest.skipUnless(hasattr(os, "symlink"), "symbolic links unavailable")
    def test_symlink_cache_directory_is_rejected_without_touching_destination(self):
        for component in ("YAAM-data", "media"):
            with self.subTest(component=component), tempfile.TemporaryDirectory() as directory, tempfile.TemporaryDirectory() as external:
                path = Path(directory)
                if component == "media":
                    path /= "YAAM-data"
                    path.mkdir()
                (path / component).symlink_to(external, target_is_directory=True)
                with self.assertRaisesRegex(EngineError, "symbolic link"):
                    normalize_prompt_media(data_uri(), directory)
                self.assertEqual(list(Path(external).iterdir()), [])

    @unittest.skipUnless(hasattr(os, "symlink"), "symbolic links unavailable")
    def test_symlink_cache_file_is_never_followed_or_overwritten(self):
        with tempfile.TemporaryDirectory() as directory:
            cached = local_file(normalize_prompt_media(data_uri(), directory))
            external = Path(directory) / "important-file"
            external.write_bytes(PNG)
            cached.unlink()
            cached.symlink_to(external)
            with self.assertRaisesRegex(EngineError, "unsafe file"):
                normalize_prompt_media(data_uri(), directory)
            self.assertTrue(cached.is_symlink())
            self.assertEqual(external.read_bytes(), PNG)

    def test_simultaneous_requests_can_reuse_the_same_cache_file(self):
        with tempfile.TemporaryDirectory() as directory, ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(lambda _: normalize_prompt_media(data_uri(), directory), range(12)))
            self.assertEqual(len(set(results)), 1)
            cached = local_file(results[0])
            self.assertEqual(cached.read_bytes(), PNG)
            self.assertEqual(list(cached.parent.iterdir()), [cached])

    def test_all_three_provider_transports_receive_compact_prompt_and_readable_image(self):
        content = PNG + bytes(range(256)) * 9000
        prompt = json.dumps({"previous": f"![Delfino]({data_uri(content)})", "current": "Un altro, grazie"})
        for provider in ("openai", "claude", "grok"):
            with self.subTest(provider=provider), tempfile.TemporaryDirectory() as directory:
                capture = Path(directory) / "capture.json"
                with patch("engine.providers.resolve_binary", return_value=str(FAKE)), patch.dict(os.environ, {"YAAM_TEST_CAPTURE": str(capture)}), redirect_stdout(io.StringIO()):
                    result = run_llm_cli(provider, "fixture", "", prompt, directory, mcps=[])
                self.assertEqual(result["code"], 0)
                recorded = json.loads(capture.read_text())
                body = recorded["prompt"]
                # Claude and Grok receive these rules once, outside the message.
                from engine.subagent_capabilities import provider_identity, delegation_hint
                with provider_identity(provider, "fixture", ""):
                    native_hint = delegation_hint()
                for prefix in (CHAT_PREVIEW_HINT, REFERENCES_HINT, SUBAGENT_NAME_HINT, native_hint,
                               RESPONSE_LANGUAGE_HINT) if provider == "openai" else ():
                    self.assertTrue(body.startswith(prefix))
                    body = body[len(prefix):].lstrip()
                if provider != "openai":
                    self.assertNotIn(CHAT_PREVIEW_HINT, body)
                from engine.providers import session_identity
                identity = session_identity("fixture", "")
                self.assertTrue(body.startswith(identity))
                body = body[len(identity):].lstrip()
                if provider == "openai":
                    from engine.codex_assignment import V1_TASK_HINT
                    self.assertTrue(body.startswith(V1_TASK_HINT))
                    body = body[len(V1_TASK_HINT):].lstrip()
                self.assertLess(len(body), 1000)
                received = json.loads(body)
                self.assertEqual(received["current"], "Un altro, grazie")
                uri = received["previous"].split("](", 1)[1][:-1]
                self.assertEqual(local_file(uri).read_bytes(), content)

    def test_stop_during_media_preparation_prevents_provider_start(self):
        def prepare(prompt, _directory):
            runtime.request_halt()
            return prompt

        with tempfile.TemporaryDirectory() as directory, patch("engine.providers._run_codex") as dispatch, patch("engine.prompt_media.normalize_prompt_media", side_effect=prepare):
            result = run_llm_cli("openai", "", "", "Request", directory)
        self.assertTrue(result["cancelled"])
        dispatch.assert_not_called()


if __name__ == "__main__":
    unittest.main()
