"""Exercise Windows launcher environment recovery without installing dependencies."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]


@unittest.skipUnless(sys.platform == "win32", "requires the Windows batch launcher")
class LauncherTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="bili-launcher-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.venv = self.root / "local_transcriber" / ".venv"
        source = (ROOT / "StartAudioRecognition.bat").read_text(encoding="utf-8")
        # Stop at the dependency phase; retain the actual bootstrap and error handlers.
        bootstrap = source.split('set "REQUIREMENTS=', 1)[0]
        handlers = source[source.index("\n:python_not_found\n"):]
        (self.root / "StartAudioRecognition.bat").write_text(
            bootstrap + "exit /b 0\n" + handlers, encoding="utf-8"
        )

    def run_launcher(self, with_python=True):
        # Exclude the machine's py launcher and Store aliases for deterministic tests.
        paths = [str(Path(os.environ["SystemRoot"]) / "System32")]
        if with_python:
            paths.insert(0, str(Path(sys._base_executable).parent))
        return subprocess.run(
            [os.environ["COMSPEC"], "/d", "/c", "StartAudioRecognition.bat"],
            cwd=self.root, env=dict(os.environ, PATH=os.pathsep.join(paths)),
            input="", capture_output=True, text=True, timeout=60,
        )

    def make_venv(self, broken=False):
        subprocess.run([sys.executable, "-m", "venv", "--without-pip", str(self.venv)],
                       check=True, capture_output=True, timeout=30)
        (self.venv / "preserve-me.txt").write_text("old environment", encoding="utf-8")
        if broken:
            (self.venv / "pyvenv.cfg").write_text(
                f"home = {self.root / 'removed-python'}\n", encoding="utf-8"
            )

    def assert_usable(self):
        subprocess.run([str(self.venv / "Scripts" / "python.exe"), "-m", "pip", "--version"],
                       check=True, capture_output=True, timeout=10)

    def test_first_run_creates_environment(self):
        result = self.run_launcher()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assert_usable()

    def test_removed_base_python_is_backed_up_and_rebuilt(self):
        self.make_venv(broken=True)
        result = self.run_launcher()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assert_usable()
        backups = list((self.root / ".local" / "venv-backups").iterdir())
        self.assertEqual(len(backups), 1)
        self.assertEqual((backups[0] / "preserve-me.txt").read_text(), "old environment")
        self.assertFalse((self.venv / "preserve-me.txt").exists())

    def test_working_environment_is_reused_without_bootstrap_python(self):
        self.make_venv()
        result = self.run_launcher(with_python=False)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertTrue((self.venv / "preserve-me.txt").exists())
        self.assertFalse((self.root / ".local").exists())

    def test_missing_python_preserves_broken_environment(self):
        self.make_venv(broken=True)
        result = self.run_launcher(with_python=False)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("Python 3.10 or newer was not found", result.stdout)
        self.assertTrue((self.venv / "preserve-me.txt").exists())
        self.assertFalse((self.root / ".local").exists())
