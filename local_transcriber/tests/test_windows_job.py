import asyncio
import ctypes
from ctypes import wintypes
import os
import sys
import unittest


@unittest.skipUnless(os.name == "nt", "Windows Job Objects")
class WindowsJobTests(unittest.IsolatedAsyncioTestCase):
    async def test_parent_termination_kills_child(self):
        script = """
import subprocess, sys, time
from local_transcriber.windows_job import ProcessJob
job = ProcessJob()
child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'],
    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW)
job.assign(child.pid)
print(child.pid, flush=True)
time.sleep(60)
"""
        parent = await asyncio.create_subprocess_exec(sys.executable, '-c', script,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        api = ctypes.WinDLL('kernel32', use_last_error=True)
        api.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        api.OpenProcess.restype = wintypes.HANDLE
        api.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        api.WaitForSingleObject.restype = wintypes.DWORD
        api.CloseHandle.argtypes = [wintypes.HANDLE]
        handle = None
        try:
            line = await asyncio.wait_for(parent.stdout.readline(), 5)
            self.assertTrue(line, await parent.stderr.read() if parent.returncode is not None else '')
            handle = api.OpenProcess(0x00100000, False, int(line))  # SYNCHRONIZE
            self.assertTrue(handle)
            parent.kill()
            await parent.wait()
            self.assertEqual(await asyncio.to_thread(api.WaitForSingleObject, handle, 5000), 0)
        finally:
            if parent.returncode is None:
                parent.kill()
            await parent.communicate()
            if handle:
                api.CloseHandle(handle)
