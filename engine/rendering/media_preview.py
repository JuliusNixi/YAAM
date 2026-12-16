"""Prepare authorized media bytes for Chromium without opening the source path."""
import io
import time
from fractions import Fraction


MEDIA = {
    'mp3': 'audio/mpeg', 'wav': 'audio/wav', 'aac': 'audio/aac', 'flac': 'audio/flac',
    'm4a': 'audio/mp4', 'ogg': 'audio/ogg', 'mp4': 'video/mp4', 'mov': 'video/quicktime',
    'avi': 'video/x-msvideo', 'mkv': 'video/x-matroska', 'webm': 'video/webm',
}
_DEMUXER = {'wav': 'wav', 'aac': 'aac', 'm4a': 'mov', 'mp4': 'mov', 'mov': 'mov',
            'avi': 'avi', 'mkv': 'matroska', 'webm': 'matroska'}
MAX_MEDIA_BYTES = 32 * 1024 * 1024
MAX_CONVERSION_SECONDS = 22
NEEDS_PYAV = 'This media needs PyAV for playback. Install PyAV in the YAAM Python environment or open the original file.'
DECODE_ERROR = 'This media could not be decoded. Open or save the original file.'
CONVERSION_LIMIT = 'Media conversion exceeded the preview limit. Open or save the original file.'


class MediaPreviewError(ValueError):
    pass


class _PreviewBuffer(io.BytesIO):
    def write(self, data):
        if self.tell() + len(data) > MAX_MEDIA_BYTES:
            raise MediaPreviewError(CONVERSION_LIMIT)
        return super().write(data)


def _deny_external_io(*_):
    raise MediaPreviewError(DECODE_ERROR)


def _native(extension, video, audio):
    audio_codec = audio.codec_context.name if audio else ''
    aac_lc = audio_codec == 'aac' and audio.codec_context.profile == 'LC'
    if extension == 'aac':
        return aac_lc
    if extension == 'wav':
        return audio_codec in {'pcm_u8', 'pcm_s16le', 'pcm_s24le', 'pcm_s32le', 'pcm_f32le'}
    if extension == 'webm':
        return (not video or video.codec_context.name in {'vp8', 'vp9', 'av1'}) and audio_codec in {'', 'vorbis', 'opus'}
    if extension in {'mp4', 'm4a', 'mov'}:
        h264 = video and video.codec_context.name == 'h264' and video.codec_context.pix_fmt in {'yuv420p', 'yuvj420p'}
        return (not video or h264) and (not audio or aac_lc)
    return False


def _convert(av, source, video, audio):
    destination = _PreviewBuffer()
    deadline = time.monotonic() + MAX_CONVERSION_SECONDS
    with av.open(destination, 'w', format='mp4') as output:
        tracks = {}
        if video:
            width, height = video.codec_context.width, video.codec_context.height
            if min(width, height) < 1 or width * height > 40_000_000:
                raise MediaPreviewError(CONVERSION_LIMIT)
            rate = video.average_rate or Fraction(30)
            encoded = output.add_stream('libx264', rate=min(max(1, rate), 120))
            scale = min(1, 1280 / max(width, height))
            encoded.width = max(2, round(width * scale / 2) * 2)
            encoded.height = max(2, round(height * scale / 2) * 2)
            encoded.pix_fmt = 'yuv420p'
            encoded.codec_context.time_base = Fraction(1, 90000)
            encoded.codec_context.thread_count = 2
            encoded.options = {'preset': 'ultrafast', 'crf': '23'}
            if video.sample_aspect_ratio:
                encoded.codec_context.sample_aspect_ratio = video.sample_aspect_ratio
            tracks[video.index] = encoded
        if audio:
            encoded = output.add_stream('aac', rate=48000)
            encoded.layout = 'mono' if audio.codec_context.channels == 1 else 'stereo'
            encoded.bit_rate = 128000
            tracks[audio.index] = encoded
        streams = [stream for stream in (video, audio) if stream]
        for stream in streams:
            stream.codec_context.thread_count = 2
        origin = Fraction(source.start_time or 0, av.time_base)
        for packet in source.demux(streams):
            encoded = tracks[packet.stream.index]
            for frame in packet.decode():
                if time.monotonic() > deadline:
                    raise MediaPreviewError(CONVERSION_LIMIT)
                if frame.pts is not None and frame.time_base:
                    frame.pts -= round(origin / frame.time_base)
                if packet.stream.type == 'video':
                    frame = frame.reformat(width=encoded.width, height=encoded.height, format=encoded.pix_fmt)
                    frame.pict_type = 0
                output.mux(encoded.encode(frame))
        for encoded in tracks.values():
            output.mux(encoded.encode(None))
    return ('video/mp4' if video else 'audio/mp4'), destination.getvalue()


def playback(extension, data):
    """Keep compatible streams intact, including H.264 MOV with its MP4 playback MIME."""
    mime = 'video/mp4' if extension == 'mov' else MEDIA[extension]
    if not 0 < len(data) <= MAX_MEDIA_BYTES:
        raise MediaPreviewError(CONVERSION_LIMIT)
    if extension not in _DEMUXER:
        return mime, data, DECODE_ERROR
    try:
        import av
    except (ImportError, OSError):
        if extension in {'avi', 'mkv'}:
            raise MediaPreviewError(NEEDS_PYAV) from None
        return mime, data, NEEDS_PYAV
    try:
        with av.open(io.BytesIO(data), format=_DEMUXER[extension], io_open=_deny_external_io,
                     options={'protocol_whitelist': 'pipe', 'max_pixels': '40000000'},
                     metadata_errors='replace') as source:
            # AV_DISPOSITION_ATTACHED_PIC marks album art, not moving video.
            video = next((s for s in source.streams.video if not (int(getattr(s, 'disposition', 0)) & 0x400)), None)
            if mime.startswith('audio/'):
                video = None
            audio = next(iter(source.streams.audio), None)
            if not (video or audio):
                raise MediaPreviewError(DECODE_ERROR)
            if _native(extension, video, audio):
                return mime, data, DECODE_ERROR
            mime, data = _convert(av, source, video, audio)
            return mime, data, DECODE_ERROR
    except MediaPreviewError:
        raise
    except (OSError, ValueError, RuntimeError) as error:
        raise MediaPreviewError(DECODE_ERROR) from error
