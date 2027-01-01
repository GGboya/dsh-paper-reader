"""Offline failure handling, removal and document isolation. No remote calls."""

import json
import sqlite3
from unittest.mock import patch
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "runtime"))
from dpr_resume import Checkpoints, Lane, Pool, ReplayError, open_replay


class Error(Exception):
    def __init__(self, code):
        self.status_code = code
        self.response = SimpleNamespace(headers={"retry-after": "6"})


class Scheduler(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.control = self.root / "job.json"
        self.control.write_text(json.dumps({"revision": "one", "entries": []}))
        self.events = []
        self.pool = Pool(self.control, None, "main", 2, self.events.append)
        self.pool.refresh()
        self.alt = Lane("alt", "second", object(), 3, 1)
        self.pool.lanes.append(self.alt)

    def test_replay_contention(self):
        busy = sqlite3.OperationalError("busy")
        busy.sqlite_errorcode = sqlite3.SQLITE_BUSY
        busy.sqlite_errorname = "SQLITE_BUSY"
        args = (self.root / "archive.sqlite", "doc", 250, 300, False, None)
        with patch("dpr_resume.time.sleep"), patch("dpr_resume.Replay", side_effect=[busy, "opened"]):
            self.assertEqual(open_replay(*args), "opened")
        with patch("dpr_resume.time.sleep"), patch("dpr_resume.Replay", side_effect=busy) as replay:
            with self.assertRaisesRegex(ReplayError, "占用.*SQLITE_BUSY"):
                open_replay(*args)
            self.assertEqual(replay.call_count, 3)
        args[0].write_bytes(b"not a database" * 100)
        with self.assertRaisesRegex(ReplayError, "格式异常.*SQLITE_NOTADB"):
            open_replay(*args)
        with self.assertRaisesRegex(ReplayError, "只读.*SQLITE_CANTOPEN"):
            open_replay(self.root / "missing.sqlite", "doc", 0, 1, True, None)

    def test_limits_and_meter(self):
        self.pool.plan.update(rpm=1, tpm=10)
        lane = self.pool.acquire(set())
        self.pool.local.lane = lane
        self.pool.local.primary_model = "model"
        self.pool.price["model"] = [1, 2]
        self.pool.meter(
            SimpleNamespace(usage=SimpleNamespace(prompt_tokens=7, completion_tokens=4))
        )
        self.assertEqual(lane.minute[0][1], 11)
        self.assertAlmostEqual(self.pool.usage["cost"], 15e-6)
        lane.next_at = 0
        lane.window = 4
        self.pool.release(lane, Error(500))
        self.assertEqual(lane.window, 2)
        self.assertIs(self.pool.acquire(set()), self.alt)
        self.pool.release(self.alt, None)
        lane.minute[0][0] -= 61
        lane.next_at = 0
        self.assertIs(self.pool.acquire(set()), lane)
        self.assertEqual(len(lane.minute), 1)

    def test_rate_limit_and_remove(self):
        primary = self.pool.acquire(set())
        self.pool.release(primary, Error(429))
        self.assertGreater(primary.next_at - time.monotonic(), 5)
        self.assertFalse(primary.disabled)
        alt = self.pool.acquire(set())
        self.assertIs(alt, self.alt)
        self.control.write_text(json.dumps({"revision": "two", "entries": []}))
        self.pool.checked = 0
        self.pool.refresh()
        self.assertEqual(self.pool.lanes, [primary])
        self.pool.release(alt, None)
        self.assertEqual((alt.done, alt.active), (1, 0))

    def test_failover_and_quota(self):
        class Owner:
            model = "first"
            lang_in, lang_out = "en", "zh"
            translate_call_count = 0
            ignore_cache = True
            prompt = update_token_count = None

        def run(target, *_):
            if target.model == "first":
                raise Error(401)
            return "ok"

        self.pool.install(Owner, run, lambda e: True)
        self.assertEqual(Owner().llm_translate("request"), "ok")
        self.assertTrue(self.pool.primary.disabled)
        self.alt.next_at = 0
        lane = self.pool.acquire(set())
        self.pool.release(lane, Error(429))
        self.assertTrue(lane.disabled)
        self.assertTrue(any(e["kind"] == "pool-unavailable" for e in self.events))

    def test_single_lane_retry_budget(self):
        class Owner:
            model = "first"
            lang_in, lang_out = "en", "zh"
            translate_call_count = 0
            ignore_cache = True

        self.pool.lanes.remove(self.alt)
        calls = []
        release = self.pool.release

        def immediate(lane, error):
            release(lane, error)
            lane.next_at = 0

        def run(*args):
            calls.append(1)
            if len(calls) != 5:
                raise Error(429)
            return "complete"

        self.pool.release = immediate
        self.pool.install(Owner, run, lambda e: False)
        self.assertEqual(Owner().translate("first"), "complete")
        with self.assertRaises(RuntimeError):
            Owner().translate("second")
        self.assertEqual(len(calls), 10)
        self.assertEqual(self.events[-1], dict(kind="translation-failed", reason="HTTP 429", attempts=5))

    def test_document_isolation_and_corrupt_entry(self):
        path = self.root / "same.pdf"
        path.write_bytes(b"first")
        first = Checkpoints(self.root, path, "engine")
        first.put("page", [1, 2])
        self.assertEqual(first.get("page"), [1, 2])
        first.db.execute("UPDATE entries SET v='[3]'")
        first.db.commit()
        self.assertIsNone(first.get("page"))
        first.put("page", [1])
        first.db.close()
        path.write_bytes(b"second")
        second = Checkpoints(self.root, path, "engine")
        self.assertIsNone(second.get("page"))
        second.db.close()


if __name__ == "__main__":
    unittest.main()
