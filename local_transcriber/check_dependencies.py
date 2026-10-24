"""Backend-specific launcher checks; never load a model or require a GPU driver."""
import importlib
import importlib.metadata
import io
import os
from pathlib import Path
import sys
import wave


def check_audio_decoder() -> None:
    """Exercise the same decoding path as transcription without loading a model."""
    audio = io.BytesIO()
    with wave.open(audio, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(16000)
        wav.writeframes(bytes(3200))
    audio.seek(0)
    try:
        importlib.import_module("faster_whisper.audio").decode_audio(audio)
    except Exception as exc:
        raise RuntimeError(f"Audio decoder is incompatible: {exc}. "
                           "Reinstall local_transcriber/requirements-cpu.txt.") from exc


def check(device: str) -> None:
    for name in ("fastapi", "uvicorn", "imageio_ffmpeg", "truststore", "opencc", "rich", "httpx"):
        importlib.import_module(name)
    if device != "npu":
        importlib.import_module("faster_whisper")
        check_audio_decoder()
    if device == "cuda":
        for package, dll in (("nvidia-cublas-cu12", "cublas64_12.dll"),
                             ("nvidia-cudnn-cu12", "cudnn64_9.dll")):
            dist = importlib.metadata.distribution(package)
            if not any(Path(str(file)).name == dll and Path(dist.locate_file(file)).is_file()
                       for file in dist.files or ()):
                raise RuntimeError(f"{package}: missing {dll}")


if __name__ == "__main__":
    try:
        check(os.getenv("BILI_TRANSCRIBER_DEVICE", "cuda"))
    except Exception as exc:
        print(f"Dependency check failed: {exc}", file=sys.stderr)
        sys.exit(1)
