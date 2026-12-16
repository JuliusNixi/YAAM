"""YAAM workflow engine: interprets and executes project workflow JSON."""
import os

# Silero VAD (faster-whisper) runs on ONNX Runtime, whose telemetry keeps a
# device ID under ~/Library/Application Support/Microsoft, or leaves
# ":memory:.ses" in the working folder when it cannot write there. Every
# engine process turns it off, unless the user set it.
os.environ.setdefault("ORT_DISABLE_TELEMETRY", "1")
