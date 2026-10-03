"""Installer patch migration integration checks, when the pinned checkout is available."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / '.local/amd-whisper'
REVISION = 'b40e6c836b18f9cde1c9ea6eeed3efb98dd798a6'


@unittest.skipUnless((SOURCE / '.git').exists() and shutil.which('powershell') and shutil.which('git'),
                     'requires Windows and the pinned AMD source checkout')
class SetupMigrationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='bili-setup-test-')
        self.addCleanup(self.temp.cleanup)
        self.source = Path(self.temp.name)
        self.git('init', '-q')
        self.git('config', 'core.autocrlf', 'false')
        for filename in ('examples/cli/CMakeLists.txt', 'examples/cli/cli.cpp',
                         'src/vitisai/whisper-vitisai-encoder.cpp', 'src/whisper.cpp'):
            content = subprocess.check_output(['git', '-C', str(SOURCE), 'show', f'{REVISION}:{filename}'])
            target = self.source / filename
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)
        self.git('add', '.')
        self.git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'fixture')
        self.head = self.git('rev-parse', 'HEAD').stdout.strip()

    def git(self, *args):
        return subprocess.run(['git', '-C', str(self.source), *args], check=True, capture_output=True, text=True)

    def setup_patch(self, success=True):
        setup = (ROOT / 'SetupNPU.ps1').read_text(encoding='utf-8')
        section = setup[setup.index('$changes ='):setup.index('$cmake =')]
        script = "$ErrorActionPreference='Stop'; $source=$env:BILI_TEST_SOURCE; $root=$env:BILI_TEST_ROOT; $revision=$env:BILI_TEST_HEAD;\n" + section
        completed = subprocess.run(['powershell', '-NoProfile', '-Command', script], capture_output=True,
                                   env=dict(os.environ, BILI_TEST_SOURCE=str(self.source), BILI_TEST_ROOT=str(ROOT), BILI_TEST_HEAD=self.head))
        self.assertEqual(completed.returncode == 0, success, completed.stderr.decode(errors='replace'))

    def test_clean_install_legacy_upgrade_and_idempotence(self):
        legacy = ROOT / 'local_transcriber/patches/amd-whisper-multi-output-v1.patch'
        self.git('apply', str(legacy))
        self.setup_patch()
        expected = self.git('diff', '--binary').stdout
        self.setup_patch()
        self.assertEqual(self.git('diff', '--binary').stdout, expected)
        # Only the disposable fixture checkout is restored.
        self.git('restore', '.')
        self.setup_patch()
        self.assertEqual(self.git('diff', '--binary').stdout, expected)

    def test_unknown_untracked_and_staged_changes_are_preserved(self):
        self.setup_patch()
        target = self.source / 'examples/cli/cli.cpp'
        content = target.read_bytes() + b'\n// custom edit\n'
        target.write_bytes(content)
        self.setup_patch(success=False)
        self.assertEqual(target.read_bytes(), content)
        self.git('add', 'examples/cli/cli.cpp')
        self.setup_patch(success=False)
        self.assertEqual(target.read_bytes(), content)

    def test_untracked_file_blocks_patch_reuse(self):
        self.setup_patch()
        target = self.source / 'custom.cpp'
        target.write_text('// preserve me\n')
        self.setup_patch(success=False)
        self.assertTrue(target.exists())
