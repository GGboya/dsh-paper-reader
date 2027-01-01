"""Local-only tests for next-volume prefetch lifecycle."""

import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import psutil

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "runtime"))
from dpr_volumes import NextVolume


class PrefetchTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.control = self.root / "control"
        self.control.touch()
        self.env = dict(
            os.environ,
            DPR_CONTROL=str(self.control),
            DPR_HEARTBEAT=str(self.root / "heartbeat"),
            DPR_CHECKPOINTS=folder.name,
            DPR_SOURCE_ID="abc",
            OPENAI_API_KEY="dummy",
        )
        self.main = psutil.Process()
        self.events = []
        self.job = NextVolume("doc.pdf", 100, 112, 3, 4096)
        self.addCleanup(self.job.close)

    def test_low_memory_then_cancel(self):
        with patch("psutil.virtual_memory") as ram, patch("subprocess.Popen") as spawn:
            ram.return_value = SimpleNamespace(available=800 * 1024**2)
            self.job.start(self.main, self.env, self.events.append)
            spawn.assert_not_called()
            self.assertEqual(self.events[-1]["state"], "waiting")
            ram.return_value = SimpleNamespace(available=3500 * 1024**2)
            self.job.retry_at = 0
            proc = spawn.return_value
            proc.pid = self.main.pid
            proc.poll.return_value = None
            self.job.start(self.main, self.env, self.events.append)
            self.job.start(self.main, self.env, self.events.append)
            spawn.assert_called_once()
            child = spawn.call_args.kwargs["env"]
            self.assertNotIn("OPENAI_API_KEY", child)
            self.assertEqual(
                (child["DPR_WARM_FIRST"], child["DPR_WARM_STOP"]), ("100", "112")
            )
            self.assertEqual(self.events[-1]["total"], 12)
            self.control.unlink()
            self.job.thread.join(timeout=3)
            self.assertFalse(self.job.thread.is_alive())
            proc.terminate.assert_called_once()
            self.assertEqual(self.events[-1]["state"], "stopped")
            proc.poll.return_value = 2

    def test_worker_failure_does_not_abort_translation(self):
        with (
            patch(
                "psutil.virtual_memory",
                return_value=SimpleNamespace(available=3000 * 1024**2),
            ),
            patch("subprocess.Popen", side_effect=OSError("test")),
        ):
            self.job.start(self.main, self.env, self.events.append)
            self.assertEqual(self.events[-1]["state"], "stopped")

    def test_tight_budget(self):
        self.job.budget = 1024
        with patch("subprocess.Popen") as spawn:
            self.job.start(self.main, self.env, self.events.append)
            spawn.assert_not_called()


if __name__ == "__main__":
    unittest.main()
