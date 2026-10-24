"""Real faster-whisper/PyAV decoding checks; no model downloads or GPU required."""
from array import array
import importlib.util
import io
import unittest
import wave

from local_transcriber.check_dependencies import check_audio_decoder


@unittest.skipUnless(importlib.util.find_spec("faster_whisper"), "requires faster-whisper")
class AudioDecodeTests(unittest.TestCase):
    def test_startup_decoder_check(self):
        check_audio_decoder()

    def test_pcm_wav_is_decoded_to_float_samples(self):
        from faster_whisper.audio import decode_audio

        audio = io.BytesIO()
        with wave.open(audio, "wb") as wav:
            wav.setnchannels(1)
            wav.setsampwidth(2)
            wav.setframerate(16000)
            wav.writeframes(array("h", [16384] * 1600).tobytes())
        audio.seek(0)
        decoded = decode_audio(audio)
        self.assertEqual(decoded.shape, (1600,))
        self.assertEqual(decoded.dtype.name, "float32")
        self.assertAlmostEqual(float(decoded.min()), 0.5)
        self.assertAlmostEqual(float(decoded.max()), 0.5)
