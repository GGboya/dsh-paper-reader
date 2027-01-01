"""Page selection contract with the reader. Internal intervals are zero-based, half-open."""

import json
import re
from pathlib import Path

import pymupdf as fitz


HAN = re.compile(r"[㐀-䶿一-鿿豈-﫿\U00020000-\U000323af]")


def read_selection(path, count, size, stack, source):
    data = json.loads(Path(path).read_text(encoding="utf8"))
    if not isinstance(data, dict) or type(data.get("total")) is not int or data["total"] != count:
        raise ValueError("选择页数与原文总页数不一致，请重新选择")
    mode = data.get("mode")
    pages = data.get("pages")
    if mode not in ("fill", "retry", "reflow"):
        raise ValueError("选页操作无效")
    if not isinstance(pages, list) or not pages or any(
        type(p) is not int or not 1 <= p <= count for p in pages
    ):
        raise ValueError("目标页码为空或超出原文范围")
    ranges = []
    for p in sorted(set(pages)):
        if ranges and ranges[-1][1] == p - 1 and p - ranges[-1][0] <= size:
            ranges[-1] = (ranges[-1][0], p)
        else:
            ranges.append((p - 1, p))

    bases = []
    for field in ("baseZh", "baseDual"):
        name = data.get(field)
        if name is None:
            if data.get("versionId") is not None or mode != "fill":
                raise ValueError("目标版本缺少中文或双语 PDF，无法保留未选页")
            bases.append(source)
            continue
        if not isinstance(name, str) or not Path(name).is_absolute():
            raise ValueError("目标版本 PDF 路径无效")
        base = stack.enter_context(fitz.open(name))
        if not base.is_pdf or base.needs_pass or len(base) != count:
            raise ValueError("目标版本无法读取或与原文页数不符")
        bases.append(base)
    if (bases[0] is source) != (bases[1] is source):
        raise ValueError("目标版本缺少中文或双语 PDF")
    return mode, ranges, bases


def validate_translation(source, first, stop, candidates):
    with fitz.open(candidates[0]) as mono, fitz.open(candidates[1]) as dual:
        if any(len(doc) != stop - first for doc in (mono, dual)):
            raise ValueError(f"第 {first + 1}–{stop} 页分卷页数不一致")
        for local, index in enumerate(range(first, stop)):
            if not source[index].get_text().strip():
                continue  # No extractable source text, e.g. a scan or blank page.
            for doc, label in ((mono, "中文"), (dual, "双语")):
                if not HAN.search(doc[local].get_text()):
                    raise ValueError(f"第 {index + 1} 页{label} PDF 未检测到中文译文")
