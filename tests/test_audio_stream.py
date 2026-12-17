import importlib
import io
import json
import tempfile
import unittest
import wave
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import numpy as np

from engine.cli import main

stream = importlib.import_module("engine.audio_stream")
asr = importlib.import_module("engine.audio_to_text")


def word(text, start, end):
    return {"word": text, "start": start, "end": end}


def wav(path, seconds=1.5, rate=16000, channels=1):
    with wave.open(str(path), "wb") as file:
        file.setnchannels(channels)
        file.setsampwidth(2)
        file.setframerate(rate)
        file.writeframes(np.zeros(int(seconds * rate * channels), dtype="<i2").tobytes())


class AudioStreamTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.source = Path(self.folder.name) / "new.wav"
        wav(self.source)
        self.duration = 1.5
        self.decode = patch.object(stream, "_decode_chunk", side_effect=lambda _:
                                   np.ones(int(self.duration * 16000), dtype=np.float32) * 0.05)
        self.decode.start()
        self.addCleanup(self.decode.stop)
        self.spans = patch.object(stream, "_speech_spans", side_effect=lambda audio:
                                  [{"start": 0, "end": len(audio)}] if len(audio) else [])
        self.spans.start()
        self.addCleanup(self.spans.stop)
        self.select = patch.object(asr, "_select_backend", return_value=("mlx-whisper", "metal", []))
        self.select.start()
        self.addCleanup(self.select.stop)
        sessions = patch.object(stream, "_SESSIONS", {})
        sessions.start()
        self.addCleanup(sessions.stop)
        failed = patch.object(asr, "_FAILED_ACCELERATOR", None)
        failed.start()
        self.addCleanup(failed.stop)

    def request(self, sequence, stream_id="recording", **kwargs):
        return stream.transcribe_stream({"source": str(self.source), "language": "it",
                                         "streamId": stream_id, "sequence": sequence, **kwargs})

    def test_partial_appears_before_final_and_final_without_audio_reuses_hypothesis(self):
        with patch.object(stream, "_recognize", return_value=[word("Ciao", 0.1, 0.5), word(" mondo", 0.6, 1.2)]) as recognize:
            first = self.request(0)
            self.assertEqual(first["text"], "Ciao mondo")
            self.assertEqual(first["committedText"], "")
            self.assertFalse(first["final"])
            final = self.request(1, source=None, final=True)
        self.assertEqual(final["text"], "Ciao mondo")
        self.assertEqual(final["partialText"], "")
        self.assertEqual(final["committedText"], final["text"])
        self.assertNotIn("recording", stream._SESSIONS)
        recognize.assert_called_once()

    def test_agreement_commits_only_old_words_and_tail_can_be_corrected(self):
        with patch.object(stream, "_recognize", side_effect=[
            [word("Ciao", 0.1, 0.5), word(" mar", 0.8, 1.4)],
            [word("Ciao", 0.1, 0.5), word(" Maria", 0.8, 1.5), word(" come", 2, 2.8)],
            [word("Ciao", 0, 0.45), word(" Maria", 0.75, 1.45), word(" stai?", 1.95, 2.8)],
        ]):
            first = self.request(0)
            second = self.request(1)
            third = self.request(2)
        self.assertEqual(first["text"], "Ciao mar")
        self.assertEqual(second["committedText"], "Ciao")
        self.assertEqual(second["text"], "Ciao Maria come")
        self.assertEqual(third["text"], "Ciao Maria stai?")
        self.assertEqual(third["committedText"], "Ciao Maria")

    def test_rolling_overlap_does_not_duplicate_and_repeated_words_remain(self):
        timeline = [word("Sì", 0.1, 0.45), word(" sì", 0.55, 0.9),
                    word(" davvero", 1.6, 2.1), word(" davvero.", 2.5, 3.0)]

        def recognize(*_args):
            current = stream._SESSIONS["recording"]
            return [{**item, "word": item["word"].lstrip(),
                     "start": max(0, item["start"] - current.offset), "end": item["end"] - current.offset}
                    for item in timeline if item["end"] > current.offset and item["end"] <= current.received / 16000]

        with patch.object(stream, "_recognize", side_effect=recognize):
            values = [self.request(index)["text"] for index in range(4)]
            final = self.request(4, final=True, source=None)
        self.assertEqual(values[-1], "Sì sì davvero davvero.")
        self.assertEqual(final["text"], values[-1])

    def test_native_word_spaces_and_punctuation_survive_window_boundary(self):
        items = [word("È", 0, 1), word("l'", 1, 2), word("ora", 2, 3), word(".", 3, 4), word("Bene!", 4, 5)]
        self.assertEqual(stream._text(items), "È l'ora. Bene!")

    def test_new_audio_on_final_is_transcribed_before_cleanup(self):
        with patch.object(stream, "_recognize", side_effect=[[word("Ciao", 0.1, 0.5)],
                                                            [word("Ciao", 0.1, 0.5), word(" mondo", 1.7, 2.2)]]):
            self.request(0)
            final = self.request(1, final=True)
        self.assertEqual(final["text"], "Ciao mondo")
        self.assertTrue(final["final"])
        self.assertNotIn("recording", stream._SESSIONS)

    def test_silence_does_not_load_model_and_keeps_audio_bounded(self):
        with patch.object(stream, "_speech_spans", return_value=[]), patch.object(stream, "_recognize") as recognize:
            for index in range(40):
                result = self.request(index)
                self.assertLessEqual(result["bufferDuration"], 0.45)
            final = self.request(40, final=True, source=None)
        self.assertEqual(final["text"], "")
        self.assertEqual(final["duration"], 60)
        recognize.assert_not_called()

    def test_silence_offsets_are_preserved_when_speech_starts_later(self):
        with patch.object(stream, "_speech_spans", return_value=[]):
            self.request(0)
            self.request(1)
        with patch.object(stream, "_recognize", return_value=[word("Ciao", 0.6, 1.3)]):
            result = self.request(2)
        self.assertEqual(result["text"], "Ciao")
        self.assertAlmostEqual(stream._SESSIONS["recording"].pending[0]["start"], 3.15)

    def test_long_pause_consumes_confirmed_overlap_without_asr_or_overflow(self):
        speech = [(0.1, 0.8), (26.1, 27.0)]
        timeline = [word("Ciao.", 0.1, 0.8), word(" Sono tornato.", 26.1, 27.0)]

        def spans(_audio):
            session = stream._SESSIONS["recording"]
            return [{"start": max(0, int((start - session.offset) * 16000)),
                     "end": min(len(_audio), int((end + 0.3 - session.offset) * 16000))}
                    for start, end in speech if end > session.offset and start < session.received / 16000]

        def recognize(*_args):
            session = stream._SESSIONS["recording"]
            return [{**item, "start": max(0, item["start"] - session.offset), "end": item["end"] - session.offset}
                    for item in timeline if item["end"] > session.offset and item["end"] <= session.received / 16000]

        with patch.object(stream, "_speech_spans", side_effect=spans), patch.object(stream, "_recognize", side_effect=recognize) as model:
            self.request(0)
            self.request(1)
            calls_before_pause = model.call_count
            for index in range(2, 17):
                result = self.request(index)
                self.assertLessEqual(result["bufferDuration"], 0.45)
                self.assertEqual(result["text"], "Ciao.")
            self.assertEqual(model.call_count, calls_before_pause)
            self.request(17)
            self.request(18)
            result = self.request(19, source=None, final=True)
        self.assertEqual(result["text"], "Ciao. Sono tornato.")

    def test_large_backlog_uses_one_bounded_inference_instead_of_per_slice_work(self):
        self.duration = 20
        with patch.object(stream, "_recognize", return_value=[word("Una", 0.1, 1), word(" frase", 10, 11), word(" finita", 18, 19)]) as recognize:
            result = self.request(0)
        recognize.assert_called_once()
        self.assertEqual(len(recognize.call_args.args[0]), 20 * 16000)
        self.assertEqual(result["text"], "Una frase finita")
        self.assertLessEqual(result["bufferDuration"], 17)

    def test_long_stream_bounds_window_without_losing_or_duplicating_words(self):
        self.duration = 3
        timeline = [word(f" parola{i}", i + 0.1, i + 0.6) for i in range(60)]
        lengths = []

        def recognize(audio, *_):
            lengths.append(len(audio))
            session = stream._SESSIONS["recording"]
            return [{**item, "start": max(0, item["start"] - session.offset), "end": item["end"] - session.offset}
                    for item in timeline if item["end"] > session.offset and item["end"] <= session.received / 16000]

        with patch.object(stream, "_recognize", side_effect=recognize):
            for index in range(20):
                result = self.request(index)
                self.assertLessEqual(result["bufferDuration"], 17)
            result = self.request(20, source=None, final=True)
        self.assertEqual(result["text"].split(), [f"parola{i}" for i in range(60)])
        self.assertLessEqual(max(lengths), 20 * 16000)

    def test_unresolved_long_speech_is_an_error_not_silent_audio_loss(self):
        self.duration = 20
        with patch.object(stream, "_recognize", return_value=[]), self.assertRaisesRegex(RuntimeError, "could not be resolved"):
            self.request(0)
        self.assertNotIn("recording", stream._SESSIONS)

    def test_sequence_validation_rejects_duplicates_gaps_and_worker_restart(self):
        with patch.object(stream, "_recognize", return_value=[]):
            self.request(0)
            for sequence in [0, 2, True, -1, "1"]:
                with self.subTest(sequence=sequence), self.assertRaises(ValueError):
                    self.request(sequence)
            self.assertEqual(stream._SESSIONS["recording"].received, 24000)
            self.request(1)
            stream._SESSIONS.clear()
            with self.assertRaisesRegex(ValueError, "expired or restarted"):
                self.request(2)

    def test_automatic_language_uses_the_backend_detection_for_the_recording(self):
        with patch.object(asr, "_mlx_whisper", return_value=([word("Hello", 0.1, 1)], "en")) as model:
            result = self.request(0, language="auto")
        self.assertIsNone(model.call_args.args[1])
        self.assertEqual(result["language"], "en")
        self.assertEqual(result["text"], "Hello")

    def test_language_change_does_not_mutate_existing_session(self):
        with patch.object(stream, "_recognize", return_value=[]):
            self.request(0)
            with self.assertRaisesRegex(ValueError, "cannot change"):
                self.request(1, language="en")
            self.assertEqual(stream._SESSIONS["recording"].sequence, 0)
            self.request(1)

    def test_cancel_is_idempotent_and_does_not_load_or_decode(self):
        with patch.object(stream, "_recognize", return_value=[]):
            self.request(0)
        with patch.object(stream, "_decode_chunk") as decode, patch.object(stream, "_recognize") as recognize:
            for _ in range(2):
                result = stream.transcribe_stream({"streamId": "recording", "cancel": True})
                self.assertTrue(result["cancelled"])
        self.assertNotIn("recording", stream._SESSIONS)
        decode.assert_not_called()
        recognize.assert_not_called()

    def test_idle_expiration_and_capacity_are_explicit(self):
        with patch.object(stream, "_recognize", return_value=[]):
            for index in range(4):
                self.request(0, stream_id=str(index))
            with self.assertRaisesRegex(ValueError, "Too many"):
                self.request(0, stream_id="5")
            stream._SESSIONS["0"].touched -= 301
            with self.assertRaisesRegex(ValueError, "expired or restarted"):
                self.request(1, stream_id="0")
            self.request(0, stream_id="5")
        self.assertEqual(len(stream._SESSIONS), 4)

    def test_five_minute_limit_preserves_already_accepted_audio(self):
        with patch.object(stream, "_recognize", return_value=[]):
            self.request(0)
            session = stream._SESSIONS["recording"]
            session.received = 300 * 16000
            with self.assertRaisesRegex(ValueError, "five-minute"):
                self.request(1)
            self.assertEqual(session.sequence, 0)

    def test_accelerator_fallback_retains_same_window_and_language(self):
        with patch.object(stream, "_recognize", side_effect=[RuntimeError("GPU unavailable"), [word("ciao", 0.1, 0.8)]]) as recognize, \
                patch.object(asr, "_discard_models"):
            result = self.request(0)
        self.assertEqual(result["text"], "ciao")
        self.assertEqual(result["device"], "cpu")
        self.assertIs(recognize.call_args_list[0].args[0], recognize.call_args_list[1].args[0])
        self.assertEqual(recognize.call_args_list[1].args[1].language, "it")
        self.assertEqual(recognize.call_args_list[1].args[2:], ("faster-whisper", "cpu"))

    def test_failed_inference_discards_session_instead_of_allowing_partial_retry(self):
        with patch.object(stream, "_recognize", side_effect=RuntimeError("inference failed")), \
                patch.object(asr, "_discard_models"), self.assertRaisesRegex(RuntimeError, "inference failed"):
            self.request(0)
        self.assertNotIn("recording", stream._SESSIONS)

    def test_cli_loop_dispatches_incremental_and_cancel_without_changing_file_mode(self):
        payloads = [{"streamId": "a", "sequence": 0, "source": "chunk.wav", "language": "it"},
                    {"streamId": "a", "cancel": True}, {"source": "file.webm", "language": "en"}]
        output = io.StringIO()
        with patch.object(stream, "transcribe_stream", side_effect=[{"text": "ciao", "final": False}, {"text": "", "cancelled": True}]) as live, \
                patch.object(asr, "audio_to_text", return_value={"text": "hello"}) as batch, \
                patch("sys.stdin", io.StringIO("\n".join(json.dumps(item) for item in payloads))), patch("sys.stdout", output):
            self.assertEqual(main(["transcribe-loop"]), 0)
        self.assertEqual([call.args[0] for call in live.call_args_list], payloads[:2])
        batch.assert_called_once_with("file.webm", language="en")
        self.assertTrue(all(item["ok"] for item in map(json.loads, output.getvalue().splitlines())))


class AudioStreamFormatTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.source = Path(self.folder.name) / "chunk.wav"

    def test_native_48khz_pcm_is_resampled_in_python(self):
        wav(self.source, rate=48000)
        audio = stream._decode_chunk(self.source)
        self.assertEqual(audio.shape, (24000,))
        self.assertEqual(audio.dtype, np.float32)

    def test_rejects_stereo_corruption_and_too_long_chunks(self):
        wav(self.source, channels=2)
        with self.assertRaisesRegex(ValueError, "mono"):
            stream._decode_chunk(self.source)
        self.source.write_bytes(b"bad wav")
        with self.assertRaisesRegex(ValueError, "decode"):
            stream._decode_chunk(self.source)
        wav(self.source, seconds=20.1)
        with self.assertRaisesRegex(ValueError, "20 seconds"):
            stream._decode_chunk(self.source)

    def test_timed_native_backends_use_word_timestamps_and_same_model(self):
        native = Mock()
        native.transcribe.return_value = {"segments": [{"words": [word("hello", 0.1, 0.5)]}], "language": "en"}
        with patch.dict("sys.modules", {"mlx_whisper": native}), patch.object(asr, "_model_cache", return_value=None):
            words, language = asr._mlx_whisper(np.zeros(16000), "en", timed=True)
        self.assertEqual(words, [word("hello", 0.1, 0.5)])
        self.assertEqual(language, "en")
        self.assertTrue(native.transcribe.call_args.kwargs["word_timestamps"])
        self.assertFalse(native.transcribe.call_args.kwargs["without_timestamps"])
        native.transcribe.return_value = ([SimpleNamespace(words=[SimpleNamespace(word="ciao", start=0.1, end=0.5)])],
                                          SimpleNamespace(language="it"))
        with patch("faster_whisper.WhisperModel", return_value=native), patch.object(asr, "_MODEL", None), \
                patch.object(asr, "_MODEL_KEY", None), patch.object(asr, "_compute_type", return_value="int8"):
            words, _ = asr._faster_whisper(np.zeros(16000), "it", device="cpu", timed=True)
        self.assertEqual(words, [word("ciao", 0.1, 0.5)])
        self.assertTrue(native.transcribe.call_args.kwargs["word_timestamps"])


if __name__ == "__main__":
    unittest.main()
