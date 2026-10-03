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
        self.addAsyncCleanup(self.backend.close)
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

    def fake_worker(self, mode="ok"):
        original = asyncio.create_subprocess_exec
        async def spawn(*args, **kwargs):
            self.assertIn("--bili-worker", args)
            return await original(sys.executable, str(Path(__file__).with_name("fake_npu_worker.py")), mode, **kwargs)
        return patch("local_transcriber.npu.asyncio.create_subprocess_exec", side_effect=spawn)

    async def test_run_progress_reuse_and_request_isolation(self):
        progress = AsyncMock()
        with self.fake_worker() as spawn:
            first = await self.backend.run(self.wav, "first", progress)
            process = self.backend._process
            second = await self.backend.run(self.wav, "second")
        self.assertEqual(spawn.call_count, 1)
        self.assertIs(self.backend._process, process)
        self.assertEqual(first[0]["text"], "first")
        self.assertEqual(second[0]["text"], "second")
        self.assertEqual([call.args[0] for call in progress.await_args_list], [1, 1, 2])
        self.assertTrue(self.backend.health()["initialized"])
        self.assertFalse(Path(str(self.wav.with_suffix(".npu")) + ".json").exists())
        await self.backend.close()
        self.assertIsNotNone(process.returncode)
        self.assertFalse(self.backend.health()["initialized"])

    async def test_errors_reap_worker(self):
        for mode in ("cpu", "old", "bad", "wrong_id", "error", "crash"):
            with self.subTest(mode=mode), self.fake_worker(mode):
                with self.assertRaises(TranscriptionError):
                    await self.backend.run(self.wav, "zh")
                self.assertIsNone(self.backend._process)
                self.assertIsNone(self.backend._directory)
                self.assertFalse(self.backend.initialized)

    async def test_run_timeout_message(self):
        for mode in ("startup_timeout", "hang"):
            with self.subTest(mode=mode), self.fake_worker(mode):
                self.backend.timeout = .25
                with self.assertRaisesRegex(TranscriptionError, "0.25"):
                    await self.backend.run(self.wav, "zh")
                self.assertIsNone(self.backend._process)

    async def test_cancel_then_restart(self):
        started = asyncio.Event()
        async def progress(seconds):
            started.set()
        with self.fake_worker("hang"):
            task = asyncio.create_task(self.backend.run(self.wav, "zh", progress))
            await asyncio.wait_for(started.wait(), 5)
            process = self.backend._process
            directory = Path(self.backend._directory.name)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        self.assertIsNotNone(process.returncode)
        self.assertFalse(directory.exists())
        with self.fake_worker():
            self.assertTrue(await self.backend.run(self.wav, "zh"))

    async def test_idle_release_restart_and_serial_requests(self):
        self.backend.idle_seconds = .05
        with self.fake_worker() as spawn:
            result = await asyncio.gather(self.backend.run(self.wav, "one"), self.backend.run(self.wav, "two"))
            self.assertEqual([v[0]["text"] for v in result], ["one", "two"])
            self.assertEqual(spawn.call_count, 1)
            process = self.backend._process
            await asyncio.sleep(.15)
            self.assertIsNotNone(process.returncode)
            self.assertFalse(self.backend.health()["initialized"])
            await self.backend.run(self.wav, "three")
            self.assertEqual(spawn.call_count, 2)

    async def test_request_arrives_while_idle_release_waits_for_lock(self):
        self.backend.idle_seconds = .02
        with self.fake_worker() as spawn:
            await self.backend.run(self.wav, "one")
            process = self.backend._process
            async with self.backend._lock:
                await asyncio.sleep(.05)
                request = asyncio.create_task(self.backend.run(self.wav, "two"))
                await asyncio.sleep(0)
            self.assertEqual((await request)[0]["text"], "two")
            self.assertIsNotNone(process.returncode)
            self.assertEqual(spawn.call_count, 2)

    async def test_cancellation_during_spawn_reaps_process(self):
        original = asyncio.create_subprocess_exec
        spawned, release = asyncio.Event(), asyncio.Event()
        processes = []
        async def spawn(*args, **kwargs):
            process = await original(sys.executable, str(Path(__file__).with_name("fake_npu_worker.py")), "ok", **kwargs)
            processes.append(process)
            spawned.set()
            await release.wait()
            return process
        with patch("local_transcriber.npu.asyncio.create_subprocess_exec", side_effect=spawn):
            task = asyncio.create_task(self.backend.run(self.wav, "zh"))
            await asyncio.wait_for(spawned.wait(), 5)
            task.cancel()
            await asyncio.sleep(.01)
            release.set()
            with self.assertRaises(asyncio.CancelledError):
                await task
        self.assertIsNotNone(processes[0].returncode)
        self.assertIsNone(self.backend._directory)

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
