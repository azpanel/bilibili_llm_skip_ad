"""AMD whisper.cpp adapter. The encoder uses NPU; decoding and VAD use CPU."""
from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import re
import subprocess
import wave
from collections import deque
from pathlib import Path

from .transcribe import TranscriptionError

logger = logging.getLogger("local_transcriber.npu")
ROOT = Path(__file__).resolve().parent.parent
PROGRESS = re.compile(r"whisper_print_progress_callback: progress\s*=\s*(\d+)%")


class NpuBackend:
    def __init__(self, model_name: str, beam_size: int, cpu_threads: int):
        self.cli = Path(os.getenv("BILI_TRANSCRIBER_NPU_CLI", str(ROOT / ".local/amd-whisper/build/bin/Release/whisper-cli.exe"))).resolve()
        self.model = Path(os.getenv("BILI_TRANSCRIBER_NPU_MODEL", str(ROOT / f"local_transcriber/models/ggml-{model_name}.bin"))).resolve()
        self.encoder = self.model.with_name(self.model.stem + "-encoder-vitisai.rai")
        self.vad = Path(os.getenv("BILI_TRANSCRIBER_NPU_VAD_MODEL", str(ROOT / "local_transcriber/models/ggml-silero-v6.2.0.bin"))).resolve()
        self.beam_size = max(1, beam_size)
        self.cpu_threads = cpu_threads
        self.timeout = float(os.getenv("BILI_TRANSCRIBER_NPU_TIMEOUT", "840"))
        if not math.isfinite(self.timeout) or self.timeout <= 0:
            raise TranscriptionError("BILI_TRANSCRIBER_NPU_TIMEOUT 必须为正数秒数")
        self.initialized = False

    def health(self) -> dict:
        missing = [str(path) for path in (self.cli, self.model, self.encoder, self.vad) if not path.is_file()]
        return {"backend": "amd-whisper.cpp", "device": "npu", "ready": os.name == "nt" and not missing,
                "initialized": self.initialized, "missing": missing}

    def validate(self):
        if os.name != "nt":
            raise TranscriptionError("AMD NPU 后端目前仅支持 Windows")
        missing = self.health()["missing"]
        if missing:
            raise TranscriptionError("NPU 文件缺失，请运行 SetupNPU.ps1：" + "；".join(missing))

    @staticmethod
    async def _stop(process):
        if process.returncode is None:
            try:
                process.kill()
            except ProcessLookupError:
                pass
        await process.communicate()

    async def _execute(self, command, *, timeout, on_line=None, cwd=None, env=None):
        process = await asyncio.create_subprocess_exec(
            *map(str, command), stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE,
            cwd=cwd, env=env, creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
        )
        tail = deque(maxlen=20)

        async def consume():
            while line := await process.stderr.readline():
                text = line.decode("utf-8", errors="replace").strip()
                tail.append(text[-1000:])
                if on_line:
                    await on_line(text)
            return await process.wait()

        try:
            code = await asyncio.wait_for(consume(), timeout)
            if code:
                raise TranscriptionError(f"进程退出码 {code}：" + "\n".join(tail)[-2000:])
        finally:
            # Reap before JobManager removes the job's WAV/JSON files on Windows.
            await self._stop(process)

    async def convert(self, command):
        try:
            await self._execute(command, timeout=600)
        except (OSError, asyncio.TimeoutError, TranscriptionError) as exc:
            raise TranscriptionError(f"FFmpeg 转码失败：{exc}") from exc

    async def run(self, wav_path: Path, language: str, progress=None) -> list[dict]:
        self.validate()
        with wave.open(str(wav_path), "rb") as audio:
            duration = audio.getnframes() / audio.getframerate()
        output = wav_path.with_suffix(".npu")
        result_path = Path(str(output) + ".json")
        result_path.unlink(missing_ok=True)
        command = [self.cli, "-m", self.model, "-f", wav_path, "-l", language or "auto",
                   "-bs", str(self.beam_size), "-oj", "-of", output, "-pp", "-ng",
                   "--vad", "-vm", self.vad, "-vsd", "500", "-vp", "200"]
        if self.cpu_threads > 0:
            command.extend(["-t", str(self.cpu_threads)])
        self.initialized = False
        last_seconds = 0.0

        async def on_line(line):
            nonlocal last_seconds
            if "Vitis AI model loaded" in line:
                self.initialized = True
                logger.info("AMD NPU 编码器初始化成功；解码器和 VAD 使用 CPU")
            match = PROGRESS.search(line)
            if match and progress:
                last_seconds = max(last_seconds, min(100, int(match[1])) * duration / 100)
                await progress(last_seconds)

        # The pinned backend supports an override; enforce the validated matching model.
        env = dict(os.environ, OVERRIDE_VITISAI_MODEL_PATH=str(self.encoder))
        try:
            await self._execute(command, timeout=self.timeout, on_line=on_line, cwd=wav_path.parent, env=env)
            if not self.initialized:
                raise TranscriptionError("未检测到 Vitis AI 初始化成功；请使用 SetupNPU.ps1 构建的 NPU 版本，禁止 CPU 回退")
            result = self.parse_result(result_path, duration)
            if progress:
                await progress(duration)
            return result
        except asyncio.TimeoutError as exc:
            raise TranscriptionError(f"NPU 转录超过 {self.timeout:g} 秒，进程已终止") from exc
        except OSError as exc:
            raise TranscriptionError(f"无法启动或读取 NPU 转录器，请用 NPU 启动脚本加载 FlexML 运行库：{exc}") from exc
        finally:
            result_path.unlink(missing_ok=True)

    @staticmethod
    def parse_result(path: Path, duration: float) -> list[dict]:
        from opencc import OpenCC
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
            entries = payload["transcription"]
            if not isinstance(entries, list):
                raise ValueError("transcription 必须为数组")
            converter = OpenCC("t2s")
            result = []
            for entry in entries:
                start = float(entry["offsets"]["from"]) / 1000
                end = float(entry["offsets"]["to"]) / 1000
                if not math.isfinite(start) or not math.isfinite(end) or start < 0 or end < start:
                    raise ValueError("无效时间戳")
                text = converter.convert(" ".join(entry["text"].split()))
                end = min(end, duration)
                if text and end > start:
                    result.append({"start": round(start, 3), "end": round(end, 3), "text": text})
            return result
        except (OSError, ValueError, KeyError, TypeError, AttributeError) as exc:
            raise TranscriptionError(f"NPU 转录结果无效：{exc}") from exc
