import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pymupdf

workspace = tempfile.TemporaryDirectory(prefix="pool-test-", ignore_cleanup_errors=True)
root = Path(workspace.name).resolve()
print(root, flush=True)
for f in ["fonts", "models", "tiktoken"]:
    shutil.copytree(Path.home() / ".cache/babeldoc" / f, root / ".cache/babeldoc" / f)
(root / "pool").mkdir()
control = root / "pool/job.json"
requests = []
lookahead = "--lookahead" in sys.argv
volumes = "--volumes" in sys.argv or lookahead
shared_terms = []


class Handler(BaseHTTPRequestHandler):
    def log_message(*a):
        pass

    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers["content-length"])))
        m = data["model"]
        requests.append(m)
        if len(requests) == 1 and n == 1:
            control.write_text(json.dumps(dict(revision="2", entries=[entry])))
        shared_terms.append(
            any("controller = 控制器" in msg["content"] for msg in data["messages"])
        )
        # Leave time for a cold ONNX worker to start, like a long model request.
        if lookahead and n == 1 and len(requests) <= 3:
            time.sleep(14)
        time.sleep(0.08 if volumes else 0.55)
        res = json.dumps(
            dict(
                id="test",
                model=m,
                object="chat.completion",
                usage=dict(prompt_tokens=100, completion_tokens=20, total_tokens=120),
                created=123,
                choices=[
                    dict(
                        index=0,
                        message=dict(
                            role="assistant",
                            content="这是有效的中文翻译测试示例，用于验证文档布局和本地缓存的恢复效果。",
                        ),
                        finish_reason="stop",
                    )
                ],
            )
        ).encode()
        try:
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(res)))
            self.end_headers()
            self.wfile.write(res)
        except ConnectionError:
            pass


server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
url = "http://127.0.0.1:%s/v1" % server.server_port
entry = dict(id="alt", model="other", baseUrl=url, qps=3, limit=3)
(root / "translate.json").write_text(
    json.dumps(dict(endpoints=[dict(**entry, apiKey="local")]))
)
control.write_text(json.dumps(dict(revision="1", entries=[])))
pdf = pymupdf.open()
for n in range(6):
    page = pdf.new_page()
    for j in range(6):
        page.insert_textbox(
            (60, 60 + 110 * j, 520, 130 + 110 * j),
            f"Chapter {n + 1} section {j + 1}. The current controller should be configured before the timer starts. Make sure the program is running correctly before starting the next measurement.",
            fontsize=12,
        )
pdf.save(root / "test.pdf")
# Inject abrupt exits after a committed page and then a committed prompt.
hook = root / "interrupt.py"
hook.write_text("""
import os,sys,runpy
sys.path.insert(0,os.path.abspath("runtime"))
import dpr_resume
write=dpr_resume.Checkpoints.put
count=0
def interrupt(self,k,value):
 global count
 write(self,k,value)
 if isinstance(value,str)==(os.environ["INTERRUPT"]=="translation"):
  count+=1
  if count==3: os._exit(78)
dpr_resume.Checkpoints.put=interrupt
sys.argv=sys.argv[1:]
runpy.run_path(sys.argv[0],run_name="__main__")
""")
if volumes:
    hook.write_text("""
import os,sys,runpy
sys.path.insert(0,os.path.abspath("runtime"))
import dpr_volumes
commit=dpr_volumes.Ledger.commit
def interrupt(self,*args):
 commit(self,*args)
 os._exit(78)
dpr_volumes.Ledger.commit=interrupt
sys.argv=sys.argv[1:]
runpy.run_path(sys.argv[0],run_name="__main__")
""")
    control.write_text(json.dumps(dict(revision="2", entries=[entry])))
for n in range(4):
    if volumes and n == 3:
        next((root / "cache").rglob("2.mono.pdf")).write_bytes(b"corrupt")
    target = root / str(n)
    target.mkdir()
    (target / "work").mkdir()
    env = dict(
        os.environ,
        USERPROFILE=str(root),
        HOME=str(root),
        DPR_LAYOUT_DIR=str(target),
        DPR_CONTROL=str(control),
        DPR_CHECKPOINTS=str(root / "cache"),
        DPR_PRIMARY="unique",
        NO_PROXY="127.0.0.1,localhost",
        PYTHONIOENCODING="utf-8",
        OMP_NUM_THREADS="1",
    )
    if volumes:
        # Resume an interrupted pre-archive job with the upgraded reader.
        env.pop("DPR_REPLAY", None)
        if n:
            env["DPR_REPLAY"] = str(target / "replay.sqlite")
    cmd = [
        sys.executable,
        "runtime/babeldoc-driver.py",
        "--files",
        str(root / "test.pdf"),
        "--lang-in",
        "en",
        "--lang-out",
        "zh-CN",
        "--openai",
        "--openai-model",
        "primary",
        "--openai-base-url",
        url,
        "--openai-api-key",
        "test",
        "--qps",
        "1",
        "--pool-max-workers",
        "8",
        "--no-watermark",
        "--output",
        str(target),
        "--working-dir",
        str(target / "work"),
        "--no-auto-extract-glossary",
    ]
    if volumes:
        if n == 1:
            # BabelDOC can report a layout error yet exit zero. Reproduce this only
            # in volume 2, before any requests, and require exactly one CPU retry.
            (target / "sitecustomize.py").write_text(
                """
import json,os
if os.getenv('DPR_VOLUME_START')=='2' and os.getenv('DPR_ONNX_DEVICE')=='dml':
    print('@@DPR@@ '+json.dumps(dict(kind='progress',type='progress_start',stage='Parse Page Layout')))
    print('translate error: cannot convert float NaN to integer')
    print('@@DPR@@ '+json.dumps(dict(kind='progress',type='error',stage=None)),flush=True)
    os._exit(0)
""",
                encoding="utf8",
            )
            env.update(PYTHONPATH=str(target), DPR_ONNX_DEVICE="dml")
        env["DPR_PLAN_FILE"] = str(target / "plan.json")
        (target / "plan.json").write_text(
            json.dumps(
                dict(
                    pages=2,
                    terms={"controller": "控制器", "Chapter": "章节"},
                    rates={"primary": [1, 2], "other": [1, 2]},
                )
            ),
            encoding="utf8",
        )
        cmd[cmd.index("--qps") + 1] = "5"
    if n < (1 if volumes else 2):
        env["INTERRUPT"] = ["layout", "translation"][n]
        cmd.insert(1, str(hook))
    with open(target / "log", "w") as out:
        result = subprocess.run(cmd, env=env, stdout=out, stderr=out, timeout=140)
    print(n, result.returncode, len(requests), set(requests), flush=True)
    if result.returncode != (78 if n < (1 if volumes else 2) else 0):
        print((target / "log").read_text(encoding="utf8")[-1600:])
        raise AssertionError(result.returncode)
    events = [
        json.loads(line[8:])
        for line in (target / "log").read_text(encoding="utf8").splitlines()
        if line.startswith("@@DPR@@ ")
    ]
    if lookahead:
        prefetch = [e for e in events if e["kind"] == "volume-prefetch"]
        layouts = [e for e in events if e["kind"] == "layout-cache"]
        print(
            "prefetch",
            [(e["part"], e["state"], e["pages"]) for e in prefetch],
            "hits",
            [e["hits"] for e in layouts],
            flush=True,
        )
        if n == 1:
            assert [e["part"] for e in prefetch if e["state"] == "ready"] == [3], (
                prefetch
            )
            assert layouts[-1]["hits"] == layouts[-1]["total"] == 2
        if n >= 2:
            assert not prefetch
    if volumes:
        if n:
            retries = [
                e.get("part") for e in events if "CPU 重试" in (e.get("stage") or "")
            ]
            assert retries == ([2] if n == 1 else []), retries
            report = [e for e in events if e["kind"] == "volumes"][-1]
            assert report["resumed"] == {1: 1, 2: 3, 3: 2}[n], report
            assert (target / "replay.sqlite").stat().st_size > 0
            track = json.loads(
                (target / "work/test/translate_tracking.json").read_text(
                    encoding="utf8"
                )
            )
            assert len(track["page"]) == 6
            for kind in ["mono", "dual"]:
                with pymupdf.open(
                    next(target.glob("*." + kind + ".pdf"))
                ) as result_pdf:
                    assert len(result_pdf) == 6 and all(
                        "翻译" in page.get_text() for page in result_pdf
                    )
            if n == 1:
                assert any(shared_terms)
                assert (
                    max(e["usage"]["cost"] for e in events if e["kind"] == "pool") > 0
                )
            else:
                assert not requests
        requests.clear()
        continue
    if n:
        layout = next(e for e in events if e["kind"] == "layout-cache")
        assert layout["hits"] == (3 if n == 1 else 6), layout
    if n == 2:
        assert set(requests) == {"primary", "other"}
        assert max(e["hits"] for e in events if e["kind"] == "pool") >= 3
    if n == 3:
        assert not requests
    if n >= 2:
        for kind in ["mono", "dual"]:
            file = next(target.glob("*." + kind + ".pdf"))
            with pymupdf.open(file) as out:
                assert len(out) == 6 and any("翻译" in page.get_text() for page in out)
    requests.clear()


server.shutdown()
server.server_close()
workspace.cleanup()
