"""Generate one second of green video and/or a 440 Hz tone for the Electron players."""
import base64
import json
import math
import sys
from array import array
from pathlib import Path

import av


def sample(path, container_format, video_codec, audio_codec):
    with av.open(str(path), 'w', format=container_format) as output:
        if video_codec:
            video = output.add_stream(video_codec, rate=12)
            video.width, video.height = 160, 90
            video.pix_fmt = 'yuv422p10le' if video_codec == 'prores' else 'yuv420p'
        sound = output.add_stream(audio_codec, rate=48000)
        sound.layout = 'mono'
        for index in range(12):
            if video_codec:
                frame = av.VideoFrame(160, 90, 'yuv420p')
                for plane, value in zip(frame.planes, (81, 91, 81)):
                    plane.update(bytes([value]) * plane.buffer_size)
                frame.pts = index
                output.mux(video.encode(frame.reformat(format=video.pix_fmt)))
            samples = 4000
            frame = av.AudioFrame(format='s16', layout='mono', samples=samples)
            frame.sample_rate = 48000
            frame.pts = index * samples
            tone = array('h', (round(12000 * math.sin(2 * math.pi * 440 * t / 48000))
                               for t in range(frame.pts, frame.pts + samples)))
            frame.planes[0].update(tone.tobytes())
            output.mux(sound.encode(frame))
        if video_codec:
            output.mux(video.encode(None))
        output.mux(sound.encode(None))


if __name__ == '__main__':
    from engine.chat_isolation import chat_isolation
    from engine.chat_preview_mcp import publish_file
    from engine.chat_scope import build_chat_scope
    from engine.rendering.media_preview import MEDIA
    from engine.stream import Transcript, apply_codex_event
    from engine.rendering import render_output
    root, originals = (Path(arg).resolve() for arg in sys.argv[1:3])
    chat_id = sys.argv[3]
    fixtures = [
        ('baseline.mp3', 'mp3', None, 'libmp3lame'),
        ('pcm.WAV', 'wav', None, 'pcm_s16le'),
        ('compressed.wav', 'wav', None, 'adpcm_ima_wav'),
        ('raw.AAC', 'adts', None, 'aac'),
        ('lossless.FLAC', 'flac', None, 'flac'),
        ('apple.M4A', 'ipod', None, 'alac'),
        ('native.m4a', 'ipod', None, 'aac'),
        ('baseline.mp4', 'mp4', 'libx264', 'aac'),
        ('quicktime.MOV', 'mov', 'prores', 'pcm_s16le'),
        ('native.mov', 'mov', 'libx264', 'aac'),
        ('legacy.AVI', 'avi', 'mpeg4', 'pcm_s16le'),
        ('lossless.MKV', 'matroska', 'ffv1', 'flac'),
        ('native.WEBM', 'webm', 'libvpx', 'libopus'),
    ]
    results = []
    for name, fmt, video, audio in fixtures:
        target = originals / name
        sample(target, fmt, video, audio)
        scope = build_chat_scope({'conversationId': chat_id, 'sourceText': 'Play the attached file',
                                  'attachments': [{'path': str(target)}]}, root)
        with chat_isolation(scope):
            payload = publish_file(root, str(target))
            publication = {'type': 'mcp_tool_call', 'server': 'YAAM_file_preview_chat_sys', 'tool': 'show_file',
                           'result': {'content': [{'type': 'text', 'text': json.dumps(payload)}], 'structuredContent': payload}}
            media = {'mimeType': MEDIA[target.suffix[1:].lower()], 'blob': base64.b64encode(target.read_bytes()).decode()}
            resource = {'type': 'mcp_tool_call', 'server': 'fixture', 'tool': 'audio_video',
                        'result': {'content': [{'type': 'resource', 'resource': media}]}}
            item = {'name': name, 'video': bool(video)}
            for key, response in [('html', publication), ('resource', resource)]:
                transcript = Transcript()
                apply_codex_event(transcript, {'type': 'item.completed', 'item': response}, {}, cwd=str(root))
                transcript.close()
                item[key] = render_output(transcript.answer_text())
            results.append(item)
    print(json.dumps(results))
