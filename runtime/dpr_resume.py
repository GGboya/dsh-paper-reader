"""Document-local checkpoints and an in-process, live translation scheduler."""

import hashlib
import json
import os
import sqlite3
import threading
import time
from pathlib import Path


def digest(path):
    with open(path, "rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def key(*parts):
    return hashlib.sha256(
        json.dumps(parts, ensure_ascii=False, sort_keys=True).encode()
    ).hexdigest()


class ReplayError(RuntimeError):
    pass


class Replay:
    """Version-local scratch archive. Node promotes only successful jobs."""

    def __init__(self, path, doc, first, stop, readonly, tracking=None):
        self.first, self.stop = first, stop
        self.doc, self.readonly, self.tracking = doc, readonly, tracking
        self.lock = threading.Lock()
        self.failed = False
        uri = Path(path).resolve().as_uri() + ("?mode=ro" if readonly else "?mode=rwc")
        self.db = sqlite3.connect(uri, uri=True, check_same_thread=False)
        try:
            if readonly:
                count = self.db.execute(
                    "SELECT count(*) FROM coverage WHERE doc=? AND page>=? AND page<?",
                    (doc, first, stop),
                ).fetchone()[0]
                if count != stop - first:
                    raise ReplayError("所选页缺少可复用译文，请先翻译这些页面")
            else:
                self.db.execute("PRAGMA journal_mode=DELETE")
                self.db.execute("CREATE TABLE IF NOT EXISTS coverage("
                                "doc TEXT, page INTEGER, PRIMARY KEY(doc,page))")
                self.db.execute("CREATE TABLE IF NOT EXISTS replay("
                                "doc TEXT, start INTEGER, stop INTEGER, k TEXT, v TEXT, checksum TEXT,"
                                "PRIMARY KEY(doc,k,start,stop))")
                # Invalidate batches touching this span, retaining unaffected paragraphs.
                self.db.execute("DELETE FROM replay WHERE doc=? AND start<? AND stop>?",
                                (doc, stop, first))
        except Exception:
            self.db.close()
            raise

    def _write(self, first, stop, k, value):
        args = (self.doc, first, stop, k, value)
        self.db.execute("INSERT OR REPLACE INTO replay VALUES (?,?,?,?,?,?)",
                        (*args, key(*args)))

    def record(self, k, value):
        with self.lock:
            try:
                self._write(self.first, self.stop, k, value)
            except Exception:
                self.failed = True
                raise
        return value

    def _read(self, k, exact=False):
        span = "start=? AND stop=?" if exact else "start>=? AND stop<=?"
        rows = self.db.execute(
            "SELECT start,stop,v,checksum FROM replay WHERE doc=? AND k=? AND " + span,
            (self.doc, k, self.first, self.stop),
        )
        result = None
        for first, stop, value, checksum in rows:
            if (not isinstance(value, str) or not value.strip()
                    or checksum != key(self.doc, first, stop, k, value)
                    or (result is not None and value != result)):
                raise ReplayError("译文损坏或段落存在多个译法，请缩小重排范围")
            result = value
        return result

    def lookup(self, k, text, languages):
        with self.lock:
            try:
                value = self._read(k, exact=True)
                if value is not None:
                    return value
                # BabelDOC 0.8.2 groups paragraphs across page boundaries. Changing
                # the selection changes IDs, surrounding titles and batch sizes.
                _, marker, data = text.rpartition("## Here is the input:\n")
                items = json.loads(data) if marker else []
                if not isinstance(items, list) or not items:
                    raise ReplayError("缺少可复用译文")
                outputs = []
                for item in items:
                    value = self._read(key("paragraph", languages, item["input"]))
                    if value is None:
                        raise ReplayError("缺少可复用段落译文")
                    outputs.append({"id": item["id"], "output": value})
                return json.dumps(outputs, ensure_ascii=False)
            except Exception as exc:
                # Rust can catch callback errors and continue with original text.
                self.failed = True
                raise ReplayError("译文资料不足，已停止重新排版") from exc

    def finish(self, languages):
        if self.failed:
            raise ReplayError("译文资料不足或损坏，无法完成操作，请重新翻译所选页")
        if self.readonly:
            return
        if self.tracking and self.tracking.is_file():
            pages = json.loads(self.tracking.read_text(encoding="utf8"))["page"]
            if len(pages) == self.stop - self.first:
                for i, page in enumerate(pages, self.first):
                    values = {}
                    for row in page.get("paragraph", []):
                        source, out = row.get("input"), row.get("output")
                        if isinstance(source, str) and isinstance(out, str) and out.strip():
                            values.setdefault(source, set()).add(out)
                    for source, outputs in values.items():
                        self._write(i, i + 1, key("paragraph", languages, source),
                                    next(iter(outputs)) if len(outputs) == 1 else None)
        self.db.executemany("INSERT OR REPLACE INTO coverage VALUES (?,?)",
                            ((self.doc, i) for i in range(self.first, self.stop)))
        self.db.commit()


def open_replay(path, document, first, stop, readonly, tracking):
    """Retry transient SQLite contention only, before any translation requests."""
    for attempt in range(3):
        try:
            return Replay(path, document, first, stop, readonly, tracking)
        except sqlite3.Error as exc:
            code = getattr(exc, "sqlite_errorcode", 0) & 255
            detail = getattr(exc, "sqlite_errorname", type(exc).__name__)
            if code in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
                if attempt < 2:
                    time.sleep(0.5 * (attempt + 1))
                    continue
                reason = "译文归档正被占用，请等待上一任务结束后重试"
            elif code in (sqlite3.SQLITE_CORRUPT, sqlite3.SQLITE_NOTADB):
                reason = "译文归档格式异常，请保留原文件并检查备份"
            elif code == sqlite3.SQLITE_FULL:
                reason = "译文归档写入失败，请检查磁盘剩余空间"
            elif readonly and code == sqlite3.SQLITE_CANTOPEN:
                reason = "无法打开重排所需的只读译文归档，请检查版本文件"
            else:
                reason = "无法访问译文归档，请检查文件和目录权限后重试"
            raise ReplayError(f"{reason}（{detail}）") from exc


class Checkpoints:
    def __init__(self, root, source, engine):
        root = Path(root)
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.document = os.environ.get("DPR_SOURCE_ID") or digest(source)
        self.engine = engine
        self.lock = threading.Lock()
        self.db = sqlite3.connect(
            root / (self.document + ".sqlite"), check_same_thread=False
        )
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=NORMAL")
        self.db.execute(
            "CREATE TABLE IF NOT EXISTS entries(k TEXT PRIMARY KEY, v TEXT, checksum TEXT)"
        )

    def get(self, k):
        try:
            with self.lock:
                row = self.db.execute(
                    "SELECT v,checksum FROM entries WHERE k=?", (k,)
                ).fetchone()
            if row and key(k, row[0]) == row[1]:
                return json.loads(row[0])
        except (ValueError, sqlite3.Error, TypeError):
            pass
        return None

    def put(self, k, value):
        try:
            raw = json.dumps(value, allow_nan=False, ensure_ascii=False)
            with self.lock, self.db:
                self.db.execute(
                    "INSERT OR REPLACE INTO entries VALUES (?,?,?)",
                    (k, raw, key(k, raw)),
                )
        except (ValueError, TypeError, sqlite3.Error):
            pass


def install_layout(store, emit):
    from babeldoc.docvision.doclayout import OnnxModel
    from babeldoc.rust_layout_service import LayoutService, ModelConfig

    begin, advance = LayoutService.begin, LayoutService.next_page

    def start(self, inputs):
        begin(self, inputs)
        self._resume = None
        if type(self.model) is not OnnxModel or self.config.debug:
            return
        try:
            stamp = key("layout-v1", store.engine, digest(self.model.model_path))
        except OSError:
            return
        # This model is a lazy, ordered, per-page generator. Feed it only misses.
        pages = self.pages
        state = {"index": 0, "hits": 0}
        self._resume = state, stamp

        def missing():
            for page in pages:
                if page is not None:
                    yield page

        self.generator.close()
        self.generator = iter(
            self.model.handle_document(
                missing(),
                self.pdf,
                ModelConfig(self.config, self.flag),
                lambda *_: None,
            )
        )

    def next_page(self):
        if self._resume is None:
            return advance(self)
        state, stamp = self._resume
        i = state["index"]
        if i == len(self.pages):
            emit({"kind": "layout-cache", "hits": state["hits"], "total": i})
            return advance(self)
        page = self.pages[i]
        k = key(stamp, page.page_number + int(os.getenv("DPR_VOLUME_START", "0")))
        saved = None if os.getenv("DPR_REBUILD_LAYOUT") else store.get(k)
        state["index"] += 1
        if saved is not None:
            if self.flag is not None:
                self.flag.checkpoint()
            media, boxes = saved
            self.pages[i] = None
            state["hits"] += 1
            return (
                i,
                tuple(media) if media else None,
                [
                    (tuple(map(tuple, coords)), conf, name)
                    for coords, conf, name in boxes
                ],
            )
        result = advance(self)
        if result is not None and result[0] == i:
            store.put(k, result[1:])
        return result

    LayoutService.begin, LayoutService.next_page = start, next_page


class Lane:
    def __init__(self, identity, model, client, qps, limit):
        self.identity, self.model, self.client = identity, model, client
        self.qps, self.limit = qps, limit
        self.active = self.done = self.failures = 0
        self.next_at = 0.0
        self.disabled = False
        self.window = min(limit, 4)
        self.latency = 0
        self.successes = 0
        self.tokens = 0
        self.minute = []


class Pool:
    def __init__(self, control, store, primary_id, qps, emit):
        self.control = Path(control)
        self.store = store
        self.emit = emit
        self.lock = threading.Condition()
        self.primary = Lane(primary_id, None, None, qps, qps)
        self.lanes = [self.primary]
        self.revision = None
        self.checked = self.reported = 0
        self.hits = 0
        self.mode = os.getenv("DPR_PAGE_MODE")
        self.replay = None
        self.languages = None
        self.plan = (
            json.loads(Path(os.environ["DPR_PLAN_FILE"]).read_text(encoding="utf8"))
            if os.getenv("DPR_PLAN_FILE")
            else json.loads(os.getenv("DPR_PLAN") or "{}")
        )
        try:
            import psutil

            self.process = psutil.Process()
        except ImportError:
            self.process = None
        self.terms = self.plan.get("terms", {})
        self.started = time.monotonic()
        self.usage = {
            "reused": 0,
            "sharedHits": 0,
            "reasoning": 0,
            "reasoningReports": 0,
            "input": 0,
            "output": 0,
            "unmetered": 0,
            "requests": 0,
            "cost": 0.0,
        }
        self.price = self.plan.get("rates", {})
        self.local = threading.local()
        self.exhausted = lambda exc: False
        self.stripes = [threading.Lock() for _ in range(257)]

    def glossary(self, messages, text):
        matched = [
            f"{a} = {b}"
            for a, b in self.terms.items()
            if a.casefold() in text.casefold()
        ]
        if not matched:
            return messages
        rule = (
            "Use this terminology when translating prose. Preserve all placeholders, identifiers and requested output format.\n"
            + "\n".join(matched)
        )
        if messages and messages[0].get("role") == "system":
            return [
                dict(messages[0], content=messages[0]["content"] + "\n" + rule),
                *messages[1:],
            ]
        return [{"role": "system", "content": rule}, *messages]

    def meter(self, response):
        lane = getattr(self.local, "lane", None)
        if not lane:
            return
        usage = getattr(response, "usage", None)
        incoming = getattr(usage, "prompt_tokens", 0) or 0
        outgoing = getattr(usage, "completion_tokens", 0) or 0
        rates = self.price.get(lane.model or getattr(self.local, "primary_model", ""))
        with self.lock:
            self.usage["requests"] += 1
            self.usage["input"] += incoming
            self.usage["output"] += outgoing
            details = getattr(usage, "completion_tokens_details", None)
            reasoning = getattr(details, "reasoning_tokens", None)
            if type(reasoning) is int and reasoning >= 0:
                self.usage["reasoning"] += reasoning
                self.usage["reasoningReports"] += 1
            if not rates or not (incoming or outgoing):
                self.usage["unmetered"] += 1
            else:
                self.usage["cost"] += (
                    incoming * rates[0] + outgoing * rates[1]
                ) / 1000000
            lane.tokens += incoming + outgoing
            if hasattr(self.local, "slot"):
                self.local.slot[1] += incoming + outgoing

    def refresh(self):
        now = time.monotonic()
        if now - self.checked < 0.3:
            return
        self.checked = now
        try:
            spec = json.loads(self.control.read_text(encoding="utf8"))
            if spec["revision"] == self.revision:
                return
            entries = spec["entries"]
            endpoints = {}
            if entries:
                config = self.control.parent.parent / "translate.json"
                endpoints = {
                    e["id"]: e
                    for e in json.loads(config.read_text(encoding="utf8"))["endpoints"]
                }
            lanes = [self.primary]
            for entry in entries:
                e = endpoints.get(entry["id"])
                if (
                    not e
                    or e["baseUrl"] != entry["baseUrl"]
                    or e["model"] != entry["model"]
                ):
                    continue
                identity = key(e["id"], e["baseUrl"], e["model"])
                lane = next((x for x in self.lanes if x.identity == identity), None)
                if not lane or lane.disabled or lane.client.api_key != e["apiKey"]:
                    import openai

                    client = openai.OpenAI(
                        base_url=e["baseUrl"],
                        api_key=e["apiKey"],
                        max_retries=0,
                        timeout=120,
                    )
                    lane = Lane(
                        identity, e["model"], client, entry["qps"], entry["limit"]
                    )
                lane.qps, lane.limit = entry["qps"], entry["limit"]
                lane.window = min(lane.limit, lane.window)
                lanes.append(lane)
            self.lanes = lanes
            if len(lanes) != len(entries) + 1:
                self.emit({"kind": "pool-missing"})
            self.revision = spec["revision"]
            self.primary.disabled = False
            self.report(True)
        except (OSError, ValueError, KeyError, TypeError):
            self.lanes = [self.primary]
            self.revision = None

    def report(self, force=False):
        now = time.monotonic()
        if force or now - self.reported >= 2:
            self.reported = now
            self.emit(
                {
                    "kind": "pool",
                    "hits": self.hits,
                    "rss": round(self.process.memory_info().rss / 1024**2)
                    if self.process
                    else None,
                    "usage": dict(self.usage),
                    "speed": round(
                        self.usage["requests"] / max(1, now - self.started), 2
                    ),
                    "revision": self.revision,
                    "lanes": [
                        {
                            "model": x.model,
                            "active": x.active,
                            "window": x.window,
                            "latency": round(x.latency, 2),
                            "tokens": x.tokens,
                            "done": x.done,
                            "failures": x.failures,
                            "disabled": x.disabled,
                        }
                        for x in self.lanes
                    ],
                }
            )

    def acquire(self, exclude):
        with self.lock:
            while True:
                self.refresh()
                candidates = [
                    x for x in self.lanes if not x.disabled and x not in exclude
                ]
                if not candidates:
                    return None
                now = time.monotonic()
                free = []
                for x in candidates:
                    if x.active >= x.window:
                        continue
                    x.minute = [r for r in x.minute if now - r[0] < 60]
                    if (
                        len(x.minute) >= self.plan.get("rpm", 0) > 0
                        or sum(r[1] for r in x.minute) >= self.plan.get("tpm", 0) > 0
                    ):
                        continue
                    free.append(x)
                if free:
                    lane = min(free, key=lambda x: x.next_at)
                    if lane.next_at <= now:
                        lane.active += 1
                        self.local.began = now
                        self.local.slot = [now, 0]
                        lane.minute.append(self.local.slot)
                        lane.next_at = now + 1 / lane.qps
                        return lane
                self.lock.wait(min(0.3, lane.next_at - now) if free else 0.3)

    def before_send(self):
        """A split or parameter fallback makes extra requests within one reservation."""
        if self.mode == "reflow":
            if self.replay:
                self.replay.failed = True
            raise ReplayError("重新排版禁止调用模型")
        lane = getattr(self.local, "lane", None)
        if lane is None:
            return
        if self.local.first:
            self.local.first = False
            return
        with self.lock:
            while True:
                now = time.monotonic()
                lane.minute = [r for r in lane.minute if now - r[0] < 60]
                if (
                    len(lane.minute) >= self.plan.get("rpm", 0) > 0
                    or sum(r[1] for r in lane.minute) >= self.plan.get("tpm", 0) > 0
                ):
                    self.lock.wait(0.3)
                    continue
                delay = lane.next_at - now
                if delay <= 0:
                    self.local.slot = [now, 0]
                    lane.minute.append(self.local.slot)
                    lane.next_at = time.monotonic() + 1 / lane.qps
                    return
                self.lock.wait(delay)

    def release(self, lane, error):
        with self.lock:
            lane.active -= 1
            if error is None:
                lane.done += 1
                elapsed = time.monotonic() - getattr(
                    self.local, "began", time.monotonic()
                )
                if lane.latency and elapsed > max(3, 2.5 * lane.latency):
                    lane.window = max(1, lane.window - 1)
                    lane.successes = 0
                else:
                    lane.successes += 1
                    if lane.successes >= lane.window:
                        lane.window = min(lane.limit, lane.window + 1)
                        lane.successes = 0
                lane.latency = (
                    0.8 * lane.latency + 0.2 * elapsed if lane.latency else elapsed
                )
            else:
                lane.failures += 1
                lane.window = max(1, lane.window // 2)
                lane.successes = 0
                status = getattr(error, "status_code", None)
                if status in (401, 402, 403, 404) or (
                    status == 429 and self.exhausted(error)
                ):
                    lane.disabled = True
                elif status == 429:
                    headers = getattr(getattr(error, "response", None), "headers", {})
                    delay = str(headers.get("retry-after", ""))
                    lane.next_at = time.monotonic() + (
                        min(300, max(1, int(delay))) if delay.isdigit() else 15
                    )
                elif not status or status >= 500:
                    lane.next_at = time.monotonic() + 3
            if all(x.disabled for x in self.lanes):
                self.emit({"kind": "pool-unavailable"})
            self.report()
            self.lock.notify_all()

    def install(self, translator, run, exhausted):
        self.exhausted = exhausted

        def wrap(llm):
            def translate(owner, text, ignore_cache=False, rate_limit_params=None):
                if not isinstance(text, str) or not text.strip():
                    return ""
                owner.translate_call_count += 1
                cache = self.mode not in ("retry", "reflow") and not (ignore_cache or owner.ignore_cache)
                if self.replay:
                    self.languages = (owner.lang_in, owner.lang_out)
                    replay_key = key("prompt", self.languages, llm, text,
                                     bool((rate_limit_params or {}).get("request_json_mode")))
                if self.mode == "reflow":
                    if not self.replay:
                        raise ReplayError("缺少可复用译文")
                    saved = self.replay.lookup(replay_key, text, self.languages)
                    owner.translate_cache_call_count += 1
                    with self.lock:
                        self.hits += 1
                    return saved
                thinking = os.getenv("DPR_THINKING", "off")
                request = key(
                    "prompt-v1" if thinking == "off" else "prompt-v1-" + thinking,
                    self.terms,
                    self.store.engine if self.store else "",
                    owner.lang_in,
                    owner.lang_out,
                    llm,
                    text,
                    bool((rate_limit_params or {}).get("request_json_mode")),
                    os.getenv("DPR_MAX_OUTPUT_TOKENS"),
                    os.getenv("DPR_SPLIT_TOKENS"),
                )
                with self.stripes[int(request[:8], 16) % len(self.stripes)]:
                    # A document-local pointer, not another copy of the text.
                    shared = key("reuse-lane-v1", request)
                    with self.lock:
                        self.refresh()
                        lanes = list(self.lanes)
                    if cache:
                        for lane in lanes:
                            saved = (
                                self.store.get(key(request, lane.identity))
                                if self.store
                                else None
                            )
                            if not saved and lane is self.primary and not self.terms and thinking == "off":
                                try:
                                    saved = owner.cache.get(text)
                                except Exception:
                                    pass
                            if isinstance(saved, str) and saved.strip():
                                owner.translate_cache_call_count += 1
                                with self.lock:
                                    self.hits += 1
                                    self.report()
                                return self.replay.record(replay_key, saved) if self.replay else saved
                        if self.store and os.getenv("DPR_REUSE_MODELS") == "1":
                            pointer = self.store.get(shared)
                            source_lane = pointer.get("lane") if isinstance(pointer, dict) else None
                            if isinstance(source_lane, str):
                                saved = self.store.get(key(request, source_lane))
                                if isinstance(saved, str) and saved.strip():
                                    owner.translate_cache_call_count += 1
                                    with self.lock:
                                        self.hits += 1
                                        self.usage["sharedHits"] += 1
                                        self.report()
                                    return self.replay.record(replay_key, saved) if self.replay else saved
                    excluded = set()
                    last = None
                    attempts = 0
                    while attempts < 5:
                        lane = self.acquire(excluded)
                        if not lane:
                            if (
                                last
                                and any(not x.disabled for x in self.lanes)
                                and (getattr(last, "status_code", None) in (408, 429)
                                     or (getattr(last, "status_code", None) or 500) >= 500)
                                and not getattr(last, "output_truncated", False)
                            ):
                                excluded.clear()
                                continue
                            break
                        attempts += 1
                        error = None
                        try:
                            self.local.primary_model = owner.model
                            self.local.lane, self.local.first = lane, True
                            target = (
                                owner
                                if lane is self.primary
                                else Alternate(owner, lane)
                            )
                            out = run(target, text, llm, rate_limit_params)
                            if not isinstance(out, str) or not out.strip():
                                raise ValueError("empty translation")
                        except Exception as exc:
                            last = error = exc
                            excluded.add(lane)
                            continue
                        finally:
                            self.local.lane = None
                            self.release(lane, error)
                        if cache:
                            if self.store:
                                self.store.put(key(request, lane.identity), out)
                                self.store.put(shared, {"lane": lane.identity})
                            if lane is self.primary and not self.terms and thinking == "off":
                                try:
                                    owner.cache.set(text, out)
                                except Exception:
                                    pass
                        return self.replay.record(replay_key, out) if self.replay else out
                    status = getattr(last, "status_code", None)
                    if getattr(last, "output_truncated", False):
                        reason = "模型输出仍被截断"
                    elif isinstance(status, int):
                        reason = f"HTTP {status}"
                    elif isinstance(last, ValueError) and str(last) == "empty translation":
                        reason = "模型返回空译文"
                    else:
                        reason = type(last).__name__ if last else "无可用端点"
                    self.emit({"kind": "translation-failed", "reason": reason, "attempts": attempts})
                    raise RuntimeError(
                        "翻译端点均不可用，请检查额度、凭据或网络"
                    ) from None

            return translate

        translator.translate = wrap(False)
        translator.llm_translate = wrap(True)


class Alternate:
    """Only reuse prompt formatting and usage accounting, never primary credentials or headers."""

    def __init__(self, owner, lane):
        self.client = lane.client
        self._dpr_lane = lane
        self.model = lane.model
        self.prompt = owner.prompt
        self.update_token_count = owner.update_token_count
        self.options = {}
        self.extra_body = {}
        self.enable_json_mode_if_requested = getattr(
            owner, "enable_json_mode_if_requested", False
        )
        self._dpr_alternate = True


def setup(engine, emit):
    import sys
    from importlib.metadata import version

    store = None
    try:
        store = Checkpoints(
            os.environ["DPR_CHECKPOINTS"],
            sys.argv[sys.argv.index("--files") + 1],
            engine + "-" + version("babeldoc"),
        )
        if engine == "layout-f585598" or version("babeldoc") == "0.8.2":
            install_layout(store, emit)
    except Exception as exc:
        emit({"kind": "cache-unavailable", "reason": type(exc).__name__})
    pool = Pool(
        os.environ["DPR_CONTROL"],
        store,
        "offline" if os.getenv("DPR_PAGE_MODE") == "reflow" else os.environ["DPR_PRIMARY"],
        int(sys.argv[sys.argv.index("--qps") + 1]),
        emit,
    )
    path = os.getenv("DPR_REPLAY")
    if pool.mode and not path:
        raise ReplayError("缺少版本译文归档路径")
    if path:
        source = Path(sys.argv[sys.argv.index("--files") + 1])
        first = int(os.getenv("DPR_VOLUME_START", "0"))
        if os.getenv("DPR_VOLUME_STOP"):
            stop = int(os.environ["DPR_VOLUME_STOP"])
        else:
            import pymupdf
            with pymupdf.open(source) as doc:
                stop = first + len(doc)
        tracking = None
        if "--working-dir" in sys.argv:
            work = Path(sys.argv[sys.argv.index("--working-dir") + 1])
            tracking = work / source.stem / "translate_tracking.json"
        document = os.getenv("DPR_SOURCE_ID") or digest(source)
        pool.replay = open_replay(path, document, first, stop, pool.mode == "reflow", tracking)
    return pool


def prewarm(engine, source, work):
    """Only render and detect pages. No translator, API key or prompt is needed."""
    from importlib.metadata import version
    from types import SimpleNamespace

    import pymupdf
    from babeldoc.docvision.doclayout import OnnxModel
    from babeldoc.rust_layout_service import project_result

    if version("babeldoc") != "0.8.2":
        return 1
    work = Path(work)

    heartbeat = os.getenv("DPR_WARM_HEARTBEAT")

    def watch():
        while True:
            if heartbeat:
                try:
                    if (
                        time.time() - Path(heartbeat).stat().st_mtime > 60
                        or not Path(os.environ["DPR_CONTROL"]).exists()
                    ):
                        os._exit(2)
                except OSError:
                    os._exit(2)
            if (work / "stop").exists() or not work.is_dir():
                # This process only warms layout entries, each page has its own transaction.
                os._exit(2)
            time.sleep(1)

    threading.Thread(target=watch, daemon=True).start()
    store = Checkpoints(
        os.environ["DPR_CHECKPOINTS"], source, engine + "-" + version("babeldoc")
    )
    try:
        if heartbeat and store.document != os.environ["DPR_WARM_SOURCE"]:
            return 2
        config = SimpleNamespace(raise_if_cancelled=lambda: None)
        with pymupdf.open(source) as pdf:
            first = int(os.getenv("DPR_WARM_FIRST", "0"))
            stop = int(os.getenv("DPR_WARM_STOP", str(len(pdf))))
            if not 0 <= first < stop <= len(pdf):
                return 1
            model = OnnxModel.from_pretrained()
            stamp = key("layout-v1", store.engine, digest(model.model_path))
            for i in range(first, stop):
                if (work / "stop").exists():
                    return 2
                k = key(stamp, i)
                if store.get(k) is None:
                    page = SimpleNamespace(page_number=i)
                    _, result = next(
                        model.handle_document([page], pdf, config, lambda *_: None)
                    )
                    store.put(k, project_result(page, result, pdf, i)[1:])
                    if store.get(k) is None:
                        return 1
                if (i - first) % 8 == 0 or i == stop - 1:
                    (work / "progress").write_text(
                        f"{i - first + 1}/{stop - first}", encoding="ascii"
                    )
                    pymupdf.TOOLS.store_shrink(70)
        return 0
    finally:
        store.db.close()
