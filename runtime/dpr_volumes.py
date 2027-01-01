"""Bounded PDF translation. One short-lived worker per volume, one journal per plan."""

from contextlib import ExitStack
import gc
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from importlib.metadata import version

import pymupdf as fitz
from dpr_resume import digest, key

from dpr_selection import read_selection, validate_translation

PAGE_SELECTION_V1 = True
KINDS = ("mono", "dual")


def pdf_ok(path, count):
    try:
        with fitz.open(path) as doc:
            return (
                not doc.needs_pass
                and len(doc) == count
                and all(p.rect.is_valid and not p.rect.is_empty for p in doc)
            )
    except Exception:
        return False


def split(source, first, stop, target):
    with fitz.open() as part:
        part.insert_pdf(source, from_page=first, to_page=stop - 1)
        part.save(target, garbage=1, no_new_id=True)


def merge(source, inputs, target, dual=False, base=None, ranges=None):
    """Insert in document order, then restore navigation across volume boundaries."""
    with fitz.open() as out:
        cursor = 0
        for i, path in enumerate(inputs):
            if base is not None:
                first, stop = ranges[i]
                if cursor < first:
                    out.insert_pdf(base, from_page=cursor, to_page=first - 1, links=False, final=0)
                cursor = stop
            with fitz.open(path) as part:
                out.insert_pdf(part, links=False)
            fitz.TOOLS.store_shrink(80)
        if base is not None and cursor < len(source):
            out.insert_pdf(base, from_page=cursor, links=False)
        if len(out) != len(source):
            raise ValueError("分卷总页数与原文不一致")
        out.set_metadata(source.metadata)
        toc = source.get_toc(simple=False)
        if toc:
            out.set_toc(toc)
        labels = source.get_page_labels()
        if labels:
            out.set_page_labels(labels)
        for i, page in enumerate(source):
            links = page.get_links()
            if not links:
                continue
            dest = out[i]
            for link in links:
                if link.get("kind") not in (fitz.LINK_GOTO, fitz.LINK_URI):
                    continue
                if link["kind"] == fitz.LINK_GOTO and not 0 <= link.get(
                    "page", -1
                ) < len(out):
                    continue
                clean = {k: v for k, v in link.items() if k not in ("xref", "id")}
                dest.insert_link(clean)
                if dual and dest.rect.width > 1.9 * page.rect.width:
                    dx = page.rect.width
                    clean["from"] = fitz.Rect(clean["from"]) + (dx, 0, dx, 0)
                    dest.insert_link(clean)
            if i % 50 == 0:
                fitz.TOOLS.store_shrink(80)
        out.save(target, garbage=1, deflate=True)
    if not pdf_ok(target, len(source)):
        raise ValueError("合并 PDF 校验失败")


class Ledger:
    def __init__(self, root):
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.root = root
        self.db = sqlite3.connect(root / "state.sqlite", timeout=10)
        self.db.execute("PRAGMA synchronous=FULL")
        self.db.execute(
            "CREATE TABLE IF NOT EXISTS volumes(start INTEGER PRIMARY KEY, stop INTEGER, phase TEXT, hashes TEXT, updated REAL)"
        )
        self.db.execute(
            "CREATE TABLE IF NOT EXISTS history(start INTEGER, stage TEXT, at REAL, PRIMARY KEY(start,stage))"
        )

    def paths(self, first):
        return [self.root / f"{first}.{kind}.pdf" for kind in KINDS]

    def stage(self, first, stop, phase, hashes=None):
        with self.db:
            self.db.execute(
                "INSERT OR REPLACE INTO volumes VALUES(?,?,?,?,?)",
                (first, stop, phase, json.dumps(hashes), time.time()),
            )
            self.db.execute(
                "INSERT OR REPLACE INTO history VALUES(?,?,?)",
                (first, phase, time.time()),
            )

    def valid(self, first, stop):
        row = self.db.execute(
            "SELECT hashes FROM volumes WHERE start=? AND stop=? AND phase='done'",
            (first, stop),
        ).fetchone()
        try:
            return bool(
                row and json.loads(row[0]) == [digest(p) for p in self.paths(first)]
            )
        except (OSError, ValueError):
            return False

    def commit(self, first, stop, candidates):
        if len(candidates) != 2 or not all(pdf_ok(p, stop - first) for p in candidates):
            raise ValueError(f"第 {first + 1}–{stop} 页分卷校验失败")
        hashes = [digest(p) for p in candidates]
        for path, final in zip(candidates, self.paths(first)):
            os.replace(path, final)
        self.stage(first, stop, "done", hashes)


def read_plan():
    if os.getenv("DPR_PLAN_FILE"):
        return json.loads(Path(os.environ["DPR_PLAN_FILE"]).read_text(encoding="utf8"))
    raw = os.environ.get("DPR_PLAN")
    return json.loads(raw) if raw else {}


def child_guard():
    # An orphan must not submit further paid requests after cancellation or host exit.
    import threading

    control = Path(os.environ["DPR_CONTROL"])
    heartbeat = Path(os.environ["DPR_HEARTBEAT"])

    def watch():
        try:
            import psutil

            proc = psutil.Process()
        except ImportError:
            proc = None
        budget = read_plan().get("memoryMiB", 4096)
        high = 0
        while True:
            try:
                if proc:
                    high = high + 1 if proc.memory_info().rss > budget * 1024**2 else 0
                    if high >= 3:
                        print("分卷内存超出预算，请减小每卷页数后重试", flush=True)
                        os._exit(75)
                if not control.exists() or time.time() - heartbeat.stat().st_mtime > 60:
                    os._exit(74)
            except OSError:
                os._exit(74)
            time.sleep(1)

    threading.Thread(target=watch, daemon=True).start()


class LayoutNumericError(RuntimeError):
    pass


class NextVolume:
    """Opportunistic layout only. The active worker never waits for missing pages."""

    def __init__(self, source, first, stop, part, budget):
        self.source, self.first, self.stop = source, first, stop
        self.part, self.budget = part, budget
        self.process = None
        self.thread = None
        self.retry_at = 0

    def report(self, emit, state, pages=0):
        emit(
            dict(
                kind="volume-prefetch",
                part=self.part,
                state=state,
                pages=pages,
                total=self.stop - self.first,
            )
        )

    def start(self, worker, env, emit):
        import threading

        if self.process or time.monotonic() < self.retry_at:
            return
        self.retry_at = time.monotonic() + 3
        try:
            import psutil

            active = psutil.Process(worker.pid)
            if (
                self.budget < 2048
                or psutil.virtual_memory().available < 1536 * 1024**2
                or active.memory_info().rss > (self.budget - 1024) * 1024**2
            ):
                self.report(emit, "waiting")
                return
            work = Path(env["DPR_HEARTBEAT"]).parent / "prefetch"
            work.mkdir()
            # No translator command line, provider arguments or pool settings.
            warm_env = {
                k: v
                for k, v in env.items()
                if not k.startswith("DPR_")
                and k.upper()
                in {
                    "PATH",
                    "HOME",
                    "USERPROFILE",
                    "LOCALAPPDATA",
                    "APPDATA",
                    "SYSTEMROOT",
                    "WINDIR",
                    "TEMP",
                    "TMP",
                    "HOMEDRIVE",
                    "HOMEPATH",
                    "PROGRAMDATA",
                    "LANG",
                    "LD_LIBRARY_PATH",
                    "CUDA_PATH",
                    "HF_HOME",
                }
            }
            warm_env.update(
                DPR_CHECKPOINTS=env["DPR_CHECKPOINTS"],
                DPR_CONTROL=env["DPR_CONTROL"],
                DPR_WARM_HEARTBEAT=env["DPR_HEARTBEAT"],
                DPR_WARM_SOURCE=env["DPR_SOURCE_ID"],
                DPR_WARM_FIRST=str(self.first),
                DPR_WARM_STOP=str(self.stop),
                DPR_LAYOUT_DIR=str(work) if env.get("DPR_LAYOUT_DIR") else "",
                DPR_BABELDOC_ENGINE=env.get("DPR_BABELDOC_ENGINE", ""),
                DPR_ONNX_DEVICE=env.get("DPR_ONNX_DEVICE", "cpu"),
                OMP_NUM_THREADS="1",
                PYTHONDONTWRITEBYTECODE="1",
                PYTHONIOENCODING="utf-8",
            )
            self.process = subprocess.Popen(
                [
                    sys.executable,
                    str(Path(__file__).with_name("babeldoc-driver.py")),
                    "--dpr-prewarm",
                    str(self.source),
                    str(work),
                ],
                env=warm_env,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            self.done = threading.Event()

            def monitor():
                pages = 0
                try:
                    warm = psutil.Process(self.process.pid)
                    advanced = time.monotonic()
                    while not self.done.wait(0.4):
                        code = self.process.poll()
                        if code is not None:
                            self.report(
                                emit,
                                "ready" if code == 0 else "stopped",
                                self.stop - self.first if code == 0 else pages,
                            )
                            return
                        if (
                            not Path(env["DPR_CONTROL"]).exists()
                            or time.monotonic() - advanced > 300
                            or psutil.virtual_memory().available < 960 * 1024**2
                            or warm.memory_info().rss + active.memory_info().rss
                            > self.budget * 1024**2
                        ):
                            break
                        try:
                            current = int(
                                (work / "progress")
                                .read_text(encoding="ascii")
                                .split("/")[0]
                            )
                        except (OSError, ValueError):
                            continue
                        if current > pages:
                            advanced, pages = time.monotonic(), current
                            self.report(emit, "running", pages)
                except (OSError, psutil.Error):
                    pass
                if not self.done.is_set():
                    self.stop_process()
                    self.report(emit, "stopped", pages)

            self.report(emit, "running", 0)
            self.thread = threading.Thread(target=monitor, daemon=True)
            self.thread.start()
        except Exception:
            self.report(emit, "stopped")
            # Missing optional telemetry, exited worker or spawn failure: proceed normally.
            self.stop_process()

    def stop_process(self):
        proc = self.process
        if proc is not None:
            try:
                if proc.poll() is None:
                    proc.terminate()
                proc.wait(timeout=1)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
            except OSError:
                pass

    def close(self):
        if self.thread and self.thread.ident is not None:
            self.done.set()
            self.thread.join(timeout=1)
        self.stop_process()


class VolumeTranslationError(RuntimeError):
    pass


def supervise(
    args, env, emit, ledger, first, stop, index, total, count, stats, ahead=None, completed=None
):
    import threading

    offset = first if completed is None else completed
    heartbeat = Path(env["DPR_HEARTBEAT"])
    heartbeat.touch()
    done = threading.Event()

    def touch():
        while not done.wait(5):
            try:
                heartbeat.touch()
            except OSError:
                return

    threading.Thread(target=touch, daemon=True).start()
    stage = None
    usage = {}
    failed = numeric_error = False
    failures = []
    try:
        with subprocess.Popen(
            [sys.executable, *args],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            encoding="utf8",
            errors="replace",
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        ) as worker:
            for line in worker.stdout:
                if not line.startswith("@@DPR@@ "):
                    if stage == "Parse Page Layout" and (
                        "cannot convert float NaN to integer" in line
                        or "layout inference returned NaN" in line
                    ):
                        numeric_error = True
                    if line.startswith("Error translating paragraph"):
                        failed = True
                    print(line, end="", flush=True)
                    continue
                event = json.loads(line[8:])
                kind = event.get("kind")
                if kind == "progress":
                    if event.get("type") == "error":
                        failed = True
                    current = event.get("stage")
                    if current and current != stage:
                        ledger.stage(first, stop, current)
                        stage = current
                    if (
                        ahead
                        and current == "Translate Paragraphs"
                        and not failed
                        and event.get("type") != "progress_end"
                    ):
                        ahead.start(worker, env, emit)
                    event.update(part=index, totalParts=total)
                    local = event.get("overall")
                    if isinstance(local, (int, float)):
                        event["overall"] = (
                            0.99 * (offset * 100 + (stop - first) * local) / count
                        )
                    else:
                        event["overall"] = offset * 99 / count
                elif kind == "pool":
                    usage = event.get("usage", {})
                    event["usage"] = {
                        k: usage.get(k, 0) + stats.get(k, 0)
                        for k in set(stats) | set(usage)
                    }
                elif kind in ("pool-unavailable", "translation-failed"):
                    failed = True
                    if kind == "translation-failed":
                        failures.append(event.get("reason") or "请求失败")
                elif kind == "exit":
                    continue
                emit(event)
            code = worker.wait()
            if (
                numeric_error
                and stage == "Parse Page Layout"
                and not usage.get("requests")
            ):
                raise LayoutNumericError(
                    f"第 {index}/{total} 卷（第 {first + 1}–{stop} 页）版面检测返回无效数值，已保留完成卷"
                )
            if failures:
                reasons = "、".join(dict.fromkeys(failures))[:100]
                raise VolumeTranslationError(
                    f"第 {index}/{total} 卷（第 {first + 1}–{stop} 页）有 {len(failures)} 个请求失败："
                    f"{reasons}。已保留完成卷和请求缓存，请重试。"
                )
            if code or failed:
                raise RuntimeError(
                    f"第 {index}/{total} 卷未完成，已保留已完成分卷和请求缓存"
                )
        for name, value in usage.items():
            stats[name] = stats.get(name, 0) + value
    finally:
        done.set()
        if ahead:
            ahead.close()
        heartbeat.unlink(missing_ok=True)


def save_tracking(work, target, count):
    # Retain only paragraph alignment fields, never raw prompts or responses.
    pages = []
    path = work / "part" / "translate_tracking.json"
    try:
        if path.stat().st_size <= 64 * 1024**2:
            for page in json.loads(path.read_text(encoding="utf8"))["page"]:
                rows = []
                for row in page.get("paragraph", []):
                    if not all(
                        isinstance(row.get(k), str) for k in ("pdf_unicode", "output")
                    ):
                        continue
                    entries = [
                        {
                            k: x[k]
                            for k in (
                                "type",
                                "placeholder",
                                "left_placeholder",
                                "right_placeholder",
                                "formula_chars",
                            )
                            if k in x
                        }
                        for x in (row.get("placeholders") or [])[:128]
                        if isinstance(x, dict)
                    ]
                    rows.append(
                        dict(
                            pdf_unicode=row["pdf_unicode"],
                            output=row["output"],
                            placeholders=entries,
                        )
                    )
                pages.append(dict(paragraph=rows))
    except (OSError, KeyError, TypeError, ValueError, AttributeError):
        pages = []
    target.write_text(
        json.dumps(pages if len(pages) == count else [{}] * count, ensure_ascii=False),
        encoding="utf8",
    )


def translate_volumes(emit):
    selection = os.environ.get("DPR_SELECTION")
    if selection is None:
        return _translate_volumes(emit, None)
    if not selection:
        raise VolumeTranslationError("缺少选页文件")
    receipt = Path(selection + ".done")
    receipt.unlink(missing_ok=True)
    control = Path(os.environ["DPR_CONTROL"])
    if not control.exists():
        return 74
    try:
        result = _translate_volumes(emit, selection)
    except Exception as exc:
        if not control.exists():
            return 74
        raise VolumeTranslationError(f"选页处理失败：{exc}") from exc
    if result == 0 and control.exists():
        receipt.write_text("ok", encoding="ascii")
        return 0
    return 74


def _translate_volumes(emit, selection):
    args = sys.argv.copy()

    def opt(flag):
        return args[args.index(flag) + 1]

    source = Path(opt("--files"))
    output = Path(opt("--output"))
    plan = read_plan()
    size = plan.get("pages", 50)
    budget = plan.get("memoryMiB", 4096)
    size = min(size, max(1, budget // 32))
    with ExitStack() as stack, fitz.open(source) as doc:
        count = len(doc)
        if not selection and count <= size:
            return None
        if doc.needs_pass or not count:
            raise ValueError("文档无法分卷")
        mode = None
        bases = (None, None)
        if selection:
            mode, ranges, bases = read_selection(selection, count, size, stack, doc)
        else:
            ranges = [(i, min(i + size, count)) for i in range(0, count, size)]
        selected = sum(stop - first for first, stop in ranges)
        source_id = digest(source)
        control_path = Path(os.environ["DPR_CONTROL"])
        control = json.loads(control_path.read_text(encoding="utf8"))
        archive = os.getenv("DPR_REPLAY") if not selection else None
        if selection:
            root = Path(stack.enter_context(tempfile.TemporaryDirectory(
                dir=output, ignore_cleanup_errors=True
            )))
        else:
            engine = version("babeldoc")
            identity = key(
                # Reuse verified full-document volumes from before replay was
                # introduced. Missing replay coverage only blocks offline reflow.
                "volumes-v3" if os.getenv("DPR_THINKING", "off") == "off"
                else "volumes-v3-" + os.environ["DPR_THINKING"],
                source_id,
                (key("cross-model-reuse", os.environ["DPR_PRIMARY"])
                 if os.getenv("DPR_REUSE_MODELS") == "1" else os.environ["DPR_PRIMARY"]),
                size,
                engine,
                bool(os.environ.get("DPR_LAYOUT_DIR")),
                os.getenv("DPR_SPLIT_TOKENS"),
                os.getenv("DPR_MAX_OUTPUT_TOKENS"),
                plan.get("terms", {}),
                [(x["id"], x["baseUrl"], x["model"]) for x in control["entries"]],
            )
            root = Path(os.environ["DPR_CHECKPOINTS"]) / "volumes" / identity
        ledger = Ledger(root)
        stack.callback(ledger.db.close)
        completed = 0
        stats = {}
        start = time.monotonic()
        processed = 0
        resumed = 0
        for index, (first, stop) in enumerate(ranges, 1):
            if not Path(os.environ["DPR_CONTROL"]).exists():
                return 74
            tracking = root / f"{first}.json"
            emit(
                {
                    "kind": "volumes",
                    "part": index,
                    "total": len(ranges),
                    "resumed": resumed,
                    "eta": round(
                        (time.monotonic() - start) * (selected - completed) / processed
                    )
                    if processed
                    else None,
                }
            )
            if ledger.valid(first, stop):
                resumed += 1
            else:
                with tempfile.TemporaryDirectory(
                    dir=root, ignore_cleanup_errors=True
                ) as temp:
                    folder = Path(temp)
                    work = folder / "work"
                    work.mkdir()
                    piece = folder / "part.pdf"
                    split(doc, first, stop, piece)
                    ledger.stage(first, stop, "split")
                    child = args.copy()
                    for flag, value in (
                        ("--files", piece),
                        ("--output", folder),
                        ("--working-dir", work),
                    ):
                        if flag in child:
                            child[child.index(flag) + 1] = str(value)
                    env = dict(
                        os.environ,
                        DPR_SOURCE_ID=source_id,
                        DPR_VOLUME_START=str(first),
                        DPR_HEARTBEAT=str(folder / "alive"),
                        DPR_LAYOUT_DIR=temp if os.getenv("DPR_LAYOUT_DIR") else "",
                    )
                    env["DPR_VOLUME_STOP"] = str(stop)
                    if archive:
                        env["DPR_REPLAY"] = str(root / "replay.sqlite")
                    if mode:
                        env["DPR_PAGE_MODE"] = mode
                        if mode == "reflow":
                            env["DPR_REBUILD_LAYOUT"] = "1"
                        if "--working-dir" not in child:
                            child.extend(["--working-dir", str(work)])
                    ahead = None
                    next_stop = min(count, stop + size)
                    if not selection and stop < count and not ledger.valid(stop, next_stop):
                        ahead = NextVolume(source, stop, next_stop, index + 1, budget)
                    for attempt in range(2):
                        try:
                            supervise(
                                child,
                                env,
                                emit,
                                ledger,
                                first,
                                stop,
                                index,
                                len(ranges),
                                selected,
                                stats,
                                ahead,
                                completed,
                            )
                            break
                        except LayoutNumericError:
                            if (
                                attempt
                                or env.get("DPR_ONNX_DEVICE", "cpu") == "cpu"
                                or not Path(env["DPR_CONTROL"]).exists()
                            ):
                                raise
                            emit(
                                {
                                    "kind": "progress",
                                    "type": "progress_start",
                                    "stage": "版面检测异常，正在用 CPU 重试",
                                    "part": index,
                                    "totalParts": len(ranges),
                                    "overall": completed * 99 / selected,
                                }
                            )
                            retry = folder / "cpu"
                            retry.mkdir()
                            if "--working-dir" in child:
                                work = retry
                                child[child.index("--working-dir") + 1] = str(work)
                            env.update(
                                DPR_ONNX_DEVICE="cpu",
                                DPR_REBUILD_LAYOUT="1",
                                DPR_LAYOUT_DIR=str(retry)
                                if env["DPR_LAYOUT_DIR"]
                                else "",
                            )
                    candidates = [
                        next(folder.glob(f"part*.zh-CN.{kind}.pdf"), None)
                        for kind in KINDS
                    ]
                    if not all(candidates):
                        raise RuntimeError(f"第 {index} 卷缺少中文或双语 PDF")
                    if not control_path.exists():
                        return 74
                    if selection:
                        validate_translation(doc, first, stop, candidates)
                    save_tracking(work, tracking, stop - first)
                    ledger.commit(first, stop, candidates)
                    if (
                        json.loads(
                            Path(os.environ["DPR_CONTROL"]).read_text(encoding="utf8")
                        )["revision"]
                        != control["revision"]
                    ):
                        ledger.stage(first, stop, "pool-changed")
                    processed += stop - first
            completed += stop - first
            emit(
                {
                    "kind": "progress",
                    "type": "progress_update",
                    "stage": "分卷已完成",
                    "stageCurrent": completed,
                    "stageTotal": selected,
                    "part": index,
                    "totalParts": len(ranges),
                    "overall": completed * 99 / selected,
                    "stagePercent": completed * 100 / selected,
                }
            )
            emit(
                {
                    "kind": "volumes",
                    "part": index,
                    "total": len(ranges),
                    "resumed": resumed,
                    "eta": round(
                        (time.monotonic() - start) * (selected - completed) / processed
                    )
                    if processed
                    else None,
                }
            )
            fitz.TOOLS.store_shrink(100)
            gc.collect()
        if digest(source) != source_id:
            raise RuntimeError("原文发生变化，已停止合并")
        emit(
            {
                "kind": "progress",
                "type": "progress_start",
                "stage": "正在合并分卷",
                "overall": 99,
            }
        )
        for n, kind in enumerate(KINDS):
            if not control_path.exists():
                return 74
            merge(
                doc,
                [ledger.paths(i)[n] for i, _ in ranges],
                output / f"{source.stem}.zh-CN.{kind}.pdf",
                n == 1,
                bases[n],
                ranges,
            )
        if "--working-dir" in args:
            directory = Path(opt("--working-dir")) / source.stem
            directory.mkdir(parents=True, exist_ok=True)
            with (directory / "translate_tracking.json").open(
                "w", encoding="utf8"
            ) as file:
                file.write('{"page":[')
                cursor = 0
                for first, stop in ranges:
                    if cursor:
                        file.write(",")
                    file.write("{}," * (first - cursor))
                    cursor = stop
                    try:
                        data = json.loads(
                            (root / f"{first}.json").read_text(encoding="utf8")
                        )
                        if not isinstance(data, list) or len(data) != stop - first:
                            raise ValueError()
                    except (OSError, ValueError):
                        data = [{}] * (stop - first)
                    file.write(json.dumps(data, ensure_ascii=False)[1:-1])
                file.write(",{}" * (count - cursor))
                file.write("]}")
        if archive and (root / "replay.sqlite").is_file():
            shutil.copyfile(root / "replay.sqlite", archive)
        return 0
