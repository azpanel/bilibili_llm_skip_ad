import asyncio
import json
import os
import sys
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import AsyncMock, patch

from local_transcriber.npu import NpuBackend
from local_transcriber.transcribe import Transcriber, TranscriptionError


class NpuTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix="bili npu test ")
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.backend = NpuBackend("small", 1, 2)
        for attr, filename in (("cli", "whisper-cli.exe"), ("model", "ggml-small.bin"),
                               ("encoder", "ggml-small-encoder-vitisai.rai"), ("vad", "vad.bin")):
            path = self.root / filename
            path.touch()
            setattr(self.backend, attr, path)
        self.wav = self.root / "中文 音频.wav"
        with wave.open(str(self.wav), "wb") as wav:
            wav.setnchannels(1)
            wav.setsampwidth(2)
            wav.setframerate(16000)
            wav.writeframes(b"\x00\x00" * 32000)

    def write_result(self, entries):
        path = self.root / "result.json"
        path.write_text(json.dumps({"transcription": entries}), encoding="utf-8")
        return path

    def test_parse_chinese_milliseconds_and_clip(self):
        path = self.write_result([
            {"offsets": {"from": 250, "to": 999}, "text": "  臺灣\n測試  "},
            {"offsets": {"from": 1000, "to": 2200}, "text": "結束"},
            {"offsets": {"from": 1500, "to": 1600}, "text": "  "},
        ])
        self.assertEqual(self.backend.parse_result(path, 2), [
            {"start": .25, "end": .999, "text": "台湾 测试"},
            {"start": 1.0, "end": 2, "text": "结束"},
        ])

    def test_silence_and_invalid_output(self):
        self.assertEqual(self.backend.parse_result(self.write_result([]), 2), [])
        for contents in ('not json', '{}', '{"transcription": {}}',
                         '{"transcription": [{"offsets":{"from":0,"to":NaN},"text":"x"}]}'):
            path = self.root / "bad.json"
            path.write_text(contents, encoding="utf-8")
            with self.subTest(contents=contents), self.assertRaises(TranscriptionError):
                self.backend.parse_result(path, 2)
        with self.assertRaises(TranscriptionError):
            self.backend.parse_result(self.root / "missing.json", 2)

    def test_missing_assets_not_ready(self):
        self.backend.encoder.unlink()
        self.assertFalse(self.backend.health()["ready"])
        with self.assertRaisesRegex(TranscriptionError, "文件缺失"):
            self.backend.validate()

    async def test_run_progress_and_real_npu_marker(self):
        result_path = Path(str(self.wav.with_suffix(".npu")) + ".json")
        progress = AsyncMock()

        async def execute(command, **kwargs):
            self.assertEqual(command[command.index("-f") + 1], self.wav)
            self.assertEqual(command[command.index("-l") + 1], "zh")
            self.assertIn("--vad", command)
            self.assertEqual(kwargs["env"]["OVERRIDE_VITISAI_MODEL_PATH"], str(self.backend.encoder))
            await kwargs["on_line"]("whisper_init_state: Vitis AI model loaded")
            await kwargs["on_line"]("whisper_print_progress_callback: progress = 50%")
            await kwargs["on_line"]("whisper_print_progress_callback: progress = 20%")
            result_path.write_text('{"transcription": []}', encoding="utf-8")

        with patch.object(self.backend, "_execute", side_effect=execute):
            self.assertEqual(await self.backend.run(self.wav, "zh", progress), [])
        self.assertEqual([call.args[0] for call in progress.await_args_list], [1, 1, 2])
        self.assertTrue(self.backend.initialized)
        self.assertFalse(result_path.exists())

    async def test_cpu_binary_is_rejected(self):
        with patch.object(self.backend, "_execute", new_callable=AsyncMock):
            with self.assertRaisesRegex(TranscriptionError, "Vitis AI"):
                await self.backend.run(self.wav, "zh")

    async def test_run_timeout_message(self):
        with patch.object(self.backend, "_execute", side_effect=asyncio.TimeoutError):
            with self.assertRaisesRegex(TranscriptionError, "进程已终止"):
                await self.backend.run(self.wav, "zh")

    async def test_range_offset_applied_once_without_loading_cuda(self):
        with patch("local_transcriber.transcribe._configure_cuda_dlls") as cuda:
            transcriber = Transcriber(device="npu")
        cuda.assert_not_called()
        transcriber._npu = self.backend
        with patch.object(self.backend, "convert", new_callable=AsyncMock), \
             patch.object(self.backend, "run", return_value=[{"start": .25, "end": 1, "text": "测试"}]), \
             patch.object(transcriber, "_conversion_command", return_value=["ffmpeg"]):
            result = await transcriber.run(self.wav, self.wav, start=20, end=22)
        self.assertEqual(result, [{"start": 20.25, "end": 21, "text": "测试"}])

    async def test_subprocess_error_includes_diagnostic(self):
        with self.assertRaisesRegex(TranscriptionError, "runtime missing"):
            await self.backend._execute([sys.executable, "-c", "import sys; print('runtime missing',file=sys.stderr); sys.exit(2)"], timeout=5)

    async def test_cancellation_and_timeout_reap_real_process(self):
        for cancel in (False, True):
            with self.subTest(cancel=cancel):
                started = asyncio.Event()
                processes = []
                original = asyncio.create_subprocess_exec

                async def spawn(*args, **kwargs):
                    process = await original(*args, **kwargs)
                    processes.append(process)
                    return process

                async def on_line(line):
                    started.set()

                with patch("local_transcriber.npu.asyncio.create_subprocess_exec", side_effect=spawn):
                    task = asyncio.create_task(self.backend._execute(
                        [sys.executable, "-c", "import sys,time; print('ready',file=sys.stderr,flush=True); time.sleep(60)"],
                        timeout=5 if cancel else .5, on_line=on_line))
                    if cancel:
                        await asyncio.wait_for(started.wait(), 5)
                        task.cancel()
                    with self.assertRaises(asyncio.CancelledError if cancel else asyncio.TimeoutError):
                        await task
                self.assertIsNotNone(processes[0].returncode)

    def test_cpu_default_and_invalid_device(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertEqual(Transcriber(device="cpu").compute_type, "int8")
        with self.assertRaises(TranscriptionError):
            Transcriber(device="unknown")


if __name__ == "__main__":
    unittest.main()
