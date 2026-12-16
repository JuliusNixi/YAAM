"""Shared local ASR pipeline for the microphone, CLI and MCP.

Decode and filter speech once. Never retry silence without VAD: it invents words.
"""
import importlib
import io
import math
import os
import platform
import sys
import threading
from contextlib import redirect_stdout
from pathlib import Path

_MODEL_NAME = "large-v3-turbo"
_MLX_MODEL_NAME = "mlx-community/whisper-large-v3-turbo"
_SAMPLE_RATE = 16000
_MODEL = None
_MODEL_KEY = None
_MLX_PATH = None
_FAILED_ACCELERATOR = None
_MODEL_LOCK = threading.RLock()


def audio_to_text(source, dest=None, language=None):
    """Transcribe speech in its original language, without remote audio uploads."""
    global _FAILED_ACCELERATOR
    src = _resolve_source(source)
    # Protect MLX's process-wide model holder and bound concurrent peak memory.
    with _MODEL_LOCK, redirect_stdout(sys.stderr):
        lang = _language_code(language)
        audio, duration, speech_duration = _speech_audio(src)
        if not len(audio):
            return _result("", lang, duration, speech_duration)
        backend, device, warnings = _select_backend()
        try:
            text, detected = _recognize(audio, lang, backend, device)
        except Exception as error:
            if device == "cpu":
                raise RuntimeError(f"Could not transcribe {src.name}: {error}") from error
            # Keep the model and filtered audio identical when falling back.
            warning = f"{backend}/{device} unavailable; using CPU: {error}"
            _FAILED_ACCELERATOR = warning
            warnings.append(warning)
            _discard_models()
            backend, device = "faster-whisper", "cpu"
            try:
                text, detected = _recognize(audio, lang, backend, device)
            except Exception as fallback_error:
                raise RuntimeError(
                    f"Could not transcribe {src.name}: {warning}; CPU: {fallback_error}"
                ) from fallback_error
        text = text.strip()
        saved = _save_text(text, dest, src) if text and dest not in (None, "") else None
        return _result(text, lang or detected, duration, speech_duration,
                       backend=backend, device=device, warnings=warnings, saved=saved)


def _result(text, language, duration, speech_duration, *, backend=None, device=None,
            warnings=None, saved=None):
    return {
        "text": text, "path": str(saved) if saved else None,
        "language": language, "noSpeech": not bool(text), "model": _MODEL_NAME,
        "backend": backend, "device": device,
        "duration": round(duration, 3), "speechDuration": round(speech_duration, 3),
        "warnings": warnings or [],
    }


def _prepare_audio(samples):
    """Condition levels before VAD. Keep the sample count and timing intact."""
    import numpy as np
    # Analyze bounded sections so changes of recording level are local and FFT
    # scratch space does not grow with the length of an attachment.
    section = 30 * _SAMPLE_RATE
    if len(samples) > section:
        output = samples
        for start in range(0, len(samples), section):
            block = samples[start:start + section]
            prepared = _prepare_audio(block)
            if prepared is not block:
                if output is samples:
                    output = samples.copy()
                output[start:start + section] = prepared
        return output

    hop = 160
    frames = len(samples) // hop
    if not frames:
        return samples
    blocks = samples[:frames * hop].reshape(frames, hop)
    rms = np.sqrt(np.mean(blocks * blocks, axis=1))
    floor, voice = np.percentile(rms, (15, 95))
    if voice <= 0:
        # Long pauses can put even the 95th percentile in digital silence.
        voice = rms.max()
    if voice <= 0:
        return samples
    if frames >= 40 and floor > max(1e-5, voice * 0.13):
        # Estimate stationary background from quiet frames. Spectral flatness
        # keeps a sustained vowel or musical note out of the noise profile.
        size = 2 * hop
        padded = np.pad(samples, (hop, size))
        windows = np.lib.stride_tricks.sliding_window_view(padded, size)[::hop]
        window = np.hanning(size).astype(np.float32)
        quiet = np.flatnonzero(rms <= floor)
        quiet = quiet[::max(1, len(quiet) // 128)]
        spectrum = np.fft.rfft(windows[quiet + 1] * window)
        noise = np.mean(np.abs(spectrum) ** 2, axis=0)
        band = noise[2:]
        flatness = np.exp(np.mean(np.log(band + 1e-15))) / (band.mean() + 1e-15)
        if flatness > 0.3:
            spectrum = np.fft.rfft(windows * window)
            power = np.abs(spectrum) ** 2
            gain = np.sqrt(np.maximum(0.08, 1 - 1.5 * noise / (power + 1e-15)))
            filtered = np.fft.irfft(spectrum * gain, n=size).astype(np.float32)
            # Hann windows with a half-window hop sum to approximately one.
            filtered[:-1, hop:] += filtered[1:, :hop]
            samples = filtered[:-1, hop:].flatten()[:len(samples)]
    if voice < 0.035:
        gain = min(10000.0, 0.08 / voice)
        samples = np.clip(samples * np.float32(gain), -1.0, 1.0)
    return samples


def _decode_audio(src):
    """Resample to float32 directly, preserving faint speech in 24-bit and float files."""
    import av
    import numpy as np
    resampler = av.AudioResampler(format="flt", layout="mono", rate=_SAMPLE_RATE)
    pcm = io.BytesIO()
    with av.open(str(src)) as container:
        if not container.streams.audio:
            raise ValueError("The file contains no audio stream.")
        for packet in container.demux(container.streams.audio[0]):
            try:
                frames = packet.decode()
            except av.error.InvalidDataError:
                continue
            for frame in frames:
                frame.pts = None
                for mono in resampler.resample(frame):
                    pcm.write(mono.to_ndarray().ravel())
        for mono in resampler.resample(None):
            pcm.write(mono.to_ndarray().ravel())
    return np.frombuffer(pcm.getbuffer(), dtype=np.float32)


def _speech_audio(src):
    try:
        import numpy as np
        from faster_whisper.vad import VadOptions, get_speech_timestamps
    except ImportError as error:
        raise RuntimeError(
            "Install the audio dependencies from engine/requirements.txt "
            "(faster-whisper supplies PyAV decoding and Silero VAD)."
        ) from error
    try:
        # PyAV bundles codecs; no ffmpeg executable or repeated re-encoding.
        audio = _decode_audio(src)
    except Exception as error:
        raise ValueError(f"Could not decode the audio file {src.name}: {error}") from error
    if audio.ndim != 1 or not np.isfinite(audio).all():
        raise ValueError("The audio contains invalid samples.")
    duration = len(audio) / _SAMPLE_RATE
    if not len(audio):
        return audio, duration, 0.0
    audio = _prepare_audio(audio)
    spans = get_speech_timestamps(
        audio,
        vad_options=VadOptions(
            threshold=0.4, min_speech_duration_ms=100,
            min_silence_duration_ms=700, speech_pad_ms=400,
        ),
        sampling_rate=_SAMPLE_RATE,
    )
    if not spans:
        return np.empty(0, dtype=np.float32), duration, 0.0
    speech = np.concatenate([audio[item["start"]:item["end"]] for item in spans])
    return speech, duration, len(speech) / _SAMPLE_RATE


def _select_backend():
    if _FAILED_ACCELERATOR:
        return "faster-whisper", "cpu", [_FAILED_ACCELERATOR]
    warnings = []
    if platform.system() == "Darwin" and platform.machine().lower() in {"arm64", "aarch64"}:
        try:
            mx = importlib.import_module("mlx.core")
            importlib.import_module("mlx_whisper")
            if mx.metal.is_available():
                return "mlx-whisper", "metal", warnings
            warnings.append("MLX Metal is unavailable; using CPU.")
        except (ImportError, OSError, RuntimeError) as error:
            warnings.append(f"MLX is unavailable; using CPU: {error}")
    try:
        import ctranslate2
        if ctranslate2.get_cuda_device_count() > 0:
            return "faster-whisper", "cuda", warnings
    except (ImportError, OSError, RuntimeError) as error:
        warnings.append(f"CUDA detection unavailable; using CPU: {error}")
    return "faster-whisper", "cpu", warnings


def _recognize(audio, language, backend, device):
    if backend == "mlx-whisper":
        return _mlx_whisper(audio, language)
    return _faster_whisper(audio, language, device=device)


def _compute_type(device):
    import ctranslate2
    supported = ctranslate2.get_supported_compute_types(device)
    preferred = ("float16", "int8_float16", "float32") if device == "cuda" else ("int8", "int8_float32", "float32")
    return next((value for value in preferred if value in supported), "default")


def _model_cache():
    value = os.environ.get("YAAM_AUDIO_MODEL_CACHE", "").strip()
    return str(Path(value).expanduser()) if value else None


def _faster_whisper(audio, language, *, device, timed=False):
    global _MODEL, _MODEL_KEY
    from faster_whisper import WhisperModel

    compute = _compute_type(device)
    key = (device, compute, _model_cache())
    if _MODEL is None or _MODEL_KEY != key:
        _MODEL = None
        _MODEL_KEY = None
        _MODEL = WhisperModel(
            _MODEL_NAME, device=device, compute_type=compute,
            cpu_threads=min(4, os.cpu_count() or 1), num_workers=1,
            download_root=_model_cache(),
        )
        _MODEL_KEY = key
    segments, info = _MODEL.transcribe(
        audio, language=language, task="transcribe", beam_size=5, temperature=0.0,
        # Filtering already ran above, including the no-speech early exit.
        vad_filter=False, condition_on_previous_text=False,
        without_timestamps=not timed, word_timestamps=timed,
        compression_ratio_threshold=2.4, log_prob_threshold=-1.0,
        no_speech_threshold=0.6,
    )
    if timed:
        return _timed_words(segments), getattr(info, "language", language)
    return _segment_text(segments), getattr(info, "language", language)


def _mlx_whisper(audio, language, *, timed=False):
    global _MLX_PATH
    import mlx_whisper

    repo = _MLX_MODEL_NAME
    cache = _model_cache()
    if cache:
        if _MLX_PATH is None or _MLX_PATH[0] != cache:
            from huggingface_hub import snapshot_download
            resolved = snapshot_download(
                repo_id=repo, cache_dir=cache,
                allow_patterns=["*.json", "*.safetensors", "*.npz"],
            )
            _MLX_PATH = (cache, resolved)
        repo = _MLX_PATH[1]
    result = mlx_whisper.transcribe(
        audio, path_or_hf_repo=repo, language=language, task="transcribe",
        temperature=0.0, condition_on_previous_text=False,
        without_timestamps=not timed, word_timestamps=timed,
        compression_ratio_threshold=2.4, logprob_threshold=-1.0,
        no_speech_threshold=0.6, fp16=True, verbose=None,
    )
    if not isinstance(result, dict):
        raise RuntimeError("MLX returned an invalid transcription result.")
    segments = result.get("segments")
    if timed:
        return _timed_words(segments or []), result.get("language") or language
    text = _segment_text(segments) if isinstance(segments, list) else str(result.get("text") or "").strip()
    return text, result.get("language") or language


def _timed_words(segments):
    """Normalize native word timestamps without changing the audio timeline."""
    words = []
    for segment in segments:
        get = segment.get if isinstance(segment, dict) else lambda key, default=None: getattr(segment, key, default)
        if get("no_speech_prob", 0.0) > 0.6 and get("avg_logprob", 0.0) < -1.0:
            continue
        if get("compression_ratio", 0.0) > 2.4 and get("avg_logprob", 0.0) < -1.0:
            continue
        candidates = get("words") or [{"word": get("text", ""), "start": get("start"), "end": get("end")}]
        for word in candidates:
            read = word.get if isinstance(word, dict) else lambda key, default=None: getattr(word, key, default)
            text = str(read("word", "") or "")
            start, end = read("start"), read("end")
            if not text.strip():
                continue
            if (isinstance(start, bool) or isinstance(end, bool)
                    or not isinstance(start, (int, float)) or not isinstance(end, (int, float))
                    or not math.isfinite(start) or not math.isfinite(end) or end < start):
                raise RuntimeError("The speech model returned invalid word timestamps.")
            words.append({"word": text, "start": max(0.0, float(start)), "end": max(0.0, float(end))})
    return words


def _segment_text(segments):
    parts = []
    for segment in segments:
        get = segment.get if isinstance(segment, dict) else lambda key, default=None: getattr(segment, key, default)
        # Keep real speech even when no_speech_prob alone happens to be high.
        if get("no_speech_prob", 0.0) > 0.6 and get("avg_logprob", 0.0) < -1.0:
            continue
        if get("compression_ratio", 0.0) > 2.4 and get("avg_logprob", 0.0) < -1.0:
            continue
        text = str(get("text", "") or "").strip()
        if text:
            parts.append(text)
    return " ".join(parts)


def _discard_models():
    global _MODEL, _MODEL_KEY
    _MODEL = None
    _MODEL_KEY = None
    module = sys.modules.get("mlx_whisper.transcribe")
    holder = getattr(module, "ModelHolder", None)
    if holder is not None:
        holder.model = None
        holder.model_path = None
    mx = sys.modules.get("mlx.core")
    if mx is not None:
        try:
            mx.clear_cache()
        except (AttributeError, RuntimeError):
            pass


def _resolve_source(raw):
    text = str(raw or "").strip()
    if not text:
        raise ValueError("No input file configured.")
    if "{{" in text:
        raise ValueError("Could not read the input file.")
    path = Path(text).expanduser()
    if not path.is_absolute():
        path = Path.cwd() / path
    try:
        path = path.resolve()
    except OSError as error:
        raise OSError("Could not read the input file.") from error
    if not path.is_file():
        raise FileNotFoundError(f"File not found: {path}")
    return path


def _save_text(text, dest, source):
    raw = str(dest or "").strip()
    if "{{" in raw:
        raise ValueError("Could not write the transcript.")
    path = Path(raw).expanduser()
    if not path.is_absolute():
        path = Path.cwd() / path
    if path.is_dir() or raw.endswith(("/", "\\")):
        path = path / f"{source.stem}.txt"
    elif path.suffix.lower() not in {".txt", ".md"}:
        path = path.with_suffix(".txt")
    try:
        path = path.resolve()
    except OSError as error:
        raise OSError("Could not write the transcript.") from error
    if path == source.resolve():
        raise ValueError("The transcript destination must differ from the audio file.")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text + ("" if text.endswith("\n") else "\n"), encoding="utf-8")
    return path


def _language_code(value):
    if value is None or value == "":
        return None
    if not isinstance(value, str):
        raise ValueError("Language must be a code such as it or en.")
    token = value.strip().replace("_", "-").split("-", 1)[0].lower()
    if not token or value.strip().lower() == "auto":
        return None
    if not (2 <= len(token) <= 3 and token.isalpha()):
        raise ValueError("Language must be a code such as it or en.")
    from faster_whisper.tokenizer import _LANGUAGE_CODES
    if token not in _LANGUAGE_CODES:
        raise ValueError(f"Unsupported speech language: {token}. Use a code such as it or en.")
    return token
