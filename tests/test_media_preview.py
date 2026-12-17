import base64
import io
import unittest
from unittest.mock import patch

from engine.media import _decode_data_uri
from engine.rendering import media_preview
from engine.rendering.__main__ import handle_request


class MediaPreviewTests(unittest.TestCase):
    def test_expired_conversion_reports_the_limit_without_partial_bytes(self):
        import av
        data = io.BytesIO()
        with av.open(data, 'w', format='wav') as output:
            track = output.add_stream('adpcm_ima_wav', rate=8000)
            track.layout = 'mono'
            frame = av.AudioFrame(format='s16', layout='mono', samples=4096)
            frame.planes[0].update(bytes(frame.planes[0].buffer_size))
            frame.sample_rate = 8000
            output.mux(track.encode(frame))
            output.mux(track.encode(None))
        with patch.object(media_preview, 'MAX_CONVERSION_SECONDS', 0):
            result = handle_request({'op': 'media_preview', 'extension': 'wav',
                                     'bytes': base64.b64encode(data.getvalue()).decode()})
        self.assertEqual(result, {'ok': True, 'kind': 'limited', 'noticeKey': media_preview.CONVERSION_LIMIT})

    def test_conversion_buffer_enforces_its_limit_including_after_seeks(self):
        output = media_preview._PreviewBuffer()
        with patch.object(media_preview, 'MAX_MEDIA_BYTES', 8):
            output.write(b'12345678')
            output.seek(2)
            output.write(b'ab')
            with self.assertRaises(media_preview.MediaPreviewError):
                output.write(b'12345')
            self.assertEqual(output.getvalue(), b'12ab5678')

    def test_audio_and_video_sidecars_keep_their_container_extensions(self):
        for mime, ext in [('audio/mp4', '.m4a'), ('video/mp4', '.mp4'), ('video/x-msvideo', '.avi'),
                          ('video/x-matroska', '.mkv'), ('video/quicktime', '.mov'), ('audio/x-flac', '.flac'),
                          ('video/vnd.avi', '.avi'), ('audio/x-aac', '.aac')]:
            with self.subTest(mime=mime):
                self.assertEqual(_decode_data_uri('data:' + mime + ';base64,YWJj'), {'ext': ext, 'bytes': b'abc'})
