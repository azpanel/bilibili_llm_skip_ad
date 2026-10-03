"""AMD whisper.cpp adapter. The encoder uses NPU; decoding and VAD use CPU."""
from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import subprocess
import wave
import tempfile
import uuid
from contextlib import suppress
from collections import deque
from pathlib import Path

from .transcribe import TranscriptionError

logger = logging.getLogger("local_transcriber.npu")
ROOT = Path(__file__).resolve().parent.parent
IDLE_SECONDS = 300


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
        self._process = None
        self._process_job = None
        self._stderr_task = None
        self._idle_task = None
        self._directory = None
        self._lock = asyncio.Lock()
        self._tail = deque(maxlen=20)
        self.idle_seconds = IDLE_SECONDS

    def health(self) -> dict:
        missing = [str(path) for path in (self.cli, self.model, self.encoder, self.vad) if not path.is_file()]
        return {"backend": "amd-whisper.cpp", "device": "npu", "ready": os.name == "nt" and not missing,
                "initialized": self.initialized and self._process is not None and self._process.returncode is None, "missing": missing}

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

    async def _read_stderr(self, process):
        # Chunk reads also tolerate native diagnostics without newlines.
        while chunk := await process.stderr.read(4096):
            self._tail.append(chunk.decode("utf-8", errors="replace"))

    async def _event(self):
        line = await self._process.stdout.readline()
        if not line:
            await self._process.wait()
            if self._stderr_task:
                await self._stderr_task
            raise TranscriptionError("NPU worker 已退出；请重新运行 SetupNPU.ps1 更新后端。" + "".join(self._tail)[-2000:])
        try:
            event = json.loads(line)
            if not isinstance(event, dict) or event.get("version") != 1:
                raise ValueError("unsupported protocol")
            return event
        except (ValueError, TypeError) as exc:
            raise TranscriptionError("NPU worker 协议无效；请重新运行 SetupNPU.ps1") from exc

    async def _start(self):
        if self._process is not None and self._process.returncode is None:
            return
        await self._shutdown()
        from .windows_job import ProcessJob
        self._directory = tempfile.TemporaryDirectory(prefix="bili-npu-worker-")
        self._process_job = ProcessJob()
        self._tail.clear()
        command = [self.cli, "--bili-worker", "-m", self.model, "-bs", str(self.beam_size),
                   "-ng", "--vad", "-vm", self.vad, "-vsd", "500", "-vp", "200"]
        if self.cpu_threads > 0:
            command.extend(["-t", str(self.cpu_threads)])
        spawn = asyncio.create_task(asyncio.create_subprocess_exec(
            *map(str, command), stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE, cwd=self._directory.name,
            env=dict(os.environ, OVERRIDE_VITISAI_MODEL_PATH=str(self.encoder)),
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
        ))
        try:
            self._process = await asyncio.shield(spawn)
        except asyncio.CancelledError:
            # Obtain ownership even if cancellation arrives during process creation.
            self._process = await spawn
            self._stderr_task = asyncio.create_task(self._read_stderr(self._process))
            raise
        self._stderr_task = asyncio.create_task(self._read_stderr(self._process))
        self._process_job.assign(self._process.pid)
        event = await self._event()
        if event.get("type") != "ready" or event.get("npu") is not True:
            raise TranscriptionError("未检测到 Vitis AI 初始化成功；请重新运行 SetupNPU.ps1，禁止 CPU 回退")
        self.initialized = True
        logger.info("AMD NPU 编码器初始化成功；模型将在空闲 5 分钟后释放")

    async def _shutdown(self):
        self.initialized = False
        process = self._process
        if self._process_job:
            self._process_job.close()
            self._process_job = None
        if process:
            if process.returncode is None:
                with suppress(ProcessLookupError):
                    process.kill()
            if process.stdin:
                process.stdin.close()
            # Drain stdout without racing the independent stderr reader.
            await process.stdout.read()
            await process.wait()
        if self._stderr_task:
            await self._stderr_task
        self._process = self._stderr_task = None
        if self._directory:
            self._directory.cleanup()
            self._directory = None

    async def _cancel_idle(self):
        if self._idle_task:
            self._idle_task.cancel()
            with suppress(asyncio.CancelledError):
                await self._idle_task
            self._idle_task = None

    async def _expire_idle(self):
        await asyncio.sleep(self.idle_seconds)
        async with self._lock:
            await self._shutdown()
            logger.info("NPU worker 空闲超时，已释放模型")

    async def close(self):
        async with self._lock:
            await self._cancel_idle()
            await self._shutdown()

    async def run(self, wav_path: Path, language: str, progress=None) -> list[dict]:
        self.validate()
        with wave.open(str(wav_path), "rb") as audio:
            duration = audio.getnframes() / audio.getframerate()
        result_path = Path(str(wav_path.with_suffix(".npu")) + ".json")
        async with self._lock:
            await self._cancel_idle()
            result_path.unlink(missing_ok=True)
            request_id = uuid.uuid4().hex

            async def request():
                await self._start()
                payload = {"version": 1, "id": request_id, "wav": str(wav_path.resolve()),
                           "language": language or "auto", "result": str(result_path.resolve())}
                self._process.stdin.write((json.dumps(payload, ensure_ascii=True) + "\n").encode("utf-8"))
                await self._process.stdin.drain()
                last_seconds = 0.0
                while True:
                    event = await self._event()
                    if event.get("id") != request_id:
                        raise TranscriptionError("NPU worker 返回了不匹配的请求 ID")
                    kind = event.get("type")
                    if kind == "progress":
                        percent = event.get("progress")
                        if not isinstance(percent, (float, int)) or not math.isfinite(percent) or not 0 <= percent <= 100:
                            raise TranscriptionError("NPU worker 返回了无效进度")
                        last_seconds = max(last_seconds, percent * duration / 100)
                        if progress:
                            await progress(last_seconds)
                    elif kind == "result":
                        return self.parse_result(result_path, duration)
                    elif kind == "error":
                        raise TranscriptionError(f"NPU worker 识别失败：{event.get('message', '')}")
                    else:
                        raise TranscriptionError("NPU worker 返回了未知事件")

            try:
                result = await asyncio.wait_for(request(), self.timeout)
                if progress:
                    await progress(duration)
                return result
            except BaseException as exc:
                # Cleanup must finish before JobManager deletes files, including on cancellation.
                cleanup = asyncio.create_task(self._shutdown())
                try:
                    await asyncio.shield(cleanup)
                except asyncio.CancelledError:
                    await cleanup
                if isinstance(exc, asyncio.TimeoutError):
                    raise TranscriptionError(f"NPU 转录超过 {self.timeout:g} 秒，进程已终止") from exc
                if isinstance(exc, OSError):
                    raise TranscriptionError(f"无法启动或读取 NPU 转录器，请用 NPU 启动脚本加载 FlexML 运行库：{exc}") from exc
                raise
            finally:
                result_path.unlink(missing_ok=True)
                if self._process is not None:
                    self._idle_task = asyncio.create_task(self._expire_idle())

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
