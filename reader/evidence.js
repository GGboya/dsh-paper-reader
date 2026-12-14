// 只读的临时引文定位。所有坐标相对单页，不缓存译文或写入用户的标注。
(() => {
  const clean = s => s.normalize('NFKC').toLowerCase().replace(/[\s\u00ad]/gu, '').replace(/[‘’]/g, "'")
  function index(rows, keepSpaces = false) {
    let text = ''
    const offsets = []
    for (const row of rows) {
      let offset = 0
      // 分句和识别数值时要保留换行的词边界，精确查找时仍可跨行匹配。
      const prev = offsets.at(-1)
      if (keepSpaces && prev && Math.abs(prev.row.y - row.y) > .006) {
        text += ' '
        offsets.push(prev)
      }
      for (const ch of row.str) {
        const piece = keepSpaces ? ch.normalize('NFKC').replace(/\s/gu, ' ') : clean(ch)
        for (let i = 0; i < piece.length; i++) offsets.push({ row, offset, end: offset + ch.length })
        text += piece
        offset += ch.length
      }
    }
    return { text, offsets }
  }

  function span({ offsets }, start, end) {
    const first = offsets[start], last = offsets[end - 1]
    const rows = [...new Set(offsets.slice(start, end).map(part => part.row))]
    return {
      first, last, rows,
      x: Math.min(...rows.map(r => r.x)),
      right: Math.max(...rows.map(r => r.x + r.w)),
      y: rows.reduce((sum, r) => sum + r.y, 0) / rows.length,
    }
  }

  // 只接受唯一命中。第二次匹配仅处理英文字母之间的排版断词，保留负号和数字范围。
  function exact(rows, quote) {
    let needle = clean(quote)
    if (!needle || needle.length > 8192) return null
    const page = index(rows)
    let start = page.text.indexOf(needle)
    if (start < 0) {
      const hyphens = /(?<=[a-z])[-‐](?=[a-z])/g
      needle = needle.replace(hyphens, '')
      const offsets = []
      let prev = 0
      page.text = page.text.replace(hyphens, (_, i) => {
        for (let j = prev; j < i; j++) offsets.push(page.offsets[j])
        prev = i + 1
        return ''
      })
      page.offsets = offsets.concat(page.offsets.slice(prev))
      start = page.text.indexOf(needle)
    }
    if (start < 0 || page.text.indexOf(needle, start + 1) >= 0) return null
    return span(page, start, start + needle.length)
  }

  // 宿主和 PDF 共用数值边界，避免把范围端点、负数、小数或单位不同的量当成同一值。
  const numericPattern = /(?<![\d−–‐‑-])[-−]?\d+(?:,\d{3})*(?:\.\d+)?(?:\s*(?:%|(?:[KMGT]i?)?[Bb](?:\/s)?\b|[kMGT]?Hz\b|[munµ]s\b))?(?![\d−–‐‑-])/gu
  const normalizeValue = s => s.replace(/[,\s]/g, '').replace('−', '-')
  function numeric(rows, values) {
    if (!values.length) return []
    const page = index(rows, true)
    const tokens = [...page.text.matchAll(numericPattern)]
    const hits = []
    for (const value of new Set(values.slice(0, 6).map(normalizeValue))) {
      const found = tokens.filter(m => normalizeValue(m[0]) === value)
      if (found.length === 1) hits.push(span(page, found[0].index, found[0].index + found[0][0].length))
    }
    return hits
  }

  function hitText(hit) {
    return hit.rows.map(r => r.str.slice(r === hit.first.row ? hit.first.offset : 0,
      r === hit.last.row ? hit.last.end : undefined)).join('')
  }

  // 检索片段只用于生成候选。候选还须在实际 PDF 中唯一出现，不能把查询本身当作证据。
  function retrievedQuote(fragments, values, label) {
    if (!fragments?.length || fragments.length >= 24 || label) return ''
    const choices = new Map()
    const needed = values.map(normalizeValue)
    function add(s) {
      s = s.trim()
      if (s.length < 12 || s.length > 320) return
      const tokens = (s.normalize('NFKC').match(numericPattern) || []).map(normalizeValue)
      if (needed.every(n => tokens.includes(n))) choices.set(clean(s), s)
    }
    for (const { quote, body } of fragments) {
      if (quote) add(quote)
      // 没有能比对的数值时，只采用工具明确给出的唯一原句。不要从片段中任挑一段。
      if (!needed.length) {
        if (!quote) return ''
        continue
      }
      if (!globalThis.Intl?.Segmenter) continue
      for (const { segment, index } of new Intl.Segmenter('en', { granularity: 'sentence' }).segment(body)) {
        if (index === 0 && !/^[A-Z\p{Script=Han}]/u.test(segment)) continue
        if (/[。.!?]\s*$/u.test(segment) && /[a-zA-Z]{3}|\p{Script=Han}{3}/u.test(segment)) add(segment)
      }
    }
    return choices.size === 1 ? choices.values().next().value : ''
  }

  function hintMatches(rows, { label, includes, values = [] }) {
    const title = label && caption(rows, label)
    if (title) return { hits: [title], kind: 'caption' }
    const match = includes && wording(rows, includes)
    if (match) return { hits: [match], kind: 'wording' }
    const result = numericContext(rows, values)
    return { hits: result.hits, kind: result.sentence ? 'sentence' : 'number' }
  }

  function excerpt(hit) {
    const text = hit.rows.map((r, i) => {
      const s = r.str.slice(r === hit.first.row ? hit.first.offset : 0, r === hit.last.row ? hit.last.end : undefined)
      const prev = hit.rows[i - 1]
      const gap = prev && (Math.abs(prev.y - r.y) > .006 || r.x - prev.x - prev.w > .001)
      return gap && /[A-Za-z0-9]$/.test(prev.str) && /^[a-zA-Z0-9]/.test(s) ? ' ' + s : s
    // 部分 PDF 将汉字编码为康熙部首。只规整部首和拉丁合字，保留科学记号里的上下标。
    }).join('').normalize('NFC').replace(/[\u2f00-\u2fd5\ufb00-\ufb06]/gu, ch => ch.normalize('NFKC')).replace(/\s+/gu, ' ').trim()
    return text.length > 360 ? text.slice(0, 359) + '…' : text
  }

  // 只在连续的同栏正文里扩展到完整句。按原 PDF 节点和字符偏移核对，不能重新搜一个相似数字。
  function contains(outer, inner) {
    const a = outer.rows.indexOf(inner.first.row), b = outer.rows.indexOf(inner.last.row)
    return a >= 0 && b >= a && (a > 0 || inner.first.offset >= outer.first.offset) &&
      (b < outer.rows.length - 1 || inner.last.end <= outer.last.end)
  }

  function sentencesFor(rows, hits) {
    if (hits?.length === 0 || !globalThis.Intl?.Segmenter) return []
    const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' })
    const matches = []
    let block = []
    function flush() {
      const group = block
      block = []
      if (hits && !hits.some(h => group.includes(h.first.row))) return
      const page = index(group, true)
      for (const { segment, index: start } of segmenter.segment(page.text)) {
        const s = segment.trim()
        if (s.length > 360 || !/[。.!?]["”’）)]?$/u.test(s) ||
            ((s.match(/[a-zA-Z]{3,}/g)?.length || 0) < 2 && (s.match(/\p{Script=Han}/gu)?.length || 0) < 4)) continue
        const sentence = span(page, start + segment.length - segment.trimStart().length, start + segment.trimEnd().length)
        if (Math.abs(sentence.first.row.y - sentence.last.row.y) > .14) continue
        const count = hits ? hits.filter(h => contains(sentence, h)).length : 1
        if (count) matches.push({ sentence, count })
      }
    }
    for (const row of rows) {
      if (!row.str.trim()) continue
      const prev = block.at(-1)
      if (prev && (row.y - prev.y > .035 || prev.y - row.y > .012 ||
        (row.y - prev.y > .021 && /^\s*\d+(?:\.\d+)*\s+\S/.test(prev.str)) ||
        (Math.abs(row.y - prev.y) < .006 && row.x - prev.x - prev.w > .045))) flush()
      block.push(row)
    }
    flush()
    return matches
  }

  // 旧链接可能在分块处从单词中间截断。只有唯一原句包含这段长引文时才补全。
  function complete(rows, hit, quote) {
    if (!hit || clean(quote).length < 18 || /^[A-Z].*[.!?]$/s.test(quote)) return hit
    const key = captionKey(hit.first.row.str)
    if (key) return caption(rows, key, hit) || hit
    if (captionKey(quote)) return hit
    return sentencesFor(rows, [hit])[0]?.sentence || hit
  }

  function numericContext(rows, values) {
    const hits = numeric(rows, values)
    const candidates = sentencesFor(rows, hits).sort((a, b) => b.count - a.count)
    const best = candidates[0]
    if (best && (!candidates[1] || best.count > candidates[1].count)) return { hits: [best.sentence], sentence: true }
    // 同一引用可能同时说明输入速率、完成时间等几项结果。各句独立铺色带，不能跨栏框选。
    if (best && candidates.length <= 3 && candidates.every(c => c.count === best.count)) {
      const sentences = candidates.map(c => c.sentence)
      if (sentences.reduce((n, s) => n + hitText(s).length, 0) <= 320) return { hits: sentences, sentence: true }
    }
    return { hits, sentence: false }
  }

  // 没有可用的数值、图号或直接引文时，只接受两个互不重叠的相同短语。
  // 不打相似度分，若同页另一句也符合就不猜。回答由宿主留在本次点击的闭包内。
  function wording(rows, includes) {
    if (!includes || rows.reduce((n, r) => n + r.str.length, 0) > 64000) return null
    let found = null
    for (const { sentence } of sentencesFor(rows)) {
      const text = clean(hitText(sentence))
      const phrases = new Set()
      for (let i = 0; i < text.length;) {
        const part = text.slice(i, i + 6)
        const size = /\p{Script=Han}/u.test(part) ? 6 : 12
        const phrase = text.slice(i, i + size)
        if (phrase.length === size && /^[\p{Script=Han}a-z]+$/u.test(phrase) && includes(phrase)) {
          phrases.add(phrase)
          i += size
        } else i++
        if (phrases.size < 2) continue
        if (found) return null
        found = sentence
        break
      }
    }
    return found
  }

  // 同一段必须在当前原文和当前译文中分别唯一命中。不能按句号数量平分翻译后的段落。
  function mapped(original, rows, quote, pairs) {
    const key = s => clean(s).replace(/(?<=[a-z])[-‐](?=[a-z])/g, '')
    const q = key(quote)
    if (q.length < 4) return null
    const matches = pairs.filter(([source]) => key(source).includes(q))
    if (!matches.length) return null
    // 已知段落无法复核时禁止退回较弱的猜测，防止旧版文本把高亮带到另一段。
    const uncertain = { hit: null, kind: 'unverified' }
    if (matches.length !== 1) return uncertain
    const [source, target] = matches[0]
    if (!exact(original, source)) return uncertain
    const hit = exact(rows, target)
    if (!hit) return uncertain
    // 一段中有多句时，仅在数字或术语能进一步定位到段内唯一一句时缩小范围。
    const sentence = translated(rows, hit, quote)
    if (sentence && clean(hitText(hit)).includes(clean(hitText(sentence)))) return { hit: sentence, kind: 'estimate' }
    return { hit, kind: 'paragraph' }
  }

  function clues(s) {
    const text = s.normalize('NFKC').replace(/[−–]/g, '-').replace(/(?<=\d),(?=\d{3}\b)/g, '').replace(/\s+%/g, '%')
    const numbers = text.match(/-?\d+(?:\.\d+)?%?/g) || []
    const terms = text.match(/\b(?:[A-Z]{3,}|[A-Z][a-z]+[A-Z][A-Za-z]+)\b/g) || []
    for (const m of text.matchAll(/(?:\bfig(?:ure)?\.?|图)\s*(\d+(?:\.\d+)*)\s*\(\s*([a-z])\s*\)/gi)) {
      terms.push('图' + m[1] + '(' + m[2].toLowerCase() + ')')
    }
    for (const m of text.matchAll(numericPattern)) {
      if (/[A-Za-z]$/.test(m[0])) terms.push(normalizeValue(m[0]))
    }
    return { numbers, terms }
  }

  function captionKey(text) {
    const m = text.normalize('NFKC').trim().match(/^(figure|fig\.?|table|图|表)\s*(\d+(?:\.\d+)*)\s*[:.](?!\d)\s*.+/i)
    return m ? (/^(?:table|表)/i.test(m[1]) ? '表' : '图') + m[2] : ''
  }

  function caption(rows, key, source) {
    const labels = rows.filter(r => captionKey(r.str) === key)
    if (!key || labels.length !== 1) return null
    const row = labels[0]
    if (source && (Math.abs(row.y - source.y) > .045 || row.x >= source.right || row.x + row.w <= source.x)) return null
    const page = index([row], true)
    return span(page, 0, page.text.length)
  }

  // 旧译文没有索引。整句无数字、术语时，前后句各自都要能核对，且中间只能夹一句。
  function neighbors(original, source) {
    if (!original || !/[.?!]$/.test(hitText(source).trim())) return null
    const first = original.indexOf(source.first.row), last = original.indexOf(source.last.row)
    if (first < 0 || last < 0) return null
    const before = original.slice(Math.max(0, first - 24), first).map(r => r.str).join(' ') + ' ' +
      source.first.row.str.slice(0, source.first.offset)
    const after = source.last.row.str.slice(source.last.end) + ' ' +
      original.slice(last + 1, last + 25).map(r => r.str).join(' ')
    if (!/[.?!]\s*$/.test(before)) return null
    const tokens = s => s.match(/\b(?:[A-Za-z]{3,}|[A-Z]|\d{2,})\b/g) || []
    const prev = tokens(before.trim().slice(0, -1).split(/[.?!]/).at(-1))
    const next = tokens(after.split(/[.?!]/)[0])
    return (left, right) => {
      const a = tokens(left).filter(t => prev.includes(t))
      const b = tokens(right).filter(t => next.includes(t))
      return a.some(x => b.some(y => x !== y && Math.max(x.length, y.length) >= 3))
    }
  }

  // 旧译本里没有保留下来的术语时，少数长引文仍可由同栏首行缩进和标点位置推测。
  // 至少两处标点须分别落在相近的行，不能按句子序号平分段落或仅按高度挑最近的句子。
  function alignedPassage(rows, source) {
    const lines = source.rows.filter(r => r.str.trim())
    const { first, last, x, right } = source
    const width = right - x
    const text = hitText(source).trim()
    if (lines.length < 4 || lines.length > 12 || width <= 0 || text.length < 100 ||
        !text.endsWith('.') || !/^[a-zA-Z]/.test(text) || !indented(lines)) return null
    const before = first.row.str.slice(0, first.offset).trim()
    if (before && !/^[^.,]+[.,]$/.test(before)) return null
    const stops = []
    for (const line of lines) {
      const s = line === last.row ? line.str.slice(0, last.end) : line.str
      for (const _ of s.matchAll(/\./g)) stops.push(line.y)
    }
    if ((stops.length < 2 && !before.endsWith(',')) || stops.length > 3) return null

    // 仅接受独立、等宽的正文行。多栏、拆成多个文本块、跨段或两种排版相差过大时放弃。
    function indented(block) {
      const left = block[1].x
      const indent = (block[0].x - left) / width
      return indent > .02 && indent < .16 && block.slice(0, -1).every(r => r.w > width * .7 && r.w < width * 1.2) &&
        block.slice(1).every((r, i) =>
        Math.abs(r.x - left) < width * .025 && r.y - block[i].y > .006 && r.y - block[i].y < .03)
    }
    const region = rows.filter(r => r.str.trim() && r.x < right && r.x + r.w > x &&
      r.y >= first.row.y - .008 && r.y <= last.row.y + .018)
    if (region.length < 3 || region.length > 12 || Math.abs(region[0].y - first.row.y) > .008 ||
        Math.abs(region[1].x - x) > width * .025 || !indented(region)) return null
    const zh = index(region)
    const ends = [...zh.text.matchAll(/。/g)].map(m => m.index)
    if (ends.length !== stops.length || ends.some((end, i) => Math.abs(zh.offsets[end].row.y - stops[i]) > .018)) return null
    const offset = before.endsWith('.') ? zh.text.indexOf('。') : before ? zh.text.indexOf(',') : -1
    if (before && (offset < 0 || zh.offsets[offset].row !== region[0] ||
        Math.abs(first.offset / first.row.str.length - (offset + 1) / region[0].str.length) > .22)) return null
    const end = ends.at(-1)
    const passage = zh.text.slice(offset + 1, end)
    if (passage.length < 20 || !/\p{Script=Han}/u.test(passage) || /\d/.test(passage)) return null
    const hit = span(zh, offset + 1, end + 1)
    const endX = mark => (mark.row.w / width) * mark.end / mark.row.str.length
    if (Math.abs(endX(last) - endX(hit.last)) > .22) return null
    return hit
  }

  function translated(rows, source, quote, original) {
    const label = captionKey(quote)
    if (label) return caption(rows, label, source)
    const { numbers, terms } = clues(quote)
    const anchored = terms.length || new Set(numbers).size >= 2 || numbers.some(n => /\d{3}|%|\./.test(n))
    const between = !anchored && neighbors(original, source)
    // 译文里保留的英文术语也可辅助判断。要求同栏同高度附近只有一个候选，且数值一致。
    const words = s => s.normalize('NFKC').toLowerCase().match(/\b[a-z]{3,}\b/g) || []
    const shared = !anchored && original ? new Set(words(quote)) : null
    if (!anchored && !between && !shared?.size) return null
    const candidates = [], inferred = []
    const block = []
    function checkBlock() {
      if (!block.length) return
      const page = index(block)
      const sentences = [...page.text.matchAll(/[^。!?]+[。!?]?/gu)]
      const range = m => span(page, m.index, m.index + m[0].length)
      for (const [i, m] of sentences.entries()) {
        if (m[0].length > 240 || !/\p{Script=Han}/u.test(m[0])) continue
        const hit = range(m)
        if (Math.abs(hit.y - source.y) > 0.045 || hit.rows.length > 9) continue
        const other = clues(hitText(hit))
        if (numbers.some(n => !other.numbers.includes(n)) || terms.some(t => !other.terms.includes(t))) continue
        if (!anchored) {
          if (other.numbers.length !== numbers.length) continue
          const term = shared && words(hitText(hit)).some(w => shared.has(w))
          const neighborsMatch = between && i > 0 && sentences[i + 1] &&
            between(hitText(range(sentences[i - 1])), hitText(range(sentences[i + 1])))
          if (!term || Math.abs(hit.y - source.y) > .023) {
            if (neighborsMatch) inferred.push(hit)
            continue
          }
        }
        candidates.push(hit)
      }
      block.length = 0
    }
    for (const row of rows) {
      if (!row.str.trim()) continue
      if (Math.abs(row.y - source.y) > 0.15 || row.x >= source.right || row.x + row.w <= source.x) continue
      const prev = block.at(-1)
      if (prev && (row.y - prev.y > 0.035 || prev.y - row.y > 0.015 ||
        (row.y - prev.y > .021 && /^\s*\d+(?:\.\d+)*\s+\S/.test(prev.str)))) checkBlock()
      block.push(row)
    }
    checkBlock()
    const matches = candidates.length ? candidates : inferred
    if (matches.length) return matches.length === 1 ? matches[0] : null
    return original && !anchored && !numbers.length ? alignedPassage(rows, source) : null
  }

  function visible(div) {
    const layer = div?.querySelector('.textLayer')
    const rect = layer?.getBoundingClientRect()
    if (!rect?.width || !rect.height) return []
    const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT)
    const rows = []
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const r = node.parentElement.getBoundingClientRect()
      rows.push({ node, str: node.nodeValue, x: (r.left - rect.left) / rect.width,
        y: (r.bottom - rect.top) / rect.height, w: r.width / rect.width })
    }
    return rows
  }

  async function originalPage(doc, n, div) {
    const page = await doc.getPage(n)
    const vp = page.getViewport({ scale: 1 })
    const rect = div?.getBoundingClientRect()
    if (vp.rotation || (rect && Math.abs(rect.width / rect.height - vp.width / vp.height) > 0.025)) return []
    const { items } = await page.getTextContent()
    return items.filter(it => it.str).map(it => {
      const [x, y] = vp.convertToViewportPoint(it.transform[4], it.transform[5])
      return { str: it.str, x: x / vp.width, y: y / vp.height, w: it.width / vp.width }
    })
  }

  function paint(div, hit, lineRects) {
    const tl = div?.querySelector('.textLayer')
    if (!hit || !tl || !div.isConnected) return null
    const layer = document.createElement('div')
    layer.className = 'evidenceLayer'
    layer.setAttribute('aria-hidden', 'true')
    const base = tl.getBoundingClientRect()
    // 逐文本节点取 Range，双栏 PDF 即使交错排版也不会把另一栏夹在中间。
    for (const row of hit.rows) {
      const range = document.createRange()
      range.setStart(row.node, row === hit.first.row ? hit.first.offset : 0)
      range.setEnd(row.node, row === hit.last.row ? hit.last.end : row.str.length)
      for (const r of lineRects(range.getClientRects(), base)) {
        const band = document.createElement('span')
        band.className = 'dpr-hl'
        for (const key of ['left', 'width', 'top', 'height']) {
          band.style[key] = r[key] * 100 / (['left', 'width'].includes(key) ? base.width : base.height) + '%'
        }
        layer.appendChild(band)
      }
    }
    if (!layer.firstChild) return null
    div.insertBefore(layer, tl)
    return layer.firstChild
  }

  globalThis.dprEvidence = { exact, complete, hitText, excerpt, retrievedQuote, hintMatches, numericPattern, numeric, numericContext, wording, caption, mapped, translated, visible, originalPage, paint }
})()
