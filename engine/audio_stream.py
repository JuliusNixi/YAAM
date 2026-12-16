"""Bounded, local incremental dictation with a stable prefix and revisable tail.

Each request contains only NEW PCM WAV audio. Whisper receives a short rolling
window; word timestamps keep its overlapping context out of the committed text.
No audio leaves this process and neither raw audio nor transcripts are saved.
"""
import importlib
import re
import sys
import time
import wave
from contextlib import redirect_stdout
from dataclasses import dataclass, field

import numpy as np

asr = importlib.import_module("engine.audio_to_text")

_RATE = 16000
_MAX_SESSIONS = 4
_IDLE_SECONDS = 300
_MAX_TOTAL_SECONDS = 300
_MAX_CHUNK_SECONDS = 20
_WINDOW_SECONDS = 17
_MAX_MODEL_SECONDS = 20
_OVERLAP_SECONDS = 0.45
_TAIL_SECONDS = 1.5
_SESSIONS = {}


@dataclass
class _Session:
    language: str | None
    detected_language: str | None = None
    audio: object = field(default_factory=lambda: np.empty(0, dtype=np.float32))
    offset: float = 0.0
    received: int = 0
    sequence: int = -1
    committed: list = field(default_factory=list)
    pending: list = field(default_factory=list)
    committed_end: float = 0.0
    confirmed_speech_end: float = 0.0
    touched: float = field(default_factory=time.monotonic)
    backend: str = None
    device: str = None
    warnings: list = field(default_factory=list)


def transcribe_stream(payload):
    """Apply one ordered increment, finalize, or cancel an in-memory stream.

    Sequence errors never reset a session or silently accept missing audio. A
    failed inference discards the stream: callers must start a new recording.
    """
    if not isinstance(payload, dict):
        raise ValueError("A dictation request must be an object.")
    stream_id = payload.get("streamId")
    if not isinstance(stream_id, str) or not re.fullmatch(r"[A-Za-z0-9_.:-]{1,128}", stream_id):
        raise ValueError("Invalid dictation stream ID.")
    with asr._MODEL_LOCK, redirect_stdout(sys.stderr):
        now = time.monotonic()
        for expired in [key for key, item in _SESSIONS.items() if now - item.touched > _IDLE_SECONDS]:
            del _SESSIONS[expired]
        if payload.get("cancel") is True:
            _SESSIONS.pop(stream_id, None)
            return {"text": "", "streamId": stream_id, "cancelled": True, "final": True}
        sequence = payload.get("sequence")
        if isinstance(sequence, bool) or not isinstance(sequence, int) or sequence < 0:
            raise ValueError("Invalid dictation sequence number.")
        final = payload.get("final", False)
        if not isinstance(final, bool):
            raise ValueError("The dictation final flag must be boolean.")
        language = asr._language_code(payload.get("language"))
        session = _SESSIONS.get(stream_id)
        if session is None:
            if sequence != 0:
                raise ValueError("The dictation session has expired or restarted; start a new recording.")
            if len(_SESSIONS) >= _MAX_SESSIONS:
                raise ValueError("Too many active dictation sessions.")
        elif sequence != session.sequence + 1:
            raise ValueError("Out-of-order or duplicate dictation audio; no audio was accepted.")
        elif language != session.language:
            raise ValueError("The language cannot change during a recording.")
        source = payload.get("source")
        if source not in (None, ""):
            audio = _decode_chunk(source)
        elif final:
            audio = np.empty(0, dtype=np.float32)
        else:
            raise ValueError("A live dictation increment must contain new audio.")
        if session is None:
            session = _Session(language=language)
        if session.received + len(audio) > _MAX_TOTAL_SECONDS * _RATE:
            raise ValueError("The dictation recording has reached its five-minute limit.")
        _SESSIONS[stream_id] = session
        try:
            # Large backlogs are processed in bounded windows, never as an
            # ever-growing re-transcription of the full recording.
            start = 0
            while start < len(audio):
                capacity = _MAX_MODEL_SECONDS * _RATE - len(session.audio)
                chunk = audio[start:start + capacity]
                session.audio = np.concatenate((session.audio, chunk))
                session.received += len(chunk)
                _update(session, final=final and start + len(chunk) == len(audio))
                start += len(chunk)
            if final and not len(audio):
                # The latest hypothesis already covers every received sample.
                # No duplicate inference is needed when Stop has no new audio.
                _commit(session, len(session.pending))
            session.sequence = sequence
            session.touched = time.monotonic()
            result = {
                "text": _text(session.committed + session.pending),
                "committedText": _text(session.committed),
                "partialText": _text(session.pending),
                "streamId": stream_id, "sequence": sequence, "final": final,
                "language": session.language or session.detected_language, "model": asr._MODEL_NAME,
                "backend": session.backend, "device": session.device,
                "duration": round(session.received / _RATE, 3),
                "bufferDuration": round(len(session.audio) / _RATE, 3),
                "warnings": list(session.warnings),
            }
            result["noSpeech"] = not bool(result["text"])
            return result
        except Exception:
            _SESSIONS.pop(stream_id, None)
            raise
        finally:
            if final:
                _SESSIONS.pop(stream_id, None)


def _decode_chunk(source):
    """Read a bounded PCM WAV; reject compressed/cumulative recordings."""
    src = asr._resolve_source(source)
    if src.stat().st_size > _MAX_CHUNK_SECONDS * 96000 * 2 + 4096:
        raise ValueError("The dictation audio increment is too large.")
    try:
        with wave.open(str(src), "rb") as stream:
            sample_rate = stream.getframerate()
            if (stream.getnchannels() != 1 or stream.getsampwidth() != 2
                    or not 8000 <= sample_rate <= 96000 or stream.getcomptype() != "NONE"):
                raise ValueError("Dictation audio must be mono 16-bit PCM WAV at 8000–96000 Hz.")
            frames = stream.getnframes()
            if frames > _MAX_CHUNK_SECONDS * sample_rate:
                raise ValueError("The dictation audio increment exceeds 20 seconds.")
            data = stream.readframes(frames)
            if len(data) != frames * 2:
                raise ValueError("The dictation audio increment is incomplete.")
    except (wave.Error, EOFError) as error:
        raise ValueError("Could not decode the dictation WAV increment.") from error
    if sample_rate == _RATE:
        return np.frombuffer(data, dtype="<i2").astype(np.float32) / 32768.0
    from faster_whisper.audio import decode_audio
    # PyAV resamples in the Python process; no DSP or long work on the UI thread.
    return decode_audio(str(src), sampling_rate=_RATE)


def _speech_spans(audio):
    from faster_whisper.vad import VadOptions, get_speech_timestamps
    return get_speech_timestamps(
        audio, sampling_rate=_RATE,
        vad_options=VadOptions(threshold=0.4, min_speech_duration_ms=100,
                               min_silence_duration_ms=500, speech_pad_ms=300),
    )


def _recognize(audio, session, backend, device):
    # Reconsider short initial guesses until the transcript has a stable prefix.
    language = session.language or (session.detected_language if session.committed else None)
    if backend == "mlx-whisper":
        words, detected = asr._mlx_whisper(audio, language, timed=True)
    else:
        words, detected = asr._faster_whisper(audio, language, device=device, timed=True)
    if words:
        session.detected_language = detected
    return words


def _recognize_window(session, audio):
    backend, device, warnings = asr._select_backend()
    try:
        words = _recognize(audio, session, backend, device)
    except Exception as error:
        if device == "cpu":
            raise RuntimeError(f"Could not transcribe the dictation: {error}") from error
        warning = f"{backend}/{device} unavailable; using CPU: {error}"
        asr._FAILED_ACCELERATOR = warning
        warnings.append(warning)
        asr._discard_models()
        backend, device = "faster-whisper", "cpu"
        words = _recognize(audio, session, backend, device)
    session.backend, session.device = backend, device
    session.warnings = list(dict.fromkeys(session.warnings + warnings))
    return words


def _token(word):
    return re.sub(r"[^\w']", "", word["word"].casefold())


def _text(words):
    # Usually native words carry leading spaces. A new rolling window may start
    # without one; preserve punctuation while separating that word correctly.
    text = ""
    for word in words:
        part = word["word"]
        if (text and part and not text[-1].isspace() and not part[0].isspace()
                and part[0] not in ".,;:!?)]}’'" and text[-1] not in "([{’'"):
            text += " "
        text += part
    return text.strip()


def _commit(session, count):
    if count:
        accepted = session.pending[:count]
        session.committed.extend(accepted)
        session.committed_end = accepted[-1]["end"]
        session.pending = session.pending[count:]


def _trim(session, absolute_time):
    samples = min(len(session.audio), max(0, int(round((absolute_time - session.offset) * _RATE))))
    if samples:
        session.audio = session.audio[samples:].copy()
        session.offset += samples / _RATE


def _update(session, *, final):
    if not len(session.audio):
        return
    audio = asr._prepare_audio(session.audio)
    spans = _speech_spans(audio)
    if not spans:
        # Keep a short context before future speech, but never feed pure silence
        # to Whisper. Timestamp offsets still include the discarded silence.
        _trim(session, session.received / _RATE - _OVERLAP_SECONDS)
        if final:
            _commit(session, len(session.pending))
        return
    speech_start = session.offset + spans[0]["start"] / _RATE
    speech_end = session.offset + spans[-1]["end"] / _RATE
    end = session.received / _RATE
    if (not session.pending and session.committed
            and speech_end <= session.confirmed_speech_end + 0.05
            and speech_end <= end - 0.6):
        # The only VAD span belongs to words already fully confirmed. Consume
        # the following silence instead of decoding that overlap indefinitely.
        _trim(session, end - _OVERLAP_SECONDS)
        return
    words = []
    for item in _recognize_window(session, audio):
        word = {**item, "start": session.offset + item["start"], "end": session.offset + item["end"]}
        word["end"] = min(word["end"], end)
        # The overlap provides acoustic context only. A token whose midpoint
        # belongs to an already committed word cannot be appended again.
        if (word["end"] > session.committed_end + 0.04
                and (word["start"] + word["end"]) / 2 > session.committed_end):
            words.append(word)
    agreement = 0
    for old, new in zip(session.pending, words):
        if (_token(old) != _token(new) or abs(old["start"] - new["start"]) > 0.8
                or new["end"] > end - _TAIL_SECONDS):
            break
        agreement += 1
    session.pending = words
    if final:
        _commit(session, len(words))
        return
    # Normally local agreement commits words after two observations. At the
    # window bound, retain the newest six seconds for revision while accepting
    # the older hypothesis, so neither CPU use nor audio memory grow unbounded.
    if len(session.audio) / _RATE >= _WINDOW_SECONDS - 3:
        old_count = sum(word["end"] <= end - 6.0 for word in words)
        agreement = max(agreement, old_count)
    _commit(session, agreement)
    if agreement and not session.pending:
        session.confirmed_speech_end = speech_end
        if speech_end <= end - 0.6:
            _trim(session, end - _OVERLAP_SECONDS)
    _trim(session, session.committed_end - _OVERLAP_SECONDS)
    if len(session.audio) / _RATE > _WINDOW_SECONDS:
        # Never throw away speech that the recognizer could not timestamp.
        # Silence before the next detected speech span is safe to discard.
        _trim(session, speech_start - _OVERLAP_SECONDS)
    if len(session.audio) / _RATE > _WINDOW_SECONDS:
        raise RuntimeError("Speech could not be resolved within the live dictation window; start a new recording.")
