"""Cache checks need only the standard library; no CUDA or PyTorch required."""
import hashlib
import importlib.util
import json
from pathlib import Path
import struct
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location("train_gpu", Path(__file__).resolve().parents[1] / "scripts" / "train_gpu.py")
TRAINER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(TRAINER)


class CacheChecks(unittest.TestCase):
    def make_cache(self, directory):
        path = Path(directory) / "positions.cache"
        records = b"".join(struct.pack("<H136HfBB", 1, 320, *([783] * 135), 0.5, flag, 0) for flag in [0, 1])
        path.write_bytes(records)
        metadata = {"format": "chess-value-training-v1", "featureSpec": TRAINER.FEATURE_SPEC,
                    "featureCount": 783, "featureSlots": 136, "recordBytes": 280, "cpScale": 400,
                    "trainPositions": 1, "validationPositions": 1, "records": 2,
                    "cacheSha256": hashlib.sha256(records).hexdigest()}
        Path(str(path) + ".meta.json").write_text(json.dumps(metadata), encoding="utf-8")
        return path, metadata

    def test_cache_layout_and_checksum(self):
        with tempfile.TemporaryDirectory(prefix="chess-gpu-python-") as directory:
            path, metadata = self.make_cache(directory)
            self.assertEqual(TRAINER.cache_metadata(path), metadata)
            changed = bytearray(path.read_bytes())
            changed[2] ^= 1
            path.write_bytes(changed)
            with self.assertRaisesRegex(ValueError, "checksum"):
                TRAINER.cache_metadata(path)

    def test_partial_cache_is_rejected(self):
        with tempfile.TemporaryDirectory(prefix="chess-gpu-python-") as directory:
            path, _ = self.make_cache(directory)
            path.write_bytes(path.read_bytes()[:-1])
            with self.assertRaisesRegex(ValueError, "size"):
                TRAINER.cache_metadata(path)

    def test_incompatible_features_are_rejected(self):
        with tempfile.TemporaryDirectory(prefix="chess-gpu-python-") as directory:
            path, metadata = self.make_cache(directory)
            metadata["featureSpec"] = "wrong-encoder"
            Path(str(path) + ".meta.json").write_text(json.dumps(metadata), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Incompatible"):
                TRAINER.cache_metadata(path)


if __name__ == "__main__":
    unittest.main()
