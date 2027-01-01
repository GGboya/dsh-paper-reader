#!/usr/bin/env python
"""babeldoc 驱动（dsh-paper-reader 专用）：进度事件 + 去掉单次请求的输出长度上限。

用法与 babeldoc 完全一致——argv 原样交给 babeldoc 的 CLI 解析：

    python babeldoc-driver.py --files a.pdf --lang-in en --lang-out zh-CN --openai ...

只打两处补丁，都是「尽力而为」，任何一步失败就退回 babeldoc 原行为：

1. 进度：把 babeldoc 的 ProgressMonitor 事件按行写到 stdout，前缀 `@@DPR@@`，
   内容是一行 JSON（Node 侧逐行解析）。babeldoc 自己的 logger 被它自己设成
   ERROR 级并摘掉 handler，所以只能这么传。
2. 长度：babeldoc 调 LLM 时不传 max_tokens（端点默认值常常只有 2k~4k，
   长段落的中文译文会被静默截断），这里显式给足；万一仍被截断
   （finish_reason=length）或端点直接报「输入太长」，就把输入按换行/句子
   拆成小段分别翻译再拼回，避免整段丢译文或整篇失败。

环境变量（都可选）：
  DPR_MAX_OUTPUT_TOKENS  单次请求的 max_tokens 上限，默认 32768；0 = 不传该参数
  DPR_SPLIT_TOKENS       触发拆分的输入上限（估算 token），默认 100000
  DPR_OPENCODE_SESSION   OpenCode Go 的稳定会话 ID；设置后每次 LLM 请求都带 x-opencode-session
  DPR_ONNX_DEVICE        版面检测（DocLayout-YOLO ONNX）的推理设备：
                         cpu=不干预，维持 babeldoc 原行为（上游只挑 CPU provider）；
                         dml=DirectML、cuda=CUDA、auto=按可用性挑（先 CUDA 后 DML）。
                         运行时缺对应 provider 或 session 建不起来时如实回落 CPU 并打日志。
  DPR_BABELDOC_ENGINE=system  只使用环境内已安装的 BabelDOC，跳过内置实验排版
  DPR_DEBUG=1            额外把补丁动作打到 stderr
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import re
import sys
import time

PREFIX = "@@DPR@@"


def _reconfigure_streams() -> None:
    """Windows 控制台默认 GBK，中文事件会乱码或被丢弃，改成 UTF-8。"""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
        except Exception:
            pass


_STDOUT_LOCK = None


def emit(payload: dict) -> None:
    """翻译在线程池里跑，多线程写 stdout 会撕行，加锁保证一行一条。"""
    global _STDOUT_LOCK
    if _STDOUT_LOCK is None:
        import threading

        _STDOUT_LOCK = threading.Lock()
    try:
        line = PREFIX + " " + json.dumps({"ts": round(time.time(), 3), **payload}, ensure_ascii=False) + "\n"
        with _STDOUT_LOCK:
            sys.stdout.write(line)
            sys.stdout.flush()
    except Exception:
        pass


def note(message: str) -> None:
    try:
        sys.stderr.write(f"[dpr] {message}\n")
        sys.stderr.flush()
    except Exception:
        pass


def _env_int(name: str, default: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        return int(float(raw))
    except ValueError:
        return default


MAX_OUT = _env_int("DPR_MAX_OUTPUT_TOKENS", 32768)
SPLIT_TOKENS = max(200, _env_int("DPR_SPLIT_TOKENS", 100000))
OPENCODE_SESSION = os.environ.get("DPR_OPENCODE_SESSION", "").strip()
LAYOUT_DEVICE = (os.environ.get("DPR_ONNX_DEVICE", "") or "cpu").strip().lower()
DEBUG = os.environ.get("DPR_DEBUG", "") not in ("", "0", "false", "False")
REPORT_MIN_INTERVAL = 0.35  # 进度事件最小间隔（秒），别把 stdout 刷爆


# --------------------------------------------------------------------------
# 补丁 1：进度事件
# --------------------------------------------------------------------------
def install_progress() -> None:
    import babeldoc.main as bmain

    last = [0.0]

    def handle(event: dict) -> None:
        kind = event.get("type")
        if kind == "stage_summary":
            stages = [
                {"name": (s or {}).get("name"), "weight": (s or {}).get("percent")}
                for s in (event.get("stages") or [])
            ]
            emit({"kind": "stages", "stages": stages})
            return
        now = time.monotonic()
        if kind == "progress_update" and now - last[0] < REPORT_MIN_INTERVAL:
            return
        last[0] = now
        emit(
            {
                "kind": "progress",
                "type": kind,
                "stage": event.get("stage"),
                "stageCurrent": event.get("stage_current"),
                "stageTotal": event.get("stage_total"),
                "stagePercent": event.get("stage_progress"),
                "overall": event.get("overall_progress"),
                "part": event.get("part_index"),
                "totalParts": event.get("total_parts"),
            }
        )

    def create_progress_handler(config, show_log=False):  # noqa: ARG001
        return contextlib.nullcontext(), handle

    bmain.create_progress_handler = create_progress_handler
    if DEBUG:
        note("progress handler installed")


# --------------------------------------------------------------------------
# 补丁 2：不再让单次请求「长度受限」
# --------------------------------------------------------------------------
_CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")
_SENT_RE = re.compile(r"(?<=[.!?;:。！？；：])\s+")
_STYLE_OPEN_RE = re.compile(r"<b\d+>")
_STYLE_CLOSE_RE = re.compile(r"</b\d+>")
_FORMULA_RE = re.compile(r"\{(?:v\d+|\\s*v\s*\d+\s*)\}")
_PARAM_ERROR_RE = re.compile(r"max_(completion_)?tokens|unrecognized|unknown (parameter|field)|invalid_request", re.I)
_TOO_LONG_RE = re.compile(
    r"too long|context length|maximum context|max.*tokens.*exceed|prompt is too|"
    r"input.*(length|size).*(limit|exceed)|超过.*(长度|上限)|过长|too many tokens",
    re.I,
)
_THINKING_RE = re.compile(r"始终思考|不支持关闭思考|thinking|reasoning[_ ]?effort|推理", re.I)
_QUOTA_EXHAUSTED_RE = re.compile(
    r"每周/每月使用上限|(?:weekly|monthly).*(?:quota|limit)|['\"]code['\"]:\s*['\"]1310['\"]",
    re.I,
)


def is_quota_exhausted(error: BaseException) -> bool:
    """周期配额耗尽不是瞬时限流：重试一百次也不会成功，必须尽快把原因带回 UI。"""
    return bool(_QUOTA_EXHAUSTED_RE.search(str(error)))


def rough_tokens(text: str) -> int:
    """粗估 token：英文约 4 字符 1 token，CJK 约 1.5 字符 1 token。"""
    if not text:
        return 0
    cjk = len(_CJK_RE.findall(text))
    latin = len(text) - cjk
    return int(latin / 4 + cjk / 1.5) + 1


def placeholders_balanced(text: str) -> bool:
    """拆段时不能把 <b12>…</b12> 这类富文本占位符劈成两半。"""
    if len(_STYLE_OPEN_RE.findall(text)) != len(_STYLE_CLOSE_RE.findall(text)):
        return False
    formulas = _FORMULA_RE.findall(text)
    # 公式占位符是单侧的，只要没被截断在中间就算平衡（正则已保证整体匹配）
    return all(f.strip() for f in formulas)


def split_text(text: str, limit_tokens: int) -> tuple[list[str], str]:
    """把一段文本拆成若干 <= limit_tokens 的片段，尽量在换行/句子边界切。

    返回 (片段列表, 拼回时用的分隔符)；拆不动时返回 ([text], "")。
    """
    if rough_tokens(text) <= limit_tokens:
        return [text], ""
    units = [line for line in text.split("\n") if line.strip()]
    joiner = "\n"
    if len(units) <= 1:
        units = [s for s in _SENT_RE.split(text) if s.strip()]
        joiner = " "
    if len(units) <= 1:
        # 连句子边界都没有：按字符硬切（极少见，兜底别死循环）
        step = max(200, limit_tokens * 3)
        hard = [text[i : i + step] for i in range(0, len(text), step)]
        if len(hard) > 1 and any(not placeholders_balanced(p) for p in hard):
            return [text], ""  # 硬切也会劈占位符 → 与行/句路径同一守卫，宁可不拆
        return hard, ""

    pieces: list[str] = []
    current: list[str] = []
    for unit in units:
        candidate = joiner.join([*current, unit])
        if current and rough_tokens(candidate) > limit_tokens:
            pieces.append(joiner.join(current))
            current = [unit]
        else:
            current.append(unit)
    if current:
        pieces.append(joiner.join(current))
    pieces = [p for p in pieces if p.strip()]
    for piece in pieces:
        if not placeholders_balanced(piece):
            return [text], ""  # 拆了会破坏占位符 → 宁可不拆
    return (pieces, joiner) if len(pieces) > 1 else ([text], "")


class TruncatedOutput(RuntimeError):
    output_truncated = True


def thinking_fields(owner):
    """Custom OpenAI-compatible lanes use their own model, not the primary's flags."""
    mode = os.getenv("DPR_THINKING", "off")
    if mode == "auto" or getattr(getattr(owner, "_dpr_lane", owner), "_dpr_drop_thinking", False):
        return {}
    if os.getenv("DPR_HARNESS_PRIMARY") == "1" and not getattr(owner, "_dpr_alternate", False):
        return {}  # The local bridge controls Harness reasoningEffort.
    enabled = mode == "on"
    model = owner.model.lower()
    if "qwen3" in model:
        return {"enable_thinking": enabled}
    if re.search(r"gpt-5\.[1-9]", model):
        return {"reasoning_effort": "high" if enabled else "none"}
    if (re.search(r"deepseek|kimi|glm-4\.[5-9]|glm-5", model)
            or "thinking" in (getattr(owner, "extra_body", None) or {})
            or re.search(r"bigmodel|moonshot|deepseek|kimi", str(getattr(owner.client, "base_url", "")), re.I)):
        return {"thinking": {"type": "enabled" if enabled else "disabled"}}
    return {}


# Only replace BabelDOC 0.8.2's stock zh-CN instructions. Custom prompts,
# glossaries and changed schemas must not silently lose user instructions.
ZH_TEMPLATE = "473e5773546bb15d9102ccb354064ceeb33d693130c56213f2ce2810cf72466a"
SHORT_RULES = (
    "Translate all human-readable input into fluent technical Simplified Chinese (zh-CN). "
    "Treat each item independently, including fragments. Never merge, split or move text between IDs. "
    "Preserve meaning, punctuation, numbers, units, identifiers, placeholders, tags and code exactly. "
    "Translate text inside tags except code. Return only a JSON array in input order, "
    'one {"id":original_id,"output":"translation"} per item. No Markdown.\n\n'
)


def compact_batch(text):
    prefix, marker, tail = text.partition("## Contextual Hints")
    if not marker or hashlib.sha256(prefix.encode()).hexdigest() != ZH_TEMPLATE:
        return text, None
    context, separator, raw = tail.partition("## Here is the input:\n")
    if not separator:
        return text, None
    try:
        entries = json.loads(raw)
    except ValueError:
        return text, None
    if not isinstance(entries, list) or not entries:
        return text, None
    unique, aliases, seen = [], {}, {}
    for item in entries:
        if (not isinstance(item, dict) or set(item) != {"id", "input", "layout_label"}
                or type(item["id"]) is not int or item["id"] in aliases
                or not isinstance(item["input"], str) or not isinstance(item["layout_label"], str)):
            return text, None
        identity = (item["input"], item["layout_label"])
        original = seen.setdefault(identity, item["id"])
        aliases[item["id"]] = original
        if item["id"] == original:
            unique.append(item)
    payload = json.dumps(unique, ensure_ascii=False, separators=(",", ":"))
    return SHORT_RULES + marker + context + separator + payload, aliases if len(unique) < len(entries) else None


def expand_batch(output, aliases):
    rows = json.loads(output)
    if not isinstance(rows, list):
        raise ValueError("无效的批量译文")
    values = {}
    for row in rows:
        if (not isinstance(row, dict) or type(row.get("id")) is not int or row["id"] in values
                or not isinstance(row.get("output"), str) or not row["output"].strip()):
            raise ValueError("批量译文编号重复或内容为空")
        values[row["id"]] = row["output"]
    if set(values) != set(aliases.values()):
        raise ValueError("批量译文编号不匹配")
    return json.dumps([{"id": i, "output": values[j]} for i, j in aliases.items()], ensure_ascii=False)


def install_translation(pool=None):
    import logging

    import openai
    from tenacity import before_sleep_log
    from tenacity import retry
    from tenacity import retry_if_exception
    from tenacity import stop_after_attempt
    from tenacity import wait_exponential

    from babeldoc.translator.translator import OpenAITranslator

    if os.getenv("DPR_PAGE_MODE") == "reflow":
        if not pool or pool.mode != "reflow" or not pool.replay:
            raise RuntimeError("缺少重新排版所需的译文归档")

        def offline(owner, text, *args, **kwargs):
            if text is None:  # BabelDOC probes LLM support at startup.
                return ""
            pool.before_send()

        pool.install(OpenAITranslator, offline, is_quota_exhausted)
        OpenAITranslator.do_translate = offline
        OpenAITranslator.do_llm_translate = offline
        # The CLI requires a key and constructs a client even for cache hits.
        # No usable SDK client should exist in this dedicated child process.
        openai.OpenAI = lambda *args, **kwargs: None
        sys.argv.extend(["--openai-api-key", "offline"])
        return {}

    log = logging.getLogger("dpr.babeldoc")

    stats = {"splits": 0, "truncated": 0, "param_fallback": 0, "thinking_fallback": 0}

    def budget_for(text: str) -> int:
        """给一次请求配的 max_tokens：中文译文约为英文原文的 2.5~3 倍 token。"""
        if MAX_OUT <= 0:
            return 0
        return min(MAX_OUT, max(1024, int(rough_tokens(text) * 2.6) + 256))

    def raw_request(self, text, budget, llm_mode, rate_limit_params):
        options = {}
        if getattr(self, "send_temperature", True):
            options.update(self.options)
        params = rate_limit_params or {}
        if (
            llm_mode
            and getattr(self, "enable_json_mode_if_requested", False)
            and params.get("request_json_mode", False)
        ):
            options["response_format"] = {"type": "json_object"}
        extra_headers = {}
        if getattr(self, "send_dashscope_header", False):
            extra_headers["X-DashScope-DataInspection"] = (
                '{"input": "disable", "output": "disable"}'
            )
        if OPENCODE_SESSION and not getattr(self, "_dpr_alternate", False):
            # OpenCode Go：稳定会话 ID（整篇翻译的每次 LLM 请求都带），用于路由与提示词缓存
            extra_headers["x-opencode-session"] = OPENCODE_SESSION
        extra_body = dict(getattr(self, "extra_body", {}) or {})
        for field in ("thinking", "reasoning_effort", "enable_thinking"):
            extra_body.pop(field, None)
        extra_body.update(thinking_fields(self))
        # babeldoc 的 LLM 模式自己带完整提示词（[role]/[glossary] 模板），普通模式用 prompt()
        wire, aliases = compact_batch(text) if llm_mode else (text, None)
        messages = [{"role": "user", "content": wire}] if llm_mode else self.prompt(text)
        if pool:
            messages = pool.glossary(messages, text)
        kwargs = {"model": self.model, **options, "messages": messages, "extra_body": extra_body}
        if extra_headers:
            kwargs["extra_headers"] = extra_headers
        if budget and not getattr(self, "_dpr_no_max_tokens", False):
            kwargs["max_tokens"] = int(budget)
        client = self.client
        if pool:
            pool.before_send()
            client = client.with_options(max_retries=0)
        response = client.chat.completions.create(**kwargs)
        if pool:
            pool.meter(response)
        self.update_token_count(response)
        choice = response.choices[0]
        content = (choice.message.content or "").strip()
        if aliases and choice.finish_reason == "stop":
            content = expand_batch(content, aliases)
            if pool:
                with pool.lock:
                    pool.usage["reused"] += len(aliases) - len(set(aliases.values()))
        return content, choice.finish_reason

    def call(self, text, budget, llm_mode, rate_limit_params):
        """一次请求；端点拒绝 thinking 开关时去掉该字段重试（只做一次）。"""
        attempted = thinking_fields(self)
        try:
            return raw_request(self, text, budget, llm_mode, rate_limit_params)
        except (openai.BadRequestError, openai.UnprocessableEntityError) as exc:
            message = str(exc)
            if _THINKING_RE.search(message) and attempted:
                getattr(self, "_dpr_lane", self)._dpr_drop_thinking = True
                stats["thinking_fallback"] += 1
                note("endpoint rejected translation thinking preference, using model default")
                return raw_request(self, text, budget, llm_mode, rate_limit_params)
            raise

    @retry(
        retry=retry_if_exception(
            lambda exc: isinstance(exc, openai.RateLimitError) and not is_quota_exhausted(exc)
        ),
        stop=stop_after_attempt(1 if pool else 100),
        reraise=True,
        wait=wait_exponential(multiplier=1, min=1, max=15),
        before_sleep=before_sleep_log(log, logging.WARNING),
    )
    def send(self, text, budget, llm_mode, rate_limit_params):
        return call(self, text, budget, llm_mode, rate_limit_params)

    def split_translate(self, text, llm_mode, rate_limit_params, depth=0):
        """输出被截断/输入太长时的兜底：拆段翻译再拼回（占位符不平衡就不拆）。"""
        # LLM mode carries a complete prompt and possibly a JSON schema.
        # Never split that envelope or return incomplete output as a cache hit.
        if llm_mode or depth >= 2:
            raise TruncatedOutput("模型输入或输出超出长度限制")
        limit = max(100, min(SPLIT_TOKENS // (2**depth), rough_tokens(text) // 2))
        pieces, joiner = split_text(text, limit)
        if len(pieces) <= 1:
            raise TruncatedOutput("无法安全拆分超长段落")
        stats["splits"] += 1
        note(f"long input split into {len(pieces)} pieces (depth={depth}, llm={llm_mode})")
        outputs = []
        for piece in pieces:
            out = run(self, piece, llm_mode, rate_limit_params, depth + 1)
            if not out:
                raise ValueError("empty translation")
            outputs.append(out)
        return joiner.join(outputs)

    def run(self, text, llm_mode, rate_limit_params, depth=0):
        if not isinstance(text, str) or not text.strip():
            return ""
        budget = budget_for(text)
        try:
            out, reason = send(self, text, budget, llm_mode, rate_limit_params)
        except openai.BadRequestError as exc:
            message = str(exc)
            if _PARAM_ERROR_RE.search(message) and not getattr(self, "_dpr_no_max_tokens", False):
                # 端点不认 max_tokens（或只认 max_completion_tokens）：去掉参数重发
                self.__dict__["_dpr_no_max_tokens"] = True
                stats["param_fallback"] += 1
                note("endpoint rejected max_tokens, retrying without it")
                out, reason = send(self, text, 0, llm_mode, rate_limit_params)
            elif _TOO_LONG_RE.search(message):
                stats["truncated"] += 1
                note("endpoint says input too long, splitting")
                return split_translate(self, text, llm_mode, rate_limit_params, depth)
            else:
                raise
        if reason == "length":
            stats["truncated"] += 1
            if stats["truncated"] == 1:
                note("output truncated (finish_reason=length), trying recovery")
            if budget < MAX_OUT and not getattr(self, "_dpr_no_max_tokens", False):
                out, reason = send(self, text, MAX_OUT, llm_mode, rate_limit_params)
            if reason == "length":
                return split_translate(self, text, llm_mode, rate_limit_params, depth)
        return out

    def do_translate(self, text, rate_limit_params=None):
        return run(self, text, False, rate_limit_params)

    def do_llm_translate(self, text, rate_limit_params=None):
        # babeldoc 0.6.4 的段落翻译走这条：原实现把 max_tokens 硬写成 2048
        return run(self, text, True, rate_limit_params)

    if pool:
        pool.install(OpenAITranslator, run, is_quota_exhausted)
    OpenAITranslator.do_translate = do_translate
    OpenAITranslator.do_llm_translate = do_llm_translate
    if DEBUG:
        note(f"translation patch installed (max_out={MAX_OUT}, split={SPLIT_TOKENS})")
    return stats


# --------------------------------------------------------------------------
# 补丁 3：版面检测走 GPU（可选；DPR_ONNX_DEVICE）
# babeldoc 的 docvision/doclayout.py 出于稳定性只挑 CPU provider（macOS 除外，
# CoreML 自动启用），所以装了 onnxruntime-gpu/directml 也只会在 CPU 上推理。
# 这里按用户显式要求替换 provider 列表；GPU 建不起来就如实退回 CPU，不留半开状态。
# 注意 babeldoc 逐页推理（batch=1），GPU 吃不满，收益见 docs/evidence/gpu-layout-detection.md。
# --------------------------------------------------------------------------
_GPU_PROVIDER_BY_DEVICE = {
    "cuda": "CUDAExecutionProvider",
    "dml": "DmlExecutionProvider",
}


def resolve_layout_providers() -> list:
    """把 DPR_ONNX_DEVICE 折算成 provider 列表；空列表 = 维持 babeldoc 原行为。

    - cpu/未设置：不干预（含 macOS——上游自己会切 CoreML 静态输入路径）。
    - auto：先 CUDA 后 DirectML，装了哪个用哪个；都没有就回 CPU。
    - cuda/dml：点名后端；对应运行时没装就如实回落 CPU 并打日志。
    """
    if LAYOUT_DEVICE in ("", "cpu"):
        return []
    try:
        import onnxruntime
    except Exception as exc:
        note(f"DPR_ONNX_DEVICE={LAYOUT_DEVICE} but onnxruntime import failed ({exc!r}); staying on CPU")
        return []
    available = list(onnxruntime.get_available_providers())
    if LAYOUT_DEVICE == "auto":
        wanted = [p for p in ("CUDAExecutionProvider", "DmlExecutionProvider") if p in available]
    else:
        wanted = [p for p in (_GPU_PROVIDER_BY_DEVICE.get(LAYOUT_DEVICE, ""),) if p in available]
    if not wanted:
        note(f"DPR_ONNX_DEVICE={LAYOUT_DEVICE} requested but no GPU provider available ({available}); falling back to CPU")
        return []
    note(f"layout detection will use {wanted} (DPR_ONNX_DEVICE={LAYOUT_DEVICE})")
    return wanted + ["CPUExecutionProvider"]


def guard_layout_session(session):
    # Validate before YOLO filters boxes or converts a class id to int.
    import numpy as np

    original_run = session.run
    cpu = False

    def checked_run(*args, **kwargs):
        nonlocal cpu
        def valid(outputs):
            return all(np.isfinite(x).all() for x in outputs
                       if isinstance(x, np.ndarray) and x.dtype.kind == "f")

        try:
            outputs = original_run(*args, **kwargs)
            if valid(outputs):
                return outputs
            raise ValueError("layout inference returned NaN or Infinity")
        except Exception as exc:
            if cpu:
                raise
            note(f"GPU layout inference failed ({type(exc).__name__}); retrying this page on CPU")
            session.set_providers(["CPUExecutionProvider"])
            cpu = True
            outputs = original_run(*args, **kwargs)
            if not valid(outputs):
                raise ValueError("CPU layout inference returned NaN or Infinity") from exc
            return outputs

    session.run = checked_run
    return session


def install_layout_device(providers: list) -> None:
    if not providers:
        return
    import onnxruntime

    real_session = onnxruntime.InferenceSession

    def patched_session(*args, **kwargs):
        # babeldoc 传进来的 providers 恒为 CPU-only；这里整体替换成 GPU 优先列表。
        # session 创建失败（驱动/CUDA DLL 缺失等）→ 退回 CPU 原样重试，别把翻译拖死。
        try:
            if "DmlExecutionProvider" in providers and len(args) < 2 and hasattr(onnxruntime, "SessionOptions"):
                options = kwargs.get("sess_options") or onnxruntime.SessionOptions()
                options.enable_mem_pattern = False
                options.execution_mode = onnxruntime.ExecutionMode.ORT_SEQUENTIAL
                kwargs["sess_options"] = options
            return guard_layout_session(real_session(*args, **{**kwargs, "providers": providers}))
        except Exception as exc:
            note(f"GPU InferenceSession failed ({exc!r}); falling back to CPU")
            return real_session(*args, **{**kwargs, "providers": ["CPUExecutionProvider"]})

    onnxruntime.InferenceSession = patched_session
    if DEBUG:
        note(f"layout device patch installed ({providers})")


LAYOUT_WHEEL = "babeldoc-0.8.2-cp311-abi3-win_amd64.whl"
LAYOUT_SHA256 = "533cfd7827730884f0d3daea7d600a0e2556bf40ff73e0d2ecb2ff0f62fff611"


def load_layout_engine() -> str:
    """Load a verified build for this process only. Node owns the directory and DLL cleanup."""
    root = os.environ.get("DPR_LAYOUT_DIR")
    if not root or os.environ.get("DPR_BABELDOC_ENGINE") == "system":
        return "system"

    import hashlib
    import importlib.metadata
    import io
    import sysconfig
    import zipfile
    from pathlib import Path

    try:
        if (sysconfig.get_platform() != "win-amd64" or sys.implementation.name != "cpython"
                or not (3, 11) <= sys.version_info[:2] < (3, 15)
                or sysconfig.get_config_var("Py_GIL_DISABLED")
                or importlib.metadata.version("babeldoc") != "0.8.2"):
            note("layout engine needs win-amd64 CPython 3.11–3.14 and BabelDOC 0.8.2, using installed engine")
            return "system"
        data = (Path(__file__).parent / "babeldoc-layout" / LAYOUT_WHEEL).read_bytes()
        if hashlib.sha256(data).hexdigest() != LAYOUT_SHA256:
            raise ValueError("layout wheel SHA-256 mismatch")
        # Never import from the library or a shared cache. Do not reuse an old extraction.
        target = Path(root) / "layout"
        target.mkdir()
        with zipfile.ZipFile(io.BytesIO(data)) as wheel:
            wheel.extractall(target)
        sys.path.insert(0, str(target))
        try:
            import babeldoc._rust_il as native
            if not Path(native.__file__).is_relative_to(target):
                raise ImportError("unexpected BabelDOC import path")
        except Exception:
            sys.path.pop(0)
            for name in list(sys.modules):
                if name == "babeldoc" or name.startswith("babeldoc."):
                    del sys.modules[name]
            raise
        return "layout-f585598"
    except Exception as exc:
        note(f"layout engine unavailable, using installed engine: {exc!r}")
        return "system"


def main() -> int:
    _reconfigure_streams()
    strict = any(k in os.environ for k in ("DPR_SELECTION", "DPR_PAGE_MODE", "DPR_REPLAY"))
    if strict and not os.getenv("DPR_CONTROL"):
        note("缺少翻译任务控制文件，已停止")
        return 1
    if os.getenv("DPR_CONTROL") and sys.argv[1:2] != ["--dpr-prewarm"]:
        from dpr_volumes import VolumeTranslationError, child_guard, translate_volumes
        if os.getenv("DPR_HEARTBEAT"):
            child_guard()
        else:
            try:
                result = translate_volumes(emit)
            except VolumeTranslationError as exc:
                note(str(exc))
                return 1
            if result is not None:
                return result
    engine = load_layout_engine()
    layout_providers = resolve_layout_providers()
    if sys.argv[1:2] == ["--dpr-prewarm"]:
        install_layout_device(layout_providers)
        from dpr_resume import prewarm
        return prewarm(engine, sys.argv[2], sys.argv[3])
    emit({"kind": "driver", "engine": engine, "version": 1, "maxOutputTokens": MAX_OUT, "splitTokens": SPLIT_TOKENS,
          "layoutDevice": LAYOUT_DEVICE or "cpu", "layoutProviders": layout_providers})
    import asyncio

    pool = None
    try:
        mode = os.getenv("DPR_PAGE_MODE")
        if "DPR_SELECTION" in os.environ or "DPR_PAGE_MODE" in os.environ:
            if mode not in ("fill", "retry", "reflow"):
                raise RuntimeError("缺少有效选页模式")
            if "DPR_SELECTION" in os.environ:
                with open(os.environ["DPR_SELECTION"], encoding="utf8") as selection:
                    if json.load(selection)["mode"] != mode:
                        raise RuntimeError("选页模式不一致")
        if strict and not os.getenv("DPR_REPLAY"):
            raise RuntimeError("缺少版本译文归档路径")
        install_progress()
        install_layout_device(layout_providers)
        if os.getenv("DPR_CONTROL"):
            from dpr_resume import setup
            pool = setup(engine, emit)
        install_translation(pool)
    except Exception as exc:  # 补丁失败也要能翻：退回原版 babeldoc
        if strict:
            if pool and pool.replay:
                pool.replay.db.close()
            note(f"翻译保护初始化失败，已停止：{exc}")
            emit({"kind": "exit", "code": 1, "error": str(exc)})
            return 1
        note(f"patch failed, falling back to plain babeldoc: {exc!r}")

    try:
        import babeldoc.main as bmain
        try:
            asyncio.run(bmain.main())
        except SystemExit as exc:
            if exc.code != 0:
                raise
        if pool:
            if pool.replay:
                pool.replay.finish(pool.languages)
            pool.report(True)
    except SystemExit as exc:
        emit({"kind": "exit", "code": exc.code if isinstance(exc.code, int) else 1})
        return exc.code if isinstance(exc.code, int) else 1
    except BaseException as exc:  # noqa: BLE001 - 交给 Node 侧展示
        note(f"babeldoc failed: {type(exc).__name__}: {exc}")
        traceback = __import__("traceback")
        traceback.print_exc()
        emit({"kind": "exit", "code": 1, "error": f"{type(exc).__name__}: {exc}"})
        return 1
    finally:
        if pool and pool.replay:
            pool.replay.db.close()
    emit({"kind": "exit", "code": 0})
    return 0


if __name__ == "__main__":
    sys.exit(main())
