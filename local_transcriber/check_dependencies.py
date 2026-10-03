"""Backend-specific launcher checks; never load a model or require a GPU driver."""
import importlib
import importlib.metadata
import os
from pathlib import Path
import sys


def check(device: str) -> None:
    for name in ("fastapi", "uvicorn", "imageio_ffmpeg", "truststore", "opencc", "rich", "httpx"):
        importlib.import_module(name)
    if device != "npu":
        importlib.import_module("faster_whisper")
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
