"""No network or provider credentials needed."""
import hashlib
import importlib.util
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

runtime = Path(__file__).resolve().parents[1] / "runtime"
sys.path.insert(0, str(runtime))
from dpr_resume import Checkpoints, Pool

spec = importlib.util.spec_from_file_location("driver", runtime / "babeldoc-driver.py")
driver = importlib.util.module_from_spec(spec)
spec.loader.exec_module(driver)


class Thinking(unittest.TestCase):
    def test_batch(self):
        prefix = "known template"
        context = "## Contextual Hints\nHeading\n## Here is the input:\n"
        items = [dict(id=i, input="Voltage <f1>", layout_label=label)
                 for i, label in enumerate(["text", "title", "text"])]
        text = prefix + context + json.dumps(items)
        self.assertEqual(driver.compact_batch(text), (text, None))
        with patch.object(driver, "ZH_TEMPLATE", hashlib.sha256(prefix.encode()).hexdigest()):
            wire, ids = driver.compact_batch(text)
            self.assertEqual(json.loads(wire.split(context)[1]), items[:2])
            rows = [dict(id=1, output="标题"), dict(id=0, output="电压 <f1>")]
            restored = json.loads(driver.expand_batch(json.dumps(rows), ids))
            self.assertEqual(restored[2], dict(id=2, output="电压 <f1>"))
            for bad in [rows[:1], rows * 2, [dict(id=0, output=""), rows[0]]]:
                with self.assertRaises(ValueError):
                    driver.expand_batch(json.dumps(bad), ids)
            custom = prefix + context + json.dumps([dict(items[0], extra=True)])
            self.assertEqual(driver.compact_batch(custom), (custom, None))

    def test_providers(self):
        model = SimpleNamespace(model="deepseek-flash", client=None)
        with patch.dict(os.environ, DPR_HARNESS_PRIMARY="1", DPR_THINKING="off"):
            self.assertEqual(driver.thinking_fields(model), {})
            model._dpr_alternate = True
            self.assertEqual(driver.thinking_fields(model), {"thinking": {"type": "disabled"}})
            model.model = "Qwen3"
            self.assertEqual(driver.thinking_fields(model), {"enable_thinking": False})
            os.environ["DPR_THINKING"] = "on"
            model.model = "gpt-5.2"
            self.assertEqual(driver.thinking_fields(model), {"reasoning_effort": "high"})
            model.model = "kimi"
            self.assertEqual(driver.thinking_fields(model), {"thinking": {"type": "enabled"}})
            os.environ["DPR_THINKING"] = "auto"
            self.assertEqual(driver.thinking_fields(model), {})

    def test_document_cache(self):
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, DPR_THINKING="off", DPR_REUSE_MODELS="0"):
            source = Path(root) / "source"
            source.write_bytes(b"document")
            store = Checkpoints(root, source, "engine")
            try:
                def translate(provider, mode=None):
                    pool = Pool(source, store, provider, 10, lambda _: None)
                    pool.mode = mode
                    class Translator:
                        model = provider
                        lang_in, lang_out = "en", "zh"
                        ignore_cache = False
                        translate_call_count = translate_cache_call_count = 0
                    pool.install(Translator, lambda *_: provider, lambda _: False)
                    return Translator().llm_translate("test"), pool.usage["sharedHits"]
                self.assertEqual(translate("A"), ("A", 0))
                self.assertEqual(translate("B"), ("B", 0))
                os.environ["DPR_REUSE_MODELS"] = "1"
                self.assertEqual(translate("C"), ("B", 1))
                self.assertEqual(translate("C", "retry"), ("C", 0))
                os.environ["DPR_THINKING"] = "on"
                self.assertEqual(translate("C"), ("C", 0))
            finally:
                store.db.close()


if __name__ == "__main__":
    unittest.main()
