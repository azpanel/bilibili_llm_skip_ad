import importlib.metadata
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

from local_transcriber.check_dependencies import check, check_audio_decoder


class DependencyTests(unittest.TestCase):
    def test_incompatible_audio_decoder_fails_cpu_and_cuda_checks(self):
        for device in ("cpu", "cuda"):
            with self.subTest(device=device), patch("importlib.import_module") as imports:
                imports.return_value.decode_audio.side_effect = TypeError(
                    "open() got an unexpected keyword argument 'metadata_errors'"
                )
                with self.assertRaisesRegex(RuntimeError, "Audio decoder is incompatible.*metadata_errors"):
                    check(device)

    def test_decoder_check_passes_a_real_wav_stream(self):
        import wave

        with patch("importlib.import_module") as imports:
            check_audio_decoder()
            audio = imports.return_value.decode_audio.call_args.args[0]
            audio.seek(0)
            with wave.open(audio, "rb") as wav:
                self.assertEqual(wav.getframerate(), 16000)
                self.assertEqual(wav.getnchannels(), 1)
                self.assertEqual(wav.getnframes(), 1600)

    def test_cpu_and_npu_do_not_require_nvidia(self):
        for device in ("cpu", "npu"):
            with self.subTest(device=device), patch("importlib.import_module") as imports, \
                 patch.object(importlib.metadata, "distribution") as distribution:
                check(device)
                distribution.assert_not_called()
                self.assertEqual(any(c.args[0] == "faster_whisper" for c in imports.call_args_list), device == "cpu")

    def test_cpu_install_cannot_pass_cuda_check(self):
        with patch("importlib.import_module"), patch.object(importlib.metadata, "distribution", side_effect=importlib.metadata.PackageNotFoundError):
            with self.assertRaises(importlib.metadata.PackageNotFoundError):
                check("cuda")

    def test_cuda_requires_both_dlls_on_disk(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            def distribution(name):
                dll = "cublas64_12.dll" if "cublas" in name else "cudnn64_9.dll"
                return Mock(files=[Path(dll)], locate_file=lambda file: root / file)
            with patch("importlib.import_module"), patch.object(importlib.metadata, "distribution", side_effect=distribution):
                (root / "cublas64_12.dll").touch()
                with self.assertRaisesRegex(RuntimeError, "cudnn64_9.dll"):
                    check("cuda")
                (root / "cudnn64_9.dll").touch()
                check("cuda")
