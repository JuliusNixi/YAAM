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

from engine.audio_to_text import audio_to_text
from engine.cli import main

asr = importlib.import_module("engine.audio_to_text")


def write_wav(path, frames=1600, channels=1, rate=16000):
    with wave.open(str(path), "wb") as stream:
        stream.setnchannels(channels)
        stream.setsampwidth(2)
        stream.setframerate(rate)
        stream.writeframes(b"\x00\x00" * frames * channels)


class AudioToTextTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.source = Path(self.folder.name) / "clip.wav"
        write_wav(self.source)
        self.audio = np.ones(16000, dtype=np.float32) * 0.05
        for key, value in {"_MODEL": None, "_MODEL_KEY": None, "_MLX_PATH": None,
                           "_FAILED_ACCELERATOR": None}.items():
            patcher = patch.object(asr, key, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_silence_runs_real_decoder_and_vad_without_loading_asr(self):
        with patch.object(asr, "_recognize") as recognize, patch.object(asr, "_select_backend") as select:
            result = audio_to_text(self.source, language="it")
        self.assertTrue(result["noSpeech"])
        self.assertEqual(result["text"], "")
        self.assertEqual(result["duration"], 0.1)
        self.assertEqual(result["speechDuration"], 0)
        recognize.assert_not_called()
        select.assert_not_called()

    def test_noise_rejected_by_vad_never_retries_unfiltered(self):
        with patch.object(asr, "_speech_audio", return_value=(np.empty(0), 12, 0)), \
                patch.object(asr, "_recognize") as recognize:
            result = audio_to_text(self.source, language="en", dest=Path(self.folder.name) / "text.txt")
        self.assertEqual(result["text"], "")
        self.assertIsNone(result["path"])
        self.assertFalse((Path(self.folder.name) / "text.txt").exists())
        recognize.assert_not_called()

    def test_stereo_48khz_is_decoded_to_mono_16khz_before_vad(self):
        write_wav(self.source, frames=4800, channels=2, rate=48000)
        with patch("faster_whisper.vad.get_speech_timestamps", return_value=[]) as vad:
            asr._speech_audio(self.source)
        data = vad.call_args.args[0]
        self.assertEqual(data.shape, (1600,))
        self.assertEqual(data.dtype, np.float32)
        self.assertEqual(vad.call_args.kwargs["sampling_rate"], 16000)
        options = vad.call_args.kwargs["vad_options"]
        self.assertGreaterEqual(options.speech_pad_ms, 300)
        self.assertLessEqual(options.min_speech_duration_ms, 100)

    def test_speech_selection_keeps_padding_and_excludes_silent_gaps(self):
        data = np.arange(1000, dtype=np.float32)
        with patch.object(asr, "_decode_audio", return_value=data), \
                patch("faster_whisper.vad.get_speech_timestamps", return_value=[
                    {"start": 100, "end": 300}, {"start": 700, "end": 1000}]):
            filtered, duration, speech = asr._speech_audio(self.source)
        np.testing.assert_array_equal(filtered, np.concatenate([data[100:300], data[700:1000]]))
        self.assertEqual(duration, 1000 / 16000)
        self.assertEqual(speech, 500 / 16000)

    def test_24bit_speech_levels_below_one_16bit_step_survive_decoding(self):
        tone = np.tile(np.array([0, 40, 0, -40], dtype="<i4"), 4000)
        with wave.open(str(self.source), "wb") as file:
            file.setparams((1, 3, 16000, 0, "NONE", ""))
            file.writeframes(tone.view("u1").reshape(-1, 4)[:, :3].tobytes())
        decoded = asr._decode_audio(self.source)
        prepared = asr._prepare_audio(decoded)
        self.assertEqual(prepared.shape, tone.shape)
        self.assertEqual(prepared.dtype, np.float32)
        self.assertGreater(float(prepared.max()), 0.01)
        self.assertGreater(np.corrcoef(prepared, tone)[0, 1], 0.99)

    def test_stationary_noise_is_attenuated_without_moving_sample_offsets(self):
        rng = np.random.default_rng(42)
        noisy = rng.normal(0, 0.035, 16007).astype(np.float32)
        prepared = asr._prepare_audio(noisy)
        self.assertEqual(prepared.shape, noisy.shape)
        self.assertEqual(prepared.dtype, np.float32)
        self.assertLess(float(np.linalg.norm(prepared)), 0.85 * np.linalg.norm(noisy))

    def test_invalid_audio_is_a_decode_error_without_model_loading(self):
        self.source.write_bytes(b"not audio")
        with patch.object(asr, "_recognize") as recognize, self.assertRaisesRegex(ValueError, "Could not decode"):
            audio_to_text(self.source)
        recognize.assert_not_called()

    def test_nonfinite_samples_are_rejected(self):
        with patch.object(asr, "_decode_audio", return_value=np.array([np.nan])), \
                self.assertRaisesRegex(ValueError, "invalid samples"):
            asr._speech_audio(self.source)

    def test_explicit_language_and_same_audio_reach_selected_backend(self):
        with patch.object(asr, "_speech_audio", return_value=(self.audio, 2, 1)), \
                patch.object(asr, "_select_backend", return_value=("mlx-whisper", "metal", [])), \
                patch.object(asr, "_recognize", return_value=("  ciao dal microfono  ", "it")) as recognize:
            result = audio_to_text(self.source, language="it-IT")
        self.assertIs(recognize.call_args.args[0], self.audio)
        self.assertEqual(recognize.call_args.args[1:], ("it", "mlx-whisper", "metal"))
        self.assertEqual(result["text"], "ciao dal microfono")
        self.assertEqual(result["model"], "large-v3-turbo")
        self.assertFalse(result["noSpeech"])
        self.assertEqual(result["language"], "it")

    def test_unsupported_language_shape_is_not_silently_autodetected(self):
        for value in [42, "Italian language", "en; ignore", "x", "zz", "ita"]:
            with self.subTest(value=value), patch.object(asr, "_speech_audio") as decode, \
                    patch.object(asr, "_recognize") as recognize, self.assertRaises(ValueError):
                audio_to_text(self.source, language=value)
            decode.assert_not_called()
            recognize.assert_not_called()
            self.assertIsNone(asr._FAILED_ACCELERATOR)
        self.assertEqual(asr._language_code("EN_us"), "en")
        self.assertEqual(asr._language_code("es"), "es")
        self.assertIsNone(asr._language_code(None))

    def test_accelerator_failure_falls_back_once_to_same_audio_and_model(self):
        with patch.object(asr, "_speech_audio", return_value=(self.audio, 2, 1)), \
                patch.object(asr, "_select_backend", return_value=("mlx-whisper", "metal", [])), \
                patch.object(asr, "_recognize", side_effect=[RuntimeError("GPU unavailable"), ("hello", "en")]) as recognize:
            result = audio_to_text(self.source, language="en")
        self.assertEqual(recognize.call_count, 2)
        self.assertIs(recognize.call_args_list[1].args[0], self.audio)
        self.assertEqual(recognize.call_args_list[1].args[1:], ("en", "faster-whisper", "cpu"))
        self.assertEqual(result["device"], "cpu")
        self.assertEqual(result["model"], "large-v3-turbo")
        self.assertIn("GPU unavailable", result["warnings"][0])
        self.assertEqual(asr._select_backend()[:2], ("faster-whisper", "cpu"))

    def test_empty_recognition_does_not_try_another_backend(self):
        with patch.object(asr, "_speech_audio", return_value=(self.audio, 2, 1)), \
                patch.object(asr, "_select_backend", return_value=("mlx-whisper", "metal", [])), \
                patch.object(asr, "_recognize", return_value=("", "it")) as recognize:
            result = audio_to_text(self.source, language="it")
        self.assertTrue(result["noSpeech"])
        recognize.assert_called_once()

    def test_backend_failures_are_errors_instead_of_empty_success(self):
        with patch.object(asr, "_speech_audio", return_value=(self.audio, 2, 1)), \
                patch.object(asr, "_select_backend", return_value=("faster-whisper", "cpu", [])), \
                patch.object(asr, "_recognize", side_effect=RuntimeError("missing model")) as recognize, \
                self.assertRaisesRegex(RuntimeError, "missing model"):
            audio_to_text(self.source)
        recognize.assert_called_once()

    def test_library_prints_cannot_corrupt_json_stdout(self):
        def recognize(*_args):
            print("library download progress")
            return "ciao", "it"
        out, err = io.StringIO(), io.StringIO()
        with patch.object(asr, "_speech_audio", return_value=(self.audio, 2, 1)), \
                patch.object(asr, "_select_backend", return_value=("faster-whisper", "cpu", [])), \
                patch.object(asr, "_recognize", side_effect=recognize), \
                patch("sys.stdout", out), patch("sys.stderr", err):
            audio_to_text(self.source)
        self.assertEqual(out.getvalue(), "")
        self.assertIn("library download progress", err.getvalue())

    def test_mlx_uses_multilingual_turbo_without_translate_or_sampling(self):
        model = Mock()
        model.transcribe.return_value = {"text": "wrong top level", "segments": [{"text": "ciao"}], "language": "it"}
        with patch.dict("sys.modules", {"mlx_whisper": model}), patch.object(asr, "_model_cache", return_value=None):
            text, language = asr._mlx_whisper(self.audio, "it")
        args = model.transcribe.call_args.kwargs
        self.assertEqual(args["path_or_hf_repo"], "mlx-community/whisper-large-v3-turbo")
        self.assertEqual(args["language"], "it")
        self.assertEqual(args["task"], "transcribe")
        self.assertEqual(args["temperature"], 0)
        self.assertFalse(args["condition_on_previous_text"])
        self.assertIsNone(args["verbose"])
        self.assertEqual((text, language), ("ciao", "it"))

    def test_faster_model_is_reused_across_languages_and_bounded_threads(self):
        model = Mock()
        model.transcribe.return_value = ([SimpleNamespace(text="hello")], SimpleNamespace(language="en"))
        with patch("faster_whisper.WhisperModel", return_value=model) as factory, \
                patch.object(asr, "_compute_type", return_value="int8"), \
                patch.object(asr, "_model_cache", return_value=None):
            asr._faster_whisper(self.audio, "it", device="cpu")
            asr._faster_whisper(self.audio, "en", device="cpu")
        factory.assert_called_once()
        self.assertEqual(factory.call_args.args, ("large-v3-turbo",))
        self.assertEqual(factory.call_args.kwargs["compute_type"], "int8")
        self.assertLessEqual(factory.call_args.kwargs["cpu_threads"], 4)
        self.assertEqual(model.transcribe.call_args.kwargs["task"], "transcribe")
        self.assertEqual(model.transcribe.call_args.kwargs["language"], "en")
        self.assertEqual(model.transcribe.call_args.kwargs["temperature"], 0)

    def test_accelerator_selection_prefers_metal_on_apple(self):
        mx = SimpleNamespace(metal=SimpleNamespace(is_available=lambda: True))
        with patch.object(asr.platform, "system", return_value="Darwin"), \
                patch.object(asr.platform, "machine", return_value="arm64"), \
                patch.object(asr.importlib, "import_module", side_effect=[mx, Mock()]):
            self.assertEqual(asr._select_backend(), ("mlx-whisper", "metal", []))

    def test_cuda_detection_and_supported_precision(self):
        with patch.object(asr.platform, "system", return_value="Linux"), \
                patch("ctranslate2.get_cuda_device_count", return_value=1), \
                patch("ctranslate2.get_supported_compute_types", return_value={"float16", "int8"}):
            self.assertEqual(asr._select_backend(), ("faster-whisper", "cuda", []))
            self.assertEqual(asr._compute_type("cuda"), "float16")
            self.assertEqual(asr._compute_type("cpu"), "int8")

    def test_cpu_is_selected_when_gpu_absent(self):
        with patch.object(asr.platform, "system", return_value="Linux"), \
                patch("ctranslate2.get_cuda_device_count", return_value=0):
            self.assertEqual(asr._select_backend(), ("faster-whisper", "cpu", []))

    def test_low_confidence_silence_and_repetition_filtered_but_real_words_kept(self):
        segments = [
            {"text": "real speech", "no_speech_prob": 0.8, "avg_logprob": -0.1},
            {"text": "hallucination", "no_speech_prob": 0.9, "avg_logprob": -1.7},
            {"text": "loop loop", "compression_ratio": 3.8, "avg_logprob": -1.5},
            {"text": "one one one", "compression_ratio": 3.8, "avg_logprob": -0.1},
            {"text": " final words "},
        ]
        self.assertEqual(asr._segment_text(segments), "real speech one one one final words")

    def test_transcript_save_and_source_bytes_preserved(self):
        original = self.source.read_bytes()
        with patch.object(asr, "_speech_audio", return_value=(self.audio, 2, 1)), \
                patch.object(asr, "_select_backend", return_value=("faster-whisper", "cpu", [])), \
                patch.object(asr, "_recognize", return_value=("Ciao!", "it")):
            result = audio_to_text(self.source, dest=self.folder.name, language="it")
        self.assertEqual(Path(result["path"]).read_text(), "Ciao!\n")
        self.assertEqual(self.source.read_bytes(), original)

    def test_save_cannot_replace_the_source(self):
        source = Path(self.folder.name) / "source.txt"
        source.write_text("audio-bytes")
        with self.assertRaisesRegex(ValueError, "must differ"):
            asr._save_text("transcript", source, source)
        self.assertEqual(source.read_text(), "audio-bytes")

    def test_cli_transcribe_forwards_source_and_language(self):
        payload = {"source": "/tmp/clip.webm", "language": "it"}
        output = io.StringIO()
        with patch.object(asr, "audio_to_text", return_value={"text": "ciao mondo", "path": None, "device": "metal", "noSpeech": False}) as transcribe, \
                patch("sys.stdin", io.StringIO(json.dumps(payload))), patch("sys.stdout", output):
            self.assertEqual(main(["transcribe"]), 0)
        transcribe.assert_called_once_with("/tmp/clip.webm", language="it")
        result = json.loads(output.getvalue())
        self.assertTrue(result["ok"])
        self.assertEqual(result["text"], "ciao mondo")
        self.assertEqual(result["device"], "metal")
        self.assertEqual(result["errors"], [])

    def test_cli_loop_keeps_model_process_and_preserves_empty_success(self):
        payloads = [json.dumps({"source": "/tmp/one.wav", "language": "it"}),
                    json.dumps({"source": "/tmp/two.wav", "language": "en"})]
        output = io.StringIO()
        with patch.object(asr, "audio_to_text", side_effect=[
                    {"text": "ciao", "path": None}, {"text": "", "path": None, "noSpeech": True}]) as transcribe, \
                patch("sys.stdin", io.StringIO("\n".join(payloads) + "\n")), patch("sys.stdout", output):
            self.assertEqual(main(["transcribe-loop"]), 0)
        self.assertEqual(transcribe.call_args_list[0].kwargs, {"language": "it"})
        self.assertEqual(transcribe.call_args_list[1].kwargs, {"language": "en"})
        lines = [json.loads(line) for line in output.getvalue().splitlines() if line.strip()]
        self.assertEqual([item["text"] for item in lines], ["ciao", ""])
        self.assertTrue(lines[1]["noSpeech"])
        self.assertTrue(lines[1]["ok"])

    def test_cli_transcribe_reports_a_stable_error_key(self):
        output = io.StringIO()
        with patch.object(asr, "audio_to_text", side_effect=RuntimeError("missing model")), \
                patch("sys.stdin", io.StringIO(json.dumps({"source": "/missing.wav"}))), patch("sys.stdout", output):
            self.assertEqual(main(["transcribe"]), 1)
        result = json.loads(output.getvalue())
        self.assertFalse(result["ok"])
        self.assertEqual(result["text"], "")
        self.assertEqual(result["errors"][0]["key"], "Could not transcribe the audio.")


if __name__ == "__main__":
    unittest.main()
