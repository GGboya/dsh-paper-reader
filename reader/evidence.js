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

  // 只接受唯一命中。兼容排版断词，保留负号、数字区间和同一行内的字母数字连字符。
  function exact(rows, quote, anchor, indexed) {
    let needle = clean(quote)
    if (!needle || needle.length > 8192) return null
    const page = indexed ? { ...indexed } : index(rows)
    let start = page.text.indexOf(needle)
    const hyphens = /(?<=[a-z])[-‐](?=[a-z])/g
    const joined = start < 0 || (anchor && page.text.indexOf(needle, start + 1) >= 0)
    if (joined) {
      needle = needle.replace(hyphens, '')
      const offsets = []
      let prev = 0
      page.text = page.text.replace(/(?<=[a-z])[-‐](?=[a-z0-9])/g, (dash, i) => {
        if (/\d/.test(page.text[i + 1])) {
          // 转录会合并跨行的型号，如 ABC-\n12B。只在长原句内恢复这种明确的行末断词。
          const a = page.offsets[i].row, b = page.offsets[i + 1].row
          if (!anchor || needle.length < 40 || b.y - a.y < .006 ||
              !/[A-Z][A-Za-z]*[A-Z][A-Za-z]*-$/.test(a.str) || !/^\d[\d/]*[A-Za-z]/.test(b.str)) return dash
        }
        for (let j = prev; j < i; j++) offsets.push(page.offsets[j])
        prev = i + 1
        return ''
      })
      page.offsets = offsets.concat(page.offsets.slice(prev))
      start = page.text.indexOf(needle)
    }
    if (start < 0) return null
    if (page.text.indexOf(needle, start + 1) >= 0) {
      // 同一行内容可能在表格、对照实验或附录中出现多次。须连同工具给出的上下文唯一命中。
      if (!anchor) return null
      const key = s => joined ? clean(s).replace(hyphens, '') : clean(s)
      const before = key(anchor.before), after = key(anchor.after)
      start = -1
      for (const length of [160, Math.max(before.length, after.length)]) {
        const left = before.slice(-length), full = left + needle + after.slice(0, length)
        const pos = page.text.indexOf(full)
        if (pos >= 0 && page.text.indexOf(full, pos + 1) < 0) {
          start = pos + left.length
          break
        }
      }
      if (start < 0) return null
    }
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

  // 论文常用英文小数词写区间，回答用数字，译文则可能用汉字。只认完整的非负整数区间。
  const smallNumbers = 'zero one two three four five six seven eight nine ten'.split(' ')
  const hanNumbers = '零一二三四五六七八九十'
  function* numberRanges(text) {
    const digit = s => /^\d+$/.test(s) ? s : Math.max(smallNumbers.indexOf(s.toLowerCase()), hanNumbers.indexOf(s))
    for (const m of text.matchAll(/(?<![.\w−–零一二三四五六七八九十百千万-])(\d+|[a-z]+|[零一二三四五六七八九十])\s*(?:\bto\b|[至到–~-])\s*(\d+|[a-z]+|[零一二三四五六七八九十])(?![\w零一二三四五六七八九十百千万]|\.\d)/gi)) {
      const from = digit(m[1]), to = digit(m[2])
      if (from >= 0 && to >= 0) yield { key: from + '~' + to, at: m.index }
    }
  }

  // 优先沿句子边界截取，遇到长句、表格、分号列表时保留命中处和两侧的完整单词。
  function clipPassage(text, focus) {
    const limit = 300
    if (text.length <= limit) return text.trim()
    let start = Math.max(0, Math.min(focus - 90, text.length - limit))
    if (start) {
      const prior = text.slice(start, focus)
      const boundary = prior.search(/(?<=[;；。!?])\s*|\s+(?=\(\d+\))/u)
      const space = prior.search(/\s/u)
      start += boundary >= 0 ? boundary : Math.max(0, space)
    }
    let part = text.slice(start, start + limit)
    if (start + limit < text.length) {
      const boundary = Math.max(part.lastIndexOf(';'), part.lastIndexOf('。'), part.lastIndexOf('. '))
      if (boundary >= Math.max(focus - start, 100)) part = part.slice(0, boundary + 1)
      else if (part.lastIndexOf(' ') > focus - start) part = part.slice(0, part.lastIndexOf(' '))
    }
    return part.trim()
  }

  // 旧记录的编号只能确定片段。多次检索同一块可能给出不同原句，不能据查询词选一句。
  // 只在本块内挑选节选。没有明显线索时保留整块，最终都要在实际 PDF 中唯一命中。
  function passageExcerpt({ chunk, fragments, values = [], hasTerm, includes }, original = [], translation = []) {
    if (!chunk || !fragments?.length || fragments.length >= 24) return ''
    const body = fragments[0].body
    if (!body || body.length > 4000 || fragments.some(f => f.chunk !== chunk || f.body !== body)) return ''
    const text = body.replace(/\s+/gu, ' ').trim()
    if (clean(text).length < 24) return ''
    if (!globalThis.Intl?.Segmenter) return text
    const numbers = new Set(values.map(normalizeValue))
    // 译文只参与节选排序。仅使用已打开的同页译文，不能用相近坐标直接生成高亮。
    const local = []
    if (translation.length && hasTerm) {
      const zh = index(translation)
      const words = new Intl.Segmenter('zh', { granularity: 'word' })
      for (const m of zh.text.matchAll(/[^。！？]+/gu)) {
        if (m[0].length > 320) continue
        const shared = new Set()
        for (const { segment } of words.segment(m[0])) {
          if (/^\p{Script=Han}{2,}$/u.test(segment) && hasTerm(segment) &&
              !/^(?:可以|通过|我们|一个|进行|这种|论文|方法|模型|使用|此外|如何|结果|作者)$/u.test(segment)) shared.add(segment)
        }
        if (shared.size < 2) continue
        const hit = span(zh, m.index, m.index + m[0].length)
        local.push({ hit, score: shared.size })
      }
    }
    let best = '', score = 0
    const sentences = new Intl.Segmenter('en', { granularity: 'sentence' })
    // 把分号枚举分开，避免长列表只显示第一项。摘要前的作者信息单列。
    const page = local.length ? index(original) : null
    const prose = body.replace(/(?<=[;；])\s*(?=\(\d+\)|[A-Z]\))/gu, '\n\n')
    for (const block of prose.split(/\n\n+|^(?:abstract|摘\s*要)[ \t]*$/im)) {
      for (const { segment } of sentences.segment(block.replace(/\s+/gu, ' '))) {
        if (clean(segment).length < 20) continue
        const cues = new Map()
        function add(key, at, weight) {
          if (!cues.has(key)) cues.set(key, { at, weight })
        }
        for (const m of segment.matchAll(numericPattern)) {
          if (numbers.has(normalizeValue(m[0]))) add(m[0], m.index, 5)
        }
        if (hasTerm) {
          for (const { key, at } of numberRanges(segment)) if (hasTerm(key)) add(key, at, 8)
          for (const m of segment.matchAll(/\b[A-Za-z][A-Za-z0-9-]{2,}\b/g)) {
            if (hasTerm(m[0])) add(m[0].toLowerCase(), m.index, m[0].includes('-') ? 3 : 1)
          }
        }
        if (includes && includes(clean(segment))) add('literal', 0, 12)
        let total = 0, focus = 0, strongest = 0
        for (const { weight, at } of cues.values()) {
          total += weight
          if (weight > strongest) { strongest = weight; focus = at }
        }
        if (local.length) {
          const source = exact(original, segment, null, page)
          let overlap = 0
          if (source) for (const { hit, score } of local) {
            const delta = Math.abs(source.y - hit.y)
            if (delta < .055 && hit.x < source.right && hit.right > source.x) {
              overlap = Math.max(overlap, score * (1 - delta / .055))
            }
          }
          total += overlap
        }
        if (total > score) {
          score = total
          best = clipPassage(segment.trimEnd(), focus)
        }
      }
    }
    // 无法细分时保留片段范围。首页优先展示摘要正文，避免预览被作者单位占满。
    const abstract = body.split(/^(?:abstract|摘\s*要)[ \t]*$/im)[1]?.trim()
    return best || (abstract && clean(abstract).length >= 24 ? abstract.replace(/\s+/gu, ' ') : text)
  }

  function hintMatches(rows, { label, includes, values = [] }) {
    const title = label && caption(rows, label)
    if (title) return { hits: [title], kind: 'caption' }
    const match = includes && wording(rows, includes)
    if (match) return { hits: [match], kind: 'wording' }
    const result = numericContext(rows, values)
    return { hits: result.hits, kind: result.sentence ? 'sentence' : 'number' }
  }

  function excerpt(hit, limit = 360) {
    const text = hit.rows.map((r, i) => {
      const s = r.str.slice(r === hit.first.row ? hit.first.offset : 0, r === hit.last.row ? hit.last.end : undefined)
      const prev = hit.rows[i - 1]
      const gap = prev && (Math.abs(prev.y - r.y) > .006 || r.x - prev.x - prev.w > .001)
      return gap && /[A-Za-z0-9]$/.test(prev.str) && /^[a-zA-Z0-9]/.test(s) ? ' ' + s : s
    // 部分 PDF 将汉字编码为康熙部首。只规整部首和拉丁合字，保留科学记号里的上下标。
    }).join('').normalize('NFC').replace(/[\u2f00-\u2fd5\ufb00-\ufb06]/gu, ch => ch.normalize('NFKC')).replace(/\s+/gu, ' ').trim()
    return text.length > limit ? text.slice(0, limit - 1) + '…' : text
  }

  // PDF 字体切换可能吞掉词间空格。仅当非空白字符逐字相同时沿用转录里的分词。
  function sourceExcerpt(hit, quote) {
    if (quote && quote.length <= 440 && hitText(hit).replace(/\s/g, '') === quote.replace(/\s/g, '')) {
      return quote.replace(/\s+/gu, ' ').trim()
    }
    return excerpt(hit, quote?.length > 360 ? 480 : 360)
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
    let prev
    for (const row of rows) {
      // PDF.js 可能把词间空格拆成单独节点。保留句内空格供色带覆盖，
      // 分栏和换行仍只比较前后两个非空文本块。
      if (!row.str.trim()) {
        if (prev) block.push(row)
        continue
      }
      if (prev && (row.y - prev.y > .035 || prev.y - row.y > .012 ||
        (row.y - prev.y > .021 && /^\s*\d+(?:\.\d+)*\s+\S/.test(prev.str)) ||
        (Math.abs(row.y - prev.y) < .006 && row.x - prev.x - prev.w > .045))) flush()
      block.push(row)
      prev = row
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
    for (const { key } of numberRanges(text)) terms.push(key)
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
    if (matches.length > 1) return null
    if (matches.length === 1) {
      // PDF 可能把同一行的汉字和数字拆开，按原句宽度筛选会截掉第二处匹配。
      // 用整页复核唯一性，且不能把候选移到另一处同文位置。
      const hit = matches[0]
      const verified = exact(rows, hitText(hit))
      return verified && contains(verified, hit) ? hit : null
    }
    return original && !anchored && !numbers.length ? alignedPassage(rows, source) : null
  }

  // 字体替换或缩放后，透明文本层的实际行宽可能与画布相差几个字。仅校正临时色带。
  const pdfWidths = new WeakMap()
  function rememberWidths(spans, items, viewport) {
    if (!spans || viewport.rotation || !viewport.width) return
    let i = 0
    for (const item of items) {
      if (item.str === undefined) continue
      const el = spans[i++]
      if (!el || el.textContent !== item.str) return
      if (item.dir === 'ltr' && item.width > 0 && item.str.length > 1 && !item.transform[1]) {
        pdfWidths.set(el, item.width * viewport.scale / viewport.width)
      }
    }
  }

  function visible(div) {
    const layer = div?.querySelector('.textLayer')
    const rect = layer?.getBoundingClientRect()
    if (!rect?.width || !rect.height) return []
    const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT)
    const rows = []
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const r = node.parentElement.getBoundingClientRect()
      const scale = pdfWidths.get(node.parentElement) * rect.width / r.width
      rows.push({ node, str: node.nodeValue, x: (r.left - rect.left) / rect.width,
        y: (r.bottom - rect.top) / rect.height, w: r.width / rect.width,
        correction: scale > .8 && scale < 1.2 ? scale : 1 })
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
        if (row.correction && row.correction !== 1) {
          const x = row.x * base.width
          r.left = x + (r.left - x) * row.correction
          r.width *= row.correction
        }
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

  globalThis.dprEvidence = { exact, complete, hitText, excerpt, sourceExcerpt, retrievedQuote, passageExcerpt, hintMatches, numericPattern, numeric, numericContext, wording, caption, mapped, translated, rememberWidths, visible, originalPage, paint }
})()
