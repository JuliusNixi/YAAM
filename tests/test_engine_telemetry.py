"""Engine processes keep ONNX Runtime's telemetry off.

Silero VAD (faster-whisper) runs on ONNX Runtime. Its telemetry keeps a device
ID and a database under ~/Library/Application Support/Microsoft, or leaves
":memory:.ses" in the working folder and ".ses" in the temporary folder when
it cannot write there.
"""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


def run(code, cwd, **env):
    environment = {**os.environ, "PYTHONPATH": str(ROOT), **env}
    environment.pop("ORT_DISABLE_TELEMETRY", None)
    return subprocess.run([sys.executable, "-c", code], cwd=cwd, env=environment, capture_output=True, text=True,
                          timeout=120)


class OnnxTelemetryTests(unittest.TestCase):
    def test_the_engine_turns_it_off_unless_the_user_set_it(self):
        code = "import os, engine; print(os.environ['ORT_DISABLE_TELEMETRY'])"
        self.assertEqual(run(code, ROOT).stdout.strip(), "1")
        chosen = run("import os; os.environ['ORT_DISABLE_TELEMETRY'] = '0'; " + code.split("; ", 1)[1], ROOT)
        self.assertEqual(chosen.stdout.strip(), "0", chosen.stderr[-2000:])

    def test_voice_detection_leaves_no_file_behind(self):
        try:
            import faster_whisper.vad  # noqa: F401
            import onnxruntime  # noqa: F401
        except ImportError:
            self.skipTest("faster-whisper and onnxruntime are not installed")
        with tempfile.TemporaryDirectory(prefix="YAAM-ort-") as base:
            base = Path(base)
            home, work, temp = base / "home", base / "work", base / "tmp"
            for folder in (home / "Library", work, temp):
                folder.mkdir(parents=True)
            code = ("import engine, numpy as np\n"
                    "from faster_whisper.vad import get_speech_timestamps\n"
                    "print(get_speech_timestamps(np.zeros(16000, dtype=np.float32)))\n")
            result = run(code, work, HOME=str(home), TMPDIR=str(temp))
            self.assertEqual(result.returncode, 0, result.stderr[-2000:])
            self.assertEqual(result.stdout.strip(), "[]")
            left = sorted(str(path.relative_to(base)) for path in base.rglob("*") if not path.is_dir())
            self.assertEqual(left, [])


if __name__ == "__main__":
    unittest.main()
