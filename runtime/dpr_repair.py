"""Offline screenshot inspection and bounded PDF edits. All paths come from the host."""
import base64
import html
import json
from pathlib import Path
import re
import shutil
import statistics
import sys
import unicodedata

import pymupdf as pdf

pdf.TOOLS.set_small_glyph_heights(True)


def require(ok, message):
    if not ok:
        raise ValueError(message)


def picture(page, box):
    scale = min(3, 1450 / max(box.width, box.height))
    pix = page.get_pixmap(matrix=pdf.Matrix(scale, scale), clip=box, alpha=False)
    return base64.b64encode(pix.tobytes("png")).decode("ascii")


def lines(page, rect):
    rows = []
    for block in page.get_text("dict", flags=pdf.TEXTFLAGS_DICT & ~(pdf.TEXT_PRESERVE_IMAGES | pdf.TEXT_PRESERVE_LIGATURES))["blocks"]:
        for line in block.get("lines", []):
            box = pdf.Rect(line["bbox"])
            if not box.intersects(rect):
                continue
            spans = line["spans"]
            text = "".join(s["text"] for s in spans).strip()
            if text and (box & rect).get_area() > box.get_area() * .22:
                rows.append((box, text, spans, line["dir"]))
    rows.sort(key=lambda r: (round(r[0].y0/3), r[0].x0))
    return rows


def read(rows):
    return "\n".join(row[1] for row in rows)


def compact(text):
    return re.sub(r"\s+", "", text)


def diagnostics(rows):
    return [dict(text=t[:512], bounds=[round(x, 1) for x in box], font=s[0]["font"][:64],
                 size=round(s[0]["size"], 1), rotated=abs(direction[1]) > .01)
            for box, t, s, direction in rows[:60]]


SCRIPT = re.compile(r'([_^])\{([A-Za-z0-9+\-]{1,12})\}')


def outside_pixels(page, rect):
    # Compare the entire rendered page, including the original half of dual PDFs.
    # Bound memory even on poster-sized pages. Mask only pixels touched by the box.
    scale = min(2, 2600 / max(page.rect.width, page.rect.height))
    matrix = pdf.Matrix(scale, scale)
    pix = page.get_pixmap(matrix=matrix, alpha=False)
    pix.clear_with(255, (rect * matrix).irect)
    return pix.digest


def glyphs(page, rect, verify=False):
    # Unlike clipped text extraction, the trace includes glyphs outside the crop
    # box. Keep the order and identity of all unselected characters, even hidden ones.
    outside = []
    inside = []
    for span in page.get_texttrace():
        for code, gid, origin, bbox in span["chars"]:
            if chr(code).isspace():
                continue
            box = pdf.Rect(bbox)
            if box.intersects(rect):
                if verify:
                    require(rect.contains(box) and gid != 0 and span["type"] != 3
                            and span["opacity"] > 0, "排版缺字或文字溢出，请调整文本或字号")
                inside.append(code)
            else:
                outside.append((code, origin))
    return outside, inside


def unchanged(before, after):
    return len(before) == len(after) and all(
        a == b and abs(x-u) < .05 and abs(y-v) < .05
        for (a, (x, y)), (b, (u, v)) in zip(before, after))


def region_pixels(page, rect):
    scale = min(3, 1450 / max(rect.width, rect.height))
    return page.get_pixmap(matrix=pdf.Matrix(scale, scale), clip=rect, alpha=False).digest


def table_cells(page, clip):
    # Treat ruled cells as independent layout units. Never flatten a grid
    # into a single paragraph, even when one selection crosses several rows.
    if not hasattr(page, 'find_tables'):
        return []
    paths = page.get_drawings()
    if sum(clip.intersects(p['rect'] + (-1,-1,1,1)) for p in paths) < 2:
        return []
    try:
        tables = page.find_tables(strategy='lines_strict').tables
    except (ValueError, RuntimeError):
        return []
    for table in tables:
        if not clip.intersects(pdf.Rect(table.bbox)):
            continue
        cells = []
        for bounds in table.cells:
            cell = pdf.Rect(bounds)
            if not cell.intersects(clip) or (cell & clip).get_area() < .18*cell.get_area():
                continue
            rows = lines(page, cell)
            if rows and all(cell.contains(row[0]) for row in rows):
                cells.append(dict(box=list(cell), text=read(rows)[:300]))
        if cells:
            return sorted(cells, key=lambda c:(c['box'][1],c['box'][0]))[:64]
    return []


def text_region(page, clip):
    # A single horizontal paragraph may be cut at either edge. Snap only
    # inside that PDF block; never cross a rule or pull in another column.
    blocks = page.get_text('dict', flags=pdf.TEXTFLAGS_DICT & ~pdf.TEXT_PRESERVE_IMAGES)['blocks']
    hits = [b for b in blocks if any(clip.intersects(pdf.Rect(l['bbox'])) for l in b.get('lines', []))]
    if len(hits) != 1:
        return clip
    block = hits[0]
    box = pdf.Rect(block['bbox'])
    if clip.contains(box) or (box & clip).get_area() < .55 * box.get_area():
        return clip
    if any(abs(line['dir'][1]) > .01 for line in block['lines']):
        return clip
    area = (clip | (box + (-1,-1,1,1))) & page.rect
    if area.width-clip.width > 72 or area.height-clip.height > 50:
        return clip
    if any(area.intersects(pdf.Rect(b['bbox'])) for b in blocks if b is not block):
        return clip
    if any(area.intersects(d['rect'] + (-.3,-.3,.3,.3)) for d in page.get_drawings()):
        return clip
    return area


def code_region(src, dst, clip):
    require(src.rect == dst.rect, '原文和译文页面尺寸不一致')
    def mono(row):
        return all(re.search('courier|mono|consolas|menlo|fixed|code', s['font'], re.I)
                   or s['flags'] & 8 for s in row[2] if s['text'].strip())
    rows = lines(src, src.rect)
    # Match a compacted translation to an uninterrupted monospace listing.
    target = lines(dst, dst.rect)
    for i, row in enumerate(rows):
        if not mono(row) or (i and mono(rows[i-1]) and row[0].y0-rows[i-1][0].y1 <= 24):
            continue
        block = [row]
        for nxt in rows[i+1:]:
            if not mono(nxt) or nxt[0].y0-block[-1][0].y1 > 24 or nxt[0].y0 < block[-1][0].y1-2:
                break
            block.append(nxt)
        if len(block) < 5 or not re.search(r'/\*|#define|typedef\b|static\s+void', read(block)):
            continue
        if block[-1][1].strip() in ('/**','/*') and any(
                t[1].strip()==block[-1][1].strip() and t[0].intersects(block[-1][0]) for t in target):
            block.pop()
        bounds = pdf.Rect(row[0])
        for part in block:
            bounds |= part[0]
        group = []
        for t in target:
            if not bounds.intersects(t[0]):
                continue
            if t[0].y0-(group[-1][0].y1 if group else bounds.y0) > 12:
                break
            group.append(t)
        if not group or not any(t[0].intersects(clip) for t in group):
            continue
        if group[-1][0].y1-bounds.y0 > bounds.height*.8:
            continue
        identifiers = set(re.findall(r'[A-Za-z_]\w{4,}', read(block)))
        flat = re.sub(r'[\s_]', '', read(group))
        if sum(word.replace('_','') in flat for word in identifiers) < 2:
            continue
        region = pdf.Rect(bounds)
        for part in group:
            region |= part[0]
        region = (region + (-3,-3,3,3)) & dst.rect
        require(all(t in group for t in target if region.intersects(t[0])), '恢复代码会覆盖其他译文，已停止')
        require(not any(region.intersects(d['rect'] + (-1,-1,1,1)) for d in dst.get_drawings())
                and not any(region.intersects(pdf.Rect(img['bbox'])) for p in (src,dst) for img in p.get_image_info()),
                '代码区域与图形重叠，已保留当前译文')
        require(all(t in block for t in rows if t[0].intersects(region)), '代码区有其他正文，已保留当前译文')
        return region
    selected = [r for r in rows if r[0].intersects(clip) and mono(r)]
    require(selected and all(clip.x0 <= r[0].x0 and r[0].x1 <= clip.x1 for r in selected),
            '请框住完整的等宽代码行')
    first = selected[0][0].y0
    require(first >= clip.y0, '请框全代码首行')
    last = max(r[0].y1 for r in selected)
    # A whole listing can collapse into a short translated paragraph. Only
    # extend through a continuous monospace run into otherwise empty space.
    whole = (len(selected) >= 5 and clip.width >= .55*src.rect.width and
             re.search(r'#\s*(include|define)|typedef\b|/\*|^\s*static\b', read(selected), re.M))
    if whole:
        for b, _, spans, direction in rows:
            if b.y0 < last or b.x1 <= clip.x0 or b.x0 >= clip.x1:
                continue
            if not mono((b, '', spans, direction)) or b.y0-last > 36 or b.x0 < clip.x0 or b.x1 > clip.x1:
                break
            last = b.y1
        # A separator translated into a long string of dashes may run past
        # the crop box. Never extend sideways over real neighbouring text.
        spill = [chr(c[0]) for sp in dst.get_texttrace() for c in sp['chars']
                 if clip.y0 <= c[2][1] <= clip.y1 and c[2][0] >= clip.x1]
        if spill and set(spill) <= set('-–—* '):
            clip = pdf.Rect(clip.x0, clip.y0, dst.rect.x1, clip.y1)
    # A compacted translation can end above the closing brace in the source.
    balance = read(selected).count('{') - read(selected).count('}')
    if balance > 0 and not whole:
        for row in rows:
            box, text = row[:2]
            if box.y0 < last or box.x1 <= clip.x0 or box.x0 >= clip.x1:
                continue
            if not mono(row) or box.y1 > clip.y1 + 48 or box.y0-last > 16:
                break
            last = box.y1
            balance += text.count('{') - text.count('}')
            if not balance:
                break
    require(whole or balance <= 0, '请框全代码块，包括结束括号')
    area = pdf.Rect(clip.x0, max(clip.y0, first-4), clip.x1, max(clip.y1, last+2))
    require(all(mono(r) and area.contains(r[0]) for r in rows if area.intersects(r[0])),
            '代码与其他正文混排，请只框选代码')
    require(not any(area.intersects(pdf.Rect(img['bbox'])) for img in src.get_image_info()),
            '代码区含图片，请缩小选区')
    if area.y1 > clip.y1:
        extra = pdf.Rect(area.x0, clip.y1, area.x1, area.y1)
        require(not any(extra.intersects(r[0]) for r in lines(dst, dst.rect))
                and not any(extra.intersects(d['rect'] + (-1,-1,1,1)) for d in dst.get_drawings()),
                '恢复完整代码会覆盖下方内容，已保留当前译文')
    return area


def comment_slots(page, area):
    # Only the prose inside C comments is editable. Skip quoted literals,
    # delimiters, Doxygen tags and parameter names. Keep the original glyphs
    # for everything outside the explicitly returned slots.
    data = page.get_text("rawdict", clip=area, flags=pdf.TEXTFLAGS_RAWDICT & ~pdf.TEXT_PRESERVE_IMAGES)
    lines_raw = [line for block in data["blocks"] for line in block.get("lines", [])]
    rows = []
    for line in sorted(lines_raw, key=lambda l: (l['bbox'][1], l['bbox'][0])):
        chars = [c for span in line['spans'] for c in span['chars']]
        rows.append((''.join(c['c'] for c in chars), chars))
    # Doxygen may start on the previous page. Require a run of starred
    # lines ending at a real closing delimiter before treating it as prose.
    prefix, close, _ = '\n'.join(t for t, _ in rows).partition('*/')
    block_comment = bool(close and re.search(r'(?m)^\s*\*\s*@(brief|param|retval)\b', prefix)
                         and all(t.lstrip().startswith('*') for t in prefix.splitlines() if t.strip()))
    slots = []
    for i, (text, chars) in enumerate(rows):
        pos = 0
        while pos < len(text):
            if not block_comment:
                token = re.search(r'''"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|//|/\*''', text[pos:])
                if not token:
                    break
                pos += token.end()
                if token[0][0] != '/':
                    continue
                block_comment = token[0] == '/*'
            end = text.find('*/', pos) if block_comment else -1
            stop = len(text) if end < 0 else end
            match = re.match(r'[\s*!<]*(?:@(?:param\s+\S+|retval(?=\s+None\.?\s*$)|retval\s+\S+|\w+)\s+)?', text[pos:stop])
            start = pos + match.end()
            mapping = re.match(r'\w+\s*=\s*\w+\s*-+>\s*', text[start:stop])
            if mapping:
                start += mapping.end()
            phrase = text[start:stop].rstrip(' *-')
            if re.search('[a-zA-Z]{2}', phrase) and not re.match(r'[@\\]|^\w+\.\w+$', phrase):
                chunk = chars[start:start+len(phrase)]
                bounds = pdf.Rect(chunk[0]['bbox']) | pdf.Rect(chunk[-1]['bbox'])
                tail = None
                if not block_comment and i+1 < len(rows):
                    following, more = rows[i+1]
                    # Only join tight PDF wraps with a plausible incomplete
                    # sentence. Never consume a statement or another comment.
                    if (more and 0 < more[0]['origin'][1]-chunk[0]['origin'][1] < 1.35*bounds.height
                            and abs(more[0]['origin'][0]-chars[0]['origin'][0]) < 1
                            and re.fullmatch(r'[\w +)\-.,]+', following, re.ASCII)
                            and ((phrase.count('(') > phrase.count(')') and ')' in following)
                                 or (phrase.endswith(' from') and re.fullmatch(r'R\d+', following.strip())))):
                        phrase += ' ' + following.strip()
                        tail = pdf.Rect(more[0]['bbox']) | pdf.Rect(more[-1]['bbox'])
                slots.append((phrase, bounds, chunk[0]['origin'], tail))
            if end < 0:
                break
            pos, block_comment = end+2, False
    return slots


def write_comments(page, area, translations):
    slots = comment_slots(page, area)
    require(isinstance(translations, list) and slots and len(translations) == len(slots),
            '请按 inspect 返回的注释顺序提交等量译文')
    edits = []
    protected = glyphs(page, pdf.Rect(-1,-1,-1,-1))[0]
    removed = []
    for (old, box, origin, tail), value in zip(slots, translations):
        require(isinstance(value, str) and not re.search(r'[\x00-\x1f]|/\*|\*/|\\$', value),
                '注释不可包含换行或注释边界')
        if not value.strip() or old == value:
            continue
        value = value.strip()
        runs = [(part, 'cour' if part.isascii() else 'china-s')
                for part in re.findall(r'[\x20-\x7e]+|[^\x20-\x7e]+', value)]
        widths = [pdf.get_text_length(part, fontname=name, fontsize=1) for part, name in runs]
        size = min(box.height, box.width / max(.01, sum(widths)))
        require(size >= .76*box.height and area.contains(box), '注释过长，请精简译文，保留代码列对齐')
        page.add_redact_annot(box + (.4, 2, -.4, -2), fill=False)
        if tail is not None:
            require(area.contains(tail), '注释续行超出选区')
            page.add_redact_annot(tail + (.4, 2, -.4, -2), fill=False)
            removed.append(tail)
        edits.append((origin, size, value, runs, widths))
        removed.append(box)
    require(edits, '未提供需要替换的注释')
    page.apply_redactions(images=0, graphics=0)
    expected = [(code,xy) for code,xy in protected if not any(
        b.x0-.1 <= xy[0] < b.x1-.1 and b.y0 <= xy[1] <= b.y1 for b in removed)]
    require(unchanged(expected,glyphs(page, pdf.Rect(-1,-1,-1,-1))[0]), '注释与代码相邻，无法安全分离')
    for (x, y), size, value, runs, widths in edits:
        for (part, name), width in zip(runs, widths):
            page.insert_text((x, y), part, fontname=name, fontsize=size)
            x += width * size
    actual = compact(page.get_text(clip=area))
    require(all(compact(value) in actual for _, _, value, _, _ in edits), '注释写入不完整')


def formula_region(src, dst, clip):
    source = lines(src, clip)
    hits = [i for i, row in enumerate(source) if '=' in row[1]]
    require(len(hits) == 1 and src.rect == dst.rect, '请只框选一个完整等式')
    i = hits[0]
    area = pdf.Rect(source[i][0])
    expression = source[i][1]
    for row in source[i+1:]:
        continued = expression.count('(') > expression.count(')') or expression.endswith(('+', '-', '×', '÷', '−', '_'))
        if (not continued and not row[1].startswith(('+', '-', '×', '÷', '−'))) or row[0].y0-area.y1 > source[i][0].height:
            break
        area |= row[0]
        expression += row[1]
    require(expression.count('(') == expression.count(')'), '请框全公式续行')
    targets = lines(dst, pdf.Rect(clip.x0, area.y0, clip.x1, area.y1))
    require(sum('=' in row[1] for row in targets) == 1, '无法安全定位译文公式，请重新框选等式')
    for row in targets:
        area |= row[0]
    area += (-1, -1, 1, 1)
    require(src.rect.contains(area) and len(lines(src, area)) >= 1, '请框全原文公式及续行')
    if not clip.contains(area):
        require(area.width <= clip.width+100 and area.height <= clip.height+36 and
                all(clip.intersects(row[0]) or row[1].startswith(('+','-','×','÷','−'))
                    for row in lines(dst,area)), '请框全公式，避免覆盖相邻正文')
    return area


def isolate_dual_formula(page, rect):
    # BabelDOC writes absolute Tm / hex Tj pairs in a translated fullpage form.
    # Clone both forms before editing. Rewriting the entire form via redaction
    # can round unrelated glyph coordinates on the same page.
    forms = page.get_xobjects()
    right = [f for f in forms if not f[2] and abs(f[3][0]-page.rect.width/2)<.01]
    if len(right)!=1 or rect.x0 < right[0][3][0]:
        return False
    outer, name, _, bounds = right[0]
    nested = [f for f in forms if f[2]==outer and f[1]=='fullpage']
    doc = page.parent
    if len(nested)!=1 or doc.xref_stream(outer).strip()!=b'/fullpage Do' or not re.fullmatch('fzFrm[0-9]+', name):
        return False
    kind, resources = doc.xref_get_key(page.xref,'Resources')
    if kind == 'xref':
        resources = doc.xref_object(int(resources.split()[0]))
    if kind not in ('xref','dict') or doc.xref_get_key(outer,'Resources')[0]!='dict':
        return False
    inner=nested[0][0]
    data=doc.xref_stream(inner)
    def omit(match):
        x=bounds[0]+float(match[1])
        y=page.rect.height-float(match[2])
        return b'' if rect.contains(pdf.Point(x,y)) else match[0]
    result=re.sub(rb'1 0 0 1 ([0-9.]+) ([0-9.]+) Tm <[a-fA-F0-9]+> Tj',omit,data)
    if data==result:
        return False
    child, parent=doc.get_new_xref(),doc.get_new_xref()
    doc.update_object(child,doc.xref_object(inner))
    doc.update_stream(child,result)
    doc.update_object(parent,doc.xref_object(outer))
    doc.update_stream(parent,doc.xref_stream(outer))
    doc.xref_set_key(parent,'Resources/XObject/fullpage',f'{child} 0 R')
    doc.xref_set_key(page.xref,'Resources',resources)
    doc.xref_set_key(page.xref,'Resources/XObject/'+name,f'{parent} 0 R')
    return True


def fix_aliases(sheet, text):
    # MuPDF maps shared glyph IDs to the last Unicode alias in the font.
    # Only rewrite unambiguous aliases in the newly generated fragment.
    def canonical(m):
        char = chr(int(m[2], 16))
        normal = '-' if char == '\u2011' else unicodedata.normalize('NFC', char)
        if char not in text and normal in text and len(normal) == 1 and ord(normal) <= 0xffff:
            return m[1] + f'<{ord(normal):04x}>'.encode()
        return m[0]
    doc = sheet.parent
    for font in sheet.get_fonts():
        kind, ref = doc.xref_get_key(font[0], 'ToUnicode')
        if kind == 'xref':
            key = int(ref.split()[0])
            cmap = doc.xref_stream(key)
            fixed = re.sub(rb'(?im)^(<[a-f0-9]{4}> )<([a-f0-9]{4})>$', canonical, cmap)
            def range_alias(m):
                first, last, base = (int(item, 16) for item in m.groups())
                if not (0xf900 <= base <= 0xfaff and 0 <= last-first < 100):
                    return m[0]
                codes = ''.join(f'<{base+i:04x}>' for i in range(last-first+1))
                def convert(item):
                    char = chr(int(item[1], 16))
                    norm = unicodedata.normalize('NFC', char)
                    if char not in text and norm in text and ord(norm) <= 0xffff:
                        return f'<{ord(norm):04x}>'
                    return item[0]
                mapped = re.sub(r'<([0-9a-f]{4})>', convert, codes)
                if mapped == codes:
                    return m[0]
                return f'<{first:04x}> <{last:04x}> [{mapped}]'.encode()
            fixed = re.sub(rb'(?im)^<([a-f0-9]{4})> <([a-f0-9]{4})> <([a-f0-9]{4})>$', range_alias, fixed)
            if fixed != cmap:
                doc.update_stream(key, fixed)


def repair_style(rows, size):
    spans = [s for row in rows for s in row[2] if s['text'].strip()]
    baselines = sorted(row[2][0]['origin'][1] for row in rows)
    steps = [b-a for a,b in zip(baselines, baselines[1:]) if .99*size <= b-a <= 2.1*size]
    leading = statistics.median(steps)/size if steps else 1.18
    root = Path.home()/'.cache'/'babeldoc'/'fonts'
    han = [s for s in spans if 'SourceHan' in s['font'].replace(' ', '')]
    if not han:
        return leading, None, ''
    primary = max(han, key=lambda s:len(s['text']))['font']
    family = 'SourceHan' + ('Serif' if 'Serif' in primary else 'Sans')
    region = next((k for k in ('CN','TW','HK','JP','KR') if k in primary), 'CN')
    weight = 'Bold' if 'Bold' in primary else 'Regular'
    latin = [s for s in spans if re.search('[A-Za-z]',s['text'])]
    italic = sum(len(s['text']) for s in latin if 'Italic' in s['font']) > sum(len(s['text']) for s in latin)/2
    western = ('BoldItalic' if weight=='Bold' else 'Italic') if italic else weight
    files = [f'{family}{region}-{weight}.ttf',f'NotoSans-{western}.ttf']
    require(all((root/name).is_file() for name in files), '缺少匹配的 BabelDOC 字体，请先恢复字体缓存')
    css = ''.join(f'@font-face {{font-family:dpr{i};src:url({name})}}' for i,name in enumerate(files))
    return leading, pdf.Archive(str(root)), css


def replace(page, rect, text, factor, memo, formula=None):
    rows = lines(page, rect)
    require(rows, "未识别到可编辑文字，请框选完整译文或改用整页重译")
    require(all(r[3][0] > 0 and abs(r[3][1]) < .01 and
                (rect.contains(r[0]) or (formula and rect.x1 == page.rect.x1 and
                 rect.contains(r[0] & page.rect) and r[1].endswith('---'))) for r in rows),
            "选区截断了行或包含旋转文字，请框住完整段落，或使用整页处理")
    require(not page.first_annot and not page.first_widget and
            not any(rect.intersects(link["from"]) for link in page.get_links()),
            "区域含链接或页面有 PDF 批注，请使用整页处理")
    require(not any(rect.intersects(pdf.Rect(b["bbox"])) for b in page.get_image_info()),
            "选区包含图片，无法安全替换文字，请使用整页处理")
    require(not any(r[0].intersects(rect) and r not in rows
                    for r in lines(page, page.rect)), "边缘有其他文字，请调整框选范围")
    require(page.rect.contains(rect), "选区超出页面")
    outside, selected = glyphs(page, rect)
    pixels = outside_pixels(page, rect)
    require(selected, "选区没有可编辑文字")
    # Reflow of the existing text must preserve literal braces and script syntax.
    literal = compact(text) == compact(read(rows))
    expected = text if literal else SCRIPT.sub(lambda m: m[2], text)
    size = statistics.median(s["size"] for row in rows for s in row[2]) * factor
    color = rows[0][2][0]["color"]
    isolated = formula is not None and isolate_dual_formula(page, rect)
    for box, _, _, _ in ([] if isolated else rows):
        dy = .28 * box.height
        page.add_redact_annot(pdf.Rect(box.x0, box.y0+dy, box.x1, box.y1-dy), fill=False)
    # Redaction can round vector coordinates in untouched forms. Preserve the
    # original left pane in dual PDFs and still verify every outside pixel.
    def left_form():
        forms = [f for f in page.get_xobjects() if f[2] == 0]
        if len(forms) == 2:
            left, right = sorted(forms, key=lambda f: f[3][0])
            if (left[3][2] <= right[3][0] <= rect.x0 and left[3][0] == 0
                    and abs(left[3][2] - page.rect.width / 2) < .01):
                return left
        return None

    original = left_form()
    if not isolated:
        page.apply_redactions(images=0, graphics=0)
    current = left_form() if original else None
    doc = page.parent
    if (current and original[3] == current[3] and original[0] != current[0]
            and re.fullmatch(r'Fm[0-9]+', current[1])
            and doc.xref_get_key(page.xref, 'Resources')[0] == 'dict'
            and doc.xref_get_key(page.xref, 'Resources/XObject')[0] == 'dict'):
        doc.xref_set_key(page.xref, 'Resources/XObject/' + current[1], f'{original[0]} 0 R')
    remaining, residual = glyphs(page, rect)
    require(unchanged(outside, remaining) and not residual and not lines(page, rect),
            "文字分层重叠，无法安全移除，请改用整页处理")
    background = region_pixels(page, rect)
    if formula is not None:
        source, region, *comments = formula
        with pdf.open() as fragment:
            fragment.insert_pdf(source.parent, from_page=source.number, to_page=source.number, links=False, annots=False)
            if comments:
                write_comments(fragment[0], region, comments[0])
            fragment[0].clip_to_rect(region)
            restored = fragment[0].get_text(clip=region) if comments else read(lines(source, region))
            page.show_pdf_page(rect, fragment, 0, clip=region, keep_proportion=False)
        return outside, pixels, background, restored
    markup = html.escape(text, quote=True)
    if not literal:
        def script(m):
            tag = "sub" if m[1] == "_" else "sup"
            return f"<{tag}>{m[2]}</{tag}>"
        markup = SCRIPT.sub(script, markup)
    markup = markup.replace("\n", "<br>")
    leading, archive, faces = repair_style(rows, size/factor)
    family = 'dpr0' if archive else 'sans-serif'
    if archive:
        markup = re.sub(r'(^|<br>)( +)', lambda m:m[1]+'&#160;'*len(m[2]), markup)
        markup = re.sub(r'(<[^>]+>|&[^;]+;)|([A-Za-z0-9_]+)',
                        lambda m:m[1] or '<span>'+m[2]+'</span>', markup)
        markup = re.sub(r'([。！？])([^。！？<]{8,35}：)<br>(?=[-•])', r'\1<br>\2<br>', markup)
        faces += 'span {font-family:dpr1}'
    css = faces + f'body {{font-family:{family};margin:0;font-size:{size:.3f}pt;line-height:{leading:.5f};color:#{color:06x}}}'
    # Reserve room for overhanging ink and raised / lowered glyphs.
    pad = min(2, size * .12)
    top = pad + (size * .22 if "<sup>" in markup else 0)
    bottom = pad + (size * .2 if "<sub>" in markup else 0)
    target = rect + (pad, top, -pad, -bottom)
    require(not target.is_empty, "选区太小，请扩大框选区域")
    if archive:
        target.x0 = max(target.x0, min(row[0].x0 for row in rows))
        target.y0 = max(target.y0, rows[0][0].y0 - size*(leading-1)/2)
        with pdf.open() as fragment:
            sheet = fragment.new_page(width=target.width, height=target.height)
            spare, scale = sheet.insert_htmlbox(sheet.rect, markup, css=css, archive=archive, scale_low=1)
            require(spare >= 0, '按原字号和行距放不下，请向下扩大选区或精简译文')
            fragment.subset_fonts()
            fix_aliases(sheet, expected)
            page.show_pdf_page(target, fragment, 0)
    else:
        spare, scale = page.insert_htmlbox(target, markup, css=css, scale_low=.72)
    require(spare >= 0 and scale >= .72, "文字放不下，请精简译文、减小字号或扩大框选区域")
    memo["fontSize"] = round(size*scale, 1)
    return outside, pixels, background, expected


def verify_edit(page, area, snapshot):
    outside, pixels, background, expected = snapshot
    remaining, inserted = glyphs(page, area, verify=True)
    require(unchanged(outside, remaining) and pixels == outside_pixels(page, area),
            "选区外文字或图像发生变化，请调整框选区域")
    actual = page.get_text(clip=area, flags=pdf.TEXTFLAGS_TEXT & ~pdf.TEXT_PRESERVE_LIGATURES)
    require(inserted and compact(actual) == compact(expected)
            and background != region_pixels(page, area),
            "排版校验未通过，可能有缺字或溢出，请调整文本或字号")
    return actual


def run(job):
    created = []
    try:
        return process(job, created)
    except Exception:
        for path in created:
            path.unlink(missing_ok=True)
        raise


def process(job, created):
    n = job["page"]-1
    with pdf.open(job["source"]) as src, pdf.open(job["zh"]) as zh:
        require(0 <= n < len(src) == len(zh), "原译文页数不一致")
        a, b = src[n], zh[n]
        require(not a.rotation and not b.rotation, "暂不支持旋转页面，请用选页翻译")
        x, y, w, h = job["box"]
        require(0 <= x < x+w <= 1.00001 and 0 <= y < y+h <= 1.00001, "无效选区")
        def box(p):
            return pdf.Rect(x*p.rect.width, y*p.rect.height, min(x+w, 1)*p.rect.width, min(y+h, 1)*p.rect.height)
        clip = box(b)
        selection = clip
        if job.get('expand'):
            cells = table_cells(b, clip)
            if cells:
                index = job.get('cell', 1 if len(cells) == 1 else None)
                require(isinstance(index,int) and 1 <= index <= len(cells), '表格请按单元格编号逐项修正')
                clip = pdf.Rect(cells[index-1]['box'])
            else:
                require(not job.get('cell'), '未找到对应的表格单元格')
                clip = text_region(b, clip)
            selection = clip
        restore = job.get('formula') or job.get('code')
        if job.get('code'):
            clip = code_region(a, b, clip)
            selection = selection | clip
        elif job.get('formula'):
            clip = formula_region(a, b, clip)
            selection = selection | clip
        before = lines(b, clip)
        original = lines(a, box(a))
        info = dict(total=len(src), sourceText=read(original)[:5000], text=read(before)[:5000],
                    original=diagnostics(original), translated=diagnostics(before))
        def matches(i):
            return (not src[i].rotation and not zh[i].rotation and zh[i].rect == b.rect
                    and src[i].rect == a.rect and read(lines(zh[i], clip)) == read(before)
                    and read(lines(src[i], box(a))) == read(original))

        if job["action"] == "scan":
            require(before and original, "同类查找需要选区内同时有原文和译文")
            start = job["start"]
            stop = min(start + 100, len(src))
            return dict(pages=[i+1 for i in range(start, stop) if i != n and matches(i)], stop=stop)
        if job["action"] == "inspect":
            info['cells'] = table_cells(b, clip)
            info['textBox'] = list(text_region(b, clip))
            info['expandedText'] = read(lines(b, pdf.Rect(info['textBox'])))[:5000]
            info['pageSize'] = [b.rect.width,b.rect.height]
            try:
                region = code_region(a, b, clip)
                info['codeBox'] = list(region)
                info['comments'] = [item[0] for item in comment_slots(a, region)]
                info['sourceText'] = read(lines(a, region))[:5000]
            except ValueError:
                pass
            info.update(sourceImage=picture(a, box(a)), image=picture(b, clip))
            return info
        if job["action"] == "previewPage":
            with pdf.open(job["candidate"]) as result:
                require(len(result) == len(src), "候选页数不一致")
                require(result[n].rect == b.rect and not result[n].rotation, "候选页布局不匹配")
                return dict(image=picture(result[n], clip), text=read(lines(result[n], clip))[:5000],
                            full=picture(result[n], result[n].rect), previous=picture(b, b.rect))
        require(job["action"] in ("edit", "reflow"), "无效操作")
        if job["action"] == "reflow":
            job = dict(job, replacement=read(before), factor=job.get("factor", 1))
        require(0 < len(job["replacement"].strip()) <= 5000 and .75 <= job["factor"] <= 1.25,
                "请检查译文和字号")
        require(len(read(before)) <= 5000, "选区过大，请分段修复")
        indices = [n]+[p-1 for p in job.get("others", [])]
        require(len(indices) <= 9 and len(set(indices)) == len(indices)
                and all(0 <= i < len(src) for i in indices), "无效页码")
        require(all(matches(i) for i in indices[1:]), "所选页面已发生变化，请重新查找")
        result = {"others": [],"bounds":[clip.x0/b.rect.width,clip.y0/b.rect.height,
                                          clip.width/b.rect.width,clip.height/b.rect.height]}
        for key in ("zh", "dual"):
            if not job.get(key):
                continue
            path = Path(job["out"]) / (key+".pdf")
            snapshots = {}
            with open(job[key], "rb") as source, path.open("xb") as target:
                created.append(path)
                shutil.copyfileobj(source, target)
            with pdf.open(path) as doc:
                require(len(doc) == len(src) and doc.can_save_incrementally(), "不支持安全增量保存")
                for i in indices:
                    page = doc[i]
                    require(not page.rotation, "页面方向不匹配")
                    shift = 0
                    if key == "dual":
                        shift = page.rect.width - b.rect.width
                        require(abs(shift-a.rect.width) < 2 and abs(page.rect.height-b.rect.height) < 2,
                                "对照版布局不匹配，请改用整页处理")
                    area = clip + (shift, 0, shift, 0)
                    require(compact(read(lines(page, area))) == compact(read(before)), "对照版选区内容不一致")
                    memo = result if key == "zh" and i == n else {}
                    snapshots[i] = replace(page, area, job["replacement"], job["factor"], memo, (a, clip, job["comments"]) if "comments" in job else (a, clip) if restore else None)
                doc.saveIncr()
            with pdf.open(path) as check:
                for i in indices:
                    page = check[i]
                    shift = page.rect.width-b.rect.width if key == "dual" else 0
                    area = clip + (shift, 0, shift, 0)
                    actual = verify_edit(page, area, snapshots[i])
                    if key == "zh":
                        if i == n:
                            result.update(image=picture(page, selection), text=read(lines(page, selection))[:5000] if restore else actual[:5000])
                        else:
                            result["others"].append(dict(page=i+1, image=picture(page, area)))
        return result


if __name__ == "__main__":
    try:
        print(json.dumps(run(json.load(sys.stdin.buffer))))
    except ValueError as error:
        print(json.dumps(dict(error=str(error) if re.match("[\u4e00-\u9fff]",str(error)) else "PDF 无法解析")))
    except Exception:
        print(json.dumps(dict(error="本地 PDF 处理失败，请检查文件、空间和 PyMuPDF 版本")))
