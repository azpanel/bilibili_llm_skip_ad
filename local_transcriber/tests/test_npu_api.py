import asyncio
import importlib
import os
import shutil
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import patch

import httpx

from local_transcriber.jobs import JobManager


class NpuApiTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        with patch.dict(os.environ, {"BILI_TRANSCRIBER_DEVICE": "npu"}):
            self.api = importlib.import_module("local_transcriber.app")
            self.manager = JobManager()
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.sample = Path(self.temp.name) / "sample.wav"
        with wave.open(str(self.sample), "wb") as wav:
            wav.setnchannels(1)
            wav.setsampwidth(2)
            wav.setframerate(16000)
            wav.writeframes(b"\x00\x00" * 64000)
        self.patches = [patch.object(self.api, "manager", self.manager), patch.object(self.api, "TOKEN", "")]
        for item in self.patches:
            item.start()
            self.addCleanup(item.stop)
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.api.app), base_url="http://127.0.0.1")

    async def asyncTearDown(self):
        for job in list(self.manager.jobs.values()):
            await self.manager.cancel(job.id)
        await self.client.aclose()

    async def poll(self, job_id, status):
        for _ in range(200):
            response = await self.client.get(f"/v1/transcriptions/{job_id}")
            data = response.json()
            if data["status"] == status:
                return data
            if data["status"] == "failed":
                self.fail(data["error"])
            await asyncio.sleep(.01)
        self.fail(f"Job did not reach {status}")

    async def test_health_retains_original_contract(self):
        response = await self.client.get("/v1/health")
        self.assertEqual(response.status_code, 200)
        value = response.json()
        self.assertEqual(value["service"], "bilibili-local-transcriber")
        self.assertEqual(value["device"], "npu")
        self.assertEqual(value["backend"], "amd-whisper.cpp")
        self.assertFalse(value["initialized"])
        self.assertIn("model", value)

    async def test_submit_continue_query_and_cancel(self):
        backend = self.manager.transcriber._npu

        async def download(_url, destination, _progress):
            shutil.copyfile(self.sample, destination)

        async def transcribe(wav, language, progress):
            with wave.open(str(wav), "rb") as audio:
                self.assertEqual((audio.getframerate(), audio.getnchannels(), audio.getsampwidth()), (16000, 1, 2))
            await progress(1)
            return [{"start": 0.1, "end": .8, "text": "测试字幕"}]

        payload = {"requestId": "test-npu-api", "audio": {"urls": ["https://test.bilivideo.com/audio"]},
                   "video": {"duration": 4}, "options": {"language": "zh", "ranges": [{"start": 0, "end": 1}, {"start": 2, "end": 3}]}}
        with patch("local_transcriber.jobs.download_audio", side_effect=download), \
             patch.object(backend, "validate"), patch.object(backend, "run", side_effect=transcribe):
            response = await self.client.post("/v1/transcriptions", json=payload)
            self.assertEqual(response.status_code, 202)
            job_id = response.json()["jobId"]
            waiting = await self.poll(job_id, "awaiting_continue")
            self.assertEqual(len(waiting["completedRanges"]), 1)
            self.assertEqual((await self.client.post(f"/v1/transcriptions/{job_id}/continue")).status_code, 202)
            result = await self.poll(job_id, "completed")
            self.assertEqual([item["start"] for item in result["segments"]], [.1, 2.1])
            self.assertEqual(result["progress"], 100)
            await self.manager.jobs[job_id].task
            self.assertIsNone(self.manager.jobs[job_id].directory)

            response = await self.client.post("/v1/transcriptions", json=payload)
            job_id = response.json()["jobId"]
            await self.poll(job_id, "awaiting_continue")
            self.assertEqual((await self.client.delete(f"/v1/transcriptions/{job_id}")).status_code, 204)
            self.assertEqual((await self.client.get(f"/v1/transcriptions/{job_id}")).json()["status"], "cancelled")
            self.assertTrue(self.manager.jobs[job_id].task.done())
            self.assertIsNone(self.manager.jobs[job_id].directory)
