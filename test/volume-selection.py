"""Real BabelDOC workers, synthetic pages and a loopback-only model endpoint."""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
import unicodedata
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pymupdf as fitz

RUNTIME = Path(__file__).resolve().parents[1] / "runtime"
sys.path.insert(0, str(RUNTIME))
from dpr_selection import validate_translation
from dpr_volumes import KINDS


class Endpoint(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.prompts.append(str(data["messages"]))
        body = json.dumps(dict(
            id="local", model=data["model"], object="chat.completion", created=123,
            usage=dict(prompt_tokens=100, completion_tokens=20, total_tokens=120),
            choices=[dict(index=0, finish_reason="stop", message=dict(
                role="assistant", content=self.server.translation,
            ))],
        )).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def pdf(folder, kind):
    return folder / f"manual.zh-CN.{kind}.pdf"


class Selection(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source = self.root / "manual.pdf"
        self.words = ["Alpine", "Birch", "Cedar", "Delta", "Elm"]
        with fitz.open() as doc:
            for word in self.words:
                page = doc.new_page()
                page.insert_textbox((60, 80, 520, 200),
                    f"The {word} controller should be configured before the timer starts. "
                    "Make sure the program is running correctly before starting the next measurement.",
                    fontsize=12)
            doc.set_toc([[1, "Reference", 4]])
            doc.set_page_labels([dict(startpage=0, prefix="A", style="D")])
            doc[0].insert_link(dict(kind=fitz.LINK_GOTO, page=3, **{"from": fitz.Rect(20, 20, 80, 50)}))
            doc.save(self.source)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Endpoint)
        self.addCleanup(self.server.server_close)
        self.server.translation = "这是有效的中文翻译测试示例，用于验证文档布局和本地缓存的恢复效果。"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.shutdown)
        self.control = self.root / "pool/job.json"
        self.control.parent.mkdir()
        self.control.write_text(json.dumps(dict(revision="1", entries=[])))

    def job(self, name, mode, pages, base=None, *, total=5, fail=False, archive=True, size=50):
        out = self.root / name
        out.mkdir()
        work = out / "work"
        work.mkdir()
        selection = out / "selection.json"
        receipt = out / "selection.json.done"
        receipt.write_text("stale")
        selection.write_text(json.dumps(dict(
            mode=mode, pages=pages, total=total, versionId="V2" if base else None,
            revision=int(bool(base)), baseZh=str(pdf(base, "mono")) if base else None,
            baseDual=str(pdf(base, "dual")) if base else None,
        )))
        replay = out / "replay.sqlite"
        if base and archive:
            shutil.copyfile(base / replay.name, replay)
        env = {k: v for k, v in os.environ.items() if not k.startswith(("DPR_", "OPENAI_"))}
        env.update(USERPROFILE=str(self.root), HOME=str(self.root), DPR_LAYOUT_DIR=str(out),
                   DPR_CONTROL=str(self.control), DPR_CHECKPOINTS=str(self.root / "cache"),
                   DPR_PRIMARY="unique", DPR_PLAN=json.dumps(dict(pages=size)),
                   DPR_SELECTION=str(selection), DPR_REPLAY=str(replay), NO_PROXY="127.0.0.1,localhost",
                   PYTHONIOENCODING="utf-8", OMP_NUM_THREADS="1", PYTHONDONTWRITEBYTECODE="1")
        self.server.prompts = []
        result = subprocess.run([
            sys.executable, str(RUNTIME / "babeldoc-driver.py"), "--files", str(self.source),
            "--lang-in", "en", "--lang-out", "zh-CN", "--openai", "--openai-model", "primary",
            "--openai-base-url", f"http://127.0.0.1:{self.server.server_port}/v1",
            "--openai-api-key", "local", "--qps", "5", "--pool-max-workers", "4",
            "--no-watermark", "--output", str(out), "--working-dir", str(work),
            "--no-auto-extract-glossary",
        ], env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=180,
           cwd=self.root, encoding="utf8", errors="replace")
        prompts = self.server.prompts
        print(name, result.returncode, len(prompts), flush=True)
        self.assertEqual(result.returncode != 0, fail, result.stdout[-1800:])
        self.assertNotIn('"volume-prefetch"', result.stdout)
        if fail or mode == "reflow":
            self.assertFalse(prompts)
        if fail:
            self.assertFalse(receipt.exists())
            return
        self.assertEqual(receipt.read_text(), "ok")
        if mode != "reflow":
            sent = {i for i, word in enumerate(self.words, 1) if word in str(prompts)}
            self.assertEqual(sent, set(pages))
        track = json.loads((work / "manual/translate_tracking.json").read_text("utf8"))["page"]
        self.assertEqual(len(track), total)
        self.assertEqual([i for i, row in enumerate(track, 1) if row.get("paragraph")], sorted(set(pages)))
        for kind in KINDS:
            with fitz.open(pdf(out, kind)) as doc, fitz.open(pdf(base, kind) if base else self.source) as old:
                self.assertEqual(len(doc), total)
                self.assertEqual(doc.get_toc(), old.get_toc())
                self.assertEqual(doc.get_page_labels(), old.get_page_labels())
                self.assertEqual(doc[0].get_links()[0]["page"], 3)
                for i, page in enumerate(doc, 1):
                    if i in pages:
                        expected = unicodedata.normalize("NFC", self.server.translation[:2])
                        actual = unicodedata.normalize("NFC", "".join(page.get_text().split()))
                        self.assertIn(expected, actual)
                    else:
                        self.assertEqual(page.get_pixmap().digest, old[i-1].get_pixmap().digest)
        return out

    def test_flow(self):
        for folder in ("fonts", "models", "tiktoken"):
            shutil.copytree(Path.home() / ".cache/babeldoc" / folder, self.root / ".cache/babeldoc" / folder)
        first = self.job("first", "fill", [4, 2, 2])
        added = self.job("added", "fill", [3], first, size=2)
        self.server.translation = "更新后的中文翻译测试示例，用于验证指定页面重新翻译的效果。"
        retry = self.job("retry", "retry", [2], added)
        self.job("reflow", "reflow", [2], retry)
        self.job("missing", "reflow", [2], retry, archive=False, fail=True)

    def test_invalid_and_cancel(self):
        self.job("wrong", "fill", [1], total=4, fail=True)
        for i, pages in enumerate(([], [0], [6], [True], [1.5])):
            self.job(f"invalid{i}", "fill", pages, fail=True)
        self.control.unlink()
        self.job("cancel", "fill", [1], fail=True)

    def test_validation(self):
        with fitz.open() as doc:
            doc.new_page()
            doc.new_page().insert_image(fitz.Rect(0, 0, 10, 10), pixmap=fitz.Pixmap(fitz.csRGB, (0, 0, 10, 10)))
            path = self.root / "images.pdf"
            doc.save(path)
            validate_translation(doc, 0, 2, [path, path])
            doc[1].insert_text((20, 40), "English only")
            with self.assertRaisesRegex(ValueError, "第 2 页"):
                validate_translation(doc, 0, 2, [path, path])


if __name__ == "__main__":
    unittest.main()
