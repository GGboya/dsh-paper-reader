// dsh-paper-reader — BROWSER half（全部走官方 seam 组合，零自绘聊天）。
//
// 布局组合（用户习惯：中间论文、最右对话）：
//   [侧栏: 专题→论文→会话 树]  [中间: PDF 阅读器]  [最右: 原生 dsh 对话]
//   - 原生对话组件绑定 main（keyed 'conversation'），无法挪进 rightbar；
//     PDF 页签内容挂在 rightbar。于是做**视觉换位**：PDF 页签存在时，把 rightbar
//     列钉到 grid 第 2 轨（宽轨=阅读器），center 列自动流入第 3 轨（窄轨=对话）。
//     纯 CSS grid 放置技巧：JS 只维护 grid-template-columns 的列宽（宽轨给 PDF、
//     窄轨给对话，正是想要的比例），内容换列不影响拖拽手柄/全屏/折叠逻辑。
//   - sidebar.workspaces single slot 按 priority -1000 接管（lowest renders）——但**按需**：
//     「论文伴读模式」默认关闭，侧栏底部 footer.action 开关行点击才注册（再点注销，
//     还原官方工作区列表），localStorage 记忆。安装后官方侧栏原样，只多一行开关。
//   - 选中即问：阅读器内选中 → /api/ask 注入当前会话 → 原生对话区实时流出。
//
// 加载机制：package.json 声明 dsh.client.inject + exports["./client"]；require 解析
// 官方客户端包，不要用裸 import。

/**
 * 失败文案组装（**纯函数**：入参 `err` + i18n 的 `t`，返回 `{ text, recovery }`）。
 * 放在 `load()` **之外**的文件顶层：Node 里执行本文件即可直接取用（测试用 harness 追加导出），
 * 不需要给模块对象加任何测试钩子。
 *
 * 为什么必须在这里组装（评审 F-B）：clear 失败会返回 409 `file-busy` 且带 `rollbackFailed` ——
 * 那些文件**真的还在 `.trash/` 里**，而 `listPapers` 只看常规文件，于是文献树里该篇看起来
 * 「消失」了。若只 toast 一句「文件被占用，关闭后重试」，用户永远不知道该去回收站恢复。
 * 规则：
 *   · `rollbackFailed` 非空 ⇒ 点名文件 + 给出回收站**相对**路径（`trashRel`，绝不用绝对路径）与恢复方法；
 *   · 未回滚非空时**不得**声称「文献库未改变」（F-C：那句是服务端内层文案，只对失败那一篇成立）；
 *   · 没有回滚失败 ⇒ 只给简洁文案，不吓唬用户。
 */
/**
 * 深色模式镜像（**纯函数**，与 reader/index.html 的键名字面一致）：
 * 阅读器是同源 iframe，但它的 <head> 首帧判定发生在网络请求之前 ⇒ 必须有一个**同步**可读的镜像。
 * 配置的权威来源仍是服务端 /api/theme/config；这里只是镜像，写失败（隐私模式）不影响功能。
 */
// classic script 会在更新 / 停用再启用时整文件重执行：顶层只放 function 声明，
// 禁止 const / let / class（旧版本的全局 lexical 也可能还在，var 同样会撞）。
function dprThemeMirror(cfg) {
  if (!cfg || typeof cfg !== 'object') return null
  const mode = ['follow', 'off', 'light', 'dark'].includes(cfg.pdfTheme) ? cfg.pdfTheme : 'follow'
  const strength = Number.isInteger(cfg.pdfDarkStrength) ? cfg.pdfDarkStrength : 1
  return { mode, strength, chrome: cfg.pdfDarkChrome !== false, curve: cfg.curve || null }
}
function writeThemeMirror(cfg) {
  const mir = dprThemeMirror(cfg)
  if (!mir) return null
  try {
    localStorage.setItem('dpr.pdfTheme', mir.mode)
    localStorage.setItem('dpr.pdfThemeCfg', JSON.stringify(mir))
  } catch { /* 隐私模式：写不了镜像，阅读器仍可从服务端/宿主 postMessage 拿到 */ }
  return mir
}

// 切换模式时保留草稿，测试和保存只提交当前可见的字段。
function dprMineruPayload({ mode, baseUrl, backend, effort, parseMethod, apiKey, cloudApiKey }) {
  if (mode === 'local') return { mode, local: { baseUrl, backend, effort, parseMethod, apiKey } }
  if (mode === 'cloud') return { mode, cloud: { apiKey: cloudApiKey } }
  return { mode }
}

// 独立引文可能含多句，不能先按普通上下文截尾。只拆一对引号，不拼接两条引文。
function dprQuotedPassage(text) {
  const s = text.trim().replace(/[—–(（-]+$/, '').trimEnd()
  const closing = { '“': '”', '"': '"', '「': '」', '『': '』' }[s[0]]
  if (!closing || s.indexOf(closing, 1) !== s.length - 1) return
  const quote = s.slice(1, -1).trim()
  if (quote.length >= 20 && quote.length <= 1200) return quote
}

// 同页引用的临时线索。只传递明确的引文或查询函数，不把整段回答传进阅读器。
function dprCitationHints(input, pattern) {
  const passage = dprQuotedPassage(input)
  if (passage) return { values: [], quote: passage }
  const text = input.slice(-400).normalize('NFKC').replace(/\s+%/g, '%')
  // 与 evidence.js 的数值边界一致。小数值须带可核对的单位，不从数值区间截取端点。
  const tokens = pattern ? text.match(pattern) || [] : []
  const values = [...new Set(tokens.map(s => s.replace(/\s/g, '')).filter(t =>
    t.length <= 20 && (/[a-zA-Z%]$/.test(t) || t.replace(/\D/g, '').length >= 3)))].slice(-6)
  const labels = Array.from(text.matchAll(/(?:\b(figure|fig\.?|table)|([图表]))\s*(\d+(?:\.\d+)*)/gi),
    m => (m[2] || (/table/i.test(m[1]) ? '表' : '图')) + m[3])
  const label = new Set(labels).size === 1 ? labels[0] : undefined
  // 只接受明确加引号的长引文，仍须在 PDF 中唯一命中。
  const quotes = [...text.matchAll(/“([^”\n]{20,398})”|"([^"\n]{20,398})"/g)]
  const quote = !label && !values.length && quotes.length === 1 ? quotes[0][1] || quotes[0][2] : undefined
  const normalized = text.toLowerCase().replace(/[\s\u00ad]/gu, '')
  const includes = !quote && !label && !values.length && normalized.length >= 12
    ? phrase => normalized.includes(phrase) : undefined
  return { values, label, quote, includes }
}

// 旧引文只有片段编号。让阅读器在本地核对数字区间、术语和已加载译文中的用词。
function dprPassageTerms(context) {
  const text = context.slice(-400).normalize('NFKC').toLowerCase()
    .replace(/(\d)\s*[~至到–—-]\s*(?=\d)/g, '$1~')
  const terms = new Set(text.match(/[a-z][a-z0-9-]{2,}|(?<![\d.-])\d+~\d+(?!\d|\.\d)/g))
  return term => /^\p{Script=Han}/u.test(term) ? text.includes(term) : terms.has(term.toLowerCase())
}

// 检索结果中的引文编号是原文片段编号。旧结果还需核对链接里的论文和页号。
function dprSearchPages(content, paper, fragments, hasMeta = false, overview = false) {
  if (content?.length !== 1 || content[0]?.type !== 'text') return null
  const text = content[0].text
  if (typeof text !== 'string' || text.length > 100000) return null
  if (text.startsWith('没有找到与 "')) return []
  const header = /^共 (\d+) 个片段，以下按原文顺序返回最相关的 ([1-8]) 个：\n\n/.exec(text)
  if (!header) return null
  // 每行是工具产生的一个原文范围。只认完整且连续的行号，原文中的标记一律作为正文。
  if (hasMeta && text.startsWith('=== 片段 ', header[0].length)) {
    const blocks = text.slice(header[0].length).split('\n\n')
    const pages = []
    if (blocks.length < +header[2] || text.match(/^=== 片段 /gm)?.length !== +header[2]) return null
    for (const block of blocks.slice(0, +header[2])) {
      const lines = block.trimEnd().split('\n')
      const match = /^=== 片段 ([1-9]\d{0,8})\/(\d+)（第 ([1-9]\d{0,5}) 页） ===$/.exec(lines.shift())
      if (!match || match[2] !== header[1] || +match[1] > +match[2] || !lines.length || lines.length > 256) return null
      const chunk = +match[1], page = +match[3], units = []
      for (const [i, line] of lines.entries()) {
        // 只有概览会省略整行。保留序号空位，不能为省略的句子生成按钮。
        if (overview && line === '…') { units.push(''); continue }
        const prefix = '〔引文 ' + chunk + '.' + (i + 1) + '〕 '
        const quote = line.slice(prefix.length)
        if (!line.startsWith(prefix) || !quote.trim() || quote.length > 440) return null
        units.push(quote)
      }
      const body = units.join(' ')
      if (!body.trim() || body.length > 4000) return null
      pages.push(page)
      fragments?.push({ chunk, page, body, quote: '', units })
    }
    return pages
  }
  const entries = [...text.matchAll(/^可引用 (?:\[第 (\d+) 页\]\((https?:\/\/[^\s()]+)\)|第 (\d+) 页|〔引文 (\d+)〕)(?: 对应原句「([^\n]*)」|（仅定位到页）)\n=== 片段 (\d+)\/(\d+)（第 (\d+) 页） ===$/gm)]
  if (entries.length !== +header[2] || entries[0].index !== header[0].length ||
      text.match(/^=== 片段 /gm)?.length !== entries.length) return null
  const pages = []
  for (const [i, entry] of entries.entries()) {
    const [, legacy, href, plain, ref, quote = '', index, total, page] = entry
    if (ref && ref !== index) return null
    const p = legacy || plain || page
    if (p !== page || total !== header[1] || +index < 1 || +index > +total) return null
    if (href) {
      let url
      try { url = new URL(href) } catch { return null }
      const params = url.searchParams
      if (!url.pathname.endsWith('/paper-reader/') || params.get('page') !== p ||
          params.get('topic') !== paper.topic || params.get('name') !== paper.name ||
          (params.get('q') || '') !== quote) return null
    } else if (!hasMeta) return null
    pages.push(+p)
    if (fragments) {
      const body = text.slice(entry.index + entry[0].length, entries[i + 1]?.index).trim()
      if (body && body.length <= 4000 && quote.length <= 320) {
        fragments.push({ page: +p, chunk: +index, quote, body })
      }
    }
  }
  return pages
}

// 只采纳当前轮、最终回答之前的成功调用，包括 dsh 在工具内部发起的子调用。
// 跨文献检索时，纯页码没有指明出处，整轮均保留原样。
function dprTurnPages(calls, start, seq, paper, evidence, refs) {
  const pages = new Set()
  const pending = calls.map(c => c.root)
  while (pending.length) {
    const result = pending.pop()
    if (result?.kind !== 'tool-result' || result.isError !== false ||
        !Number.isSafeInteger(result.seq) || result.seq <= start || result.seq >= seq) continue
    if (Array.isArray(result.subCalls)) pending.push(...result.subCalls)
    if (result.name !== 'search_paper') continue
    const meta = result.meta?.dprSearch
    if (meta !== undefined && meta?.paper !== paper.topic + '/' + paper.name) return null
    const fragments = []
    const parsed = meta === undefined || evidence ? dprSearchPages(result.content, paper, fragments, meta !== undefined, meta?.overview === true) : null
    const hits = meta === undefined ? parsed : meta.pages
    if (!Array.isArray(hits) || hits.length > 8 || !hits.every(p => Number.isSafeInteger(p) && p > 0)) return null
    if (meta?.refs !== undefined) {
      if (!Array.isArray(meta.refs) || meta.refs.length > 8) return null
      for (const pair of meta.refs) {
        if (!Array.isArray(pair) || pair.length !== 2) return null
        const [chunk, page] = pair
        if (!Number.isSafeInteger(chunk) || chunk < 1 || !hits.includes(page) ||
            (refs?.has(chunk) && refs.get(chunk) !== page)) return null
        refs?.set(chunk, page)
      }
    }
    for (const p of hits) pages.add(p)
    if (evidence && parsed && parsed.every(p => hits.includes(p))) {
      for (const fragment of fragments) {
        if ((fragment.units || meta?.refs) &&
            !meta?.refs?.some(([chunk, page]) => chunk === fragment.chunk && page === fragment.page)) continue
        if (refs && fragment.units) {
          for (const [i, q] of fragment.units.entries()) {
            if (!q) continue
            const key = fragment.chunk + '.' + (i + 1)
            // 同一轮重新转录等导致同号异文时，不让任一结果覆盖另一条。
            if (!refs.has(key)) refs.set(key, { page: fragment.page, q, units: fragment.units, index: i })
            else if (refs.get(key)?.q !== q) refs.set(key, null)
          }
        }
        const list = evidence.get(fragment.page) || []
        if (list.some(f => f.chunk === fragment.chunk && f.body === fragment.body && f.quote === fragment.quote)) continue
        if (list.length < 24) list.push(fragment)
        evidence.set(fragment.page, list)
      }
    }
  }
  return pages.size ? pages : null
}

// 引用独占一格时，从同一行取上下文。有多个出处时不混用其他列的数值。
function dprCitationContext(link, targets) {
  const block = link.closest('p,li,td,th,blockquote')
  if (!block) return ''
  const row = link.closest('tr')
  if (row && row.querySelectorAll('a,[data-dpr-citation]').length === 1 && !row.querySelector('code,pre,button:not([data-dpr-citation])')) {
    return Array.from(row.cells, cell => cell.contains(link)
      ? cell.textContent.replace(link.textContent, '') : cell.textContent).join(' ')
  }
  const range = link.ownerDocument.createRange()
  range.setStart(block, 0)
  // 连写的〔引文 N〕指向不同片段，但共同说明前一句。旧页码、外链和分开的句子仍是边界。
  let end = link
  if (targets?.get(link)?.chunk) {
    while (end.previousSibling) {
      let prev = end.previousSibling
      while (prev?.nodeType === 3 && !prev.data.trim()) prev = prev.previousSibling
      if (!targets.get(prev)?.chunk) break
      end = prev
    }
  }
  let first = true
  for (const other of block.querySelectorAll('a,[data-dpr-citation]')) {
    if (other === end) break
    first = false
    range.setStartAfter(other)
  }
  range.setEndBefore(end)
  const prefix = range.toString()
  if (end !== link) return prefix
  if (first && block.parentElement?.matches('blockquote') && !/[“”"「」『』]/.test(prefix) &&
      prefix.trim().length >= 20 && prefix.length <= 1200) return '“' + prefix.trim() + '”'
  // dsh 的 Markdown 把「> 原句」与下一行的「——第 N 页」渲染成同级 blockquote 和 p。
  // 只借用紧邻的一段，不跨标题、列表、表格或另一个出处，也不把同段第二个页码绑到它。
  if (!first || !block.matches('p') || !/^[\s—–（(【\[-]*(?:(?:出处|来源|原文|见|source)\s*[:：]?\s*)?$/i.test(prefix)) return prefix
  const previous = block.previousElementSibling
  if (!previous?.matches('blockquote,p') || previous.querySelector(
    'a,button,pre,code,blockquote,ul,ol,table,[data-dpr-citation],[data-variant="think"],[data-text-interaction-exclude]'
  ) || previous.querySelectorAll('p').length > 1) return prefix
  const text = previous.textContent.trim()
  if (dprQuotedPassage(text)) return text
  if (previous.matches('blockquote') && text.length >= 20 && text.length <= 1200 && !/[“”"「」『』]/.test(text)) return '“' + text + '”'
  return prefix
}

function dprPageMentions(text, pages) {
  const matches = []
  // 英文页码不截取小数、页码范围或标识符。中文保留原有空格与全角数字。
  const re = /第[ \t\u00a0]*([0-9０-９]{1,6})[ \t\u00a0]*页|\b(?:page[ \t\u00a0]+|p\.[ \t\u00a0]*)([1-9]\d{0,5})(?!\w|\.\d|\s*[-–—]\s*\d)/gi
  for (const m of text.matchAll(re)) {
    const page = Number((m[1] || m[2]).normalize('NFKC'))
    if (page > 0 && (!pages || pages.has(page))) matches.push({ index: m.index, label: m[0], page })
  }
  return matches
}

// 兼容旧对话。桌面应用重启后端口会改变，只有当前论文的本机旧地址可以跨端口解析。
// 不访问链接地址，只读论文标识、页码和可选引文。整篇链接缺页码时打开阅读器并保持续读位置。
function dprReaderTarget(href, base, current) {
  let url, reader
  try {
    url = new URL(href.replace(/(?:\\|%5c)?&(?:amp;)?(?=(?:topic|name|page|q|doc)=)/gi, '&'))
    reader = new URL(base)
  } catch { return null }
  const desktop = u => u.protocol === 'dsh-app:' && u.host === 'app'
  if ((!['http:', 'https:'].includes(url.protocol) && !(desktop(reader) && desktop(url))) || url.username || url.password ||
      url.pathname.replace(/\/$/, '') !== reader.pathname.replace(/\/$/, '')) return null
  const args = url.searchParams
  if (['topic', 'name', 'page', 'q'].some(k => args.getAll(k).length > 1)) return null
  const topic = args.get('topic'), name = args.get('name')
  if (!topic || !name || topic.includes('\\') || name.includes('\\')) return null
  const local = u => ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)
  if (url.origin !== reader.origin && !(local(url) && (local(reader) || desktop(reader)) &&
      current?.topic === topic && current?.name === name)) return null
  const page = args.get('page')
  if (page !== null && !/^[1-9]\d{0,5}$/.test(page)) return null
  return { topic, name, page: Number(page), q: args.get('q') || '' }
}

// 整篇旧链接没有页码时，只在正文明确指向同一页时补导航目标，不推断引文。
function dprSinglePage(row, pages) {
  const walker = row.ownerDocument.createTreeWalker(row, 4)
  let page = 0
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.parentElement.closest('pre,code,button,[data-variant="think"],[data-text-interaction-exclude]')) continue
    for (const m of dprPageMentions(node.data)) {
      if (page && page !== m.page) return 0
      page = m.page
    }
  }
  return pages && !pages.has(page) ? 0 : page
}

// 绑定旧回答里的整篇链接或页码链接。移除 href，让桌面端不会把它当成外部网址。
function dprBindOldLinks(row, paper, base, targets, pages) {
  const links = Array.from(row.querySelectorAll('a[href*="/paper-reader"]'))
    .filter(link => !link.closest('pre,code,[data-variant="think"],[data-text-interaction-exclude]'))
  const undo = []
  for (const link of links) {
    const target = dprReaderTarget(link.href, base, paper)
    if (!target || dprSessionStale(target, paper)) continue
    if (!target.page && links.length === 1) target.page = dprSinglePage(row, pages)
    targets.set(link, target)
    const attrs = ['href', 'target', 'title', 'role', 'tabindex', 'data-dpr-citation'].map(k => [k, link.getAttribute(k)])
    for (const k of ['href', 'target', 'title']) link.removeAttribute(k)
    link.setAttribute('role', 'button')
    link.tabIndex = 0
    link.dataset.dprCitation = ''
    undo.push(() => {
      targets.delete(link)
      for (const [k, v] of attrs) v === null ? link.removeAttribute(k) : link.setAttribute(k, v)
    })
  }
  return () => { for (const restore of undo) restore() }
}

// 旧工具结果可能把同一句比较切在 vs. 处。只补回同一结果内紧随其后的对比数字。
function dprCitedRange({ units, index }) {
  const split = i => /\bvs\.$/i.test(units[i]) && /^[-−]?\d/.test(units[i + 1])
  let start = index, end = index
  while (start > 0 && split(start - 1)) start--
  while (end + 1 < units.length && split(end)) end++
  if (units.slice(start, end + 1).join(' ').length > 320) start = end = index
  const before = units.slice(0, start), after = units.slice(end + 1)
  const gap = after.indexOf('')
  return {
    q: units.slice(start, end + 1).join(' '),
    anchor: {
      before: before.slice(before.lastIndexOf('') + 1).join(' '),
      after: after.slice(0, gap < 0 ? after.length : gap).join(' '),
    },
  }
}

// 引用是应用内动作。目标保存在内存，不生成网址，不改变原始消息和复制内容。
function dprLinkPageText(row, pages, paper, targets, refs) {
  const doc = row.ownerDocument
  const walker = doc.createTreeWalker(row, 4 /* SHOW_TEXT */)
  const changes = []
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement
    if (!el.closest('p,li,td,th') ||
        el.closest('a,button,code,pre,kbd,samp,math,svg,textarea,[role="link"],[contenteditable],.katex,[data-variant="think"],[data-text-interaction-exclude]')) continue
    const text = node.data
    const matches = dprPageMentions(text, pages)
    if (refs?.size && text.includes('〔')) {
      // 模型有时省略“引文”。简写必须精确对应本轮的两级编号，普通的〔8〕不能当作片段。
      for (const m of text.matchAll(/〔(引文[ \t\u00a0]*)?([1-9]\d{0,8})(?:\.([1-9]\d{0,2}))?〕/g)) {
        if (!m[1] && !m[3]) continue
        const chunk = +m[2], unit = m[3] && refs.get(m[2] + '.' + m[3])
        const page = m[3] ? unit?.page : refs.get(chunk)
        if (page && pages.has(page)) matches.push({ index: m.index, label: m[0], page, chunk, unit })
      }
      matches.sort((a, b) => a.index - b.index)
    }
    if (matches.length) changes.push({ node, text, matches })
  }
  const undo = []
  for (const { node, text, matches } of changes) {
    const prefix = text.slice(0, matches[0].index)
    const added = []
    let end = prefix.length
    for (const { index, label, page, chunk, unit } of matches) {
      if (index > end) added.push(doc.createTextNode(text.slice(end, index)))
      const button = doc.createElement('button')
      button.type = 'button'
      button.textContent = label
      button.dataset.dprCitation = ''
      const target = { topic: paper.topic, name: paper.name, page, q: '' }
      if (chunk) target.chunk = chunk
      // 原句在同页重复时，用同一次返回的两侧原文消歧，仍只高亮引用本身。
      if (unit) Object.assign(target, dprCitedRange(unit))
      targets.set(button, target)
      added.push(button)
      end = index + label.length
    }
    if (end < text.length) added.push(doc.createTextNode(text.slice(end)))
    // 保留 React 原有节点的身份。卸载时只撤销本次生成的兄弟节点。
    node.data = prefix
    node.after(...added)
    undo.push(() => {
      for (const n of added) { targets.delete(n); n.remove() }
      if (node.data === prefix) node.data = text
    })
  }
  return () => { for (const restore of undo) restore() }
}

// 只折叠用于导航的标记。保留用户问到的页码、旧链接的自定义标题和引用以外的正文。
function dprStyleSources(row, targets, t) {
  const undo = []
  const edit = (node, value) => {
    const before = node.data
    node.data = value
    undo.push(() => { if (node.data === value) node.data = before })
  }
  let n = 0
  for (const link of row.querySelectorAll('[data-dpr-citation]')) {
    const target = targets.get(link)
    if (!target?.page) continue
    const text = link.textContent.trim()
    if (!target.chunk && dprPageMentions(text)[0]?.label !== text) continue
    let root = link
    while (root.parentElement?.matches('strong,b,em,i') && root.parentElement.textContent.trim() === text) root = root.parentElement
    const prev = root.previousSibling, next = root.nextSibling
    const left = prev?.nodeType === 3 ? prev.data : ''
    const right = next?.nodeType === 3 ? next.data : ''
    const p = root.parentElement
    const quote = p.matches('p') && p.previousElementSibling?.matches('blockquote') &&
      dprQuotedPassage(dprCitationContext(link))
    const section = quote && right.match(/^\s*[（(](摘要|引言|结论|讨论|方法|实验|相关工作|第\s*[\d.]+\s*节[^()（）\n]{0,24}|abstract|introduction|conclusion|related work)[）)]/i)
    const chapter = !target.chunk && right.match(/^\s*(第\s*\d+(?:\.\d+)*\s*节)/)
    const label = section?.[1] || chapter?.[1] || ''
    const tail = right.slice(section ? section[0].length : 0)
    if (!target.chunk && !quote && !chapter && (/(?:在|到|至|位于|\bon|\bto)\s*$/i.test(left) ||
        /^\s*(?:第|的|是|有|中|上|和|到|至|介绍|讨论|shows?\b)/i.test(right) ||
        (p.matches('p,li') && p.textContent.trim() === text))) continue

    // 旧回答常把「——第 N 页（引言）」单独排一行。把入口放回对应引文末尾。
    const dest = quote && p.previousElementSibling.querySelector('p:only-child')
    const standalone = p.textContent === left + root.textContent + right && !tail.trim()
    if (dest && (standalone || (section && /^[；;]/.test(tail))) && !p.hidden &&
        !p.querySelector('img,br,svg,code') && p.textContent.startsWith(left + root.textContent)) {
      const parent = link.parentNode, following = link.nextSibling
      dest.append(link)
      if (standalone) {
        p.hidden = true
        undo.push(() => { p.hidden = false })
      } else {
        if (left) edit(prev, '')
        edit(next, tail.slice(1).trimStart())
      }
      undo.push(() => { if (link.parentNode === dest) parent.insertBefore(link, following?.parentNode === parent ? following : null) })
    } else if (chapter) {
      edit(next, right.slice(chapter[0].length))
    } else if (quote && section) {
      if (/^\s*[—–-]+\s*$/.test(left)) edit(prev, '')
      edit(next, tail)
    } else if ((left.endsWith('（') && right.startsWith('）')) || (left.endsWith('(') && right.startsWith(')')) ||
        (target.chunk && left.endsWith('{') && right.startsWith('}'))) {
      const stop = /^[。！？.!?]$/.test(right[1]) ? right[1] : ''
      edit(prev, left.slice(0, -1) + stop)
      edit(next, right.slice(1 + stop.length))
    }
    if (link.matches('button')) {
      const hidden = row.ownerDocument.createElement('span')
      hidden.hidden = true
      hidden.append(link.firstChild)
      link.append(hidden)
      undo.push(() => hidden.replaceWith(...hidden.childNodes))
    }
    const old = link.getAttribute('aria-label')
    const page = t('citePage').replace('{p}', String(target.page))
    link.setAttribute('aria-label', [t('citeJump').replace('{n}', String(++n)), label, page].filter(Boolean).join(' · '))
    link.dataset.dprSource = label
    undo.push(() => {
      delete link.dataset.dprSource
      if (old === null) link.removeAttribute('aria-label')
      else link.setAttribute('aria-label', old)
    })
  }
  return () => { for (const restore of undo.reverse()) restore() }
}

function clearFailureText(err, t) {
  const files = Array.isArray(err && err.rollbackFailed) ? err.rollbackFailed.filter((x) => typeof x === 'string') : []
  const where = err && typeof err.trashRel === 'string' && err.trashRel ? err.trashRel : '.trash'
  const base = err && err.code === 'file-busy' ? t('delBusyFile') : ((err && err.message) || String(err))
  if (files.length === 0) return { text: base, recovery: '' }
  return {
    text: t('clearPartialFailText').replace('{n}', String(files.length)).replace('{names}', files.join('、')),
    recovery: t('clearRecoveryHint').replace('{where}', where).replace('{names}', files.join('、')),
  }
}

/* ═══════════════════════════════════════════════════════════════════════════
   嵌套专题（`A/B`）的**纯函数**层 —— 放在 load() 之外，Node 里可直接执行断言。

   PR #8 维护者评审 A/H 的共同根因：客户端把「topic」当单段名，而新布局的 topic 是**路径**。
   这里集中几件事：
     · `parseDprSession`：会话 id 里 topic/name 按**最后一个** `/` 切（论文名不含 `/`）；
     · `dprSessionStale`：ⓘ「对话还停在另一篇」的判定（子专题论文不再永远常亮）；
     · `dprReprefixTopic` / `dprRekeyTopicState`：专题改名后的**前缀感知**重写（cur / 折叠键 / dpr.last）；
     · `dprTopicPaperCount`：删除专题时 clear-vs-delete 的**子树**计数；
     · `dprApiError` / `dprClearRetryNeeded`：把服务端 `clearEndpoint` 透传到 Error，让重试路径可达。
   ═══════════════════════════════════════════════════════════════════════════ */

/**
 * 伴读会话 id → `{topic, name, n}`；非伴读/畸形 id 返回 null。
 * topic 是**路径**（可多级 `A/B`），只有论文名保证不含 `/` ⇒ 必须 `lastIndexOf('/')`。
 * （用第一个 `/` 切会把 `A/B/P` 解成 topic=`A` / name=`B/P`，子专题论文的 ⓘ 按钮永远常亮。）
 */
/** 是不是本插件的伴读会话 id：`dpr-<…>`（老位置）或 `dps-<位置>-<…>`（设置页指定过存储目录）。 */
function isDprSessionId(sid) {
  return typeof sid === 'string' && (sid.startsWith('dpr-') || sid.startsWith('dps-'))
}

/**
 * 伴读会话 id → `{topic, name, n}`；非伴读/畸形 id 返回 null。
 * topic 是**路径**（可多级 `A/B`），只有论文名保证不含 `/` ⇒ 必须 `lastIndexOf('/')`。
 * （用第一个 `/` 切会把 `A/B/P` 解成 topic=`A` / name=`B/P`，子专题论文的 ⓘ 按钮永远常亮。）
 *
 * 两种 id（规则与服务端 storage-config.ts 共用一份）：
 *   · `dpr-<b64(topic/name)>[-N]`：文献库在 profile / 环境变量 / 默认位置时的老格式；
 *   · `dps-<位置 12 位>-<b64(topic/name)>[-N]`：「设置 → 存储目录」把库指到别处之后的新格式。
 *     会话的工作目录是创建时的绝对路径，换盘后旧会话对不上新位置——按位置区分，旧会话才会脱钩。
 */
function decodeDprSession(sid) {
  if (!isDprSessionId(sid)) return null
  try {
    let body
    if (sid.startsWith('dps-')) {
      const rest = sid.slice(4)
      // 位置标识固定 12 位、后面跟一个 `-`（标识里自己也可能有 `-`，所以按长度切）
      if (rest.length <= 12 || rest[12] !== '-') return null
      body = rest.slice(13).replace(/-\d+$/, '')
    } else {
      const raw = sid.slice(4)
      const m = raw.match(/-(\d+)$/)
      body = m ? raw.slice(0, -m[0].length) : raw
    }
    if (!body) return null
    const b64 = body.replaceAll('-', '+').replaceAll('_', '/')
    const bin = atob(b64)
    const decoded = decodeURIComponent([...bin].map((c) => '%' + c.charCodeAt(0).toString(16).padStart(2, '0')).join(''))
    const sep = decoded.lastIndexOf('/')
    if (sep <= 0 || sep === decoded.length - 1) return null
    const m = sid.match(/-(\d+)$/)
    return { topic: decoded.slice(0, sep), name: decoded.slice(sep + 1), n: m ? +m[1] : 1 }
  } catch { return null }
}

function parseDprSession(sid) {
  const ref = decodeDprSession(sid)
  if (ref?.topic !== '.dpr-id') return ref
  const scope = sid.startsWith('dps-') ? sid.slice(4, 16) : null
  if (scope !== parseDprSession.scope) return null
  const p = parseDprSession.paths?.get(ref.name)
  return p ? { topic: p.topic, name: p.name, n: ref.n } : null
}

// 普通工作区首次加载时尚无文献库路径映射。只核对会话格式，不借此打开论文。
function isPaperWorkspaceSession(sid) {
  const ref = decodeDprSession(sid)
  if (!ref || !Number.isSafeInteger(ref.n) || ref.n < 1) return false
  return ref.topic !== '.dpr-id' || /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(ref.name)
}

/** 「对话还停在另一篇」判定（纯函数）：会话绑定的论文与阅读器当前论文不一致才提示。 */
function dprSessionStale(chatPaper, viewed) {
  if (!chatPaper || !viewed || !viewed.topic) return false
  return chatPaper.topic !== viewed.topic || chatPaper.name !== viewed.name
}

// 按整个工作区判断，归档草稿仍在 sessionIds 中。不要依赖会话列表加载进度、
// 当前会话或展开状态。普通对话与伴读混用的工作区整组保留。
function dprPaperWorkspaceRows(workspaces) {
  const chats = new Set()
  const groups = new Set()
  if (!Array.isArray(workspaces?.items)) return { chats, groups }
  // 即便父组当前折叠，也给嵌套工作区留入口。
  const parents = new Set()
  const pathOf = w => typeof w?.path === 'string' ? w.path.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase() : ''
  for (const w of workspaces.items) {
    const path = pathOf(w)
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) parents.add(path.slice(0, i))
  }
  for (const w of workspaces.items) {
    const path = pathOf(w)
    if (!path || !w.workspaceId || parents.has(path) || !Array.isArray(w.sessionIds) || !w.sessionIds.length) continue
    if (!w.sessionIds.every(isPaperWorkspaceSession)) continue
    groups.add(w.workspaceId)
    for (const id of w.sessionIds) chats.add(id)
  }
  return { chats, groups }
}

// 只限定侧栏槽，不能要求它由某个包渲染。工作区和会话可以是同级行，也可以嵌套。
// 有搜索词时显示完整结果。关闭时移除样式，不更改宿主的归档、置顶或展开状态。
function dprWorkspaceFilterCss({ chats, groups }) {
  if (!groups.size) return ''
  const tree = '[data-slot="sidebar.workspaces"]:not(:has([data-sidebar-workspace-header] input[placeholder]:not(:placeholder-shown))) [role="tree"]'
  const keys = (prefix, ids) => [...ids].map(id => `[data-row-key="${prefix}${CSS.escape(id)}"]`).join(',')
  const header = `:is(${keys('workspace:', groups)})`
  const rows = [
    header, keys('session:', chats), keys('overflow:', groups), keys('lim-', groups),
    ...[...groups].map(id => `[data-row-key^="sg-${CSS.escape(id)}|"]`),
  ]
  return [
    `${tree} :is(${rows.join(',')})`,
    `${tree} [style*="--dsh-workspace-indent"]:has(> ${header}, > span > ${header}):not(:has(> [role="group"]))`,
  ].join(',') + '{display:none!important}'
}

/**
 * 专题改名的**前缀感知**重写：`path === oldTopic` 或以 `oldTopic + '/'` 开头 ⇒ 换前缀；否则 null。
 * 分隔符判定是必须的：`A` 改名成 `X/A` 时，同级同前缀名 `AB` 绝不能被误伤。
 */
function dprReprefixTopic(path, oldTopic, newTopic) {
  if (typeof path !== 'string' || typeof oldTopic !== 'string' || typeof newTopic !== 'string') return null
  if (!oldTopic || path === '') return null
  if (path === oldTopic) return newTopic
  if (path.startsWith(oldTopic + '/')) return newTopic + path.slice(oldTopic.length)
  return null
}

/**
 * 专题改名后，客户端里所有「按专题路径记的身份」整体换前缀：
 * `cur`（阅读器 iframe 的身份）/ `closed`（树折叠键）/ `last`（dpr.last 上次打开）。
 * 返回新状态；调用方负责 setState / 派发 `dpr:paper` / 持久化折叠态。
 */
function dprRekeyTopicState(oldTopic, newTopic, state) {
  const st = state || {}
  const out = { cur: st.cur ?? null, closed: {}, last: st.last ?? null }
  if (st.cur && typeof st.cur === 'object') {
    const t = dprReprefixTopic(st.cur.topic, oldTopic, newTopic)
    if (t !== null) out.cur = { ...st.cur, topic: t }
  }
  for (const [k, v] of Object.entries(st.closed || {})) {
    out.closed[dprReprefixTopic(k, oldTopic, newTopic) ?? k] = v
  }
  if (st.last && typeof st.last === 'object') {
    const t = dprReprefixTopic(st.last.topic, oldTopic, newTopic)
    if (t !== null) out.last = { ...st.last, topic: t }
  }
  return out
}

/**
 * 专题子树内的论文数（`lib.papers` 是全量列表）：删除专题时据此分流「清空」还是「直接删」。
 * 只数**直接**论文会让「论文全在子专题里」的专题没有 UI 路径到 /topic/clear。
 * 判定必须带分隔符：写 `startsWith(topic)` 会把 `AB` 算进 `A`。
 */
function dprTopicPaperCount(papers, topic) {
  if (typeof topic !== 'string' || !topic) return 0
  return (papers || []).filter((p) => p && typeof p.topic === 'string' && (p.topic === topic || p.topic.startsWith(topic + '/'))).length
}

// Windows 桌面壳把菜单和窗口按钮叠在网页最上方。让整个 iframe 避开这条可拖动区域，
// 也保留底部的滚动条。普通浏览器没有这层原生控件。
function dprReaderBounds(geo, focused, nav, protocol) {
  if (!focused) return {
    left: geo.left + 'px', top: geo.top + 'px', width: geo.width + 'px', height: geo.height + 'px',
  }
  const ua = nav.userAgent || ''
  const windows = /^Win/i.test(nav.platform || '') || /Windows\b/i.test(ua)
  const overlay = windows && (protocol === 'dsh-app:' || /Electron\//i.test(ua))
  const top = overlay ? 'max(40px, env(titlebar-area-height, 0px))' : '0px'
  return { left: '0px', top, width: '100%', height: overlay ? `calc(100% - ${top})` : '100%' }
}

// 匹配标题和完整专题路径。每个词都要命中，旧的续读记录没有页数，仍属于「在读」。
function dprFilterPapers(papers, query, state, positions) {
  const terms = query.normalize('NFKC').toLowerCase().trim().split(/\s+/).filter(Boolean)
  if (!terms.length && state === 'all') return papers
  return papers.filter(p => {
    const key = p.topic + '/' + p.name
    if (state !== 'all') {
      const position = positions[key]
      const current = !position ? 'unread' : !position.legacy && position.p >= position.n ? 'finished' : 'reading'
      if (current !== state) return false
    }
    const text = [key, ...Object.values(p.meta || {})].join(' ').normalize('NFKC').toLowerCase()
    return terms.every(word => text.includes(word))
  })
}

// 一次建索引；滚动进度、悬停或展开专题时不再针对每个节点重扫所有论文。
function dprPaperIndex(papers) {
  const direct = new Map(), totals = new Map()
  for (const paper of papers) {
    let path = paper.topic
    if (!direct.has(path)) direct.set(path, [])
    direct.get(path).push(paper)
    while (path) {
      totals.set(path, (totals.get(path) || 0) + 1)
      const cut = path.lastIndexOf('/')
      if (cut < 0) break
      path = path.slice(0, cut)
    }
  }
  return { direct, totals }
}

// 手动顺序只保存专题路径和论文名。没有排过序的专题始终沿用服务端顺序。
function dprReadOrders(key) {
  const entries = Object.entries(dprStoredObject(key) || {})
  return new Map(entries.filter(([, names]) => Array.isArray(names) && names.every(n => typeof n === 'string')))
}

function dprOrderedPapers(papers, names) {
  if (!names?.length) return papers
  const remaining = new Map(papers.map(p => [p.name, p]))
  const out = []
  for (const name of names) {
    if (!remaining.has(name)) continue
    out.push(remaining.get(name))
    remaining.delete(name)
  }
  return out.concat([...remaining.values()])
}

// 只改变专题内的显示顺序，按名称比较数字段（AN2 排在 AN10 前）。
function dprSortOptions() {
  return ['manual', 'nameAsc', 'nameDesc', 'recent', 'progressDesc', 'progressAsc']
}

function dprReadSort(key) {
  try {
    const mode = localStorage.getItem(key)
    if (dprSortOptions().includes(mode)) return mode
  } catch { /* 没有存储权限时沿用手动顺序 */ }
  return 'manual'
}

function dprPaperComparator(mode, progress) {
  if (mode === 'manual' || !dprSortOptions().includes(mode)) return null
  const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })
  const byName = (a, b) => collator.compare(a.name, b.name)
  if (mode === 'nameAsc') return byName
  if (mode === 'nameDesc') return (a, b) => byName(b, a)
  const value = paper => {
    const row = progress[paper.topic + '/' + paper.name]
    if (mode === 'recent') return row?.u || 0
    return row?.n ? row.p / row.n : 0
  }
  return (a, b) => (mode === 'progressAsc' ? value(a) - value(b) : value(b) - value(a)) || byName(a, b)
}

// 筛选中只调换可见位置，清除筛选后隐藏项仍在原槽位。
function dprReorderPapers(all, visible, source, target, after) {
  const subset = new Set(visible)
  if (source === target || !subset.has(source) || !subset.has(target)) return null
  const next = visible.filter(n => n !== source)
  next.splice(next.indexOf(target) + Number(after), 0, source)
  let i = 0
  const names = all.map(n => subset.has(n) ? next[i++] : n)
  return names.some((n, j) => n !== all[j]) ? names : null
}

function dprMigrateOrders(orders, topic, name, toTopic, toName) {
  if (name == null) {
    for (const [path, names] of [...orders]) {
      const dest = dprReprefixTopic(path, topic, toTopic || '')
      if (dest == null) continue
      orders.delete(path)
      if (toTopic) orders.set(dest, names)
    }
  } else if (orders.has(topic)) {
    const names = orders.get(topic)
    orders.set(topic, topic === toTopic
      ? names.map(n => n === name ? toName : n)
      : names.filter(n => n !== name))
  }
  if (name != null && toTopic && topic !== toTopic && orders.has(toTopic)) {
    orders.set(toTopic, orders.get(toTopic).filter(n => n !== name).concat(name))
  }
}

// 保留逐文件的鉴权、重名和目录边界检查；每次只发送一个 PDF。
async function dprUploadBatch(files, send, progress) {
  const failures = [], uploaded = []
  for (const file of files) {
    progress(uploaded.length + failures.length, files.length, file.name)
    try {
      const result = await send(file)
      uploaded.push(result.name)
    } catch (err) {
      failures.push({ name: file.name, reason: err.message || String(err) })
      if (err.code === 'library-changed') {
        for (const pending of files.slice(uploaded.length + failures.length)) {
          failures.push({ name: pending.name, reason: err.message })
        }
        break
      }
    }
  }
  return { uploaded, failures }
}

function dprStoredObject(key) {
  try {
    const value = JSON.parse(localStorage.getItem(key) || 'null')
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch { return null }
}

function dprLastPaper() {
  const p = dprStoredObject('dpr.last')
  return typeof p?.topic === 'string' && p.topic && typeof p.name === 'string' && p.name ? p : null
}

// 常规文件通过校验后仍可能有链接等特殊条目未复制，不能提示用户删除原目录。
function dprRelocationResult(result, t) {
  const skipped = Array.isArray(result.skipped) ? result.skipped : []
  const key = skipped.length ? 'setStoragePartial' : result.migrated ? 'setStorageDone' : 'setStorageSwitchDone'
  const values = { dir: result.dir, n: skipped.length, names: skipped.slice(0, 3).join(', ') + (skipped.length > 3 ? '…' : '') }
  const message = t(key).replace(/\{(dir|n|names)\}/g, (_, name) => String(values[name]))
  const detached = result.detachedSessions ? t('setStorageDetached').replace('{n}', String(result.detachedSessions)) : ''
  return { ok: !skipped.length, text: [message, detached].filter(Boolean).join(' · ') }
}

/** 侧栏文献树能用多高（**纯函数**；入参由 LibraryTree 从 DOM 量出来，全部是同一帧的视口坐标）。
 *
 * 为什么要量：树要自己滚动（头部按钮固定、右侧有一条能拖的滚动条），前提是它有界的高度。宿主不一定给——
 * dsh 0.2.x 把侧栏槽放在一个按内容撑开的 flex 里，`height:100%` 解不出来，树被内容撑开、自己不滚。
 * （#32 的修复把 flex-basis 改成 auto 之后就是这样；当时还留着 `overscroll-behavior:contain`，
 * 滚轮事件到一个并不滚动的滚动容器手上就被吞掉：论文一多，下面的既看不到也点不到。）
 *
 * chain = {
 *   top: 树容器的顶, rootBottom: 插件根的底, rootPadBottom / rootMarginBottom: 插件根的下内 / 外边距
 *     （以上都在「内容自然高度」那次探针里量）,
 *   ancestors: 从插件根的父级一路往上，每一层 {
 *     hasBox: 有没有盒子（display:contents 这类没有）, h: 内容自然高度时这一层的高, collapsedH: 我们被收成 0 高时这一层的高,
 *     bottom: 这一层的底, borderB / padB / marginB: 下边框 / 下内边距 / 下外边距,
 *     afterBottom: 这一层里排在我们祖先后面的兄弟，外边距边缘的最低处（没有就是 -Infinity） } }
 * 规则：
 *   · 硬边界 = 高度不随我们的内容变的祖先（h 与 collapsedH 相同）。只看当下的几何是分不出
 *     「按内容撑开的包裹层」和「刚好装下的确定高度容器」的——两回都是「没溢出」，所以直接测因果。
 *   · 下边界 = 所有硬边界里「内容盒底」最小的那个。
 *   · 到第一个硬边界为止，逐层给「排在我们祖先后面的兄弟」留位置（只认真的兄弟元素——父容器比内容高时
 *     下面的空白不算，否则树会白白变矮）；再往上的层与我们无关，底栏之类不能算进来。
 *   · 可用高度 = 下边界 − 后面的内容 − 树顶 − 插件根的下内边距。
 *   · 返回 0 = 不限高：没有硬边界（整页都随内容长，交给页面滚），或剩下的空间连几行都放不下
 *     （minHeight，默认 96px）——那时交给宿主容器去滚。 */
function dprTreeAvailableHeight(chain, minHeight) {
  const min = minHeight == null ? 96 : minHeight
  const c = chain || {}
  // 树顶都没量到有效值（还没布局 / 不可见）⇒ 这次量不作数，别把 0 当树顶算出一个偏大的高度
  if (!Number.isFinite(c.top)) return 0
  let limit = Infinity
  let below = 0
  let reached = false // 已走到第一个硬边界
  let pending = -Infinity // 没有盒子的层：先把它的「后面的兄弟」攒给下一个有盒子的层
  let edge = (Number.isFinite(c.rootBottom) ? c.rootBottom : 0) + (Number.isFinite(c.rootMarginBottom) ? c.rootMarginBottom : 0)
  for (const a of c.ancestors || []) {
    if (!a) continue
    if (Number.isFinite(a.afterBottom)) pending = Math.max(pending, a.afterBottom)
    if (!a.hasBox) continue
    const independent = Number.isFinite(a.h) && Number.isFinite(a.collapsedH) && Math.abs(a.collapsedH - a.h) < 0.5
    if (independent) {
      const contentBottom = a.bottom - (Number.isFinite(a.borderB) ? a.borderB : 0) - (Number.isFinite(a.padB) ? a.padB : 0)
      if (Number.isFinite(contentBottom) && contentBottom < limit) limit = contentBottom
    }
    if (!reached) {
      if (pending - edge > 0) below += pending - edge
      edge = Number.isFinite(a.marginB) && Number.isFinite(a.bottom) ? a.bottom + a.marginB : edge
      if (independent) reached = true
    }
    pending = -Infinity
  }
  const available = limit - below - c.top - (Number.isFinite(c.rootPadBottom) ? c.rootPadBottom : 0)
  return Number.isFinite(available) && available >= min ? Math.floor(available) : 0
}

/** HTTP 失败响应 → 带机器码的 Error（`code`/`status`/`papers`/`entries` + `clearEndpoint` 透传）。 */
function dprApiError(status, body) {
  const b = body && typeof body === 'object' ? body : {}
  const err = new Error(b.error || b.reason || ('HTTP ' + status))
  err.code = b.code
  err.status = status
  if (b.papers) err.papers = b.papers
  if (b.entries) err.entries = b.entries
  // 服务端 409 topic-not-empty 会带「下一步」端点；不挂到 Error 上，doDeleteTopic 的重试就是死代码
  if (b.clearEndpoint) err.clearEndpoint = b.clearEndpoint
  if (b.clearPlanEndpoint) err.clearPlanEndpoint = b.clearPlanEndpoint
  return err
}

/** 删除专题撞上「非空」且服务端给了清空入口 ⇒ 改走批量清空中间态（其余错误不重试）。 */
function dprClearRetryNeeded(err) {
  return !!(err && err.code === 'topic-not-empty' && err.clearEndpoint)
}

/**
 * 分屏「同步滚动」偏好 —— **纯函数**（文件顶层：Node 里执行本文件即可取用，测试 harness 追加导出）。
 * 与 `reader/index.html` 里的同键读写必须保持同一套编码，所以两边都只认 `'1'` / `'0'`。
 *
 * 键为什么长这样（`dpr.syncScroll`：无 topic/name、也不带 `dpr.variant.` 前缀）：
 *   ① 用户明确要求**全局**（所有论文共用一个值，不按篇记）；
 *   ② `migrateLsKeys`（改名搬家）只搬 `dpr.variant.` / `dpr.sessionN.` 两个前缀 ⇒ 这个键既不会被搬
 *      也不会被删，论文/专题改名**不可能**让偏好丢失（全局键本来就没有「跟着某篇走」的身份）。
 *      反例：若塞进 `dpr.variant.<topic>/<name>`（按篇），改名搬家会搬它，而「全局」语义就破了。
 *   ③ 缺省 = 开：与改造前「分屏两列被 rAF 强行同步」的既有行为一致（老用户升级后观感不变）。
 */
function dprSyncScrollKey() { return 'dpr.syncScroll' }
/** 只认显式的 '0' 为关；缺失 / 脏值 / 隐私模式都算开（与 reader 的 readSyncPref 逐字同义）。 */
function dprSyncScrollFromRaw(raw) { return raw !== '0' }
function dprSyncScrollRaw(on) { return on ? '1' : '0' }

/* ═══════════════════════════════════════════════════════════════════════════
   侧栏拖拽论文（**纯函数**层，放在 load() 之外，Node 里可直接执行断言）
   —— 用户反馈：改论文所属专题只能点「⋯ → 移动到…」再选，希望能直接拖。
   载荷只有一个自定义 MIME 类型（专题路径 + 论文名），不带任何磁盘路径；文字/链接一概不带，
   免得误拖进对话输入框时被当成文本插进去。
   注意：HTML5 拖拽的 dragover 阶段浏览器**不让读数据**（只暴露 types），所以 dragover 只认类型，
   drop 时才解出论文并校验（dprCanDropPaper）。
   ═══════════════════════════════════════════════════════════════════════════ */

/** 拖拽论文用的 MIME 类型。 */
function dprDragMime() { return 'application/x-dpr-paper' }

/** 拖拽载荷：只有专题路径与论文名。 */
function dprEncodeDrag(topic, name) { return JSON.stringify({ topic, name }) }

/** 从 dataTransfer 里解出被拖的论文；不是我们的拖拽（或负载坏了/缺字段）返回 null。 */
function dprDecodeDrag(dataTransfer) {
  try {
    const raw = dataTransfer && typeof dataTransfer.getData === 'function' ? dataTransfer.getData(dprDragMime()) : ''
    if (!raw) return null
    const d = JSON.parse(raw)
    return d && typeof d.topic === 'string' && d.topic && typeof d.name === 'string' && d.name
      ? { topic: d.topic, name: d.name } : null
  } catch { return null }
}

/** 能不能把 `dragging` 这篇论文落到 `topic`：目标必须是另一个已存在的专题路径；拖回原专题是空操作。 */
function dprCanDropPaper(topic, dragging) {
  return !!dragging && typeof dragging.topic === 'string' && !!dragging.topic
    && typeof dragging.name === 'string' && !!dragging.name
    && typeof topic === 'string' && !!topic && topic !== dragging.topic
}

/** 阅读进度（**纯函数**）：与 reader 的 `dpr.page.` 存档、postMessage 共用 {p,d,n,u}。
 * p = 恢复用顶端页，d = 展示用当前页（滚到底时为末页），n = 总页数，u = 最后阅读时间；旧版没有 d/n 时不猜百分比。 */
function dprReadingProgress(raw) {
  let v = raw
  if (typeof raw === 'string') { try { v = JSON.parse(raw) } catch { return null } }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  if (!Number.isInteger(v.p) || v.p < 1 || !Number.isInteger(v.n) || v.n < 1) return null
  const current = Number.isInteger(v.d) && v.d >= 1 ? v.d : v.p
  const p = Math.min(current, v.n)
  const u = Number.isFinite(v.u) && v.u > 0 && v.u <= 8640000000000000 ? v.u : 0
  return { p, n: v.n, u, percent: Math.round(p / v.n * 100) }
}

function dprReadingPositionLegacy(raw) {
  let v = raw
  if (typeof raw === 'string') { try { v = JSON.parse(raw) } catch { return false } }
  return !!v && typeof v === 'object' && !Array.isArray(v)
    && Number.isInteger(v.p) && v.p >= 1 && (v.n === undefined || v.n === null)
}

window.__ModuleLoader__.load({
  // 必须等于 npm 包名：浏览器端 loader 按包名期待注册（改名时漏改这里 →
  // "loaded without registering" 整页插件加载失败，实测）
  id: '@ggboy123/dsh-paper-reader',
  factory: (require) => {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const { useState, useEffect, useCallback, useRef } = React
    const h = React.createElement

    const NS = 'dsh-paper-reader'

    // 阅读器路由基址：由当前页面 URL 派生，不能写死 '/paper-reader'。
    // 反向代理把 dsh web 挂到子路径时（如 fnOS 应用中心的 /app/fn-deepseek-harness），
    // 以域名根为基准的绝对路径会打到代理根、被别的应用接管并返回 HTML ⇒
    // fetch 的 r.json() 解析失败、文献库静默空白、上传 403。
    // 本模块跑在宿主页面里，没有 <base> 可用，只能自己从 pathname 里截出前缀。
    // 直连（/paper-reader/... 或根路径）时前缀为空，行为与原来一致。
    function dprBase() {
      const m = /^(.*\/)?paper-reader(\/|$)/.exec(location.pathname)
      const prefix = m && m[1] ? m[1].replace(/\/$/, '') : ''
      return prefix + '/paper-reader'
    }
    const zh = {
      library: '文献库', addPaper: '添加', adjustStorage: '更改目录', themeInfo: '深色模式如何影响图片？', zoteroSetup: '连接前准备', refresh: '刷新',
      batchBusy: '正在上传，请等当前批次完成', batchChanged: '目标库已更改或不可确认，请刷新并核对文献库后重试', batchInvalid: '请选择有效的 PDF 文件', batchSending: '上传中',
      batchSummary: '已上传 {ok} 篇，失败 {failed} 篇', batchClose: '关闭上传结果', orderFailed: '无法保存排序，请检查本地存储',
      sortLabel: '排序方式', manual: '手动排序', nameAsc: '名称升序', nameDesc: '名称降序', recent: '最近阅读',
      progressDesc: '进度从高到低', progressAsc: '进度从低到高', autoOrderHint: '切换到手动排序后可拖动调整顺序',
      orderHint: '拖到同一专题内的论文上方或下方排序，也可按 Alt + ↑ / ↓',
      batchTranslate: '批量翻译', filterHint: '搜索论文或专题', filterStatus: '阅读状态', filterAll: '全部', filterReading: '在读', filterUnread: '未读', filterFinished: '已读完',
      filterEmpty: '没有匹配的论文', filterReset: '清除筛选', filterClear: '清除搜索',
      settingsLibrary: '文献库', settingsReading: '阅读', settingsTranslate: '翻译', settingsSearch: '转录与检索',
      libraryFailed: '文献库加载失败，请点击刷新重试。', sessionFailed: '无法打开伴读会话',
      sessionRetry: '请刷新文献库后重新选择论文', historyEmpty: '暂无历史会话', historyFailed: '历史会话加载失败，请重新打开列表。',
      tabTimeout: 'PDF 页签未能打开，请重新点击论文。',
      progressUnread: '未读',
      progressNotStarted: '尚未开始阅读', progressPages: '第 {p} / {n} 页',
      citeJump: '查看出处 {n}', citePage: '第 {p} 页', citeOriginal: '原文', citeChinese: '中文', citeEstimated: '推测译句',
      citeRelated: '检索片段', citeExcerpt: '片段节选', citeNearby: '点击查看中文近似位置',
      citeOnlyPage: '仅能定位到页，点击查看该页。',
      progressLegacyShort: '续读', progressLegacyTitle: '已记住阅读位置',
      progressAria: '阅读进度 {percent}%',
      empty: '文献库为空', hint: '新建专题或上传 PDF 开始', newTopic: '新建专题',
      cancel: '取消', ok: '确定', defaultTopic: '默认专题', uploadBtn: '上传 PDF',
      newTopicFail: '新建专题失败',
      rename: '重命名', renameTopic: '重命名专题', renamePaper: '重命名论文',
      renameInlineHint: 'Enter 保存，Esc 取消',
      renameFail: '重命名失败', delFail: '删除失败',
      addOriginal: '补原文', addFile: '添加附件', fileAdded: '已添加文件', fileTooLarge: '单个附件上限 128 MB',
      includeZoteroDetails: '含无 PDF 条目、笔记，另存标注和附加 PDF',
      upload: '上传 PDF 到此专题', newChat: '新建对话', session: '会话', pdfTab: '论文 PDF',
      history: '历史对话',
      sync: '对话还停在另一篇文献的会话里，点击切到当前文献',
      mode: '论文伴读', modeEnterTip: '进入论文伴读：左侧变为文献库树', modeExitTip: '退出论文伴读：恢复官方工作区列表',
      hideWorkspaces: '隐藏论文工作区', showWorkspaces: '显示论文工作区（{n}）',
      hideShort: '隐藏工作区', showShort: '显示 {n} 个',
      filterUnavailable: '当前 dsh 无法筛选论文工作区，已保留原列表。',
      settings: '论文伴读',
      setRerankTitle: '优化结果排序 · Jev',
      setRerankDesc: '将问题和候选段落发给 Jev，按相关性重新排序。',
      setEmbedTitle: '语义检索',
      setEmbedDesc: '查找意思相近的段落。启用后，论文正文分块和查询文本会发给所选服务。',
      setTranslateTitle: '翻译模型',
      setTranslateDesc: '全文和划词翻译共用，单独设置不影响聊天。',
      planTitle: '长文档分卷与限速', planHint: '限速按端点计算，填 0 表示不限制。保存后从下一次全文翻译生效。',
      planPages: '每卷页数', planMemory: '工作进程内存预算（MiB）', planRpm: '每分钟请求数（RPM）', planTpm: '每分钟 Token 软限额（TPM）',
      setTranslateFollow: '跟随 Harness', setTranslateCustom: '使用自定义模型', setTranslateDefault: '默认',
      setTranslateFollowDesc: '使用聊天模型，无需单独配置', setTranslateCustomDesc: '单独选择翻译模型',
      setTranslateCurrentFollow: '当前跟随',
      setTranslateFollowNote: 'Harness 切换模型后，下次翻译自动跟随；进行中的整篇翻译不变。',
      setTranslateUnavailable: 'Harness 当前模型不可用，请先在 Harness 中完成模型设置。',
      setTranslateProviders: '翻译服务商', setTranslateApplyKey: '申请 API Key',
      setTranslateKeyAuto: '粘贴 Key 后自动验证并获取模型；选择模型后保存。',
      setTranslateDiscovering: '正在验证 Key 并获取模型…', setTranslateModels: '选择翻译模型',
      setTranslateRefresh: '刷新列表', setTranslateAdvanced: '高级设置：整篇 PDF 翻译参数',
      setTranslateSplitTokens: '单段上下文上限（tokens）', setTranslateSplitHint: '超过后自动拆段；调小可减少单次上下文，调大可减少拆段次数。',
      setTranslateMaxOutput: '单次输出上限（tokens）', setTranslateMaxOutputHint: '0 表示跟随端点默认，不传 max_tokens。',
      setTranslateQps: '并发请求数（QPS）', setTranslateQpsHint: '过高容易触发端点限流；遇到 429 时可调低。',
      setThinkMode:'翻译思考模式', setThinkOff:'关闭（推荐）', setThinkOn:'开启', setThinkAuto:'模型默认', setThinkHint:'全文与划词共用，下一次翻译生效。不支持时使用模型默认值。', setReuseModels:'跨模型复用同一文档的相同请求（指定重译除外）',
      setTranslateLayoutDevice: 'BabelDOC 版面检测设备', setTranslateLayoutDeviceHint: '仅用于版面分析，从下一篇 PDF 生效。GPU 不可用时回退到 CPU。',
      setTranslateDmlHint: 'Windows 首次使用时自动安装 DirectML，支持 NVIDIA、AMD 和 Intel 显卡。', setTranslateCudaHint: '需预先安装 onnxruntime-gpu、CUDA 和 cuDNN。', setTranslateAutoHint: '优先使用 CUDA，其次是 DirectML。',
      setTranslateLayoutCpu: 'CPU（默认）', setTranslateLayoutAuto: '自动（优先 GPU）', setTranslateLayoutDml: 'GPU · DirectML（Windows 通用）', setTranslateLayoutCuda: 'GPU · CUDA（NVIDIA）',
      setTranslateOptionsSave: '保存翻译参数', setTranslateOptionsSaved: '翻译参数已保存，下一篇 PDF 起生效',
      setTranslateManualModel: '手动模型名', setTranslateUse: '使用', setTranslateUsing: '使用中',
      setTranslateFollowSet: '已恢复为跟随 Harness，自定义配置已保留',
      setTranslateScopeFollow: '跟随模式不保存或复制 Harness 的 Key，也不会改写 Harness 配置。',
      setTranslateScopeCustom: '自定义配置仅用于翻译，不会写入或改变 Harness 的模型设置。',
      setTranslateDelete: '删除此配置', setTranslateDeleteConfirm: '确认删除?', setTranslateDeleted: '已删除专用配置',
      setTranslateEmpty: '填写 API Key 后，模型列表会自动出现在这里。',
      setTranslateDiscovered: '已获取 {n} 个模型，请选择翻译模型', setTranslateSaved: '翻译模型已保存，仅影响翻译',
      setTranslateConnected: '已连接', setTranslateSavedShort: '已保存', setTranslateSavedCount: '已保存 {n} 个', setTranslateNoModels: '暂无模型',
      setBaseUrl: '端点 URL', setModel: '模型', setKey: 'API Key',
      setSave: '测试并保存', setSaving: '测试连接中…', setClear: '清除自填配置',
      setSaved: '已保存，立即生效', setCleared: '已清除，回落到部署方默认',
      setKeyKeep: '留空沿用已保存的 ', setOptional: '可选',
      setEmbedBatchSize: '批大小（每次请求的分块数，端点限制更小时调低，如百炼部分模型 10/20）',
      setSourceFile: '当前来源：设置页', setSourceProfile: '当前来源：配置文件（部署方默认）',
      setSourceEnv: '当前来源：环境变量', setSourceNone: '未配置',
      setMineruTitle: 'PDF 转录',
      setMineruMode: '模式', setMineruModeOff: '普通 PDF（默认）', setMineruModeLocal: 'MinerU · 本地服务', setMineruModeCloud: 'MinerU · 云端',
      setMineruLocalUrl: '本地服务地址', setMineruLocalKey: '本地 API Key', setMineruBackend: '本地解析后端',
      setMineruEffort: 'hybrid effort', setMineruParseMethod: '本地解析方式', setMineruCloudKey: '云端 token',
      setMineruTestConnection: '测试连接', setMineruHealthOk: '连接正常', setMineruHealthFail: '连接失败',
      setMineruWhy: '配置 MinerU 后，扫描件请点页面提示里的「转录」。需要识别公式时，打开「更多工具 → 公式引用」，点「用 MinerU 重新转录」。',
      setMineruWhyLocal: '自动识别服务版本。V1 使用服务端默认参数。更换主机或端口后请重新填写密钥。',
      setMineruWhyCloud: '论文将上传到 mineru.net。请填写该站的访问令牌。',
      setMineruOffHint: '使用本机 pdf.js 提取可选中的文字。',
      // Zotero 文献目录：只读本地 API（127.0.0.1:23119），用户点「检测」才发请求。
      setZoteroTitle: 'Zotero 文献目录',
      setZoteroDesc: '从 Zotero 导入论文和集合，保留原始资料。',
      setZoteroRequires: '前提：Zotero 桌面端在运行，且设置 → 高级 → 勾选「允许其他应用程序与本机上的 Zotero 通信」。',
      setZoteroCollections: '选择集合', setZoteroRefresh: '刷新集合',
      setZoteroImport: '开始导入', setZoteroImporting: '导入中…', setZoteroUnfiled: '未分类条目',
      setZoteroSkipped: '跳过', setZoteroErrors: '失败',
      setZoteroNoCollections: 'Zotero 里还没有集合，可导入未分类条目。',
      setZoteroMode: '导入方式',
      setZoteroModeRef: '只引用（默认，不复制 PDF）',
      setZoteroModeRefHint: 'PDF 留在 Zotero。译文、笔记和转录保存在文献库。',
      setZoteroModeLazy: '惰性复制（首次打开时才复制）',
      setZoteroModeLazyHint: '首次打开、转录或翻译时复制 PDF。',
      setZoteroModeCopy: '导入即复制（离线最稳）',
      setZoteroModeCopyHint: '导入时复制 PDF，会占用额外磁盘空间。',
      setZoteroModeSaved: '导入方式已保存，下次导入生效',
      zoteroModeLine: '导入方式：{mode}',
      // 文献库头部图标 + 导入弹窗（主入口；设置卡片保留为同一能力的高级入口）
      zoteroEntry: '从 Zotero 导入',
      zoteroDlgTitle: '从 Zotero 导入论文',
      zoteroCheckingDlg: '正在检测 Zotero…',
      zoteroCannot: '暂时无法从 Zotero 导入',
      zoteroStepRun: '1. 启动 Zotero 桌面端，并保持运行（插件读的是它的本地接口，不是云端）。',
      zoteroStepEnable: '2. Zotero → 设置 → 高级 → 勾选「允许其他应用程序与本机上的 Zotero 通信」。',
      zoteroRetry: '重新检测',
      zoteroClose: '关闭',
      zoteroReady: '已连接 Zotero {version}',
      zoteroCostNote: '没有原文 PDF 的条目和库中同名论文会跳过。可在「设置 → 论文伴读 → Zotero 文献目录」更改导入方式。',
      zoteroImportDoneCounts: '导入完成：新增 {imported} 篇，跳过 {skipped} 篇，失败 {failed} 篇',
      zoteroLoadingCollections: '正在读取集合…', zoteroCollecting: '正在检查 PDF 附件…',
      zoteroSelected: '已选 {count} 个集合', zoteroSelectAll: '全选集合', zoteroClearSelection: '清空选择',
      zoteroPollError: '暂时无法读取导入进度，正在重试…',
      // 分屏「同步滚动」（模式 B 的全局偏好）：与阅读器分屏控件旁的那个开关是**同一个值**
      // （键 dpr.syncScroll，见文件顶层的纯函数），任一处改动另一处立即跟着变。
      setSyncScrollTitle: '分屏同步滚动',
      setSyncScrollDesc: '适用于所有论文。重新开启时，两列会对齐到当前页。',
      setSyncScrollLabel: '分屏两列同步滚动',
      setSyncScrollOnHint: '已同步',
      setSyncScrollOffHint: '独立滚动',
      // 文献管理（删除/重命名）：契约见 docs/reader-ux-requirements.md §2.9。
      // 去重说明：rename/renameTopic/renamePaper/renameFail/delFail 只保留上面上游那组
      // （JS 对象字面量重复 key 不报错、后者静默胜出 → 必须手工去重，否则文案悄悄取自另一份）。
      newName: '新名称', renameDone: '已重命名',
      renameDetached: '注意：{n} 个历史会话不会删除，但不再显示在列表里',
      renameTargetExists: '已存在同名文献或专题',
      delPaper: '删除文献', delTopic: '删除专题',
      delConfirmTitle: '将文献移入回收站？', delToTrash: '移入回收站',
      delConfirmBody: '文献和以下文件可从回收站恢复。',
      delNotDeleted: '保留的内容',
      delTopicTypeName: '输入完整专题路径以确认',
      // 收尾那句要指路：进了回收站之后，用户得知道去哪恢复（入口 = 侧栏头部的回收站按钮）
      delDone: '已移入回收站（{files} 个文件），可在侧栏顶部的「回收站」里恢复',
      delBusySession: '该文献有正在运行的会话，请先结束后再操作',
      delBusyTranslate: '正在生成译文，请等待完成后再操作',
      delTopicNotEmpty: '专题内容已变化，请重新核对删除清单',
      folderKept: '文献已移入回收站，其他文件仍保留在文献库的「{name}」目录中。',
      delPapers: '{n} 篇文献',
      delEmptyTitle: '删除空专题？', delEmptyBody: '专题中没有文献。删除后会保留伴读会话历史。',
      extrasTitle: '删除专题？', extrasNoPapers: '专题中没有文献。删除专题后，伴读会话历史仍会保留。',
      extrasOption: '同时将 {n} 个其他文件移入回收站', extrasFolders: '同时将其他文件夹移入回收站',
      extrasKeep: '其他文件留在原目录，文献库将隐藏该目录。',
      extrasMove: '整个专题将移入回收站，可一次恢复全部内容。',
      extrasStructure: '恢复时会保留原来的目录结构。', extrasConflict: '如果保留论文目录里的其他文件，恢复该文献前需先移开同名目录。',
      extrasReview: '查看清单', extrasKept: '已删除专题，其他文件仍在文献库的「{topic}」目录中。',
      trashWholeTopic: '完整专题「{topic}」', trashWholeRestored: '已恢复专题「{topic}」及其全部文件',
      archiveMore: '另有 {n} 项未列出',
      archiveDone: '整个文件夹已移入回收站，可在侧栏顶部的回收站恢复',
      emptyTopicDone: '已删除空专题',
      delTopicClearTitle: '清空并删除专题？',
      delTopicClearBody: '专题将被删除，文献会移入回收站，可逐篇恢复。',
      delTopicClearConfirm: '清空并删除',
      delTopicClearFiles: '{n} 个文件',
      delTopicClearBlocked: '请先等待以下文献的翻译或会话结束。{names}',
      delTopicClearPlanFail: '无法获取清空清单',
      clearDone: '已清空「{topic}」：{papers} 篇 / {files} 个文件 → 已移入回收站',
      delBusyFile: '文件被占用（可能正在阅读器或其他程序中打开），关闭后重试',
      // F-B/F-C：回滚失败必须把「哪些文件、在哪个回收站、怎么恢复」说清楚；未回滚时不得声称「库未改变」
      clearPartialFailText: '操作未完成：{n} 个文件未能回滚，仍在回收站里（文献树里可能已看不到）：{names}',
      clearRecoveryHint: '恢复方法：把 {where}/ 里列出的这些文件移回原专题目录即可',
      delPlanFail: '无法获取删除清单',
      delBusy: '同一篇文献的另一个删除/重命名操作正在进行，请稍后重试',
      delSessionUnknown: '暂时无法确认该文献的伴读会话状态，为避免误删已取消本次操作；请稍后重试',
      eqTitle: '公式', eqPanelEmpty: '本论文未解析出公式',
      eqNeedMineru: '需要 MinerU 解析产物才能点击引用公式',
      eqTranscribe: '用 MinerU 重新转录', eqBadArtifact: 'MinerU 产物损坏，已忽略',
      eqCopy: '复制 LaTeX', eqCopied: '已复制公式 LaTeX',
      eqChip: '第 {page} 页 · 公式 {k}',
      eqTranslatedView: '译文视图没有公式位置信息，切回原文可点击',
      eqNoPosition: '无位置信息',
      // 深色模式（方案 §A2.3）：模式 / 强度 / 界面；文案里**如实写明图片会变负片**这一已知代价
      setThemeTitle: 'PDF 深色模式',
      setThemeDesc: 'dsh 切到深色时把 PDF 一起变深色（默认「跟随」）。实现是整页反色 + 色相回正：论文里的图片/照片会明显褪色偏色（实测纯红 [255,0,0] → 浅粉 [229,134,134]，不是真负片）——这是已知代价（与 Sioyek #171 同源）；「关闭」可一键绕过。下载/导出的 PDF 始终是原文，不受影响。',
      setThemeMode: '模式',
      setThemeModeFollow: '跟随 dsh 主题（默认）',
      setThemeModeOff: '关闭（PDF 保持原色）',
      setThemeModeLight: '强制浅色',
      setThemeModeDark: '强制深色',
      setThemeStrength: '强度',
      setThemeStrength0: '最黑',
      setThemeStrength1: '近黑（默认）',
      setThemeStrength2: '柔和',
      setThemeStrength3: '纸感',
      setThemeChrome: '阅读器界面也切深色（顶栏/面板）',
      setThemeHint: '当前为{state}。也可以在阅读器的「A」菜单里调整。',
      setThemeStateDark: '深色生效中',
      setThemeStateLight: '浅色（不变深）',
      // 嵌套子专题（方案 §B2）：目录即层级；论文按文件夹整理
      newSubTopic: '新建子专题', moveTopic: '移动到…', moveTopicTitle: '移动到（目标父专题路径，留空=顶层）：',
      movePaper: '移动到…', movePaperTitle: '移动论文', movePaperDestination: '目标专题',
      movePaperHint: 'PDF、译文、笔记和学习记录一起移动；历史伴读会话不会删除，但会与新位置脱钩。',
      moveDone: '已移动到「{topic}」', moveFail: '移动失败',
      moveTopicHint: '整棵子树跟着移动；历史伴读会话不会删除，但会与树脱钩（确认框会给出数量）',
      uploadHere: '上传 PDF 到此处',
      topicActions: '专题操作', paperActions: '论文操作',
      // 回收站（侧栏头部入口 + 面板）：删除只是移进 data/.trash/，这里是看得见、点得动的恢复入口
      trashTitle: '回收站', trashClose: '关闭',
      trashEmpty: '回收站是空的',
      trashHint: '删除的文献会移到这里，不会自动清理。「恢复」把文献放回原专题（专题已删除会重建）；原位置已有同名文献时无法恢复。',
      trashLoadFail: '无法读取回收站',
      trashRestore: '恢复', trashPurge: '彻底删除', trashEmptyAll: '清空回收站',
      trashItemTopic: '专题：{topic}', trashItemFiles: '{n} 个文件', trashDeletedAt: '删除于 {time}',
      trashSummary: '共 {n} 项 · {size}',
      // 标题不带举例括号：面板里一行放不下，截断成「…」反而难读（举例放在提示文案里）
      trashOtherTopic: '专题「{topic}」的其它文件', trashOtherShort: '其它文件',
      trashOtherUnknown: '无法识别的条目',
      trashBlockNoManifest: '没有清单，不知道原来的位置，不能一键恢复',
      trashBlockIncomplete: '缺少 PDF 或有效的 Zotero 引用，无法恢复',
      trashBlockTopic: '原专题的位置已失效或无法重建，不能一键恢复',
      trashBlockName: '名字不合法，不能一键恢复',
      trashRestoreDone: '已恢复「{name}」到「{topic}」', trashTopicRecreated: '（专题「{topic}」已重建）',
      trashRestoreSessions: '{n} 个历史对话重新挂回这篇文献',
      trashPurgeDone: '已彻底删除「{name}」', trashEmptyDone: '回收站已清空',
      trashEmptyPartial: '有 {n} 项没能删除（文件可能正被占用），可以稍后再试',
      trashPurgeConfirmTitle: '彻底删除「{name}」？', trashPurgeConfirmBody: '这会真正删除文件，删除后无法恢复。',
      trashEmptyConfirmTitle: '清空回收站？', trashEmptyConfirmBody: '将彻底删除回收站里的 {n} 项（{size}），无法恢复。',
      // 存储目录（设置 → 论文伴读）：文献库默认在系统盘的用户目录下，Windows 用户常想挪到别的盘
      setStorageTitle: '存储目录',
      setStorageDesc: '论文、译文和笔记保存在这里。保存后立即生效。',
      setStorageCurrent: '当前位置', setStorageAvailable: '可用', setStorageUnavailable: '目录不可用：{error}',
      setStorageSource: '来源：', setStorageMove: '复制并切换', setStorageSwitch: '只切换目录',
      setStorageSrcFile: '设置页', setStorageSrcProfile: '配置文件（部署方默认）', setStorageSrcEnv: '环境变量', setStorageSrcDefault: '默认位置',
      setStorageStats: '{papers} 篇论文 · {files} 个文件 · {size}', setStorageEmptyLib: '当前库是空的',
      setStorageDir: '新的存储目录（绝对路径）', setStoragePick: '选择…', setStoragePickFail: '打不开目录选择框，请直接把路径粘贴到输入框',
      setStorageNeedDir: '请先填写存储目录',
      setStorageMigrate: '同时复制已有论文和笔记，保留原文件。',
      setStorageMigrateHint: '取消勾选只会切换文献库，新目录可能为空。',
      setStorageSave: '保存', setStorageReset: '恢复默认', setStorageCheckFail: '这个目录用不了',
      setStorageMigrateConfirmTitle: '把文献库搬到这里？',
      setStorageMigrateConfirmBody: '将复制 {papers} 篇论文（{files} 个文件，{size}）到：\n{dir}\n复制并校验完成后，插件改用新目录。原目录的文件不会删除，确认新位置一切正常后可以自行删掉：\n{from}',
      setStorageSwitchConfirmTitle: '只切换目录，不搬论文？',
      setStorageSwitchConfirmBody: '当前目录里的 {papers} 篇论文不会搬过去（文件原样保留）。切换后，文献库显示的是新目录里的内容。',
      setStorageDetached: '注意：{n} 个历史伴读会话不会删除，但会与新位置脱钩（它们的工作目录还指向原目录）。',
      setStorageBusy: '正在复制：{done} / {total} 个文件', setStorageVerify: '复制完成，正在校验…', setStorageSwitching: '校验通过，正在切换…',
      setStorageDone: '已搬到新目录：{dir}。原目录的文件还在，确认无误后可自行删除', setStorageSwitchDone: '已切换存储目录：{dir}',
      setStoragePartial: '已切换到 {dir}，但有 {n} 项未复制：{names}。请保留原目录，核对后再处理。',
      setStorageResetConfirmTitle: '恢复默认存储目录？',
      setStorageResetConfirmBody: '插件会改为使用 {dir}。当前目录里的文件不会被移动或删除。',
      setStorageResetDone: '已恢复默认存储目录：{dir}',
      storageUnavailable: '存储目录不可用：{dir}（{error}）。这不是文献库为空——请到「设置 → 论文伴读 → 存储目录」里检查。',
    }
    const en = {
      library: 'Library', addPaper: 'Add', adjustStorage: 'Change folder', themeInfo: 'How does dark mode affect images?', zoteroSetup: 'Connection requirements', refresh: 'Refresh',
      batchBusy: 'Wait for the current upload to finish', batchChanged: 'Library changed or unknown. Refresh and check the library before retrying.', batchInvalid: 'Choose a valid PDF file', batchSending: 'Uploading',
      batchSummary: '{ok} uploaded, {failed} failed', batchClose: 'Dismiss upload results', orderFailed: 'Could not save the order. Check local storage.',
      sortLabel: 'Sort by', manual: 'Manual order', nameAsc: 'Name (A–Z)', nameDesc: 'Name (Z–A)', recent: 'Recently read',
      progressDesc: 'Progress (high first)', progressAsc: 'Progress (low first)', autoOrderHint: 'Choose manual order to rearrange papers',
      orderHint: 'Drag above or below another paper in this topic, or press Alt + ↑ / ↓',
      batchTranslate: 'Batch translate', filterHint: 'Search papers or topics', filterStatus: 'Reading status', filterAll: 'All', filterReading: 'In progress', filterUnread: 'Unread', filterFinished: 'Finished',
      filterEmpty: 'No matching papers', filterReset: 'Reset filters', filterClear: 'Clear search',
      settingsLibrary: 'Library', settingsReading: 'Reading', settingsTranslate: 'Translation', settingsSearch: 'Text & search',
      libraryFailed: 'Could not load the library. Select Refresh to retry.', sessionFailed: 'Could not open the reading session',
      sessionRetry: 'Refresh the library and select the paper again.', historyEmpty: 'No previous chats', historyFailed: 'Could not load history. Reopen this list to retry.',
      tabTimeout: 'Could not open the PDF tab. Select the paper again to retry.',
      progressUnread: 'Unread',
      progressNotStarted: 'Not started', progressPages: 'Page {p} of {n}',
      citeJump: 'View source {n}', citePage: 'Page {p}', citeOriginal: 'Original', citeChinese: 'Chinese', citeEstimated: 'Estimated match',
      citeRelated: 'Retrieved passage', citeExcerpt: 'Passage excerpt', citeNearby: 'Opens near the translation',
      citeOnlyPage: 'Page reference only. Click to open the page.',
      progressLegacyShort: 'Resume', progressLegacyTitle: 'Reading position saved',
      progressAria: 'Reading progress {percent}%',
      empty: 'Library is empty', hint: 'Create a topic or upload a PDF to start', newTopic: 'New topic',
      cancel: 'Cancel', ok: 'OK', defaultTopic: 'Default', uploadBtn: 'Upload PDF',
      newTopicFail: 'Failed to create topic',
      rename: 'Rename', renameTopic: 'Rename topic', renamePaper: 'Rename paper',
      renameInlineHint: 'Enter to save, Esc to cancel',
      renameFail: 'Rename failed', delFail: 'Delete failed',
      addOriginal: 'Add PDF', addFile: 'Add attachment', fileAdded: 'File added', fileTooLarge: 'Attachments must be 128 MB or less',
      includeZoteroDetails: 'Include records without PDF and notes. Copy annotations and extra PDFs.',
      upload: 'Upload PDF into this topic', newChat: 'New chat', session: 'Session', pdfTab: 'Paper PDF',
      history: 'Chat history',
      sync: 'Chat is still on another paper — click to switch to the current one',
      mode: 'Paper Reading', modeEnterTip: 'Enter paper-reading mode: sidebar becomes the library tree', modeExitTip: 'Exit paper-reading mode: restore the official workspace list',
      hideWorkspaces: 'Hide paper workspaces', showWorkspaces: 'Show paper workspaces ({n})',
      hideShort: 'Hide', showShort: 'Show {n}',
      filterUnavailable: 'This dsh version cannot filter paper workspaces. The full list is still visible.',
      settings: 'Paper Reader',
      setRerankTitle: 'Result ranking · Jev',
      setRerankDesc: 'Send your question and matching passages to Jev to rank them by relevance.',
      setEmbedTitle: 'Semantic search',
      setEmbedDesc: 'Find related passages by meaning. This sends paper text in chunks and each search query to the selected service.',
      planTitle: 'PDF volumes and rate limits', planHint: 'Limits apply per endpoint. Use 0 for unlimited. Changes apply to the next PDF translation.',
      planPages: 'Pages per volume', planMemory: 'Worker memory budget (MiB)', planRpm: 'Requests per minute (RPM)', planTpm: 'Soft token limit per minute (TPM)',
      setTranslateTitle: 'Translation model',
      setTranslateDesc: 'Full papers and selections use this model. Custom settings only affect translations.',
      setTranslateFollow: 'Follow Harness', setTranslateCustom: 'Use a custom model', setTranslateDefault: 'Default',
      setTranslateFollowDesc: 'Use the chat model without extra setup', setTranslateCustomDesc: 'Use a separate endpoint only for translation',
      setTranslateCurrentFollow: 'Currently following',
      setTranslateFollowNote: 'New translations follow Harness model changes; an in-flight PDF keeps its original model.',
      setTranslateUnavailable: 'The current Harness model is unavailable. Finish Harness model setup first.',
      setTranslateProviders: 'Translation provider', setTranslateApplyKey: 'Get an API key',
      setTranslateKeyAuto: 'Paste a key to validate and fetch models automatically; choose a model to save.',
      setTranslateDiscovering: 'Validating key and fetching models…', setTranslateModels: 'Translation model',
      setTranslateRefresh: 'Refresh', setTranslateAdvanced: 'Advanced: whole-PDF translation options',
      setTranslateSplitTokens: 'Context per chunk (tokens)', setTranslateSplitHint: 'Longer chunks are split automatically. Lower this to reduce per-request context; raise it for fewer requests.',
      setTranslateMaxOutput: 'Output cap per request (tokens)', setTranslateMaxOutputHint: '0 uses the provider default and omits max_tokens.',
      setTranslateQps: 'Requests per second (QPS)', setTranslateQpsHint: 'High values can trigger rate limits. Lower this after HTTP 429 responses.',
      setThinkMode:'Translation reasoning', setThinkOff:'Off (recommended)', setThinkOn:'On', setThinkAuto:'Model default', setThinkHint:'Applies to the next PDF or selection translation. Unsupported models keep their default.', setReuseModels:'Reuse identical requests across models in this PDF, except explicit retries',
      setTranslateLayoutDevice: 'BabelDOC layout detection device', setTranslateLayoutDeviceHint: 'Applies to layout analysis from the next PDF. Falls back to CPU if the GPU is unavailable.',
      setTranslateDmlHint: 'On Windows, DirectML installs on first use and supports NVIDIA, AMD and Intel GPUs.', setTranslateCudaHint: 'Requires onnxruntime-gpu, CUDA and cuDNN.', setTranslateAutoHint: 'Prefers CUDA, then DirectML.',
      setTranslateLayoutCpu: 'CPU (default)', setTranslateLayoutAuto: 'Auto (prefer GPU)', setTranslateLayoutDml: 'GPU · DirectML (Windows universal)', setTranslateLayoutCuda: 'GPU · CUDA (NVIDIA)',
      setTranslateOptionsSave: 'Save translation options', setTranslateOptionsSaved: 'Translation options saved; applies to the next PDF task',
      setTranslateManualModel: 'Manual model ID', setTranslateUse: 'Use', setTranslateUsing: 'In use',
      setTranslateFollowSet: 'Translation now follows Harness; custom endpoints are kept',
      setTranslateScopeFollow: 'Follow mode never copies Harness keys or changes Harness configuration.',
      setTranslateScopeCustom: 'This endpoint is used only for translation and never changes Harness model settings.',
      setTranslateDelete: 'Delete this endpoint', setTranslateDeleteConfirm: 'Confirm delete?', setTranslateDeleted: 'Custom endpoint deleted',
      setTranslateEmpty: 'Enter an API key above and available models will appear here.',
      setTranslateDiscovered: 'Found {n} models. Choose one for translation.', setTranslateSaved: 'Translation model saved; Harness is unchanged',
      setTranslateConnected: 'Connected', setTranslateSavedShort: 'Saved', setTranslateSavedCount: '{n} saved', setTranslateNoModels: 'No models yet',
      setBaseUrl: 'Endpoint URL', setModel: 'Model', setKey: 'API Key',
      setSave: 'Test & save', setSaving: 'Testing…', setClear: 'Clear my config',
      setSaved: 'Saved, effective immediately', setCleared: 'Cleared, falling back to deployment defaults',
      setKeyKeep: 'Leave empty to keep saved ', setOptional: 'optional',
      setEmbedBatchSize: 'Batch size (chunks per request; lower it when the endpoint caps inputs, e.g. 10/20 on some Bailian models)',
      setSourceFile: 'Source: settings page', setSourceProfile: 'Source: config file (deployment default)',
      setSourceEnv: 'Source: environment variable', setSourceNone: 'Not configured',
      setMineruTitle: 'PDF transcription',
      setMineruMode: 'Mode', setMineruModeOff: 'Standard PDF (default)', setMineruModeLocal: 'MinerU · Local', setMineruModeCloud: 'MinerU · Cloud',
      setMineruLocalUrl: 'Local service URL', setMineruLocalKey: 'Local API key', setMineruBackend: 'Local backend',
      setMineruEffort: 'hybrid effort', setMineruParseMethod: 'Parse method', setMineruCloudKey: 'Cloud token',
      setMineruTestConnection: 'Test connection', setMineruHealthOk: 'Connection OK', setMineruHealthFail: 'Connection failed',
      setMineruWhy: 'After enabling MinerU, click Transcribe in the page notice for scanned PDFs. For formulas, open More tools → Formula citations and click Re-parse with MinerU.',
      setMineruWhyLocal: 'The service version is detected automatically. V1 uses server defaults. Re-enter the key if the host or port changes.',
      setMineruWhyCloud: 'Your paper will be uploaded to mineru.net. Enter your access token below.',
      setMineruOffHint: 'Local pdf.js extracts selectable text.',
      setZoteroTitle: 'Zotero library',
      setZoteroDesc: 'Import collections and papers without changing Zotero.',
      setZoteroRequires: 'Requires Zotero desktop running with Settings → Advanced → "Allow other applications on this computer to communicate with Zotero" enabled.',
      setZoteroCollections: 'Choose collections', setZoteroRefresh: 'Refresh collections',
      setZoteroImport: 'Import', setZoteroImporting: 'Importing…', setZoteroUnfiled: 'Unfiled items',
      setZoteroSkipped: 'Skipped', setZoteroErrors: 'Failed',
      setZoteroNoCollections: 'No collections in Zotero yet. You can still import unfiled items.',
      setZoteroMode: 'Import mode',
      setZoteroModeRef: 'Reference only (default, no PDF copy)',
      setZoteroModeRefHint: 'PDFs stay in Zotero. The library stores translations, notes and transcripts.',
      setZoteroModeLazy: 'Copy on first use',
      setZoteroModeLazyHint: 'Copy each PDF the first time you open, transcribe or translate it.',
      setZoteroModeCopy: 'Copy on import (most offline-safe)',
      setZoteroModeCopyHint: 'Copy PDFs on import. This uses extra disk space.',
      setZoteroModeSaved: 'Import mode saved; applies to the next import',
      zoteroModeLine: 'Import mode: {mode}',
      zoteroEntry: 'Import from Zotero',
      zoteroDlgTitle: 'Import papers from Zotero',
      zoteroCheckingDlg: 'Checking Zotero…',
      zoteroCannot: 'Cannot import from Zotero right now',
      zoteroStepRun: '1. Start the Zotero desktop app and keep it running (the plugin reads its local API, not the cloud).',
      zoteroStepEnable: '2. Zotero → Settings → Advanced → enable "Allow other applications on this computer to communicate with Zotero".',
      zoteroRetry: 'Check again',
      zoteroClose: 'Close',
      zoteroReady: 'Connected to Zotero {version}',
      zoteroCostNote: 'Items without an original PDF and papers with the same name are skipped. Change the import mode in Settings → Paper Reader → Zotero library.',
      zoteroImportDoneCounts: 'Import finished: {imported} added, {skipped} skipped, {failed} failed',
      zoteroLoadingCollections: 'Loading collections…', zoteroCollecting: 'Checking PDF attachments…',
      zoteroSelected: '{count} collections selected', zoteroSelectAll: 'Select all collections', zoteroClearSelection: 'Clear selection',
      zoteroPollError: 'Could not load import progress. Retrying…',
      setSyncScrollTitle: 'Split-view sync scrolling',
      setSyncScrollDesc: 'Applies to all papers. Turning this back on aligns both panes to the current page.',
      setSyncScrollLabel: 'Scroll the two split columns together',
      setSyncScrollOnHint: 'Synced',
      setSyncScrollOffHint: 'Independent scrolling',
      newName: 'New name', renameDone: 'Renamed',
      renameDetached: 'Note: {n} past chats are kept but no longer listed',
      renameTargetExists: 'A paper or topic with that name already exists',
      delPaper: 'Delete paper', delTopic: 'Delete topic',
      delConfirmTitle: 'Move paper to trash?', delToTrash: 'Move to trash',
      delConfirmBody: 'You can restore the paper and its files from trash.',
      delNotDeleted: 'What stays in place',
      delTopicTypeName: 'Type the full topic path to confirm',
      delDone: 'Moved to trash ({files} file(s)) — restore it from the trash button at the top of the sidebar',
      delBusySession: 'A session is still running — end it first',
      delBusyTranslate: 'Translation in progress — try again later',
      delTopicNotEmpty: 'The topic changed. Review its contents again.',
      folderKept: 'Paper moved to trash. Other files remain under “{name}” in your library folder.',
      delPapers: '{n} papers',
      delEmptyTitle: 'Delete empty topic?', delEmptyBody: 'This topic has no papers. Your chat history will be kept.',
      extrasTitle: 'Delete topic?', extrasNoPapers: 'This topic has no papers. Your chat history will be kept.',
      extrasOption: 'Also move {n} other files to trash', extrasFolders: 'Also move other folders to trash',
      extrasKeep: 'Other files stay in the original folder, hidden from the library tree.',
      extrasMove: 'The whole topic will move to trash. You can restore it in one step.',
      extrasStructure: 'Restoring the topic keeps the original folder structure.',
      extrasConflict: 'If you keep files inside a paper folder, move that folder aside before restoring the paper.',
      extrasReview: 'Review contents', extrasKept: 'Topic deleted. Other files remain under “{topic}” in your library folder.',
      trashWholeTopic: 'Entire topic “{topic}”', trashWholeRestored: 'Restored “{topic}” and all its files',
      archiveMore: '{n} more items not shown',
      archiveDone: 'Folder moved to trash. Restore it from the top of the sidebar.',
      emptyTopicDone: 'Empty topic deleted',
      delTopicClearTitle: 'Clear and delete topic?',
      delTopicClearBody: 'Papers will move to trash before the topic is deleted. You can restore them individually.',
      delTopicClearConfirm: 'Clear & delete',
      delTopicClearFiles: '{n} files',
      delTopicClearBlocked: 'Wait for translation or chat to finish for {names}.',
      delTopicClearPlanFail: 'Could not fetch the clear plan',
      clearDone: 'Cleared \u201c{topic}\u201d: {papers} papers / {files} files \u2192 moved to trash',
      delBusyFile: 'File is in use (open in the reader or another program) — close it and retry',
      clearPartialFailText: 'The operation did not finish: {n} file(s) could not be rolled back and are still in the trash (the paper may look gone in the tree): {names}',
      clearRecoveryHint: 'To recover: move those files from {where}/ back into the original topic folder',
      delPlanFail: 'Could not fetch the deletion manifest',
      delBusy: 'Another delete/rename on this paper is in progress — try again later',
      delSessionUnknown: 'Could not confirm chat status — cancelled to avoid accidental deletion; try again later',
      eqTitle: 'Formulas', eqPanelEmpty: 'No formulas parsed for this paper',
      eqNeedMineru: 'MinerU output required to click-cite formulas',
      eqTranscribe: 'Re-parse with MinerU', eqBadArtifact: 'MinerU output is corrupt — ignored',
      eqCopy: 'Copy LaTeX', eqCopied: 'Formula LaTeX copied',
      eqChip: 'p.{page} · formula {k}',
      eqTranslatedView: 'No positions in the translated view — switch back to the original',
      eqNoPosition: 'No position info',
      setThemeTitle: 'PDF dark mode',
      setThemeDesc: 'When dsh goes dark, make the PDF dark too (default: follow). It inverts the whole page and rotates hue back, so photos/figures visibly desaturate and shift colour (measured: pure red [255,0,0] becomes pink [229,134,134], not a true negative) — a known cost (same root cause as Sioyek #171); switch to "Off" to bypass. Downloaded/exported PDFs are always the original bytes.',
      setThemeMode: 'Mode',
      setThemeModeFollow: 'Follow dsh theme (default)',
      setThemeModeOff: 'Off (keep the PDF as-is)',
      setThemeModeLight: 'Force light',
      setThemeModeDark: 'Force dark',
      setThemeStrength: 'Strength',
      setThemeStrength0: 'Blackest',
      setThemeStrength1: 'Near-black (default)',
      setThemeStrength2: 'Soft',
      setThemeStrength3: 'Paper-like',
      setThemeChrome: 'Darken the reader UI too (toolbar/panels)',
      setThemeHint: 'Currently {state}. Adjust this in the reader’s A menu too.',
      setThemeStateDark: 'dark applied',
      setThemeStateLight: 'light (unchanged)',
      newSubTopic: 'New subtopic', moveTopic: 'Move to...', moveTopicTitle: 'Move to (target parent topic path, empty = top level):',
      movePaper: 'Move to...', movePaperTitle: 'Move paper', movePaperDestination: 'Destination topic',
      movePaperHint: 'The PDF, translations, notes, and study progress move together. Past chats are kept but detach from the new location.',
      moveDone: 'Moved to "{topic}"', moveFail: 'Move failed',
      moveTopicHint: 'The whole subtree moves with it; past chats are kept but detach from the tree (the count is reported).',
      uploadHere: 'Upload a PDF here',
      topicActions: 'Topic actions', paperActions: 'Paper actions',
      // Trash (sidebar header entry + panel): deletion only moves files into data/.trash/ — this is where they can be seen and restored
      trashTitle: 'Trash', trashClose: 'Close',
      trashEmpty: 'Trash is empty',
      trashHint: 'Deleted papers are moved here and are not cleaned up automatically. "Restore" puts a paper back into its original topic (recreating the topic if it was deleted); it cannot be restored while a paper with the same name already exists there.',
      trashLoadFail: 'Failed to load the trash',
      trashRestore: 'Restore', trashPurge: 'Delete forever', trashEmptyAll: 'Empty trash',
      trashItemTopic: 'Topic: {topic}', trashItemFiles: '{n} file(s)', trashDeletedAt: 'Deleted {time}',
      trashSummary: '{n} item(s) · {size}',
      trashOtherTopic: 'Other files from topic "{topic}"', trashOtherShort: 'other files',
      trashOtherUnknown: 'Unrecognized entry',
      trashBlockNoManifest: 'No manifest — the original location is unknown, so it cannot be restored from here',
      trashBlockIncomplete: 'Cannot restore without a PDF or a valid Zotero reference',
      trashBlockTopic: 'The original topic path is no longer valid or cannot be recreated',
      trashBlockName: 'Invalid name — cannot be restored from here',
      trashRestoreDone: 'Restored "{name}" to "{topic}"', trashTopicRecreated: ' (topic "{topic}" was recreated)',
      trashRestoreSessions: '{n} past chat(s) are listed under this paper again',
      trashPurgeDone: 'Deleted forever: "{name}"', trashEmptyDone: 'Trash emptied',
      trashEmptyPartial: '{n} item(s) could not be deleted (files may be in use) — try again later',
      trashPurgeConfirmTitle: 'Delete "{name}" forever?', trashPurgeConfirmBody: 'This permanently deletes the files. It cannot be undone.',
      trashEmptyConfirmTitle: 'Empty trash?', trashEmptyConfirmBody: 'Permanently delete the {n} item(s) in the trash ({size}). This cannot be undone.',
      // Storage directory (Settings → Paper Reader): the library defaults to the system drive; Windows users often want it elsewhere
      setStorageTitle: 'Storage directory',
      setStorageDesc: 'Papers, translations and notes are stored here. Changes take effect immediately.',
      setStorageCurrent: 'Current location', setStorageAvailable: 'Available', setStorageUnavailable: 'Unavailable: {error}',
      setStorageSource: 'Source: ', setStorageMove: 'Copy and switch', setStorageSwitch: 'Switch only',
      setStorageSrcFile: 'settings page', setStorageSrcProfile: 'config file (deployment default)', setStorageSrcEnv: 'environment variable', setStorageSrcDefault: 'default location',
      setStorageStats: '{papers} papers · {files} files · {size}', setStorageEmptyLib: 'The current library is empty',
      setStorageDir: 'New storage directory (absolute path)', setStoragePick: 'Browse…', setStoragePickFail: 'Could not open the directory chooser — paste the path into the box instead',
      setStorageNeedDir: 'Enter a storage directory first',
      setStorageMigrate: 'Copy existing papers and notes. Keep the original files.',
      setStorageMigrateHint: 'Uncheck to switch libraries without copying. The new folder may be empty.',
      setStorageSave: 'Save', setStorageReset: 'Reset to default', setStorageCheckFail: 'This directory cannot be used',
      setStorageMigrateConfirmTitle: 'Move the library here?',
      setStorageMigrateConfirmBody: 'This copies {papers} papers ({files} files, {size}) to:\n{dir}\nOnce the copy is verified, the plugin switches to the new directory. Files in the old directory are not deleted — delete them yourself once the new location looks right:\n{from}',
      setStorageSwitchConfirmTitle: 'Switch directory without moving papers?',
      setStorageSwitchConfirmBody: 'The {papers} papers in the current directory stay where they are (files untouched). After the switch, the library shows the contents of the new directory.',
      setStorageDetached: 'Note: {n} past chats are kept but detach from the new location (their working directory still points to the old one).',
      setStorageBusy: 'Copying: {done} / {total} files', setStorageVerify: 'Copy finished, verifying…', setStorageSwitching: 'Verified, switching…',
      setStorageDone: 'Moved to {dir}. The old directory is untouched — delete it yourself once you have checked', setStorageSwitchDone: 'Storage directory switched: {dir}',
      setStoragePartial: 'Switched to {dir}, but {n} items were not copied: {names}. Keep the original directory and check these items.',
      setStorageResetConfirmTitle: 'Reset to the default storage directory?',
      setStorageResetConfirmBody: 'The plugin will use {dir} instead. Files in the current directory are not moved or deleted.',
      setStorageResetDone: 'Back to the default storage directory: {dir}',
      storageUnavailable: 'Storage directory unavailable: {dir} ({error}). This does not mean the library is empty — check it under Settings → Paper Reader → Storage directory.',
    }

    let t = (k) => k
    const setT = (fn) => { t = fn }

    /* ---------- 共享状态桥（树 / PDF 页签 / 阅读器 iframe 三方同步） ---------- */
    const sessionKey = (topic, name) => `dpr.sessionN.${topic}/${name}`
    function setCurrentPaper(topic, name, n) {
      try {
        localStorage.setItem('dpr.last', JSON.stringify({ topic, name }))
        if (n > 0) localStorage.setItem(sessionKey(topic, name), String(n))
      } catch { /* 无法持久化时仍可阅读 */ }
      window.dispatchEvent(new CustomEvent('dpr:paper', { detail: { topic, name, n } }))
    }

    /* ---------- 会话消息里的阅读器跳转 ----------
       新回答用页码按钮，旧回答兼容本机阅读器链接。两者都在应用内处理。
       同论文 → 阅读器 iframe 原地跳页：不重载文档，用户正在看中文版就落在中文版该页；
       跨论文/iframe 未就绪 → setCurrentPaper 换论文，页码经 pendingJumpPage 挂上 src，
       阅读器 bootstrap 直达目标页。 */
    let readerIframeEl = null
    let pendingJump = null // { page, q }：跨论文/iframe 未就绪时挂上 src，由阅读器 bootstrap 消费
    /* 宿主（dsh）当前是否深色：来自官方 theme 服务（ctx.theme.getTheme().active.colorScheme），
       拿不到时保守判「亮色」（与阅读器的降级方向一致：宁可该黑没黑，绝不误黑）。 */
    let dprHostDark = false
    /** 把主题推给阅读器 iframe：postMessage（权威、无轮询）+ data 属性（排障/断言用）。 */
    function pushThemeToReader() {
      const payload = { type: 'dpr:theme' }
      try {
        const mir = JSON.parse(localStorage.getItem('dpr.pdfThemeCfg') || 'null')
        if (mir) { payload.mode = mir.mode; payload.strength = mir.strength; payload.chrome = mir.chrome; payload.curve = mir.curve }
      } catch { /* 镜像损坏：仍然推宿主亮暗 */ }
      const effective = payload.mode === 'dark' || (payload.mode !== 'off' && payload.mode !== 'light' && dprHostDark) ? 'dark' : 'light'
      try { if (readerIframeEl) readerIframeEl.setAttribute('data-dpr-theme', effective) } catch {}
      try { readerIframeEl?.contentWindow?.postMessage({ type: 'dpr:theme', pdfTheme: payload.mode, pdfDarkStrength: payload.strength, pdfDarkChrome: payload.chrome, curve: payload.curve }, '*') } catch { /* 读文档还没起来：它自己会拉一次配置 */ }
    }
    // dsh 的 turnTail 带有本轮最终回复的序号。只订阅本轮工具结果和这条已落定的回答，
    // 隐藏的挂载点用于限定所属会话，不扫描整个文档，也不接管官方回答渲染器。
    const evidenceByAnswer = new WeakMap()
    const citationTargets = new WeakMap()
    function PaperCitationTail({ sessionId, turn, seq, useChat }) {
      const paper = parseDprSession(sessionId) || dprLastPaper()
      if (!paper || typeof useChat !== 'function' || turn?.status !== 'closed' || turn.end?.data?.reason?.kind !== 'completed' ||
          !Number.isSafeInteger(turn.turn) || !Number.isSafeInteger(turn.start?.seq) ||
          !Number.isSafeInteger(seq) || seq >= turn.end.seq) return null
      return h(PaperCitationLinks, { paper, turn, seq, useChat })
    }

    function PaperCitationLinks({ paper, turn, seq, useChat }) {
      const marker = useRef(null)
      const calls = useChat(s => s.nodes.turnDataSource?.(turn.turn, 'tool-call')?.getSnapshot())
      const answer = useChat(s => {
        for (const key of s.locations.getTurn(turn.turn)) {
          const node = s.nodes.get(key)
          if (node?.kind === 'assistant-step' && node.data.status === 'settled' &&
              node.data.finalNode?.seq === seq && node.data.turn === turn.turn) return node
        }
        return null
      })
      const { pages, evidence, refs } = React.useMemo(() => {
        const evidence = new Map(), refs = new Map()
        return { pages: calls && dprTurnPages(calls, turn.start.seq, seq, paper, evidence, refs), evidence, refs }
      },
        [calls, turn.start.seq, seq, paper.topic, paper.name])
      React.useLayoutEffect(() => {
        const flow = marker.current?.closest('[data-chat-flow]')
        if (!flow || !answer) return
        let undo
        function refresh() {
          const current = dprLastPaper()
          if (!current || dprSessionStale(paper, current)) {
            undo?.()
            undo = null
            return
          }
          if (undo) return
          const selector = '[data-chat-flow-kind="assistant-step"][data-chat-turn="' + turn.turn + '"]:not([data-chat-group-part="reasoning"])'
          for (const row of flow.querySelectorAll(selector)) {
            if (row.dataset.chatNodeKey !== answer.key) continue
            const restoreLinks = dprBindOldLinks(row, paper, new URL(dprBase(), location.href).href, citationTargets, pages)
            const restoreText = pages && dprLinkPageText(row, pages, paper, citationTargets, refs)
            const restoreStyle = dprStyleSources(row, citationTargets, t)
            if (pages) evidenceByAnswer.set(row, evidence)
            undo = () => { evidenceByAnswer.delete(row); restoreStyle(); restoreText?.(); restoreLinks() }
            break
          }
        }
        refresh()
        window.addEventListener('dpr:paper', refresh)
        return () => { window.removeEventListener('dpr:paper', refresh); undo?.() }
      }, [answer, pages, evidence, refs, turn.turn, paper.topic, paper.name])
      return answer ? h('span', { hidden: true, ref: marker }) : null
    }

    // 仅在旧标记没有指定原句时使用，线索不写入地址。
    function citationHints(link, page, pattern, chunk) {
      const answer = link.closest('[data-chat-flow-kind="assistant-step"]')
      const fragments = evidenceByAnswer.get(answer)?.get(page)
      const context = dprCitationContext(link, chunk && fragments ? citationTargets : null)
      const hints = dprCitationHints(context, pattern)
      hints.fragments = chunk ? fragments?.filter(f => f.chunk === chunk) : fragments
      if (chunk) {
        hints.chunk = chunk
        hints.hasTerm = dprPassageTerms(context)
        if (hints.quote && !hints.fragments?.some(f => f.body.replace(/\s/g, '').includes(hints.quote.replace(/\s/g, '')))) {
          delete hints.quote
        }
      }
      return hints
    }
    function citationTarget(link) {
      if (!link) return
      const native = citationTargets.get(link)
      if (native || !link.href) return native
      const target = dprReaderTarget(link.href, new URL(dprBase(), location.href).href, dprLastPaper())
      const row = link.closest('[data-chat-flow-kind="assistant-step"]')
      if (target && !target.page && row && row.querySelectorAll('a[href*="/paper-reader"]').length === 1) {
        target.page = dprSinglePage(row)
      }
      return target
    }

    function bindCitationPreviews() {
      let pending, tip, timer
      const hide = () => {
        clearTimeout(timer)
        if (tip && pending?.link.getAttribute('aria-describedby') === tip.id) pending.link.removeAttribute('aria-describedby')
        tip?.remove()
        tip = pending = null
      }
      const show = async request => {
        const { link, topic, name, page, q, chunk, anchor } = request
        const win = readerIframeEl?.contentWindow
        if (!link.isConnected || !win?.dpr?.previewCitation) return
        const hints = q ? { chunk, anchor } : citationHints(link, page, win.dprEvidence?.numericPattern, chunk)
        const result = await win.dpr.previewCitation(topic, name, page, q || hints.quote, hints)
        if (!result || pending !== request || !link.isConnected || win !== readerIframeEl?.contentWindow) return
        // 译文可能在悬停与点击之间预加载完成。沿用这个按钮刚预览的节选，点击仍须重新核对 PDF。
        const target = citationTargets.get(link)
        if (chunk && target) target.previewed = result.passage
        const r = link.getBoundingClientRect()
        if (!r.width || !r.height || r.bottom < 0 || r.top > innerHeight) return
        tip = document.createElement('div')
        tip.id = 'dpr-citation-preview'
        tip.setAttribute('role', 'tooltip')
        const heading = document.createElement('div')
        const label = [name, t('citePage').replace('{p}', String(page))]
        if (result.text) label.push(result.zh ? t('citeChinese') : t('citeOriginal'))
        if (result.kind === 'excerpt') label.push(t('citeExcerpt'))
        else if (result.kind === 'estimate') label.push(t('citeEstimated'))
        else if (result.retrieved) label.push(t('citeRelated'))
        if (result.nearby) label.push(t('citeNearby'))
        heading.textContent = label.join('  ·  ')
        const text = document.createElement('div')
        text.textContent = result.text || t('citeOnlyPage')
        tip.append(heading, text)
        document.body.appendChild(tip)
        const { offsetWidth: w, offsetHeight: h } = tip
        const left = r.left + (r.width - w) / 2
        tip.style.left = Math.max(10, Math.min(innerWidth - w - 10, left)) + 'px'
        tip.style.top = Math.max(8, r.top > h + 16 ? r.top - h - 8 : Math.min(innerHeight - h - 8, r.bottom + 8)) + 'px'
        if (!link.hasAttribute('aria-describedby')) link.setAttribute('aria-describedby', tip.id)
      }
      const enter = e => {
        if (e.pointerType === 'touch') return
        const link = e.target?.closest?.('[data-chat-flow-kind="assistant-step"] :is([data-dpr-citation],a[href*="/paper-reader"])')
        if (!link || link === pending?.link || link.closest('[data-variant="think"], pre, code')) return
        if (e.type === 'focusin' && !link.matches(':focus-visible')) return
        const target = citationTarget(link)
        if (!target?.page || dprSessionStale(target, dprLastPaper())) return
        hide()
        const request = pending = { link, ...target }
        timer = setTimeout(() => { show(request).catch(() => { if (request === pending) hide() }) }, 320)
      }
      const leave = e => {
        if (pending?.link.contains(e.target) && !pending.link.contains(e.relatedTarget)) hide()
      }
      const escape = e => { if (e.key === 'Escape' || e.key === 'Enter') hide() }
      const events = [[document, 'pointerover', enter], [document, 'pointerout', leave],
        [document, 'focusin', enter], [document, 'focusout', leave], [document, 'keydown', escape],
        [document, 'pointerdown', hide], [document, 'scroll', hide], [window, 'dpr:paper', hide],
        [window, 'resize', hide], [window, 'blur', hide], [document, 'click', hide]]
      for (const [node, type, fn] of events) node.addEventListener(type, fn, true)
      return () => {
        hide()
        for (const [node, type, fn] of events) node.removeEventListener(type, fn, true)
      }
    }
    function jumpToPaperPage(topic, name, page, q, link) {
      // 阅读器页签若关着尽量展开（seat 未绑定时静默失败，跳转本身仍生效）
      noteSwapIntent()
      try { clientApi?.sidebarRight?.openTab('dpr-reader', { revealIfOpened: true }) } catch {}
      const cur = dprLastPaper()
      const tp = topic || cur?.topic, nm = name || cur?.name
      if (!tp || !nm) return
      const win = readerIframeEl?.contentWindow
      if (cur && tp === cur.topic && nm === cur.name && win?.dpr?.jumpPage) {
        if (!page) return
        const { chunk, anchor, previewed } = citationTargets.get(link) || {}
        const hints = q || !link ? { chunk, anchor } : citationHints(link, page, win.dprEvidence?.numericPattern, chunk)
        if (chunk && !q) hints.previewed = previewed
        win.dpr.jumpPage(page, q || hints.quote, hints.values, hints)
        return
      }
      pendingJump = { page, q }
      setCurrentPaper(tp, nm, cur && tp === cur.topic && nm === cur.name ? cur.n : 0)
    }

    async function api(path, opts) {
      const r = await fetch(dprBase() + '/api' + path, opts)
      if (!r.ok) {
        const body = await r.json().catch(() => ({}))
        // 机器可读码/下一步端点统一挂到 Error 上（见顶层 dprApiError）：调用方按 code 分支
        // （别去匹配中文文案），并按 clearEndpoint 走「改批清空」的重试路径。
        throw dprApiError(r.status, body)
      }
      return r.json()
    }

    /* ---------- 改名搬家：论文粒度的本地记忆键跟随新身份 ----------
       dpr.variant.<topic>/<name>（语言版本记忆）、dpr.sessionN.<topic>/<name>（会话序号）、
       dpr.page.<topic>/<name>（阅读位置：读到哪，reader/index.html「阅读位置记忆」在用）、
       dpr.bookmarks.（页书签）、dpr.askScope.（提问范围）、dpr.last（上次打开）。论文改名精确搬单键；专题改名把该专题前缀的键整体搬。 */
    function migrateLsKeys(oldTopic, newTopic, oldName, newName) {
      try {
        if (oldName != null) {
          for (const base of ['dpr.variant.', 'dpr.sessionN.', 'dpr.page.', 'dpr.bookmarks.', 'dpr.askScope.']) {
            const from = base + oldTopic + '/' + oldName
            const to = base + newTopic + '/' + newName
            const v = localStorage.getItem(from)
            if (v != null) { localStorage.setItem(to, v); localStorage.removeItem(from) }
          }
        } else {
          for (const base of ['dpr.variant.', 'dpr.sessionN.', 'dpr.page.', 'dpr.bookmarks.', 'dpr.askScope.']) {
            const pre = base + oldTopic + '/'
            for (let i = localStorage.length - 1; i >= 0; i--) {
              const k = localStorage.key(i)
              if (k && k.startsWith(pre)) {
                localStorage.setItem(base + newTopic + '/' + k.slice(pre.length), localStorage.getItem(k))
                localStorage.removeItem(k)
              }
            }
          }
        }
        const last = JSON.parse(localStorage.getItem('dpr.last') || 'null')
        // 前缀感知（评审 H1）：dpr.last 里的 topic 也是**路径**——读 A/B 时改名 A→X/A，
        // 它必须跟到 X/A/B，否则刷新后阅读器回落 papers[0]（阅读位置丢）。
        // 逻辑与文件顶层的 dprReprefixTopic 同义；这里**内联**是为了让本函数能单独被提取执行
        // （既有测试只抠出这一个函数体跑，不能依赖别处定义）。
        if (last && typeof last.topic === 'string') {
          const moved = last.topic === oldTopic
            ? newTopic
            : (last.topic.startsWith(oldTopic + '/') ? newTopic + last.topic.slice(oldTopic.length) : null)
          const sameName = oldName == null || last.name === oldName
          if (moved !== null && sameName) {
            localStorage.setItem('dpr.last', JSON.stringify({ ...last, topic: moved, ...(oldName != null ? { name: newName } : {}) }))
          }
        }
      } catch { /* 隐私模式等写不了就算了 */ }
    }

    /* 当前在屏（主视图）会话 id：0.1.x 是会话列表快照的 .current 字段；
       0.2.0 起快照没有该字段，官方以 retainedBy.mainView>0 标记主视图保留的会话
       （dsh-client-ui-workspace 自己的 current() 就是这么读的）—— 两代都取到。 */
    function currentSessionOf(snap) {
      if (!snap) return null
      if (snap.current !== undefined) return snap.current
      try {
        return Object.values(snap.byId ?? {}).find((row) => (row.retainedBy?.mainView ?? 0) > 0)?.id ?? null
      } catch { return null }
    }

    /* ---------- 轻提示（DOM 直挂，不进 React 树） ----------
       window.alert 桌面端（Electron）虽可用但阻塞且各壳表现不一，一律换掉。
       多条同时存在时向上堆叠：回收站里连续「删除 → 恢复 → 清空」时，后一条不该压在前一条身上
       （旧实现都钉在 bottom:30px，几条叠成一团谁也读不了）。 */
    function toast(msg, duration = 4000) {
      const el = document.createElement('div')
      el.setAttribute('data-dpr-toast', '')
      el.textContent = msg
      // 已经在屏的提示各让出「自身高度 + 间距」，新提示叠在它们上面
      let lift = 0
      for (const other of document.querySelectorAll('[data-dpr-toast]')) lift += other.offsetHeight + 8
      Object.assign(el.style, {
        position: 'fixed', left: '50%', bottom: `${30 + lift}px`, transform: 'translateX(-50%)',
        zIndex: 80, maxWidth: '76vw', padding: '8px 14px', borderRadius: '8px',
        fontSize: '12px', lineHeight: 1.6, whiteSpace: 'pre-wrap', textAlign: 'center',
        background: 'var(--dsw-alias-bg-inverse, #24292f)', color: 'var(--dsw-alias-label-inverse, #f6f8fa)',
        boxShadow: '0 4px 16px rgba(0,0,0,.25)',
      })
      document.body.appendChild(el)
      setTimeout(() => el.remove(), duration)
    }

    /* ---------- 会话切换护栏：PDF/网格全程冻结，只允许对话区换内容 ----------
       rightbar.session 是 session 作用域 slot，切会话 = seat 整体重挂：
       旧 seat 卸载时汇报 closeRightbar，新 seat 初挂时 surface 尚未建立也汇报
       closed → 右栏轨道塌 0 → 对话列（钉在第 3 轨）消失、PDF 列（第 2 轨）撑满
       → 换位按轨宽撤钉 → openTab 再撑开 = 用户看到的"整个页面跟着动"（逐帧实测）。
       预开路径救不了新建会话：openTabIn 对未被 adopt 的 store 恒静默 no-op
       （新建会话要等成为当前会话才 adopt，实测创建后等 2.5s 仍 no-op），
       而非当前会话的 surface 又没有任何 API 可读 → 无法验证预开是否生效。
       于是反向兜底，切换窗口（1.5s）内三件事：
       ① 吞掉 layout.closeRightbar 汇报 —— grid 冻在当前轨道（openRightbar 照放）；
       ② ReaderOverlay 锚点测量/几何冻结 —— 锚点被重绑带着消失/滑动都是暂态
         （applySwap 照跑：新面板的 maxWidth 钳制要尽快钉上，防左溢盖侧栏）；
       ③ [data-rightbar-instant] 连带杀掉面板 transform 过渡（官方只管 grid/handle）。
       窗口结束对账：若右栏面板确实没开着（护栏期间被收起/开页签失败），
       补一次真实 close，让 grid 回到真状态。
       窗口长度取「首帧 + 1~2 帧」（450ms）：护栏原来 1500ms 是为了压住 seat 重绑的
       百毫秒级暂态，收窄后 PDF 消失又出现的回归靠「只在已有 PDF 在显示时冻结」+
       退出护栏立刻重测一次几何来兜（P7）。 */
    const SWITCH_GUARD_MS = 400
    let switching = false
    let switchTimer = 0
    let realCloseRightbar = null
    let layoutService = null

    /* ---------- P5：先钉轨、再开页签 ----------
       历史顺序：openTab → 右栏轨撑开 → overlay 先按「换轨前」的锚点把 iframe 画在右边 →
       下一拍 applySwap 钉列 → iframe 再挪到左边（用户实测：PDF 右边先出现再跳左边），
       阅读器还要按新宽度重画一次。现在改成：点论文的**同一时刻**记一个「换轨意图」，
       applySwap 据此在右栏轨还没撑开时先把列钉好 —— 等轨撑开时列已经换完，没有翻位。
       安全网：页签 3s 内没出现（或阅读器回报 dpr:open-failed）就撤钉回滚，绝不留下
       「宽轨空着、对话被挤窄」的错位；官方其它右栏页签（文件预览/present）不触发意图。 */
    const SWAP_INTENT_MS = 3000
    let swapIntentAt = 0
    let swapIntentTimer = 0
    let readerBusyUntil = 0
    let requestOverlayTick = null // ReaderOverlay 把它的 rAF 合并 tick 挂进来
    function noteSwapIntent() {
      swapIntentAt = Date.now()
      clearTimeout(swapIntentTimer)
      swapIntentTimer = setTimeout(() => {
        swapIntentAt = 0
        swapIntentTimer = 0
        try { requestOverlayTick?.() } catch { /* 已卸载 */ }
      }, SWAP_INTENT_MS)
    }
    function clearSwapIntent() {
      swapIntentAt = 0
      clearTimeout(swapIntentTimer)
      swapIntentTimer = 0
      try { requestOverlayTick?.() } catch { /* 已卸载 */ }
    }

    function beginSwitchGuard() {
      switching = true
      document.querySelector('[data-rightbar-col]')?.parentElement?.setAttribute('data-rightbar-instant', '')
      if (layoutService && realCloseRightbar === null && typeof layoutService.closeRightbar === 'function') {
        realCloseRightbar = layoutService.closeRightbar
        layoutService.closeRightbar = () => {}
      }
      clearTimeout(switchTimer)
      switchTimer = setTimeout(() => {
        switching = false
        document.querySelector('[data-rightbar-col]')?.parentElement?.removeAttribute('data-rightbar-instant')
        if (!layoutService || realCloseRightbar === null) return
        layoutService.closeRightbar = realCloseRightbar
        const panelOpen = !!document.querySelector('[data-sidebar-right-panel][data-sidebar-right-open]')
        realCloseRightbar = null
        if (!panelOpen) {
          try { layoutService.closeRightbar() } catch { /* 上下文已销毁 */ }
        }
        // 撤护栏立刻重测一次：否则要等下一拍（≤1s）几何才归位
        try { requestOverlayTick?.() } catch { /* 已卸载 */ }
      }, SWITCH_GUARD_MS)
    }

    /* ---------- 阅读器悬浮层：一个跨会话、跨论文永不重建的 iframe ----------
       rightbar 页签内容跟随会话 seat 重绑整体重建（TabSlot 以 tab.id 为 key，
       新会话的 rightbar 布局里没有旧 tab）——iframe 每次重载，滚动/缩放全丢
       （"新建对话整页都动"）。改为：PdfTab 只渲染占位锚点；真正的 iframe 由
       ReaderOverlay 常驻渲染（挂在 LibraryTree 下，不随会话变），fixed 覆盖在锚点矩形上，
       锚点消失（关页签/收右栏/全屏）时隐藏但 iframe 存活。
       P1（论文切换性能）：src 只在**首次创建**时定稿，之后换论文不再导航 —— 走
       postMessage `{type:'dpr:open', topic, name, page?, q?}` 让阅读器原地 openPaper。
       阅读器载完回 `{type:'dpr:ready'}` 握手；没握手（首开/回退）或原地换失败
       （回 `{type:'dpr:open-failed'}`）时退回「改 src 整页导航」的旧路径，保证一定切得过去。 */
    const readerSrcOf = (c) => `${dprBase()}/?topic=${encodeURIComponent(c.topic)}&name=${encodeURIComponent(c.name)}${c.page ? '&page=' + c.page : ''}${c.q ? '&q=' + encodeURIComponent(c.q) : ''}`
    function sendReaderOpen(c) {
      const win = readerIframeEl && readerIframeEl.contentWindow
      if (!win) return false
      try {
        // 只投给同源阅读器；payload 只有论文坐标与跳转参数，不带路径/凭据
        win.postMessage({ type: 'dpr:open', topic: c.topic, name: c.name, page: c.page || 0, q: c.q || '' }, location.origin)
        return true
      } catch { return false }
    }
    function ReaderOverlay() {
      const [cur, setCur] = useState(dprLastPaper)
      const [readingFocus, setReadingFocus] = useState(false)
      // src 定稿后不再随 cur 变（只有回退路径会显式改它）
      const [src, setSrc] = useState(() => cur ? readerSrcOf(cur) : null)
      const [geo, setGeo] = useState({ visible: false, left: 0, top: 0, width: 0, height: 0 })
      const lastShownRef = React.useRef(0)
      const readyRef = React.useRef(false) // 阅读器已握手：可以收 dpr:open 原地换文献
      const bootRef = React.useRef(null)   // 当前文档 boot 的是哪一篇（决定握手后要不要补发）
      const failedRef = React.useRef('')   // 最近一次原地换失败的「topic/name」：重载后不再自动重试，防死循环
      const curRef = React.useRef(cur)
      const preparing = React.useRef(null)
      curRef.current = cur
      useEffect(() => {
        const on = (e) => {
          // 空库（最后一篇被删）：撤掉阅读器 iframe，回到「从文献库选择一篇论文」占位
          if (e.detail.empty) { preparing.current = null; try { localStorage.removeItem('dpr.last') } catch {}; setCur(null); return }
          // 跳转链接挂的页码/引文（jumpToPaperPage 的跨论文路径）：随请求传给阅读器
          const j = pendingJump
          pendingJump = null
          // 会话就绪后只更新绑定，不重复装载已并行打开的 PDF。
          const loaded = preparing.current
          preparing.current = e.detail.preparing ? e.detail : null
          if (!j && e.detail.n > 0 && loaded && !dprSessionStale(loaded, e.detail)) return
          setCur({ topic: e.detail.topic, name: e.detail.name, page: j?.page, q: j?.q })
        }
        window.addEventListener('dpr:paper', on)
        return () => window.removeEventListener('dpr:paper', on)
      }, [])
      // 阅读器握手 / 原地换失败回退（只认本插件 iframe 的同源消息）
      useEffect(() => {
        const onMsg = (e) => {
          if (e.origin !== location.origin) return
          const win = readerIframeEl && readerIframeEl.contentWindow
          if (!win || e.source !== win) return
          const d = e.data
          if (!d || typeof d !== 'object') return
          if (d.type === 'dpr:repair-session') {
            const paper = curRef.current
            const target = typeof d.sessionId === 'string' && parseDprSession(d.sessionId)
            if (!paper || !target || target.n !== d.n || dprSessionStale(target, paper) ||
                paper.topic !== d.topic || paper.name !== d.name) return
            setReadingFocus(false)
            try { localStorage.setItem(sessionKey(paper.topic, paper.name), String(d.n)) } catch {}
            // Keep the current iframe and pending preview alive. Switching papers
            // through setCurrentPaper would reset the selection.
            window.dispatchEvent(new CustomEvent('dpr:review-chat', { detail: d }))
            return
          }
          if (d.type === 'dpr:focus') {
            setReadingFocus(d.enabled === true)
            return
          }
          if (d.type === 'dpr:ready') {
            setReadingFocus(false)
            readyRef.current = true
            // 握手前用户已经切过论文 / 带了跳转参数：补发一次，否则 iframe 里还停在 boot 那篇
            const c = curRef.current
            const b = bootRef.current
            // 刚原地换失败过的那一篇不再自动补发：否则重载后又发一次同样的坏请求，
            // src 也没得改 → 死在「加载 PDF…」。重载后的 bootstrap 会按库回落到好论文。
            const tried = c ? c.topic + '/' + c.name : ''
            if (c && failedRef.current !== tried && (!b || c.topic !== b.topic || c.name !== b.name || c.page || c.q)) sendReaderOpen(c)
            return
          }
          if (d.type === 'dpr:reader-busy') {
            readerBusyUntil = Date.now() + 300
            return
          }
          if (d.type === 'dpr:reading-progress') {
            // 已核对来源就是本插件 iframe；再校验页码形状，然后让文献树重读同源 localStorage。
            if (typeof d.topic === 'string' && typeof d.name === 'string' && dprReadingProgress(d)) {
              window.dispatchEvent(new CustomEvent('dpr:reading-progress', { detail: { topic: d.topic, name: d.name } }))
            }
            return
          }
          if (d.type === 'dpr:open-failed') {
            // 原地换失败：退回旧路径（改 src 重新导航），保证一定能切过去；并撤掉换轨意图
            clearSwapIntent()
            readyRef.current = false
            const c = curRef.current
            if (c && c.topic && c.name) {
              failedRef.current = c.topic + '/' + c.name
              bootRef.current = { topic: c.topic, name: c.name }
              setSrc(readerSrcOf(c))
            }
          }
        }
        window.addEventListener('message', onMsg)
        return () => window.removeEventListener('message', onMsg)
      }, [])
      // cur 变化：握手了就 postMessage 原地换；没握手就沿用「改 src 整页导航」（行为与旧版一致）
      useEffect(() => {
        if (!cur) {
          readyRef.current = false
          bootRef.current = null
          setSrc(null)
          return
        }
        failedRef.current = '' // 换了目标就不再记着上次的失败，允许重新尝试原地换
        if (readyRef.current && sendReaderOpen(cur)) return
        bootRef.current = { topic: cur.topic, name: cur.name }
        const want = readerSrcOf(cur)
        setSrc((prev) => (prev === want ? prev : want))
      }, [cur])
      const hasPaper = !!cur
      useEffect(() => {
        // 未打开论文的普通会话不启动几何轮询，也不触碰宿主布局。
        if (!hasPaper) return
        let alive = true
        // 布局换位：rightbar 列(PDF) ↔ center 列(对话) 交换视觉位置。列+行都钉
        // （auto-placement 只钉列会重叠/塌行，实测）；面板锚列右缘且内联宽度=rightbar
        // 配置宽度，列进窄轨会左溢盖侧栏 → 钉 max-width（⚠️ 不抢 width：dsh 在会话 store
        // 每次提交都重写内联 width，互写同属性 = 持续闪烁，实测）。
        // 钉住条件 = **dpr 页签锚点存在** + 右栏轨宽自判断：右栏折叠（第 3 轨≈0）时撤钉
        // —— 否则 seat 重绑的空窗期 PDF 列会吃掉对话列的宽度，双双消失又出现（"整屏闪"，实测）。
        // 只看轨宽不够（#10）：任何右侧栏页签（官方文件预览/present 卡片）都会撑开第 3 轨，
        // 普通会话里会把对话挤到最右。锚点在 seat 重绑/切换护栏的空窗期会瞬时消失（同下方
        // overlay 测量的暂态），按 lastSeen 加 1500ms（=切换护栏窗口宽）迟滞，免得换位
        // 撤钉又回钉，闪回当初修掉的整屏闪。
        const setStyle = (el, prop, val) => { if (el.style[prop] !== val) el.style[prop] = val }
        // macOS 桌面端判定（红绿灯避让用，见 applySwap 尾部）：浏览器与 Win/Linux 桌面端
        // 左上角没有原生窗口控件，不该有任何行为变化。
        const macElectron = /Electron/.test(navigator.userAgent) && /^Mac/.test(navigator.platform || '')
        let lastPdfTabAt = 0
        const applySwap = (reset = false) => {
          const col = document.querySelector('[data-rightbar-col]')
          const center = col?.previousElementSibling // DOM 序固定：sidebar | center | rightbar
          const frame = col?.parentElement
          if (!col || !center || !frame) return
          const tracks = getComputedStyle(frame).gridTemplateColumns.split(' ').map(parseFloat)
          const tabEl = document.querySelector('[data-dpr-tab]')
          if (tabEl) lastPdfTabAt = Date.now()
          // P5：意图期内、页签还没出现 → 右栏轨还是 0 也先钉（等它撑开时列已经换好，无翻位）。
          // 页签一旦出现，仍然要求轨宽 ≥50（seat 重绑的空窗期轨会瞬时塌成 0，那时钉列 =
          // 对话被挤成 0 宽，「整屏闪」回归）。意图超时 / 原地换失败会自动撤掉，见 noteSwapIntent。
          const preSwap = swapIntentAt !== 0 && Date.now() - swapIntentAt < SWAP_INTENT_MS && !tabEl
          // 原生布局标记由伴读扩展维护。尊重它，不与扩展反复争写列宽，也不改变用户设置。
          const nativeLayout = document.body?.hasAttribute('data-ac-native-layout')
          const eff = !reset && !nativeLayout && (!!tabEl || Date.now() - lastPdfTabAt < 1500 || preSwap)
            && (preSwap || (tracks[2] ?? 0) >= 50)
            && !frame.hasAttribute('data-rightbar-fullscreen')
          // 所有写入带值守卫：重复写同值也会触发样式重算，轮询下会闪
          setStyle(col, 'gridColumn', eff ? '2' : '')
          setStyle(col, 'gridRow', eff ? '1' : '')
          setStyle(center, 'gridColumn', eff ? '3' : '')
          setStyle(center, 'gridRow', eff ? '1' : '')
          const panel = col.querySelector('[data-sidebar-right-panel]')
          if (!panel) return
          setStyle(panel, 'maxWidth', eff ? '100%' : '')
          // dsh 把面板内联宽度写成 cols.rightbar 且锚在列右缘。换位后 col 落在 1fr 轨，
          // 拖窄对话列时该轨会比配置宽度**宽**——面板不撑满就缩在列右半边，锚点跟着跑，
          // 阅读器整个右移并变窄（实测 x=800 w=300，而列是 280..1100）。
          // 只补 minWidth，不碰 width：dsh 每次会话提交都重写内联 width，抢同一属性会持续闪烁。
          setStyle(panel, 'minWidth', eff ? '100%' : '')
          // 全屏态层级修复（用户实测「点全屏放大后一片白」）：dsh 的页签宿主 ._tabCell
          // z-index 是 var(--dsh-dockkit-dock-layer, 10)，全屏时该变量被抬到 40——但只定义在
          // 右栏**面板**（P3OORG_panel）子树上，把本阅读器 z-10 的悬浮 iframe 压在下面：
          // iframe 里页面活着、工具栏都在，却被白色 tab 宿主盖住。⚠️ 变量不从列/帧继承，
          // body 级 iframe 拿到的是回落值 10——必须从 panel 上现读实际值再 +2：
          // 盖回 tabCell、仍低于对话头部浮动按钮 45（全屏下拖拽手柄本就隐藏）；
          // 非全屏回 10（低于手柄 11 与 overlayLayer 20）。
          if (readerIframeEl) {
            const dockLayer = parseFloat(getComputedStyle(panel).getPropertyValue('--dsh-dockkit-dock-layer')) || 10
            const focus = readerIframeEl.hasAttribute?.('data-dpr-focus')
            setStyle(readerIframeEl, 'zIndex', focus ? '50' : frame.hasAttribute('data-rightbar-fullscreen') ? String(dockLayer + 2) : '10')
          }
          // macOS 桌面端红绿灯避让（issue #22 追问实测定位）：换位生效 + 侧栏收起时，右栏
          // 页签条被钉到窗口最左上（实测 left=1/top=0），原生红绿灯（≈x 0..70）直接浮在
          // 「论文 PDF」页签文字上；宿主自己的左上浮动控件（leadingSeat：收起侧栏的开关等，
          // 实测 x 88..152）已经为红绿灯让位，但没料到页签条会被换位到左缘。
          // 这里量页签条实际位置：贴近窗口左上才补 padding-left 腾出「红绿灯 + 浮动控件」
          // 区，让位目标取 leadingSeat 右缘（与宿主自己的避让对齐），找不到该元素回落 76px；
          // 侧栏展开（页签条远离左缘）或撤换位时自动清掉。纯量位置、不猜侧栏状态，
          // 宿主以后改布局也自愈。
          if (macElectron) {
            try {
              const hdr = col.querySelector('[class*="tabHostHeader"]')
              if (hdr) {
                let clear = 76
                const seat = document.querySelector('[class*="leadingSeat"]')
                if (seat) {
                  const sr = seat.getBoundingClientRect()
                  if (sr.top < 40 && sr.left < 120 && sr.width > 0) clear = Math.max(clear, Math.ceil(sr.right) + 6)
                }
                const hr = hdr.getBoundingClientRect()
                const pad = eff && hr.top < 40 && hr.left < clear ? String(clear - Math.floor(hr.left)) + 'px' : ''
                setStyle(hdr, 'paddingLeft', pad)
              }
            } catch { /* 宿主结构变了就维持现状（页签被红绿灯盖），不影响换位本身 */ }
          }
        }
        const tick = () => {
          if (!alive || document.visibilityState === 'hidden') return
          // P6：先钉列、再量锚点。applySwap 改的是 gridColumn，后面的 getBoundingClientRect
          // 会同步拿新布局 —— iframe 第一帧就落在左侧轨，不再「右边先出现 → 再跳左边」。
          applySwap()
          // 切换护栏期：锚点测量/overlay 几何冻结 —— 锚点消失、被面板 transform
          // 带着滑动、未钳制时左溢错位，都是 seat 重绑的暂态，追着跑 = overlay 乱跳
          // （实测）。只冻结"正在显示"的场景；首开（从未显示过）不冻结，PDF 照常出现。
          const frozen = switching && lastShownRef.current && Date.now() - lastShownRef.current < 5000
          if (!frozen) {
            const anchor = document.querySelector('[data-dsh-surface="rightbar-tab-anchor"]')
            let next = null
            if (anchor) {
              const r = anchor.getBoundingClientRect()
              if (r.width > 50 && r.height > 50) {
                next = { visible: true, left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) }
              }
            }
            // 锚点消失只藏不拆，且隐藏带 900ms 迟滞：seat 重绑的百毫秒间隙里
            // PDF 保持原位显示，不闪（iframe 常驻存活，拆了再挂就重载丢滚动）
            setGeo((prev) => {
              if (next) {
                lastShownRef.current = Date.now()
                return (prev.visible && prev.left === next.left && prev.top === next.top && prev.width === next.width && prev.height === next.height) ? prev : next
              }
              if (prev.visible && Date.now() - lastShownRef.current < 900) return prev
              return prev.visible ? { ...prev, visible: false } : prev
            })
          }
        }
        // P3：几何跟随从 200ms 轮询改成事件驱动（锚点 ResizeObserver + 右栏 MutationObserver
        // + window resize/scroll），只在**还没显示出来**时按 200ms 快追（首开延迟不变），
        // 稳定显示后退到 1000ms 兜底 —— 稳态每拍不再强制 layout。
        let raf = 0
        let lastEventAt = 0
        const schedule = () => {
          lastEventAt = Date.now()
          if (!alive || raf) return
          raf = requestAnimationFrame(() => { raf = 0; tick() })
        }
        requestOverlayTick = schedule // 护栏结束/回滚撤钉后立刻重测一次几何
        let observed = null
        const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null
        let mo = null
        let moTarget = null
        const watch = () => {
          const col = document.querySelector('[data-rightbar-col]')
          if (col !== moTarget) {
            try { mo?.disconnect() } catch {}
            moTarget = col
            mo = null
            if (col && typeof MutationObserver === 'function') {
              mo = new MutationObserver(schedule)
              // 只盯右栏子树：seat 重绑/页签换人/全屏都在这里冒泡；对话区的流式输出不在此列
              mo.observe(col, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'data-rightbar-fullscreen', 'data-sidebar-right-open'] })
            }
          }
          const anchor = document.querySelector('[data-dsh-surface="rightbar-tab-anchor"]')
          if (ro && anchor !== observed) {
            try { ro.disconnect() } catch {}
            observed = anchor
            if (anchor) ro.observe(anchor)
          }
        }
        let timer = 0
        const arm = () => {
          if (!alive) return
          clearTimeout(timer)
          // 有事件（resize/滚动/右栏 DOM 变）后 2.5s 内保持 200ms 跟随 —— 面板开合/拖拽的
          // 过渡动画期间仍然跟手；稳定下来（且已显示过）才退到 1000ms 兜底。
          const active = Date.now() - lastEventAt < 2500
          if (document.visibilityState !== 'hidden')
            timer = setTimeout(() => { watch(); tick(); arm() }, active || swapIntentAt ? 200 : 1000)
        }
        tick()
        watch()
        window.addEventListener('resize', schedule)
        const visibility = () => { clearTimeout(timer); if (document.visibilityState !== 'hidden') { schedule(); arm() } }
        document.addEventListener('visibilitychange', visibility)
        document.addEventListener('scroll', schedule, true)
        arm()
        return () => {
          alive = false
          if (requestOverlayTick === schedule) requestOverlayTick = null
          if (raf) cancelAnimationFrame(raf)
          clearTimeout(timer)
          try { ro?.disconnect() } catch {}
          try { mo?.disconnect() } catch {}
          window.removeEventListener('resize', schedule)
          document.removeEventListener('visibilitychange', visibility)
          document.removeEventListener('scroll', schedule, true)
          applySwap(true)
        }
      }, [hasPaper])
      if (!cur) return null
      // 首次创建用 src 定稿；之后恒为同一个 src（原地换论文走 postMessage）
      const bootSrc = src || readerSrcOf(cur)
      return createPortal(
        h('iframe', {
          ref: (el) => { readerIframeEl = el },
          src: bootSrc, title: t('pdfTab'),
          'data-dpr-focus': readingFocus ? '' : undefined,
          'data-dsh-plugin': 'dsh-paper-reader', 'data-dsh-surface': 'reader-overlay',
          style: {
            // 专注时只铺开自己的 iframe，保留原始列宽。隐藏、退出时回到实测锚点。
            position: 'fixed', ...dprReaderBounds(geo, readingFocus, navigator, location.protocol), border: 'none',
            // 不用 display:none（布局归零会把 iframe 内滚动位置清零）；visibility 保留布局
            visibility: geo.visible ? 'visible' : 'hidden',
            pointerEvents: geo.visible ? 'auto' : 'none',
            // z-index 低于 overlayLayer(20) 与按钮组(45)：不挡拖拽手柄和弹层
            zIndex: readingFocus ? 50 : 10, background: 'var(--dsw-alias-bg-layer-1, #f6f7f9)',
          },
        }),
        document.body,
      )
    }

    /* ---------- rightbar PDF 页签（只剩占位锚点 + 布局换位） ---------- */
    function PdfTab() {
      // 真正的阅读器是 ReaderOverlay 的常驻 iframe；这里只提供定位锚点。
      // data-dpr-tab 标记 = 「dpr 页签在本会话开着」，applySwap 据此判断是否换位（#10：
      // 不能只看右栏轨宽，否则官方文件预览页签也会把对话挤到最右）。
      const hasPaper = !!dprLastPaper()
      return h('div', {
        'data-dsh-surface': 'rightbar-tab-anchor',
        'data-dpr-tab': '1',
        style: { width: '100%', height: '100%' },
      }, hasPaper ? null : h('div', { style: { padding: '16px', fontSize: '13px', color: 'var(--dsw-alias-label-secondary, #656d76)' } }, '← 从文献库选择一篇论文'))
    }

    /* ---------- 对话列头部的 [历史 / 新建] 浮动按钮组 ----------
       官方 header.actions 是 session 作用域 slot，动态包（ModuleLoader）注册的条目
       不被渲染（实测：register 成功但零渲染）——退化为 fixed 浮动组，portal 到 body，
       200ms 轮询对齐对话列头部右侧原生按钮的左缘；仅当前会话是伴读会话（dpr-）时显示。
       历史点开下拉：该论文全部会话（真实标题+日期），点哪条进哪条。
       （`parseDprSession` 是文件顶层的纯函数：topic 是路径，按 lastIndexOf('/') 切。） */

    // 只上报可见页码，供同一伴读会话主动查 :current。切换、隐藏时立即撤销。
    // 序号跨切篇递增，防止慢请求把新窗口状态覆盖成旧页。与磁盘上的续读点完全独立。
    function followReadingPage(uiWorkspace) {
      const view = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-')
      let seq = 0, last = '', sent = 0, expected = null
      function publish(position) {
        const key = position ? JSON.stringify(position) : ''
        if (key === last && (!key || Date.now() - sent < 25000)) return
        last = key
        sent = Date.now()
        const request = ++seq
        api('/reading/page', {
          method: 'POST', keepalive: true, headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ view, seq, ...(position || { page: null }) }),
        }).catch(() => { if (request === seq) sent = Date.now() - 20000 })
      }
      function sync() {
        const el = readerIframeEl
        if (!expected?.preparing && paperMode && el?.style.visibility === 'visible' && document.visibilityState === 'visible') {
          try {
            const session = currentSessionOf(uiWorkspace.sessions.list.getSnapshot())
            const paper = parseDprSession(session)
            const pos = el.contentWindow?.dpr?.readingPage?.()
            const libraryId = parseDprSession.libraryId
            if (libraryId && paper && pos?.libraryId === libraryId &&
                !dprSessionStale(paper, pos) && !dprSessionStale(expected, pos)) {
              const { topic, name, page, total } = pos
              publish({ libraryId, session, topic, name, page, total })
              return
            }
          } catch { /* 目录切换或阅读器正在重载 */ }
        }
        publish(null)
      }
      const changed = e => {
        if (e.origin === location.origin && e.source === readerIframeEl?.contentWindow && e.data?.type === 'dpr:viewport') sync()
      }
      const clear = () => publish(null)
      const switched = e => {
        expected = e.detail.empty ? null : e.detail
        clear()
        if (!e.detail.preparing) sync()
      }
      window.addEventListener('message', changed)
      window.addEventListener('pagehide', clear)
      window.addEventListener('dpr:paper', switched)
      document.addEventListener('visibilitychange', sync)
      function dispose() {
        window.removeEventListener('message', changed)
        window.removeEventListener('pagehide', clear)
        window.removeEventListener('dpr:paper', switched)
        document.removeEventListener('visibilitychange', sync)
        clear()
      }
      return { sync, dispose }
    }
    function SessionActions(props) {
      const { uiWorkspace, enter } = props
      const [curSid, setCurSid] = useState(null)
      const [anchor, setAnchor] = useState(null) // {top, right} | null
      const [open, setOpen] = useState(false)
      const [list, setList] = useState(null)
      const [historyError, setHistoryError] = useState(false)
      const btnRef = React.useRef(null)
      const popRef = React.useRef(null)
      const [popPos, setPopPos] = useState(null)

      // 轮询：当前会话 + 对话列头部锚点（跟随换位/拖拽/折叠/会话切换）
      useEffect(() => {
        let alive = true
        const reader = followReadingPage(uiWorkspace)
        const tick = () => {
          if (!alive) return
          reader.sync()
          let next = null
          let docked = null
          try {
            const snap = uiWorkspace.sessions?.list?.getSnapshot?.()
            const cur = currentSessionOf(snap)
            setCurSid((prev) => (prev === cur ? prev : cur))
            const col = document.querySelector('[data-rightbar-col]')?.previousElementSibling
            const conv = col?.querySelector('[data-phase]')
            if (col && conv && typeof cur === 'string' && isDprSessionId(cur)) {
              const r = col.getBoundingClientRect()
              if (r.width > 200) {
                // 贴头部右端：preset 徽标之右、系统控件（utilities/corner，哪个可见用哪个）之左；
                // 给该控件加 margin-left 腾出 80px 空隙（flex 行内原生腾位，不压任何文字）
                const vis = (el) => (el && el.getBoundingClientRect().width > 0 ? el : null)
                const dock = vis(col.querySelector('[class*="headerUtilities"]')) || vis(col.querySelector('[class*="headerCorner"]'))
                const leftEdge = dock ? dock.getBoundingClientRect().left : r.right - 12
                if (dock && dock.style.marginLeft !== '80px') { dock.dataset.dprPad = '1'; dock.style.marginLeft = '80px' }
                docked = dock
                next = { top: Math.round(r.top + 10), right: Math.round(window.innerWidth - leftEdge + 6) }
              }
            }
            if (!next) {
              const padded = document.querySelector('[data-dpr-pad]')
              if (padded) { delete padded.dataset.dprPad; padded.style.marginLeft = '' }
            }
          } catch { /* 目录未就绪 */ }
          setAnchor((prev) => (prev && next && prev.top === next.top && prev.right === next.right) || (!prev && !next) ? prev : next)
        }
        // P3：会话切换 → 订阅目录 store；换位/拖拽/折叠 → resize/scroll；
        // 兜底定时器在「还没对齐到对话列」时保持 200ms 快追（首开与整页渲染不迟到），
        // 对齐稳定后退到 1000ms —— 稳态不再每 200ms 强制 layout。
        let raf = 0
        let lastEventAt = 0
        const schedule = () => {
          lastEventAt = Date.now()
          if (!alive || raf) return
          raf = requestAnimationFrame(() => { raf = 0; tick() })
        }
        let offSessions = null
        try {
          offSessions = uiWorkspace.sessions?.list?.subscribe?.(() => {
            schedule()
            // 目录更新时对话列往往还没换完 DOM：补两拍把按钮对准新头部
            setTimeout(schedule, 150)
            setTimeout(schedule, 600)
          })
        } catch { /* 旧版宿主没有 subscribe：退回纯兜底定时器 */ }
        window.addEventListener('resize', schedule)
        document.addEventListener('scroll', schedule, true)
        let timer = 0
        const arm = () => {
          if (!alive) return
          clearTimeout(timer)
          if (document.visibilityState === 'hidden') return
          const active = Date.now() - lastEventAt < 2500
          timer = setTimeout(() => { tick(); arm() }, active ? 200 : 1000)
        }
        const visibility = () => { clearTimeout(timer); if (document.visibilityState !== 'hidden') { schedule(); arm() } }
        document.addEventListener('visibilitychange', visibility)
        tick()
        arm()
        return () => {
          document.removeEventListener('visibilitychange', visibility)
          reader.dispose()
          alive = false
          if (raf) cancelAnimationFrame(raf)
          clearTimeout(timer)
          try { offSessions?.() } catch { /* 已释放 */ }
          window.removeEventListener('resize', schedule)
          document.removeEventListener('scroll', schedule, true)
          const padded = document.querySelector('[data-dpr-pad]')
          if (padded) { delete padded.dataset.dprPad; padded.style.marginLeft = '' }
        }
      }, [uiWorkspace])

      // 阅读器当前文献（dpr.last 恢复 + 跟随 dpr:paper）。侧栏点论文只保证阅读器切换，
      // 会话列切换是尽力而为（activateSession 轮询 6s 后静默放弃）——两者可能脱钩：
      // 此时「历史/新建」若跟着会话列走，会在用户正看的另一篇论文上建会话（实测踩坑）。
      // 这里以「正在看的文献」为准；脱钩时给 ⚠ 一键对齐入口（把会话列切回当前文献）。
      const [viewed, setViewed] = useState(dprLastPaper)
      useEffect(() => {
        const on = (e) => setViewed(e.detail.empty ? null : e.detail)
        window.addEventListener('dpr:paper', on)
        return () => window.removeEventListener('dpr:paper', on)
      }, [])

      const chatPaper = parseDprSession(curSid)
      const paper = viewed || chatPaper
      // 子专题论文（topic=A/B）必须解析出同样的 topic/name，否则 ⚠ 永远常亮（评审 A 第二条）
      const mismatch = dprSessionStale(chatPaper, viewed)
      const activeN = mismatch ? undefined : chatPaper?.n ?? paper?.n

      // 下拉打开时拉该论文的会话列表，点外面或按 Esc 关闭
      useEffect(() => {
        if (!open || !paper) return undefined
        setList(null)
        setHistoryError(false)
        const controller = new AbortController()
        api(`/sessions?topic=${encodeURIComponent(paper.topic)}&name=${encodeURIComponent(paper.name)}`, { signal: controller.signal })
          .then((d) => { if (!controller.signal.aborted) setList(d.sessions) })
          .catch(() => { if (!controller.signal.aborted) setHistoryError(true) })
        const onDown = (e) => {
          if (popRef.current?.contains(e.target) || btnRef.current?.contains(e.target)) return
          setOpen(false)
        }
        const onEscape = e => {
          if (e.key !== 'Escape') return
          setOpen(false)
          btnRef.current?.focus()
        }
        document.addEventListener('keydown', onEscape)
        document.addEventListener('mousedown', onDown)
        return () => {
          controller.abort()
          document.removeEventListener('keydown', onEscape)
          document.removeEventListener('mousedown', onDown)
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [open, paper?.topic, paper?.name])

      if (!paper || !anchor) return null

      const focusSession = list?.find(item => item.n === activeN) ?? list?.[0]
      let titles = {}
      try {
        const snap = uiWorkspace.sessions?.list?.getSnapshot?.()
        for (const s of list ?? []) {
          const title = snap?.byId?.[s.sessionId]?.title
          if (title) titles[s.sessionId] = title
        }
      } catch { /* 标题不可读时用 会话N */ }

      const iconBtn = {
        width: '28px', height: '28px', border: 'none', borderRadius: '6px', cursor: 'pointer', fontSize: '14px',
        display: 'grid', placeItems: 'center',
        color: 'var(--dsw-alias-label-tertiary, #656d76)',
        background: 'var(--dsw-alias-bg-base, #fff)',
      }

      return createPortal(
        h('div', {
          'data-dsh-plugin': 'dsh-paper-reader', 'data-dsh-surface': 'session-actions',
          style: { position: 'fixed', top: anchor.top + 'px', right: anchor.right + 'px', display: 'flex', gap: '2px', zIndex: 45 },
        },
          mismatch && h('button', {
            style: { ...iconBtn, color: 'var(--dsw-alias-state-warn, #d29922)' },
            title: t('sync'),
            onClick: () => enter(viewed.topic, viewed.name),
          }, h(LibraryIcon, { name: 'warning' })),
          h('button', {
            ref: btnRef, style: iconBtn, title: t('history'), 'aria-expanded': open,
            onClick: () => {
              if (!open && btnRef.current) {
                const r = btnRef.current.getBoundingClientRect()
                setPopPos({ top: Math.round(r.bottom + 6), right: Math.round(window.innerWidth - r.right) })
              }
              setOpen(!open)
            },
          }, h(LibraryIcon, { name: 'history' })),
          h('button', {
            style: iconBtn, title: t('newChat'),
            onClick: () => enter(paper.topic, paper.name, undefined, true),
          }, h(LibraryIcon, { name: 'plus', size: 18 })),
          open && createPortal(
            h('div', {
              ref: popRef,
              'data-dsh-plugin': 'dsh-paper-reader', 'data-dsh-surface': 'session-history',
              style: {
                position: 'fixed', top: (popPos?.top ?? 40) + 'px', right: (popPos?.right ?? 20) + 'px',
                minWidth: '220px', maxWidth: '320px', maxHeight: '50vh', overflowY: 'auto', zIndex: 90,
                background: 'var(--dsw-alias-bg-base, #fff)', border: '.5px solid var(--dsw-alias-border-l3, #e2e5ea)',
                borderRadius: '10px', boxShadow: '0 8px 30px rgba(0,0,0,.14)', padding: '4px',
              },
            },
              historyError ? h('div', { role: 'alert', style: S.storageDown }, t('historyFailed')) : list === null
                ? h('div', { style: { padding: '10px 12px', fontSize: '12px', color: 'var(--dsw-alias-label-tertiary, #656d76)' } }, '…')
                : !list.length ? h('div', { style: S.empty }, t('historyEmpty')) : list.map((s) => {
                    const active = s.n === activeN
                    return h('button', {
                      key: s.sessionId, type: 'button', 'aria-current': active ? 'true' : undefined,
                      autoFocus: s === focusSession,
                      onClick: () => {
                        setOpen(false)
                        if (!active) enter(paper.topic, paper.name, s.n)
                      },
                      style: {
                        display: 'block', width: '100%', border: 0, textAlign: 'left', fontFamily: 'inherit',
                        padding: '7px 10px', borderRadius: '7px', cursor: 'pointer', fontSize: '13px',
                        color: active ? 'var(--dsw-alias-state-business-primary, #0969da)' : 'var(--dsw-alias-label-primary, #24292f)',
                        background: active ? 'var(--dsw-alias-bg-active, rgba(9,105,218,.10))' : 'none',
                        whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                      },
                    },
                      (s.running ? '● ' : '') + (titles[s.sessionId] || `${t('session')} ${s.n}`),
                      h('span', { style: { float: 'right', fontSize: '11px', color: 'var(--dsw-alias-label-tertiary, #656d76)', marginLeft: '12px' } },
                        s.updatedAt ? new Date(s.updatedAt).toLocaleDateString(undefined, { month: 'numeric', day: 'numeric' }) : ''),
                    )
                  }),
            ),
            document.body,
          ),
        ),
        document.body,
      )
    }

    /* ---------- 侧栏文献库树（接管 sidebar.workspaces） ---------- */
    const S = {
      // 侧栏树自己滚动：root 必须是有界 flex 列，head 固定、tree 占满剩余高度并 overflow-y:auto。
      // 否则论文一多，整棵树被宿主侧栏 overflow 裁掉，底部条目滚不到也点不到（issue #30-②）。
      // 注意 flex-basis 必须 auto 不能 0：宿主槽位（桌面端侧栏）不一定给确定高度，
      // basis:0 在无高父容器里把树塌成 0 高——徽章有数、树整片空白（#32 回归，实测）。
      // basis:auto 两种环境都对：父高确定→占满并滚动；父高不定→按内容撑开。
      // ⚠️ 但「按内容撑开」只解决了塌陷，没解决滚动：撑开的树自己并不滚（下面的论文够不着，用户实测）。
      // 所以树外面另套一层按实测限高的容器（LibraryTree 的 treeMax / 顶层 dprTreeAvailableHeight），
      // 撑开之后也在剩下的空间里自己滚、头部按钮固定。
      root: { padding: '4px 0 8px', fontSize: '13px', color: 'var(--dsw-alias-label-primary, #24292f)', display: 'flex', flexDirection: 'column', height: '100%', maxHeight: '100%', minHeight: 0, overflow: 'hidden', boxSizing: 'border-box' },
      head: { display: 'flex', alignItems: 'center', gap: '3px', minHeight: '32px', padding: '3px 8px 5px 12px', fontSize: '12px', fontWeight: 600, color: 'var(--dsw-alias-label-secondary, #656d76)', flex: 'none' },
      headTitle: { display: 'flex', alignItems: 'center', gap: '6px', flex: 1, minWidth: 0 },
      iconBtn: { width: '24px', height: '24px', flex: 'none', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', border: 'none', borderRadius: '6px', background: 'none', color: 'inherit', padding: 0 },
      // overscroll-behavior 不再写 contain：树曾经「被内容撑开、自己并不滚」，contain 却照旧把滚轮事件
      // 拦在它手上 ⇒ 外层宿主容器也滚不动。树真在滚的时候外层没有可滚的内容，放开传递没有副作用；
      // 万一没量出可用高度（不限高），还得靠外层容器把树滚到底。
      treeScroll: { flex: '1 1 auto', minHeight: 0, overflowY: 'auto', overflowX: 'hidden', overscrollBehavior: 'auto' },
      // 页内弹窗（Electron 无 window.prompt）与空库入口按钮
      // 主按钮固定蓝底白字：部分深色主题把 button-primary-fill/foreground 同时映射成白色（issue #20）。
      btnPrimary: { fontSize: '13px', padding: '5px 14px', borderRadius: '6px', border: 'none', cursor: 'pointer', background: '#1f6feb', color: '#fff' },
      btnGhost: { fontSize: '13px', padding: '5px 14px', borderRadius: '6px', cursor: 'pointer', background: 'none', border: '1px solid var(--dsw-alias-border-l1, #d0d7de)', color: 'var(--dsw-alias-label-secondary, #656d76)' },
      linkBtn: { display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '12px', padding: '5px 10px', borderRadius: '6px', cursor: 'pointer', background: 'none', border: '1px solid var(--dsw-alias-border-l1, #d0d7de)', color: 'var(--dsw-alias-label-action-primary, #0969da)' },
      // 行高整体收紧（31px→24px、32px→26px）：同样高度能多看 5~6 篇论文，同时保留 24px 点击热区。
      topicHead: { position: 'relative', display: 'flex', alignItems: 'center', gap: '5px', minHeight: '24px', padding: '1px 4px 1px 6px', margin: '1px 6px 0', lineHeight: '1.35', borderRadius: '6px', cursor: 'pointer', fontWeight: 550, userSelect: 'none', outline: 'none' },
      caret: { width: '13px', height: '13px', flex: 'none', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', color: 'var(--dsw-alias-label-tertiary, #8c959f)', transition: 'transform .14s ease' },
      items: { position: 'relative', marginLeft: '16px', paddingLeft: '3px', borderLeft: '1px solid var(--dsw-alias-border-l2, #e5e8eb)' },
      item: { position: 'relative', display: 'flex', alignItems: 'center', gap: '6px', minHeight: '24px', padding: '1px 4px 1px 6px', margin: '1px 5px 0 2px', borderRadius: '6px', cursor: 'pointer', whiteSpace: 'nowrap', color: 'var(--dsw-alias-label-secondary, #656d76)', outline: 'none', fontSize: '13px', lineHeight: '1.35' },
      rowLabel: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      // 阅读进度：保持 24px 紧凑行高，只显示行尾百分比；VSCode 式浅灰层级竖线 + 论文图标/名字右移。
      paperItem: { minHeight: '24px', padding: '1px 4px 1px 14px' },
      progressMain: { flex: 1, minWidth: 0, alignSelf: 'center' },
      progressTitle: { display: 'flex', alignItems: 'center', gap: '5px', minHeight: '18px' },
      progressPct: { flex: 'none', minWidth: '31px', display: 'inline-flex', alignItems: 'center', justifyContent: 'flex-end', gap: '2px', color: 'var(--dsw-alias-label-tertiary, #8c959f)', fontSize: '10.5px', fontWeight: 500, lineHeight: '14px', fontVariantNumeric: 'tabular-nums' },
      count: { flex: 'none', minWidth: '17px', padding: '0 4px', borderRadius: '8px', background: 'var(--dsw-alias-bg-inset, rgba(127,127,127,.09))', color: 'var(--dsw-alias-label-tertiary, #8c959f)', fontSize: '10px', fontWeight: 500, lineHeight: '16px', textAlign: 'center', fontVariantNumeric: 'tabular-nums' },
      // 回收站按钮上的数量角标：固定蓝底白字（与 btnPrimary 同理——部分深色主题会把主题别名同时映成白色）
      trashBadge: { position: 'absolute', top: '-4px', right: '-6px', minWidth: '14px', height: '14px', padding: '0 3px', boxSizing: 'border-box', borderRadius: '7px', background: '#1f6feb', color: '#fff', fontSize: '9px', fontWeight: 600, lineHeight: '14px', textAlign: 'center', fontVariantNumeric: 'tabular-nums', pointerEvents: 'none' },
      active: { background: 'var(--dsw-alias-bg-active, rgba(9,105,218,.12))', color: 'var(--dsw-alias-label-primary, #24292f)', fontWeight: 600 },
      sessionItem: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #656d76)' },
      empty: { padding: '12px 14px', fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #656d76)', lineHeight: 1.6 },
      // 存储目录不可用（设置页指到的磁盘没接上等）：必须说得比「文献库为空」更准
      storageDown: { margin: '6px 10px 4px', padding: '8px 10px', borderRadius: '8px', fontSize: '12px', lineHeight: 1.6, overflowWrap: 'anywhere', background: 'var(--dsw-alias-state-warn-bg, rgba(154,103,0,.10))', color: 'var(--dsw-alias-label-primary, #24292f)' },
      running: { color: 'var(--dsw-alias-state-success-primary, #1a7f37)', fontSize: '9px' },
      // 收起态（rail）：官方 rail 的控件是 36×36 圆形按钮、左对齐
      rail: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start' },
      railBtn: { width: '36px', height: '36px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', border: 'none', background: 'none', borderRadius: '50%', color: 'var(--dsw-alias-label-primary, #24292f)', cursor: 'pointer', fontSize: '17px', padding: '0' },
    }

    // 同一套细线图标贯穿文献库；不再混用平台相关的彩色 emoji。
    function LibraryIcon({ name, size = 16 }) {
      const paths = {
        grip: [h('path', { key: 1, d: 'M9 5h.3M15 5h.3M9 12h.3M15 12h.3M9 19h.3M15 19h.3', strokeWidth:3 })],
        eye: [h('path', { key: 1, d: 'M2 12Q12 -4 22 12Q12 28 2 12Z' }), h('circle', { key: 2, cx: 12, cy: 12, r: 3 })],
        eyeOff: [h('path', { key: 1, d: 'M3 3l18 18M9 4.6A11 11 0 0 1 22 12a18 18 0 0 1-3 4M6 6a17 17 0 0 0-4 6q6 10 15 6M10 10a3 3 0 0 0 4 4' })],
        history: [h('path', { key: 1, d: 'M3 4v5h5M3.5 9a9 9 0 1 1 0 6M12 7v5l3 2' })],
        warning: [h('path', { key: 1, d: 'M12 3 2 20h20L12 3ZM12 9v4m0 3v.1' })],
        search: [h('circle', { key: 1, cx: 10, cy: 10, r: 6.5 }), h('path', { key: 2, d: 'm15 15 5 5' })],
        clear: [h('path', { key: 1, d: 'm6 6 12 12M6 18 18 6' })],
        chevron: [h('path', { key: 1, d: 'm6 9 6 6 6-6' })],
        folder: [h('path', { key: 1, d: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z' })],
        library: [h('path', { key: 1, d: 'M4 19.5A2.5 2.5 0 0 1 6.5 17H20V3H6.5A2.5 2.5 0 0 0 4 5.5Z' }), h('path', { key: 2, d: 'M4 5.5v14A2.5 2.5 0 0 0 6.5 22H20M9 7h7' })],
        paper: [h('path', { key: 1, d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z' }), h('path', { key: 2, d: 'M14 2v6h6M8 13h8M8 17h5' })],
        translate: [h('path', { key: 1, d: 'M3 5h12M9 3v2m3 0c-1 6-5 10-9 12m2-9c1 3 4 6 7 7m0 6 4.5-12L21 21m-7.5-4h6' })],
        sort: [h('path', { key: 1, d: 'M3 5h12M3 10h9M3 15h6M17 5v14m-4-4 4 4 4-4' })],
        upload: [h('path', { key: 1, d: 'M12 16V4m-5 5 5-5 5 5M5 20h14' })],
        plus: [h('path', { key: 1, d: 'M12 5v14M5 12h14' })],
        refresh: [h('path', { key: 1, d: 'M20 6v5h-5M4 18v-5h5' }), h('path', { key: 2, d: 'M18.5 9A7 7 0 0 0 6 6.5L4 11m2 4a7 7 0 0 0 12 2.5l2-4.5' })],
        more: [h('circle', { key: 1, cx: 5, cy: 12, r: 1 }), h('circle', { key: 2, cx: 12, cy: 12, r: 1 }), h('circle', { key: 3, cx: 19, cy: 12, r: 1 })],
        rename: [h('path', { key: 1, d: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4Z' })],
        move: [h('path', { key: 1, d: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z' }), h('path', { key: 2, d: 'M9 13h8m-3-3 3 3-3 3' })],
        subtopic: [h('path', { key: 1, d: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z' }), h('path', { key: 2, d: 'M12 10v6m-3-3h6' })],
        trash: [h('path', { key: 1, d: 'M3 6h18M8 6V4h8v2m3 0-1 14H6L5 6m5 5v5m4-5v5' })],
        check: [h('path', { key: 1, d: 'm5 12 4 4L19 6' })],
        import: [h('path', { key: 1, d: 'M12 3v10m-4-4 4 4 4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2' })],
      }
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, focusable: 'false',
      }, paths[name] || paths.paper)
    }

    /* 行尾只留一个「更多」入口；菜单 portal 到 body，避免被侧栏滚动区裁掉。 */
    function LibraryMore({ libraryId, trashCount, onBatch, onTrash }) {
      const [summary, setSummary] = useState(null)
      const [rect, setRect] = useState(null)
      const wake = useRef(null)
      const hover = useRef(null)
      const tipId = React.useId()
      const english = t('batchTranslate') === 'Batch translate'
      const tr = (zh, en) => english ? en : zh
      useEffect(() => {
        if (!libraryId) { setSummary(null); return }
        const controller = new AbortController()
        let timer, inFlight = false
        const poll = async () => {
          clearTimeout(timer)
          if (inFlight || controller.signal.aborted || document.hidden) return
          inFlight = true
          let delay = 5000
          try {
            const data = await api('/zh/queue', { method: 'POST', signal: controller.signal,
              headers: { 'content-type': 'application/json' }, body: JSON.stringify({ libraryId, action: 'summary' }) })
            if (controller.signal.aborted) return
            setSummary(data)
            if (data.running.length || data.warming || data.waiting) delay = 1500
            else if (data.completedMs > 0) delay = Math.min(delay, data.completedMs + 50)
          } catch {
            if (!controller.signal.aborted) setSummary(null)
          } finally {
            inFlight = false
            if (!controller.signal.aborted && !document.hidden) timer = setTimeout(poll, delay)
          }
        }
        wake.current = poll
        poll()
        document.addEventListener('visibilitychange', poll)
        return () => {
          controller.abort()
          wake.current = null
          clearTimeout(timer)
          document.removeEventListener('visibilitychange', poll)
        }
      }, [libraryId])
      const inspect = useCallback(button => {
        clearTimeout(hover.current)
        if (!button) { setRect(null); return }
        hover.current = setTimeout(() => {
          if (!button.isConnected || button.getAttribute('aria-expanded') === 'true') return
          setRect(button.getBoundingClientRect())
          wake.current?.()
        }, 220)
      }, [])
      useEffect(() => {
        const dismiss = () => inspect(null)
        const key = e => { if (e.key === 'Escape') dismiss() }
        window.addEventListener('resize', dismiss)
        window.addEventListener('scroll', dismiss, true)
        document.addEventListener('keydown', key)
        return () => {
          clearTimeout(hover.current)
          window.removeEventListener('resize', dismiss)
          window.removeEventListener('scroll', dismiss, true)
          document.removeEventListener('keydown', key)
        }
      }, [inspect])
      const { running = [], waiting = 0, warming = 0, failed = [], paused, completedMs } = summary || {}
      const status = running.length || warming ? 'running' : failed.length ? 'failed' : paused ? 'paused'
        : waiting ? 'running' : completedMs > 0 ? 'done' : ''
      const color = { running:'#4688f5', failed:'#dc4848', paused:'#e79a26', done:'#2eae72' }[status]
      const title = { running: running.length ? tr('正在翻译','Translating') + ' · ' + running.length : tr('翻译队列','Translation queue'),
        failed: tr('翻译失败','Translation failed'), paused: tr('队列已暂停','Queue paused'), done: tr('翻译完成','Translation complete') }[status]
      const items = []
      if (libraryId) items.push({ key:'batch', icon:'translate', label:tr('批量翻译与队列','Batch translate & queue'),
        attrs:{ 'data-dpr-batch-translate': '' }, onSelect:onBatch })
      items.push({ key:'trash', icon:'trash', label:t('trashTitle'), attrs:{ 'data-dpr-trash-btn': '' }, onSelect:onTrash,
          badge: trashCount > 0 && h('span', { style:{...S.count,marginLeft:'auto'}, 'data-dpr-trash-count':'' }, trashCount > 99 ? '99+' : String(trashCount)) })
      const label = tr('文献库更多操作','More library actions')
      const indicator = status && h('span',{ 'data-dpr-activity':status, 'aria-hidden':true, style:{ position:'absolute', top:1,right:1,
        width:6,height:6,borderRadius:'50%',background:color,boxShadow:'0 0 0 1px var(--dsw-alias-bg-layer-1,#fff)' } })
      const muted = {color:'var(--dsw-alias-label-secondary,#606875)',fontSize:11}
      const below = rect && window.innerHeight - rect.bottom >= Math.min(280, rect.top)
      const width = Math.min(268, window.innerWidth - 16)
      const details = [paused && status !== 'paused' && tr('后续已暂停','Queue paused'),
        waiting && tr('等待 ','Waiting ') + waiting, warming && tr('预分析 ','Preprocessing ') + warming].filter(Boolean)
      const tip = rect && createPortal(h('div', {id:tipId,role:'tooltip', className:'dpr-row-menu', style:{
        pointerEvents:'none',position:'fixed',padding:'11px 13px',width, fontSize:12, lineHeight:1.5,
        left: Math.max(8, Math.min(rect.right-width,window.innerWidth-width-8)),
        top: below ? rect.bottom+6 : undefined, bottom: below ? undefined : window.innerHeight-rect.top+6,
        maxHeight: Math.max(24,(below ? window.innerHeight-rect.bottom : rect.top)-14),overflow:'hidden' } },
        h('strong', null, title || label),
        running.slice(0,3).map(p => {
          const percent = Number.isFinite(p.overall) ? Math.max(0,Math.min(100,Math.round(p.overall))) : null
          return h('div',{ key:JSON.stringify([p.topic,p.name]), style:{marginTop:8} },
            h('div',{style:{display:'flex',gap:8}},h('span',{style:{flex:1,overflow:'hidden',whiteSpace:'nowrap',textOverflow:'ellipsis'}},p.name),
              percent != null && h('strong',null,percent+'%')),
            percent != null && h('div',{style:{height:4,margin:'5px 0',borderRadius:3,overflow:'hidden',background:'rgba(128,128,128,.2)'}},
              h('div',{style:{height:'100%',width:percent+'%',background:'#4688f5'}})),
            p.phase && h('div',{style:muted},p.phase),
            p.ahead && h('div',{style:muted},p.ahead))
        }),
        running.length>3 && h('div',{style:muted},tr('另有 ','More tasks: ')+(running.length-3)),
        failed.length>0 && h('div',{style:{marginTop:6,overflowWrap:'anywhere'}},tr('失败 · ','Failed · ')+failed[0].name+(failed.length>1?' +'+(failed.length-1):'')),
        details.length>0 && h('div',{style:{...muted,marginTop:7}},details.join(' · '))),document.body)
      return h(React.Fragment,null,h(RowMenu,{ label:title ? label+' · '+title : label,items,libraryMore:true,indicator,onInspect:inspect,description:rect ? tipId : undefined }),tip)
    }

    function RowMenu({ label, items, sortMode, add, libraryMore, indicator, onInspect, description }) {
      const [open, setOpen] = useState(false)
      const [pos, setPos] = useState(null)
      const anchor = React.useRef(null)
      const menu = React.useRef(null)
      const close = useCallback((focus = false) => {
        setOpen(false)
        setPos(null)
        if (focus) anchor.current?.focus()
      }, [])
      React.useLayoutEffect(() => {
        if (!open) return
        const rect = anchor.current?.getBoundingClientRect()
        if (!rect) { setOpen(false); return }
        const width = Math.min(libraryMore ? 210 : 168, window.innerWidth - 16)
        const estimatedHeight = items.length * 34 + 10
        setPos({
          width, left: Math.max(8, Math.min(window.innerWidth - width - 8, rect.right - width)),
          top: rect.bottom + estimatedHeight + 8 > window.innerHeight ? Math.max(8, rect.top - estimatedHeight - 4) : rect.bottom + 4,
        })
        const onPointer = (e) => {
          if (!anchor.current?.contains(e.target) && !menu.current?.contains(e.target)) close()
        }
        const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); close(true) } }
        const onScroll = e => { if (e.target !== menu.current) close() }
        document.addEventListener('pointerdown', onPointer)
        document.addEventListener('keydown', onKey)
        window.addEventListener('resize', onScroll)
        window.addEventListener('scroll', onScroll, true)
        return () => {
          document.removeEventListener('pointerdown', onPointer)
          document.removeEventListener('keydown', onKey)
          window.removeEventListener('resize', onScroll)
          window.removeEventListener('scroll', onScroll, true)
        }
      }, [open, close, items.length, libraryMore])
      return h(React.Fragment, null,
        h('button', {
          ref: anchor, type: 'button', className: libraryMore ? 'dpr-library-more' : add ? 'dpr-add' : sortMode ? 'dpr-sort-trigger' : 'dpr-row-menu-trigger',
          style: libraryMore ? { ...S.iconBtn, position: 'relative' } : S.iconBtn,
          ...(libraryMore && {
            'aria-describedby': description,
            onPointerEnter: e => { if (!open && e.pointerType !== 'touch') onInspect(e.currentTarget) },
            onPointerLeave: () => onInspect(null),
            onFocus: e => !open && onInspect(e.currentTarget), onBlur: () => onInspect(null),
            onKeyDown: e => { if (e.key === 'Escape') onInspect(null) },
          }),
          'data-dpr-sort': sortMode,
          title: libraryMore ? undefined : label, 'aria-label': label, 'aria-haspopup': 'menu', 'aria-expanded': open,
          onClick: (e) => { e.stopPropagation(); onInspect?.(null); setOpen((v) => !v) },
        }, h(LibraryIcon, { name: add ? 'plus' : sortMode ? 'sort' : 'more', size: add ? 14 : 17 }), add && label, indicator),
        open && pos && createPortal(h('div', {
          ref: menu, className: 'dpr-row-menu', role: 'menu', 'aria-label': label,
          style: { position: 'fixed', boxSizing: 'border-box', width: pos.width, left: pos.left, top: pos.top, maxHeight: 'calc(100dvh - 16px)', overflowY: 'auto', overflowWrap: 'anywhere' },
          onClick: (e) => e.stopPropagation(),
        }, items.map((item, index) => h('button', {
          key: item.key, type: 'button', role: sortMode ? 'menuitemradio' : 'menuitem',
          'aria-checked': sortMode ? item.key === sortMode : undefined,
          ...item.attrs, 'data-dpr-act': item.key, 'data-dpr-zotero-btn': item.key === 'zotero' ? '' : undefined, autoFocus: sortMode ? item.key === sortMode : index === 0,
          onKeyDown: e => {
            if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
            e.preventDefault()
            e.stopPropagation()
            const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1
              : (index + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
            menu.current?.children[next]?.focus()
          },
          className: item.danger ? 'danger' : '',
          onClick: () => { close(true); item.onSelect() },
        }, sortMode && item.key !== sortMode ? h('span', { style: { width: 15 } }) :
          h(LibraryIcon, { name: sortMode ? 'check' : item.icon, size: 15 }), h('span', null, item.label), item.badge))), document.body))
    }

    /* 文件名原地重命名：Enter 保存，Esc / 失焦取消；不经过 Electron 不支持的 prompt。 */
    function InlineRename({ initial, label, onSave, onCancel }) {
      const [value, setValue] = useState(initial)
      const [busy, setBusy] = useState(false)
      const busyRef = React.useRef(false)
      const input = React.useRef(null)
      useEffect(() => { input.current?.focus(); input.current?.select() }, [])
      const submit = async () => {
        const name = value.trim()
        if (!name || name === initial || busyRef.current) { if (!busyRef.current) onCancel(); return }
        busyRef.current = true
        setBusy(true)
        const ok = await onSave(name)
        busyRef.current = false
        setBusy(false)
        if (!ok) input.current?.focus()
      }
      return h('input', {
        ref: input, value, type: 'text', disabled: busy, title: t('renameInlineHint'),
        'aria-label': label, 'data-dpr-rename': '',
        style: { flex: 1, minWidth: 0, width: '100%', boxSizing: 'border-box', padding: '2px 5px', border: '1px solid var(--dsw-alias-label-action-primary, #0969da)', borderRadius: '5px', background: 'var(--dsw-alias-bg-layer-1, #fff)', color: 'var(--dsw-alias-label-primary, #24292f)', font: 'inherit', fontSize: '12.5px', lineHeight: '20px', outline: 'none' },
        onChange: (e) => setValue(e.target.value),
        onClick: (e) => e.stopPropagation(),
        onPointerDown: (e) => e.stopPropagation(),
        onBlur: () => { if (!busyRef.current) onCancel() },
        onKeyDown: (e) => {
          e.stopPropagation()
          if (e.key === 'Enter') { e.preventDefault(); void submit() }
          else if (e.key === 'Escape') { e.preventDefault(); onCancel() }
        },
      })
    }

    function MovePaperDialog({ topics, currentTopic, onConfirm, onCancel }) {
      const [destination, setDestination] = useState(currentTopic)
      const [busy, setBusy] = useState(false)
      const submit = async () => {
        setBusy(true)
        const ok = await onConfirm(destination)
        setBusy(false)
        if (ok) onCancel()
      }
      return h('div', {
        style: { position: 'fixed', inset: 0, zIndex: 99999, background: 'rgba(0,0,0,.35)', display: 'flex', alignItems: 'center', justifyContent: 'center', font: 'inherit' },
        onClick: onCancel,
      }, h('div', {
        role: 'dialog', 'aria-label': t('movePaperTitle'),
        style: { width: '340px', maxWidth: '90vw', padding: '18px', borderRadius: '12px', boxShadow: '0 12px 36px rgba(0,0,0,.28)', background: 'var(--dsw-alias-bg-layer-1, #fff)', color: 'var(--dsw-alias-label-primary, #24292f)' },
        onClick: (e) => e.stopPropagation(),
      },
        h('div', { style: { fontSize: '14px', fontWeight: 600, marginBottom: '14px' } }, t('movePaperTitle')),
        h('label', { style: { display: 'block', fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #656d76)', marginBottom: '6px' } }, t('movePaperDestination')),
        h('select', {
          value: destination, disabled: busy, autoFocus: true,
          style: { width: '100%', boxSizing: 'border-box', padding: '7px 9px', border: '1px solid var(--dsw-alias-border-l1, #d0d7de)', borderRadius: '7px', background: 'var(--dsw-alias-bg-layer-2, #f6f8fa)', color: 'inherit', font: 'inherit', fontSize: '13px' },
          onChange: (e) => setDestination(e.target.value),
          onKeyDown: (e) => { if (e.key === 'Escape') onCancel() },
        }, topics.map((topic) => h('option', { key: topic, value: topic }, topic))),
        h('div', { style: { marginTop: '10px', color: 'var(--dsw-alias-label-secondary, #656d76)', fontSize: '11.5px', lineHeight: 1.6 } }, t('movePaperHint')),
        h('div', { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end', marginTop: '16px' } },
          h('button', { type: 'button', style: S.btnGhost, disabled: busy, onClick: onCancel }, t('cancel')),
          h('button', { type: 'button', style: { ...S.btnPrimary, ...(destination === currentTopic || busy ? { opacity: .5, cursor: 'default' } : {}) }, disabled: destination === currentTopic || busy, onClick: () => void submit() }, t('movePaper')))))
    }

    /* ---------- 页内文本输入弹窗：Electron 渲染进程不实现 window.prompt
       （实测同版本 Electron 调用即抛 "prompt() is not supported"，桌面端点「＋」
       曾因此毫无反应），一律走 createPortal 挂 document.body，避免被侧栏 overflow 裁剪。 ---------- */
    function AskText(props) {
      const { title, confirmText, cancelText, onConfirm, onCancel, initial } = props
      const [v, setV] = useState(() => initial ?? '')   // 上游写法：惰性初值（避免每次渲染重算）
      const ref = React.useRef(null)
      useEffect(() => {
        ref.current?.focus()
        if (ref.current && initial) ref.current.select() // 重命名场景：默认选中旧名，直接覆盖输入
      }, [])
      const submit = () => { const s = v.trim(); if (s) onConfirm(s) }
      return h('div', {
        style: { position: 'fixed', inset: 0, zIndex: 99999, background: 'rgba(0,0,0,.35)', display: 'flex', alignItems: 'center', justifyContent: 'center', font: 'inherit' },
        onClick: onCancel,
      },
        h('div', {
          style: { width: '320px', maxWidth: '90vw', padding: '16px', borderRadius: '10px', boxShadow: '0 8px 30px rgba(0,0,0,.3)', background: 'var(--dsw-alias-bg-layer-1, #ffffff)', color: 'var(--dsw-alias-label-primary, #24292f)' },
          onClick: (e) => e.stopPropagation(),
        },
          h('div', { style: { fontSize: '13px', fontWeight: 600, margin: '0 0 10px' } }, title),
          h('input', {
            ref, value: v, type: 'text',
            style: { width: '100%', boxSizing: 'border-box', fontSize: '13px', padding: '6px 10px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l1, #d0d7de)', background: 'var(--dsw-alias-bg-layer-2, #f6f8fa)', color: 'inherit', outline: 'none' },
            onChange: (e) => setV(e.target.value),
            onKeyDown: (e) => { if (e.key === 'Enter') submit(); else if (e.key === 'Escape') onCancel() },
          }),
          h('div', { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end', margin: '12px 0 0' } },
            h('button', { type: 'button', style: S.btnGhost, onClick: onCancel }, cancelText),
            h('button', { type: 'button', style: S.btnPrimary, onClick: submit }, confirmText))))
    }

    /* ---------- 破坏性操作确认弹窗（删除专用）----------
       与 AskText 同一套 portal + 页内弹窗约定：Electron 渲染进程不支持 window.confirm/prompt。
       契约要求：文案必须**逐条列出将删除的内容**，且清单来自服务端 dry-run（delete-plan），
       不允许前端自己拼。专题删除额外要求输入专题名（type-to-confirm）。 */
    // 用浏览器模态层隔离底下的快捷键和焦点。存储设置也复用该组件，危险色只用于删除。
    function ConfirmDelete({ title, target, body, detail, manifest, kept, warning, extras, confirmText, cancelText, requireText, onConfirm, onCancel, destructive = false }) {
      const dialog = useRef(null)
      const [typed, setTyped] = useState('')
      const [includeExtras, setIncludeExtras] = useState(false)
      const remaining = extras ? extras.files + extras.folders - extras.entries.length : 0
      const ok = !requireText || typed.trim() === requireText
      const submit = () => { if (ok) onConfirm(includeExtras) }
      React.useLayoutEffect(() => {
        const el = dialog.current
        el.showModal()
        el.querySelector('input[type=text], .dpr-confirm-cancel')?.focus({ preventScroll: true })
        return () => el.close()
      }, [])
      return h('dialog', {
        ref: dialog, className: 'dpr-confirm', 'aria-label': title, 'data-danger': destructive,
        onClick: e => { if (e.target === e.currentTarget) onCancel() },
        onCancel: e => { e.preventDefault(); onCancel() },
        onKeyDown: e => {
          e.stopPropagation()
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Escape') { e.preventDefault(); onCancel() }
          if (e.key === 'Enter' && e.target.type === 'text') { e.preventDefault(); submit() }
        },
      },
        h('div', { className: 'dpr-confirm-shell' },
          h('header', null,
            h('span', { className: 'dpr-confirm-symbol' }, h(LibraryIcon, { name: destructive ? 'trash' : 'folder', size: 21 })),
            h('div', null, h('h2', null, title), target && h('div', { className: 'dpr-confirm-target', dir: 'auto' }, target)),
            h('button', { type: 'button', className: 'dpr-confirm-close', 'aria-label': cancelText, title: cancelText + ' (Esc)', onClick: onCancel }, h(LibraryIcon, { name: 'clear', size: 17 }))),
          h('div', { className: 'dpr-confirm-content' },
            body && h('p', { 'aria-live': extras ? 'polite' : undefined }, includeExtras ? t('extrasMove') : body),
            manifest && h('div', { className: 'dpr-manifest' },
              h('div', { className: 'dpr-manifest-heading' }, h('span', null, manifest.summary), h('span', null, manifest.size)),
              h('ul', { tabIndex: 0, 'aria-label': manifest.summary },
                manifest.rows.map(({ name, meta, children }, i) => {
                  const title = h('span', { className: 'dpr-file-name', dir: 'auto' }, name)
                  const size = meta && h('span', { className: 'dpr-file-size' }, meta)
                  if (!children) return h('li', { key: i, className: /\.pdf$/i.test(name) ? 'dpr-is-pdf' : '' },
                    h(LibraryIcon, { name: 'paper', size: 15 }), title, size)
                  return h('li', { key: i, className: 'dpr-is-folder' },
                    h('details', null,
                      h('summary', null, h(LibraryIcon, { name: 'folder', size: 15 }), title, size, h(LibraryIcon, { name: 'chevron', size: 14 })),
                      h('div', { className: 'dpr-file-children' }, children.map(f =>
                        h('div', { key: f.name }, h('span', { dir: 'auto' }, f.name), h('span', { className: 'dpr-file-size' }, f.size))))))
                }))),
            extras && h('div', { className: 'dpr-extras', 'data-checked': includeExtras },
              h('label', null,
                h('input', { type: 'checkbox', checked: includeExtras, onChange: e => setIncludeExtras(e.target.checked) }),
                h('span', null, extras.files ? t('extrasOption').replace('{n}', extras.files) : t('extrasFolders')),
                h('span', { className: 'dpr-file-size' }, trashBytes(extras.totalBytes))),
              h('p', null, t(includeExtras ? 'extrasStructure' : 'extrasKeep')),
              extras.keptPaperDirs > 0 && h('p', null, t('extrasConflict')),
              h('details', { className: 'dpr-confirm-kept' },
                h('summary', null, t('extrasReview'), h(LibraryIcon, { name: 'chevron', size: 14 })),
                h('ul', { tabIndex: 0, 'aria-label': t('extrasReview') },
                  extras.entries.map(name => h('li', { key: name, dir: 'auto' }, name)),
                  remaining > 0 && h('li', null, t('archiveMore').replace('{n}', remaining))))),
            detail && h('div', { className: 'dpr-confirm-detail' }, detail),
            warning && h('p', { className: 'dpr-confirm-warning' }, warning),
            kept?.length > 0 && h('details', { className: 'dpr-confirm-kept' },
              h('summary', null, h(LibraryIcon, { name: 'history', size: 15 }), t('delNotDeleted'), h(LibraryIcon, { name: 'chevron', size: 14 })),
              h('ul', null, kept.map((line, i) => h('li', { key: i }, line)))),
            requireText && h('label', { className: 'dpr-confirm-label' },
              t('delTopicTypeName'),
              h('span', { className: 'dpr-confirm-field' },
                h('input', { value: typed, type: 'text', placeholder: requireText, autoComplete: 'off', spellCheck: false,
                  onChange: e => setTyped(e.target.value) }),
                ok && h(LibraryIcon, { name: 'check' })))),
          h('footer', null,
            h('button', { type: 'button', className: 'dpr-confirm-cancel', onClick: onCancel }, cancelText),
            h('button', { type: 'button', className: 'dpr-confirm-accept', disabled: !ok, onClick: submit }, includeExtras ? t('delToTrash') : confirmText))))
    }

    /* ---------- 回收站面板：看 / 恢复 / 彻底删除 ----------
       删除只是把文献移进 data/.trash/，此前界面上没有任何入口——确认框写着「可恢复」，
       用户却不知道去哪恢复。入口在侧栏头部（有内容时带数量角标）。
       规矩：
         · 清单与「能否恢复」都由服务端判定（GET /library/trash），前端不自拼；
         · 请求只带条目 id——原专题、论文名一律由服务端重新读盘认定，不信客户端；
         · 恢复不做二次确认：原位置被占时服务端 409、一个字节不动，原因就地显示在面板里；
         · 彻底删除 / 清空不可逆 ⇒ 必须过页内确认框（ConfirmDelete），不挂在行内按钮上直接执行；
         · 不用 clearFailureText：那是「移入回收站失败、文件散落」的专用文案，这里的失败有各自明确的原因。 */
    const TR = {
      row: { display: 'flex', alignItems: 'center', gap: '8px', padding: '7px 4px', borderTop: '1px solid var(--dsw-alias-border-l1, #d0d7de)' },
      rowBody: { flex: 1, minWidth: 0 },
      rowTitle: { fontSize: '12.5px', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      rowMeta: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary, #656d76)', marginTop: '1px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      rowWarn: { fontSize: '11.5px', color: 'var(--dsw-alias-state-warn, #9a6700)', marginTop: '1px', lineHeight: 1.5 },
      mini: { flex: 'none', fontSize: '11.5px', padding: '3px 9px', borderRadius: '6px', cursor: 'pointer', border: '1px solid var(--dsw-alias-border-l1, #d0d7de)', background: 'none', color: 'var(--dsw-alias-label-secondary, #656d76)', whiteSpace: 'nowrap' },
      miniDanger: { color: 'var(--dsw-alias-state-error-primary, #cf222e)' },
      error: { marginTop: '8px', padding: '6px 8px', borderRadius: '6px', background: 'var(--dsw-alias-state-error-bg, rgba(207,34,46,.08))', color: 'var(--dsw-alias-state-error-primary, #cf222e)', fontSize: '12px', lineHeight: 1.6 },
    }
    const trashBytes = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n >= 1024 ? Math.round(n / 1024) + ' KB' : n + ' B')
    const trashTime = (iso) => {
      const d = new Date(iso)
      return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    }
    const trashTitleOf = (item) => (item.kind === 'paper' ? item.name
      : item.topic !== null ? t(item.topicFolder ? 'trashWholeTopic' : 'trashOtherTopic').replace('{topic}', item.topic) : t('trashOtherUnknown'))
    const trashReasonOf = (item) => (item.blocked === 'no-manifest' ? t('trashBlockNoManifest')
      : item.blocked === 'incomplete' ? t('trashBlockIncomplete')
      : item.blocked === 'bad-topic' ? t('trashBlockTopic') : t('trashBlockName'))

    function zoteroModeLabel(mode) {
      return t({ reference: 'setZoteroModeRef', lazy: 'setZoteroModeLazy', copy: 'setZoteroModeCopy' }[mode])
    }

    function zoteroModeHint(mode) {
      return t({ reference: 'setZoteroModeRefHint', lazy: 'setZoteroModeLazyHint', copy: 'setZoteroModeCopyHint' }[mode])
    }

    function flattenZoteroCollections(collections) {
      const keys = new Set(collections.map((c) => c.key))
      const children = new Map()
      for (const c of collections) {
        const parent = keys.has(c.parentKey) ? c.parentKey : null
        if (!children.has(parent)) children.set(parent, [])
        children.get(parent).push(c)
      }
      const seen = new Set()
      const flat = []
      const walk = (roots) => {
        const queue = roots.map((c) => ({ ...c, depth: 0 })).reverse()
        while (queue.length) {
          const c = queue.pop()
          if (seen.has(c.key)) continue
          seen.add(c.key)
          flat.push(c)
          const branch = children.get(c.key) || []
          for (let i = branch.length - 1; i >= 0; i--) queue.push({ ...branch[i], depth: c.depth + 1 })
        }
      }
      walk(children.get(null) || [])
      walk(collections) // 也显示父集合缺失或循环引用的条目。
      return flat
    }

    /* 两个入口共用一个窗口；只有打开窗口或点击重试才探测 Zotero。 */
    function ZoteroDialog({ onClose }) {
      const [status, setStatus] = useState(null)
      const [collections, setCollections] = useState(null)
      const [selected, setSelected] = useState(() => new Set())
      const [includeUnfiled, setIncludeUnfiled] = useState(false)
      const [includeDetails, setIncludeDetails] = useState(false)
      const [busy, setBusy] = useState('check')
      const [error, setError] = useState('')
      const [pollError, setPollError] = useState(false)
      const [job, setJob] = useState(null)
      const [mode, setMode] = useState('')
      const dialogRef = useRef(null)
      const running = Boolean(job?.running)
      const locked = running || busy === 'import'

      const detect = useCallback(async () => {
        setBusy('check'); setError(''); setCollections(null); setStatus(null)
        try {
          const [st, cfg, active] = await Promise.all([
            api('/zotero/status'), api('/zotero/config'), api('/zotero/import'),
          ])
          setStatus(st); setMode(cfg.importMode)
          if (active.running) setJob(active)
          if (!st.available) return
          setBusy('collections')
          const d = await api('/zotero/collections')
          setCollections(d.collections)
          const keys = new Set(d.collections.map((c) => c.key))
          setSelected((prev) => new Set([...prev].filter((key) => keys.has(key))))
        } catch (e) {
          setError(String(e.message || e))
        } finally { setBusy('') }
      }, [])

      useEffect(() => { void detect() }, [detect])
      useEffect(() => {
        const dialog = dialogRef.current
        dialog.showModal()
        return () => { if (dialog.open) dialog.close() }
      }, [])

      useEffect(() => {
        if (!running) return undefined
        let live = true
        let timer
        const poll = async () => {
          try {
            const next = await api('/zotero/import')
            if (!live) return
            setPollError(false)
            setJob(next)
            if (!next.running) {
              if (next.imported > 0) window.dispatchEvent(new CustomEvent('dpr:library-imported'))
              return
            }
          } catch {
            if (!live) return
            setPollError(true)
          }
          timer = setTimeout(poll, 1000)
        }
        timer = setTimeout(poll, 600)
        return () => { live = false; clearTimeout(timer) }
      }, [running])

      const start = async () => {
        if (busy || running || (!selected.size && !includeUnfiled)) return
        setBusy('import'); setError(''); setJob(null)
        try {
          const d = await api('/zotero/import', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ collections: [...selected], includeUnfiled, includeDetails }),
          })
          setJob(d.job)
        } catch (e) {
          if (e.code === 'busy') {
            const active = await api('/zotero/import').catch(() => null)
            if (active?.phase) {
              setJob(active)
              if (!active.running && active.imported > 0) window.dispatchEvent(new CustomEvent('dpr:library-imported'))
              return
            }
          }
          setError(String(e.message || e))
        } finally { setBusy('') }
      }

      const flat = flattenZoteroCollections(collections || [])
      const ready = collections !== null && status?.available
      const meta = { margin: 0, fontSize: '12px', lineHeight: 1.6, color: 'var(--dsw-alias-label-secondary, #656d76)', overflowWrap: 'anywhere' }
      const border = '1px solid var(--dsw-alias-border-l1, #d0d7de)'
      const err = { ...meta, color: 'var(--dsw-alias-state-error-primary, #cf222e)' }
      const button = { font: 'inherit', fontSize: '12px', padding: '6px 11px', borderRadius: '6px', border, background: 'none', color: 'inherit' }
      const primary = { ...button, borderColor: 'transparent', background: 'var(--dsw-alias-button-primary-fill, #1f6feb)', color: 'var(--dsw-alias-label-primary-foreground, #fff)' }
      const row = { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }
      const section = { display: 'grid', gap: '8px' }
      const checked = t('zoteroSelected').replace('{count}', String(selected.size))
      const cannot = status && !status.available
      const details = !running && job?.phase === 'done' ? [
        [t('setZoteroErrors'), job.errors || [], 'message', err],
        [t('setZoteroSkipped'), job.skipped || [], 'reason', meta],
      ] : []
      const close = () => { if (!locked) onClose() }

      return h('dialog', {
        ref: dialogRef, 'aria-label': t('zoteroDlgTitle'), 'data-dpr-zotero-dialog': '',
        onCancel: (e) => { e.preventDefault(); close() },
        style: { boxSizing: 'border-box', width: '560px', maxWidth: 'calc(100vw - 24px)', maxHeight: 'calc(100dvh - 24px)', padding: 0, border, borderRadius: '14px', boxShadow: '0 12px 36px #0004', background: 'var(--dsw-alias-bg-layer-1, #fff)', color: 'var(--dsw-alias-label-primary, #24292f)' },
      },
        h('style', null, '[data-dpr-zotero-dialog]::backdrop{background:#0007} [data-dpr-zotero-dialog] button:disabled{opacity:.55}'),
        h('header', { style: { ...row, justifyContent: 'space-between', padding: '14px 18px', borderBottom: border } },
          h('strong', { style: { fontSize: '15px' } }, t('zoteroDlgTitle')),
          h('button', { type: 'button', style: button, disabled: locked, onClick: close }, t('zoteroClose'))),
        h('div', { style: { display: 'grid', gap: '14px', padding: '14px 18px', maxHeight: 'min(64vh, calc(100dvh - 135px))', overflowY: 'auto' } },
          busy === 'check' || busy === 'collections' ? h('p', { role: 'status', style: meta }, t(busy === 'check' ? 'zoteroCheckingDlg' : 'zoteroLoadingCollections')) : null,
          cannot ? h('div', { style: section },
            h('strong', null, t('zoteroCannot')),
            status.code === 'not-running' || status.code === 'local-api-disabled'
              ? h('div', { style: meta }, h('div', null, t('zoteroStepRun')), h('div', null, t('zoteroStepEnable')))
              : h('p', { style: err }, status.error)) : null,
          job?.phase || busy === 'import' ? h('div', { style: { ...section, border, borderRadius: '8px', padding: '9px 11px' }, 'data-dpr-zotero-progress': '' },
            h('p', { role: 'status', style: job?.phase === 'error' ? err : meta }, running || busy === 'import'
              ? t(job?.phase === 'collect' ? 'zoteroCollecting' : 'setZoteroImporting') + (job?.total ? ` ${job.done}/${job.total}` : '')
              : job?.phase === 'done'
                ? t('zoteroImportDoneCounts').replace('{imported}', job.imported).replace('{skipped}', job.skipped.length).replace('{failed}', job.errors.length)
                : job?.error),
            running ? h('progress', { 'aria-label': t('setZoteroImporting'), style: { width: '100%' }, ...(job.total > 0 ? { max: job.total, value: job.done } : {}) }) : null,
            running && job.current ? h('p', { style: meta }, job.current) : null,
            pollError ? h('p', { role: 'status', style: err }, t('zoteroPollError')) : null,
            details.filter(([, items]) => items.length).map(([label, items, field, style]) => h('details', { key: field },
              h('summary', { style }, `${label} · ${items.length}`),
              h('ul', { style: { ...style, marginBlock: '4px', paddingInlineStart: '20px' } }, items.map((x, i) => h('li', { key: i }, `${x.title}: ${x[field]}`)))))) : null,
          ready ? h('div', { style: section },
            h('p', { style: meta }, t('zoteroReady').replace('{version}', status.version || '')),
            mode ? h('div', { style: { ...section, gap: '4px', border, borderRadius: '8px', padding: '9px 11px' } },
              h('strong', { style: { fontSize: '12px' } }, t('zoteroModeLine').replace('{mode}', zoteroModeLabel(mode))),
              h('p', { style: meta }, zoteroModeHint(mode))) : null,
            flat.length ? h('div', { style: section },
              h('div', { style: row },
                h('strong', { style: { flex: 1, fontSize: '12px' } }, t('setZoteroCollections')),
                h('button', { type: 'button', style: button, disabled: locked, onClick: () => setSelected(new Set(flat.map((c) => c.key))) }, t('zoteroSelectAll')),
                h('button', { type: 'button', style: button, disabled: locked || !selected.size, onClick: () => setSelected(new Set()) }, t('zoteroClearSelection'))),
              h('div', { style: { maxHeight: '27vh', overflowY: 'auto', border, borderRadius: '8px', padding: '4px 8px' } }, flat.map((c) => h('label', {
                key: c.key, style: { display: 'flex', alignItems: 'center', gap: '8px', minHeight: '30px', paddingInlineStart: Math.min(c.depth, 10) * 12, fontSize: '12.5px' },
              }, h('input', { type: 'checkbox', disabled: locked, checked: selected.has(c.key), onChange: (e) => {
                const isChecked = e.target.checked
                setSelected((prev) => { const next = new Set(prev); if (isChecked) next.add(c.key); else next.delete(c.key); return next })
              } }), h('span', { title: c.name, style: { flex: 1, minWidth: 0, overflowWrap: 'anywhere' } }, c.name), h('span', { style: meta }, c.numItems)))))
              : h('p', { style: meta }, t('setZoteroNoCollections')),
            h('label', { style: { ...row, fontSize: '12.5px' } }, h('input', { type: 'checkbox', disabled: locked, checked: includeUnfiled, onChange: (e) => setIncludeUnfiled(e.target.checked) }), t('setZoteroUnfiled')),
            h('label', { style: { ...row, fontSize: '12.5px' } }, h('input', { type: 'checkbox', disabled: locked, checked: includeDetails, onChange: e => setIncludeDetails(e.target.checked) }),
              t('includeZoteroDetails')),
            h('p', { style: meta }, t('zoteroCostNote'))) : null,
          error ? h('p', { style: err, role: 'alert' }, error) : null),
        h('footer', { style: { ...row, padding: '12px 18px', borderTop: border } },
          h('span', { style: { ...meta, flex: 1 }, role: 'status' }, ready ? checked + (includeUnfiled ? ` · ${t('setZoteroUnfiled')}` : '') : ''),
          !locked && !busy ? h('button', { type: 'button', style: button, onClick: detect, 'data-dpr-zotero-retry': '' }, t(ready ? 'setZoteroRefresh' : 'zoteroRetry')) : null,
          ready ? h('button', { type: 'button', style: primary, disabled: Boolean(busy) || running || (!selected.size && !includeUnfiled), onClick: start, 'data-dpr-zotero-do-import': '' }, t(locked ? 'setZoteroImporting' : 'setZoteroImport')) : null),
      )
    }

    function TrashDialog({ initial, onData, onChanged, onClose }) {
      const [data, setData] = useState(initial)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [confirm, setConfirm] = useState(null) // { kind: 'purge', item } | { kind: 'empty' }
      const busyRef = useRef(false)
      const items = Array.isArray(data?.items) ? data.items : []
      // 清单以服务端为准：打开面板时现拉一次（角标那份可能已经旧了）。
      // mutated = 刚动过盘：让侧栏树跟着刷新（恢复回来的文献要出现在树上）。
      const reload = async (mutated) => {
        try {
          const d = await api('/library/trash')
          setData(d)
          onData(d)
        } catch (e) {
          setData(null)
          onData(null)
          setError(t('trashLoadFail') + '：' + ((e && e.message) || e))
        }
        if (mutated) onChanged()
      }
      useEffect(() => { void reload(false) }, [])
      // Esc 关面板：必须监听 document——请求进行中按钮会置灰，焦点随之丢回 body，
      // 只挂在遮罩层上的 onKeyDown 那时接不到按键。确认框开着时 Esc 只取消这一步，不关整个面板。
      const confirmRef = useRef(null)
      confirmRef.current = confirm
      useEffect(() => {
        const onKey = (e) => {
          if (e.key !== 'Escape') return
          e.preventDefault()
          if (confirmRef.current) setConfirm(null)
          else onClose()
        }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [onClose])
      // 一次只跑一个请求：进行中把所有按钮置灰，避免连点把同一个条目恢复/删除两次
      const run = async (fn) => {
        if (busyRef.current) return
        busyRef.current = true
        setBusy(true)
        setError('')
        try { await fn() } catch (e) { setError((e && e.message) || String(e)) } finally { busyRef.current = false; setBusy(false) }
      }
      const restore = (item) => run(async () => {
        const r = await api('/library/trash/restore', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: item.id }) })
        let msg = item.topicFolder ? t('trashWholeRestored').replace('{topic}', r.topic)
          : t('trashRestoreDone').replace('{name}', item.kind === 'paper' ? item.name : t('trashOtherShort')).replace('{topic}', r.topic)
        if (r.topicRecreated && !item.topicFolder) msg += t('trashTopicRecreated').replace('{topic}', r.topic)
        if (r.sessions && r.sessions.total > 0) msg += ' · ' + t('trashRestoreSessions').replace('{n}', String(r.sessions.total))
        toast(msg)
        await reload(true)
      })
      // 下面两个只作为确认框的 onConfirm 出现（见本组件 return 末尾），不许挂到行内按钮上
      const doPurge = () => run(async () => {
        const c = confirm
        setConfirm(null)
        if (!c || c.kind !== 'purge') return
        await api('/library/trash/purge', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: c.item.id }) })
        toast(t('trashPurgeDone').replace('{name}', trashTitleOf(c.item)))
        await reload(true)
      })
      const doEmpty = () => run(async () => {
        setConfirm(null)
        const r = await api('/library/trash/empty', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirm: 'empty-trash' }) })
        toast(r && r.failed && r.failed.length > 0 ? t('trashEmptyPartial').replace('{n}', String(r.failed.length)) : t('trashEmptyDone'))
        await reload(true)
      })
      const row = (item, index) => {
        const title = trashTitleOf(item)
        const meta = [
          item.topic !== null ? t('trashItemTopic').replace('{topic}', item.topic) : '',
          t('trashItemFiles').replace('{n}', String(item.files)),
          trashBytes(item.totalBytes || 0),
          item.deletedAt ? t('trashDeletedAt').replace('{time}', trashTime(item.deletedAt)) : '',
        ].filter(Boolean).join(' · ')
        const reason = item.blocked ? trashReasonOf(item) : ''
        return h('div', { key: item.id, style: TR.row, 'data-dpr-trash-item': item.id },
          h('span', { 'aria-hidden': true, style: { flex: 'none', color: 'var(--dsw-alias-label-tertiary, #8c959f)' } }, h(LibraryIcon, { name: item.kind === 'paper' ? 'paper' : 'folder', size: 15 })),
          h('div', { style: TR.rowBody },
            h('div', { style: TR.rowTitle, title }, title),
            h('div', { style: TR.rowMeta, title: meta }, meta),
            reason ? h('div', { style: TR.rowWarn }, reason) : null),
          h('button', {
            type: 'button', style: TR.mini, disabled: busy || !!item.blocked, autoFocus: index === 0 && !item.blocked,
            title: reason || undefined, 'data-dpr-act': 'restore', onClick: () => restore(item),
          }, t('trashRestore')),
          h('button', {
            type: 'button', style: { ...TR.mini, ...TR.miniDanger }, disabled: busy, autoFocus: index === 0 && !!item.blocked,
            'data-dpr-act': 'purge', onClick: () => setConfirm({ kind: 'purge', item }),
          }, t('trashPurge')))
      }
      const failed = data === null
      return h(React.Fragment, null,
        h('div', {
          style: { position: 'fixed', inset: 0, zIndex: 99999, background: 'rgba(0,0,0,.35)', display: 'flex', alignItems: 'center', justifyContent: 'center', font: 'inherit' },
          onClick: onClose,
        }, h('div', {
          role: 'dialog', 'aria-label': t('trashTitle'), 'data-dpr-trash-dialog': '',
          style: { width: '560px', maxWidth: '92vw', maxHeight: '80vh', display: 'flex', flexDirection: 'column', boxSizing: 'border-box', padding: '16px', borderRadius: '10px', boxShadow: '0 8px 30px rgba(0,0,0,.3)', background: 'var(--dsw-alias-bg-layer-1, #ffffff)', color: 'var(--dsw-alias-label-primary, #24292f)' },
          onClick: (e) => e.stopPropagation(),
        },
          h('div', { style: { fontSize: '13px', fontWeight: 600 } }, t('trashTitle')),
          h('div', { style: { marginTop: '6px', fontSize: '12px', lineHeight: 1.6, color: 'var(--dsw-alias-label-secondary, #656d76)' } }, t('trashHint')),
          error ? h('div', { role: 'alert', 'data-dpr-trash-error': '', style: TR.error }, error) : null,
          h('div', { style: { flex: '1 1 auto', minHeight: 0, overflowY: 'auto', marginTop: '4px' } },
            failed ? null
              : items.length === 0
                ? h('div', { style: { padding: '18px 4px', fontSize: '12.5px', color: 'var(--dsw-alias-label-secondary, #656d76)', textAlign: 'center' } }, t('trashEmpty'))
                : items.map(row)),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', justifyContent: 'space-between', marginTop: '12px', flex: 'none' } },
            h('span', { style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary, #656d76)' } },
              failed ? '' : t('trashSummary').replace('{n}', String(items.length)).replace('{size}', trashBytes(data.totalBytes || 0))),
            h('span', { style: { display: 'flex', gap: '8px' } },
              items.length > 0
                ? h('button', { type: 'button', style: { ...S.btnGhost, ...TR.miniDanger }, disabled: busy, 'data-dpr-act': 'empty', onClick: () => setConfirm({ kind: 'empty' }) }, t('trashEmptyAll'))
                : null,
              h('button', { type: 'button', style: S.btnGhost, onClick: onClose }, t('trashClose')))))),
        // 彻底删除 / 清空：不可逆 ⇒ 页内确认框（后挂到 body ⇒ 叠在面板之上）
        confirm && createPortal(
          h(ConfirmDelete, {
            destructive: true,
            title: confirm.kind === 'empty' ? t('trashEmptyConfirmTitle') : t('trashPurgeConfirmTitle').replace('{name}', trashTitleOf(confirm.item)),
            body: confirm.kind === 'empty'
              ? t('trashEmptyConfirmBody').replace('{n}', String(items.length)).replace('{size}', trashBytes((data && data.totalBytes) || 0))
              : t('trashPurgeConfirmBody'),
            confirmText: confirm.kind === 'empty' ? t('trashEmptyAll') : t('trashPurge'),
            cancelText: t('cancel'),
            onConfirm: confirm.kind === 'empty' ? doEmpty : doPurge,
            onCancel: () => setConfirm(null),
          }),
          document.body))
    }

    function BatchTranslateDialog({ papers, libraryId, onClose }) {
      const dialog = useRef(null)
      useEffect(() => {
        const trigger = document.activeElement
        dialog.current?.focus()
        return () => { if (trigger?.isConnected) trigger.focus() }
      }, [])
      const [state, setState] = useState({ rows: [], recent: [] })
      const [available, setAvailable] = useState(null)
      const [selected, setSelected] = useState([])
      const [endpoints, setEndpoints] = useState([])
      const [endpoint, setEndpoint] = useState('')
      const [message, setMessage] = useState('')
      const [pending, setPending] = useState(false)
      const [tab, setTab] = useState('pick')
      const requestId = useRef(0)
      const key = p => JSON.stringify([p.topic, p.name])
      const english = t('batchTranslate') === 'Batch translate'
      const tr = (cn, en) => english ? en : cn
      const names = {
        waiting: tr('排队中', 'Queued'), running: tr('翻译中', 'Translating'),
        warming: tr('分析版面', 'Analyzing layout'), ready: tr('版面就绪', 'Layout ready'),
        done: tr('已完成', 'Done'), skipped: tr('已跳过', 'Skipped'), failed: tr('失败', 'Failed'),
      }
      const request = async (action, body = {}) => {
        const id = ++requestId.current
        const result = await api('/zh/queue', { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action, libraryId, ...body }) })
        if (id !== requestId.current) return
        setState(result)
        if (result.available) setAvailable(result.available.map(key))
        else if (state.recent[0]?.finishedAt !== result.recent[0]?.finishedAt ||
            (state.active?.length && !result.active?.length)) {
          await request('list')
        }
        if (action === 'add') {
          if (result.added) {
            const sent = new Set(body.papers.map(key))
            setSelected(prev=>prev.filter(k=>!sent.has(k)))
            setRetry(null)
            setTab('tasks')
          }
          setMessage(result.added ? tr('已加入队列 ', 'Added to queue: ') + result.added :
            tr('未加入文档，请检查译文、队列或模型状态','Nothing added. Check translations, queue or model.'))
        }
      }
      useEffect(() => {
        request('list').catch(e => setMessage(e.message))
        api('/translate/config').then(config => {
          const choices = config.endpoints.filter(e => e.complete)
          setEndpoints(choices)
          setEndpoint(choices.find(e => e.id === config.activeId)?.id || choices[0]?.id || '')
        }).catch(e => setMessage(e.message))
      }, [])
      useEffect(() => {
        if (pending || !available || (!state.rows.length && !state.active?.length && tab!=='tasks')) return
        const timer = setTimeout(() => request('status').catch(e => {
          setMessage(e.message)
          setState(prev => ({ ...prev }))
        }), 2200)
        return () => clearTimeout(timer)
      }, [state, pending, tab, available])
      const act = async (action, body) => {
        setPending(true)
        setMessage('')
        try { await request(action, body) }
        catch (e) { setMessage(e.message) }
        finally { setPending(false) }
      }
      const batchStyle = `
.dpr-batch-backdrop{position:fixed;inset:0;z-index:99999;display:grid;place-items:center;background:rgba(12,16,23,.38)}
.dpr-batch{--surface:var(--dsw-alias-bg-layer-1,#fff);--fg:var(--dsw-alias-label-primary,#20242b);--muted:var(--dsw-alias-label-secondary,#636c78);--edge:color-mix(in srgb,var(--fg) 12%,transparent);--wash:color-mix(in srgb,var(--fg) 5%,transparent);--accent:var(--dsw-alias-label-action-primary,#2670db);background:var(--surface);color:var(--fg);font-size:13px;line-height:1.5;display:flex;flex-direction:column;gap:14px;width:min(640px,95vw);height:min(600px,92vh);padding:18px 22px;border-radius:16px;box-shadow:0 16px 65px #0003;outline:none;overflow:auto}
.dpr-batch,.dpr-batch *{box-sizing:border-box}
.dpr-batch :is(button,select,input){font:inherit;color:inherit;background:transparent;border:none;min-width:0;margin:0}
.dpr-batch :is(button,select,.bc-search){display:inline-flex;align-items:center;justify-content:center;gap:8px;padding:0 10px;min-height:32px;border-radius:8px;cursor:pointer}
.dpr-batch :is(select,.bc-search){border:1px solid var(--edge);max-width:40%;background:var(--surface)}
.dpr-batch option{background:var(--surface);color:var(--fg)}
.dpr-batch .bc-search{flex:1;max-width:none;min-width:0;color:var(--muted);cursor:text}
.dpr-batch .bc-search input{flex:1;outline:none;color:var(--fg);padding:0}
.dpr-batch input[type=checkbox]{appearance:auto;accent-color:#3578ed;width:15px;height:15px;cursor:pointer;flex:none}
.dpr-batch :is(button,summary,select):focus-visible,.dpr-batch .bc-search:focus-within{outline:2px solid #548cf3;outline-offset:-2px}
.dpr-batch button:hover:enabled,.dpr-batch .bc-item:hover,.dpr-batch summary:hover{background:var(--wash)}
.dpr-batch button:disabled{opacity:.55;cursor:default}
.dpr-batch .bc-icon{width:30px;min-height:30px;padding:0;color:var(--muted)}
.dpr-batch .bc-heading{font-size:17px}
.dpr-batch [role=tablist]{display:flex;gap:4px;background:var(--wash);padding:4px;border-radius:10px}
.dpr-batch [role=tab]{flex:1;color:var(--muted);white-space:nowrap}
.dpr-batch [role=tab] span{font-size:11px;font-weight:500;background:var(--wash);padding:0 6px;border-radius:8px}
.dpr-batch [role=tab][aria-selected=true],.dpr-batch [role=tab][aria-selected=true]:hover:enabled{background:var(--surface);box-shadow:0 1px 4px #0002;color:var(--fg);font-weight:600}
.dpr-batch section{display:flex;flex-direction:column;min-height:0;flex:1;gap:10px}
.dpr-batch .bc-scroll{overflow:auto;flex:1;min-height:75px;scrollbar-width:thin;overscroll-behavior:contain}
.dpr-batch :is(.bc-row,.bc-item,label){display:flex;align-items:center;gap:10px;min-width:0}
.dpr-batch :is(.bc-grow,.bc-title,.bc-model){flex:1;min-width:0;max-width:none}
.dpr-batch .bc-head{padding:0 9px 5px;border-bottom:1px solid var(--edge);min-height:36px}
.dpr-batch label,.dpr-batch summary{cursor:pointer}
.dpr-batch .bc-item{padding:5px 9px;border-radius:7px;min-height:35px;margin-bottom:2px}
.dpr-batch [data-picked=true]{background:rgba(65,131,245,.09)}
.dpr-batch :is(.bc-muted,.bc-topic,[role=status]){color:var(--muted);font-size:12px}
.dpr-batch :is(.bc-title,.bc-topic){white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dpr-batch .bc-topic{max-width:24%}
.dpr-batch footer{border-top:1px solid var(--edge);padding-top:12px;display:grid;gap:10px}
.dpr-batch .bc-primary{background:#2469dc;color:white;font-weight:600;padding:0 16px;min-height:35px}
.dpr-batch .bc-primary:enabled:hover{background:#1758c4}
.dpr-batch .bc-link{color:var(--accent)}
.dpr-batch .bc-options{position:relative}
.dpr-batch .bc-menu{position:absolute;right:0;top:100%;z-index:1;background:var(--surface);border:1px solid var(--edge);padding:4px;box-shadow:0 6px 18px #0002;border-radius:10px;white-space:nowrap}
.dpr-batch .bc-danger{color:#db4848}
.dpr-batch article{padding:14px;display:grid;gap:7px;border:1px solid var(--edge);border-radius:11px;margin-bottom:10px;overflow-wrap:anywhere;grid-template-columns:minmax(0,1fr)}
.dpr-batch article .bc-title{font-weight:600}
.dpr-batch progress{width:100%;height:7px;accent-color:#3477eb;border:0;border-radius:8px;overflow:hidden}
.dpr-batch progress::-webkit-progress-bar{background:var(--wash)}
.dpr-batch progress::-webkit-progress-value{background:#3477eb;border-radius:8px}
.dpr-batch .bc-ahead{color:var(--muted);font-size:12px}
.dpr-batch .bc-grip{cursor:grab;padding:0;width:20px;color:var(--muted)}
.dpr-batch [data-over=yes]{box-shadow:inset 0 0 0 2px #4688f5}
.dpr-batch .bc-sub,.dpr-batch summary{padding:9px 6px;font-weight:600}
.dpr-batch .bc-sub{display:block}
.dpr-batch details{border-top:1px solid var(--edge)}
.dpr-batch .bc-empty{display:grid;justify-items:center;gap:10px;margin:40px 0;color:var(--muted)}
@media(max-width:440px){.dpr-batch{padding:12px;gap:9px}.dpr-batch :is(.bc-row,.bc-item){gap:5px}.dpr-batch [role=tab]{padding:0 4px}.dpr-batch details .bc-topic{display:none}}
`
      const [filter, setFilter] = useState('')
      const [topic, setTopic] = useState('')
      const [menu, setMenu] = useState(false)
      const [retry, setRetry] = useState(null)
      const [clearing, setClearing] = useState(false)
      const drag = useRef(null)
      const active = state.active || state.rows.filter(p => p.state === 'running')
      const waiting = state.rows.filter(p => p.state !== 'running')
      const eligible = new Set(available || [])
      for (const p of [...state.rows, ...active]) eligible.delete(key(p))
      const candidates = papers.filter(p => eligible.has(key(p)))
      const checked = new Set(selected)
      const refOf = ({topic,name}) => ({topic,name})
      const chosen = candidates.filter(p => checked.has(key(p))).map(refOf)
      const matches = candidates.filter(p => (!topic || p.topic === topic) &&
        p.name.toLowerCase().includes(filter.trim().toLowerCase()))
      const count = matches.filter(p => checked.has(key(p))).length
      const toggle = (rows, on) => {
        const next = new Set(selected)
        for (const p of rows) on ? next.add(key(p)) : next.delete(key(p))
        setSelected([...next])
      }
      const model = endpoints.find(e => e.id === endpoint)?.model
      const send = rows => act('add', { papers: rows.map(refOf), endpointId:endpoint, model })
      const reorder = (from, to) => {
        if (pending || from < 0 || to < 0 || to >= waiting.length || from === to) return
        const order = waiting.map(refOf)
        order.splice(to, 0, order.splice(from,1)[0])
        act('reorder', { papers:order })
      }
      const icon = (name, size=16) => h(LibraryIcon,{name,size})
      const row = (...children) => h('div',{className:'bc-row'}, ...children)
      const title = p => h('span',{className:'bc-title',title:[p.topic,p.name].filter(Boolean).join(' / ')},p.name)
      const muted = text => h('span',{className:'bc-muted'},text)
      const button = (label, click, disabled=false, cls='', symbol) => h('button',{
        type:'button', className:cls, onClick:click, disabled:disabled || pending, title:label, 'aria-label':label,
      }, symbol ? icon(symbol) : label)
      const selectModel = () => h('select',{'aria-label':tr('翻译模型','Translation model'),value:endpoint,
        onChange:e=>setEndpoint(e.target.value),className:'bc-model', disabled:pending},
        endpoints.length ? endpoints.map(e=>h('option',{key:e.id,value:e.id},
          [e.label || e.providerName || e.provider,e.model].filter(Boolean).join(' · '))) :
          h('option',{value:''},tr('请先配置翻译模型','Configure a model first')))
      const fee = tr('所选文档将发送给所选模型，可能产生费用。','Selected documents are sent to the model. Charges may apply.')
      const empty = text => h('div',{className:'bc-empty'},icon('paper',26),text)
      const pick = () => h('section',{role:'tabpanel','aria-labelledby':'bc-pick',id:'bc-pick-panel'},
        row(h('label',{className:'bc-search'},icon('search'),h('input',{type:'search',value:filter,
          placeholder:tr('搜索文档名称','Search documents'),'aria-label':tr('搜索文档名称','Search documents'),
          onChange:e=>setFilter(e.target.value)})),
          h('select',{value:topic,'aria-label':tr('专题','Topic'),onChange:e=>setTopic(e.target.value)},
            h('option',{value:''},tr('全部专题','All topics')),
            ...[...new Set(papers.map(p=>p.topic).filter(Boolean))].map(x=>h('option',{key:x,value:x},x)))),
        h('div',{className:'bc-row bc-head'},
          h('label',{className:'bc-grow'},h('input',{type:'checkbox',checked:!!count && count===matches.length,
            ref:el=>{if(el) el.indeterminate=count>0 && count<matches.length},disabled:!matches.length || pending,
            onChange:e=>toggle(matches,e.target.checked)}),tr('全选未译','Select all matches')+' · '+matches.length),
          chosen.length ? button(tr('已选 '+chosen.length+' 篇 ×','Clear '+chosen.length+' selected'),()=>setSelected([]),false,'bc-link') :
            muted(tr('已选 0 篇','0 selected'))),
        h('div',{className:'bc-scroll',key:topic+':'+filter}, matches.length ? matches.map(p=>
          h('label',{key:key(p),className:'bc-item','data-picked':checked.has(key(p))},
            h('input',{type:'checkbox',checked:checked.has(key(p)),disabled:pending,onChange:e=>toggle([p],e.target.checked)}),
            title(p), h('span',{className:'bc-topic',title:p.topic},p.topic))) :
          empty(available===null ? tr('正在读取文献库…','Loading…') : tr('当前筛选下没有可加入的文档','No available documents match'))),
        h('footer',null,muted(chosen.length>1000 ? tr('一次最多加入 1000 篇','Select up to 1,000 documents') : fee),
          row(selectModel(),button(tr('加入队列','Add to queue')+' ('+chosen.length+')',()=>send(chosen),
            !model || !chosen.length || chosen.length>1000,'bc-primary'))))
      const runningCard = p => {
        const percent = Number.isFinite(p.overall) ? Math.min(100,Math.max(0,Math.round(p.overall))) : null
        const job = state.rows.find(j=>j.state==='running' && key(j)===key(p))
        const models = p.lanes?.length ? p.lanes.map(l=>l.model+' · '+(l.disabled ? tr('已停用','Disabled') :
          tr((l.active ?? 0)+' 在途',(l.active ?? 0)+' active'))).join('   /   ') : p.model || job?.model
        return h('article',{key:key(p)},row(icon('paper'),title(p),h('b',null,percent===null ? names.running : percent+'%')),
          h('progress',{max:100,value:percent ?? undefined,'aria-label':p.name}),
          h('div',null,p.phase || (job && state.phase) || names.running),
          p.ahead && h('div',{className:'bc-ahead'},p.ahead),models && muted(models))
      }
      const queuedRow = (p,i) => h('div',{className:'bc-item',key:key(p),
        onDragOver:e=>{if(drag.current){e.preventDefault(); e.dataTransfer.dropEffect='move';e.currentTarget.dataset.over='yes'}},
        onDragLeave:e=>{delete e.currentTarget.dataset.over},
        onDrop:e=>{
          e.preventDefault();delete e.currentTarget.dataset.over
          if(drag.current) reorder(waiting.findIndex(j=>key(j)===drag.current),i)
          drag.current=null
        }},
        h('button',{type:'button',draggable:!pending,disabled:pending,className:'bc-grip',
          title:tr('拖动或用上下键排序','Drag or use arrow keys to reorder'),'aria-label':tr('排序 ','Reorder ')+p.name,
          onKeyDown:e=>{if(['ArrowUp','ArrowDown'].includes(e.key)){e.preventDefault();reorder(i,i+(e.key==='ArrowUp'?-1:1))}},
          onDragStart:e=>{drag.current=key(p); e.dataTransfer.setData('text/plain',String(i));e.dataTransfer.effectAllowed='move'},
          onDragEnd:()=>{drag.current=null;dialog.current?.querySelectorAll('[data-over]').forEach(el=>delete el.dataset.over)}},icon('grip')),
        title(p),muted([names[p.state],p.progress].filter(Boolean).join(' ')),
        button(tr('移除 ','Remove ')+p.name,()=>act('remove',{papers:[refOf(p)]}),false,'bc-icon','clear'))
      const history = kind => {
        const rows = state.recent.filter(p=>p.state===kind)
        return rows.length>0 && h('details',{key:kind},
          h('summary',null,names[kind]+' · '+rows.length),
          ...rows.map(p=>h('div',{className:'bc-item',key:key(p)},title(p),
            h('span',{className:'bc-topic',title:p.model},p.model),
            muted(new Date(p.finishedAt).toLocaleDateString()),
            kind==='failed' && button(tr('重试','Retry'),()=>{setRetry(p);setMenu(false);setClearing(false)},false,'bc-link'))))
      }
      const queue = () => h('section',{role:'tabpanel','aria-labelledby':'bc-tasks',id:'bc-tasks-panel'},
        h('div',{className:'bc-row bc-controls'},
          h('strong',{className:'bc-grow'},state.paused ? tr('后续已暂停','Queue paused') :
            tr('正在翻译','Translating')+' · '+active.length),
          (waiting.length>0 || state.paused) && button(state.paused ? tr('继续队列','Resume') : tr('暂停后续','Pause next'),
            ()=>act(state.paused?'resume':'pause')),
          waiting.length>0 && h('div',{className:'bc-options',onBlur:e=>{if(!e.currentTarget.contains(e.relatedTarget)) setMenu(false)}},
            button(tr('更多队列操作','More queue actions'),()=>setMenu(!menu),false,'bc-icon','more'),
            menu && h('div',{className:'bc-menu'},button(tr('清空等待','Clear waiting'),()=>{
              setMenu(false)
              setRetry(null)
              setClearing(true)
            },false,'bc-danger')))),
        clearing && waiting.length>0 && h('article',{role:'alert'},
          tr('移除等待中的 '+waiting.length+' 篇文档？当前翻译会继续。','Remove all waiting documents? Active translations will continue.'),
          row(button(tr('取消','Cancel'),()=>setClearing(false)),
            button(tr('确认清空','Confirm removal'),()=>{setClearing(false);act('clear')},false,'bc-danger'))),
        retry && h('article',null,row(title(retry),button(tr('取消重试','Cancel retry'),()=>setRetry(null),false,'bc-icon','clear')),
          muted(fee),row(selectModel(),button(tr('确认重试','Confirm retry'),()=>send([retry]),!model,'bc-primary'))),
        h('div',{className:'bc-scroll'},
          ...active.map(runningCard),
          waiting.length>0 && h('strong',{className:'bc-sub'},tr('等待翻译','Waiting')+' · '+waiting.length),
          ...waiting.map(queuedRow),
          !active.length && !waiting.length && empty(tr('暂无进行中的翻译','No active translations')),
          ...['failed','done','skipped'].map(history)),
        h('footer',null,muted(tr('关闭窗口后翻译会继续。重启 DSH 后，点击「继续队列」恢复等待任务。',
          'Closing this dialog keeps translations running. After restarting DSH, resume the queue manually.'))))
      const switchTo = next => {setTab(next);setMenu(false);setClearing(false);setMessage('')}
      const tabButton = (id, label, number) => h('button',{type:'button',role:'tab',id:'bc-'+id,
        'aria-controls':'bc-'+id+'-panel','aria-selected':tab===id,tabIndex:tab===id ? 0 : -1,
        onClick:()=>switchTo(id),onKeyDown:e=>{
          if(!['ArrowLeft','ArrowRight'].includes(e.key)) return
          e.preventDefault()
          const next = id==='pick'?'tasks':'pick'
          switchTo(next)
          dialog.current.querySelector('#bc-'+next).focus()
        }},label,h('span',null,number))
      const keys = e => {
        if(e.key==='Escape'){
          e.stopPropagation()
          if(menu) setMenu(false)
          else if(clearing) setClearing(false)
          else if(retry && tab==='tasks') setRetry(null)
          else onClose()
        }
        if(e.key==='Tab'){
          const items = [...dialog.current.querySelectorAll('button:not(:disabled),input:not(:disabled),select:not(:disabled),summary')]
            .filter(el=>el.tabIndex>=0 && el.getClientRects().length)
          const first=items[0],last=items[items.length-1]
          if(e.shiftKey && (e.target===first || e.target===dialog.current)){e.preventDefault();last?.focus()}
          else if(!e.shiftKey && e.target===last){e.preventDefault();first?.focus()}
        }
      }
      return h('div',{className:'dpr-batch-backdrop',onClick:onClose,onKeyDown:keys},
        h('style',null,batchStyle),
        h('div',{role:'dialog',ref:dialog,tabIndex:-1,'aria-label':t('batchTranslate'),'aria-modal':true,
          className:'dpr-batch',onClick:e=>e.stopPropagation()},
          row(h('strong',{className:'bc-grow bc-heading'},t('batchTranslate')),
            button(tr('关闭','Close'),onClose,false,'bc-icon','clear')),
          h('div',{role:'tablist','aria-label':t('batchTranslate')},
            tabButton('pick',tr('选择文档','Documents'),candidates.length),
            tabButton('tasks',tr('翻译队列','Queue'),active.length+waiting.length)),
          message && h('div',{role:'status'},message),
          tab==='pick'?pick():queue()))
    }
    function LibraryTree(props) {
      const { layout, uiWorkspace, sidebarRight, wide, expandSidebar } = props
      const [lib, setLib] = useState(null)
      const attachmentInput = useRef(null)
      const attachmentTarget = useRef(null)
      const [closed, setClosed] = useState(() => dprStoredObject('dpr.treeClosed') || {})
      /* 折叠态：键从「专题名」升级为「专题路径」（含 `/`，方案 §B2.3）。
         一级专题的历史键就是「专题名」＝路径本身，所以旧数据天然兼容（无需额外映射）。
         默认：一级展开（现状不变）、子专题折叠（避免深层树一次铺开）。 */
      const collapsedOf = (path, depth) => (Object.prototype.hasOwnProperty.call(closed, path) ? !!closed[path] : depth > 0)
      const [cur, setCur] = useState(dprLastPaper)
      const fileInput = React.useRef(null)
      const uploadTopic = React.useRef('')
      const uploadBusy = useRef(false)
      const [uploadStatus, setUploadStatus] = useState(null)
      const orderKey = 'dpr.paperOrder.v1.' + JSON.stringify(lib?.dataDir || lib?.storage?.dir || '')
      const [orderRevision, bumpOrders] = useState(0)
      const sortKey = 'dpr.paperSort.v1.' + JSON.stringify(lib?.dataDir || lib?.storage?.dir || '')
      const sortMode = React.useMemo(() => dprReadSort(sortKey), [sortKey, orderRevision])
      const changeSort = mode => {
        if (mode === sortMode) return
        try {
          localStorage.setItem(sortKey, mode)
          bumpOrders(n => n + 1)
          if (treeRef.current?.firstElementChild) treeRef.current.firstElementChild.scrollTop = 0
        } catch { toast(t('orderFailed')) }
      }
      const orders = React.useMemo(() => dprReadOrders(orderKey), [orderKey, lib, orderRevision])
      useEffect(() => {
        const onOrder = e => { if (e.key === orderKey || e.key === sortKey || e.key == null) bumpOrders(n => n + 1) }
        window.addEventListener('storage', onOrder)
        return () => window.removeEventListener('storage', onOrder)
      }, [orderKey, sortKey])
      const saveOrders = useCallback(change => {
        const next = dprReadOrders(orderKey)
        const before = JSON.stringify(Object.fromEntries(next))
        if (change(next) === false) return
        const value = JSON.stringify(Object.fromEntries(next))
        if (value === before) return
        try {
          localStorage.setItem(orderKey, value)
          bumpOrders(n => n + 1)
        } catch { toast(t('orderFailed')) }
      }, [orderKey])


      // 回收站清单（侧栏头部按钮的数量角标）：null = 未加载 / 读取失败 ⇒ 不显示角标。
      // 跟着 refresh 一起拉：删除、恢复、彻底删除之后角标都要立刻对得上。
      const [trash, setTrash] = useState(null)
      const [batchOpen, setBatchOpen] = useState(false)
      const [trashOpen, setTrashOpen] = useState(false)
      const [zoteroOpen, setZoteroOpen] = useState(false)
      const [libraryError, setLibraryError] = useState('')
      const refreshId = useRef(0)
      const selectionId = useRef(0)

      /* ---------- 树的可用高度：每次渲染后自己量 ----------
         说明见顶层 dprTreeAvailableHeight。量的时候做两回「探针」（同一帧内完成，不会闪）：
           ① 把限高临时拿掉——按内容的自然高度读一遍祖先链。这样量出来的结果与当前的限高无关，不会来回抖；
           ② 再把我们收成 0 高读一遍——高度没变的祖先就是硬边界。只看当下的几何分不出「按内容撑开的
              包裹层」和「刚好装下的确定高度容器」（两回都像「没溢出」），得直接测因果。
         探针会让滚动容器暂时「不再可滚」，浏览器趁机把滚动位置清零：内外的 scrollTop 都要先存后还，
         否则每次重渲染（30 秒一次的自动刷新也会）列表都跳回顶部。 */
      const treeRef = useRef(null)
      const [treeMax, setTreeMax] = useState(0) // 0 = 不限高（交给宿主容器去滚）
      const measureTree = useCallback(() => {
        if (document.visibilityState === 'hidden' || Date.now() < readerBusyUntil) return
        const wrap = treeRef.current
        const root = wrap && wrap.parentElement
        if (!wrap || !root) return
        const prev = wrap.style.maxHeight
        const scroller = wrap.firstElementChild // 树本身（真正的滚动容器）
        const keep = scroller ? scroller.scrollTop : 0
        const px = (v) => parseFloat(v) || 0
        const outerScroll = [] // 外层滚动容器在探针期间可能被夹回 0：记下位置，收尾时放回去
        const read = () => {
          const levels = []
          let node = root // 我们在这一层里的那个直接子节点：排在它后面的兄弟，树得给它们让位
          for (let a = root.parentElement; a; a = a.parentElement) {
            let afterBottom = -Infinity
            for (let sib = node.nextElementSibling; sib; sib = sib.nextElementSibling) {
              const sr = sib.getBoundingClientRect()
              if (sr.width === 0 && sr.height === 0) continue
              afterBottom = Math.max(afterBottom, sr.bottom + px(getComputedStyle(sib).marginBottom))
            }
            const s = getComputedStyle(a)
            const r = a.getBoundingClientRect()
            levels.push({
              hasBox: s.display !== 'contents' && (r.width > 0 || r.height > 0), h: r.height, bottom: r.bottom,
              afterBottom, borderB: px(s.borderBottomWidth), padB: px(s.paddingBottom), marginB: px(s.marginBottom),
            })
            node = a
            if (a === document.documentElement) break
          }
          return { levels, treeTop: wrap.getBoundingClientRect().top, rootBottom: root.getBoundingClientRect().bottom }
        }
        const rootStyle = getComputedStyle(root)
        wrap.style.maxHeight = 'none'
        try {
          const natural = read() // 探针①
          for (let a = root.parentElement; a; a = a.parentElement) {
            const oy = getComputedStyle(a).overflowY
            if ((oy === 'auto' || oy === 'scroll') && a.scrollHeight > a.clientHeight + 1) outerScroll.push([a, a.scrollTop])
            if (a === document.documentElement) break
          }
          wrap.style.maxHeight = '0px'
          const collapsed = read() // 探针②
          const next = dprTreeAvailableHeight({
            top: natural.treeTop, rootBottom: natural.rootBottom,
            rootPadBottom: px(rootStyle.paddingBottom), rootMarginBottom: px(rootStyle.marginBottom),
            ancestors: natural.levels.map((l, i) => ({ ...l, collapsedH: collapsed.levels[i] ? collapsed.levels[i].h : NaN })),
          })
          setTreeMax((old) => (old === next ? old : next))
        } finally {
          wrap.style.maxHeight = prev
          if (scroller) scroller.scrollTop = keep
          for (const [el, top] of outerScroll) el.scrollTop = top
        }
      }, [])
      React.useLayoutEffect(measureTree)
      useEffect(() => {
        // 窗口缩放、宿主侧栏改尺寸、宿主往侧栏里增删内容（树顶会挪动）都要重量；合并到下一帧再量
        let raf = 0
        const schedule = () => { if (!raf && document.visibilityState !== 'hidden') raf = requestAnimationFrame(() => { raf = 0; measureTree() }) }
        window.addEventListener('resize', schedule)
        // 兜底：宿主只改样式、不动 DOM 时（既没有重渲染，根和滚动区的尺寸也没变）没有任何事件可听——
        // 实测把一个钉死的高度解除后，限高会停在旧值直到下一次重渲染。页面可见时低频重量，最坏 5 秒自愈。
        const timer = setInterval(() => { if (document.visibilityState !== 'hidden') schedule() }, 5000)
        const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null
        const mo = typeof MutationObserver === 'function' ? new MutationObserver(schedule) : null
        const root = treeRef.current && treeRef.current.parentElement
        if (root && ro) ro.observe(root)
        for (let a = root && root.parentElement; a; a = a.parentElement) {
          if (getComputedStyle(a).overflowY !== 'visible') {
            if (ro) ro.observe(a)
            if (mo && a !== document.body && a !== document.documentElement) mo.observe(a, { childList: true })
            break
          }
          if (a === document.documentElement) break
        }
        return () => {
          window.removeEventListener('resize', schedule)
          clearInterval(timer)
          if (raf) cancelAnimationFrame(raf)
          if (ro) ro.disconnect()
          if (mo) mo.disconnect()
        }
      }, [measureTree, wide])

      const refresh = useCallback(async () => {
        const id = ++refreshId.current
        api('/library/trash').then(data => {
          if (id === refreshId.current) setTrash(data)
        }).catch(() => { if (id === refreshId.current) setTrash(null) })
        try {
          const data = await api('/library')
          if (id !== refreshId.current) return null
          if (data.libraryId !== parseDprSession.libraryId) {
            parseDprSession.paths = new Map()
            parseDprSession.libraryId = data.libraryId
          }
          const nextPaths = new Map()
          for (const p of data.papers || []) {
            if (!p.id) continue
            const old = parseDprSession.paths?.get(p.id)
            if (old && (p.topic !== old.topic || p.name !== old.name)) {
              const last = dprLastPaper()
              migrateLsKeys(old.topic, p.topic, old.name, p.name)
              if (last?.topic === old.topic && last.name === old.name) setCurrentPaper(p.topic, p.name, 0)
              setCur(c => c && c.topic === old.topic && c.name === old.name ? { ...c, topic: p.topic, name: p.name } : c)
            }
            nextPaths.set(p.id, { topic: p.topic, name: p.name })
          }
          parseDprSession.scope = data.sessionScope ?? null
          parseDprSession.paths = nextPaths
          setLib(data)
          setLibraryError('')
          return data
        } catch (e) {
          if (id === refreshId.current) setLibraryError(e.message || String(e))
          return null
        }
      }, [])
      useEffect(() => {
        const visibleRefresh = () => { if (document.visibilityState !== 'hidden') refresh() }
        visibleRefresh()
        const timer = setInterval(visibleRefresh, 30000)
        window.addEventListener('dpr:library-imported', refresh)
        document.addEventListener('visibilitychange', visibleRefresh)
        return () => {
          ++refreshId.current
          ++selectionId.current
          clearInterval(timer)
          window.removeEventListener('dpr:library-imported', refresh)
          document.removeEventListener('visibilitychange', visibleRefresh)
        }
      }, [refresh])

      // 换了存储目录（设置页保存 / 恢复默认之后）：侧栏立刻重读；正在读的论文不在新库里 ⇒ 切到新库第一篇，
      // 新库是空的就收起阅读器（否则 iframe 还指着旧目录的文件，提问、翻译全 404）。
      useEffect(() => {
        const on = async () => {
          ++selectionId.current
          const d = await refresh()
          if (!d || d.storage?.available === false) return
          if (cur && (d.papers || []).some((p) => p.topic === cur.topic && p.name === cur.name && !p.entryOnly && !p.catalogError)) {
            // 新库同名也可能是另一份 PDF，必须重新加载，不能把旧页码带进新库会话。
            setCurrentPaper(cur.topic, cur.name, 0)
          } else if (cur) {
            const next = (d.papers || []).find(p => !p.entryOnly && !p.catalogError) || null
            if (next) {
              setCur({ topic: next.topic, name: next.name })
              setCurrentPaper(next.topic, next.name, 0)
            } else {
              setCur(null)
              try { localStorage.removeItem('dpr.last') } catch { /* 隐私模式 */ }
              window.dispatchEvent(new CustomEvent('dpr:paper', { detail: { empty: true } }))
            }
          }
        }
        window.addEventListener('dpr:library-relocated', on)
        return () => window.removeEventListener('dpr:library-relocated', on)
      }, [cur, refresh])

      // 打开 PDF 页签：等 rightbar seat 绑定到目标会话后只调一次 openTab（成功即停，
      // 不再轮询——否则用户关页签会被后续 tick 重开，「关很多次才能关掉」）。
      // 「在屏会话」的读法两代不同：0.1.x 是 sidebarRight.binding.sessionId，
      // 0.2.0 起没有 binding，换成 mounted store（快照=在屏 sessionId）——
      // 只认旧的会把新版的页签轮询 30 次全部耗尽，PDF 永远开不出来（issue #1 实测）。
      const onScreenSession = (sr) => sr.binding?.sessionId ?? sr.mounted?.getSnapshot?.()
      const openPdfTab = useCallback((sessionId) => {
        const id = selectionId.current
        let tries = 60
        const tick = () => {
          if (id !== selectionId.current) return
          try {
            if (onScreenSession(sidebarRight) !== sessionId) throw new Error('seat-not-bound')
            sidebarRight.openTab('dpr-reader', { revealIfOpened: true })
          } catch {
            // 快轮询：seat 重绑一完成就开页签，把"面板空白"窗口压到最短
            if (--tries > 0) setTimeout(tick, 100)
            else { clearSwapIntent(); toast(t('tabTimeout')) }
          }
        }
        tick()
      }, [sidebarRight])

      // 激活会话：客户端会话目录（catalog）感知到新会话有时延，轮询到「已列出」再
      // openSession，并以 current === sessionId 为成功标准（否则原生对话区不切换）。
      // ⚠️ 仅凭 catalog 的 current 判断不够（用户实测「点插件页后再点论文没反应」）：
      // 插件页等非对话视图占着主视图时，目录里 cur 仍是目标会话，但视图并不在对话——
      // 提前返回会让主视图永远停在插件页、PDF 锚点不回来。补一个可见事实作成功标准：
      // PDF 页签锚点回来（对话视图已恢复）；没回来就持续 openSession 往回推。
      const activateSession = useCallback((sessionId) => {
        const id = selectionId.current
        let tries = 20
        const tick = () => {
          if (id !== selectionId.current) return
          try {
            const snap = uiWorkspace.sessions?.list?.getSnapshot?.()
            const anchorBack = !!document.querySelector('[data-dsh-surface="rightbar-tab-anchor"]')
            if (currentSessionOf(snap) === sessionId && anchorBack) return // 会话已切 + 视图已回
            const listed = !!(snap && (snap.byId?.[sessionId] || snap.ids?.includes(sessionId)))
            if (listed) uiWorkspace.openSession(sessionId)
            if (--tries > 0) setTimeout(tick, 300)
          } catch {
            if (--tries > 0) setTimeout(tick, 300)
          }
        }
        tick()
      }, [uiWorkspace])

      // 预开 PDF 页签到目标会话的 rightbar（在切换前）：先等客户端目录收录该会话
      // （否则 openTabIn 对未收编 store 静默 no-op），收录后 openTabIn 成功再切会话。
      // 不做这步的话，新会话的 rightbar 初始为空 → 列折叠 → openTab 再撑开
      // = PDF 消失又出现（实测逐帧确认）。
      const preOpenPdfTab = useCallback((sessionId, done) => {
        const id = selectionId.current
        let tries = 30
        const tick = () => {
          if (id !== selectionId.current) return
          try {
            const snap = uiWorkspace.sessions?.list?.getSnapshot?.()
            const listed = !!(snap && (snap.byId?.[sessionId] || snap.ids?.includes(sessionId)))
            if (listed) {
              // 对目录里早已存在的会话这步能真正预开（store 已 adopt）；
              // 对刚创建的会话恒 no-op —— 靠切换护栏兜底（见 beginSwitchGuard）。
              // ⚠️ openTabIn 失败不能堵住 done()（用户实测「点插件页后再点论文没反应」）：
              // 插件页等非对话视图占着主视图时，目标会话在右栏没有 seat，openTabIn 每次都抛——
              // 若当可重试错误轮询，done() 永远不执行 → activateSession（openSession 切回对话
              // 视图）不被调用 → 主视图停在插件页、PDF 锚点永不回来。预开只是优化，失败就
              // 直接放行，切换护栏 + openPdfTab 轮询兜底。
              try {
                sidebarRight.openTabIn(sessionId, 'dpr-reader', { revealIfOpened: true })
              } catch { /* 无 seat（插件页/会话未收编）——切换后由 openPdfTab 补开 */ }
              done?.()
              return
            }
          } catch { /* 目录未就绪 */ }
          if (--tries > 0) setTimeout(tick, 150)
          else done?.() // 兜底：超时也照常切（护栏 + openPdfTab 兜底路径）
        }
        tick()
      }, [sidebarRight, uiWorkspace])

      // 激活某个具体会话（原生对话区 + PDF 页签 + 阅读器同步）。纯函数式操作，不碰列表状态。
      const activate = useCallback((topic, name, target) => {
        // 离开的若是空白草稿（点了新建又没问任何问题）→ 后台归档，不留在会话列表里
        try {
          const snap = uiWorkspace.sessions?.list?.getSnapshot?.()
          const leaving = currentSessionOf(snap)
          if (leaving && typeof leaving === 'string' && isDprSessionId(leaving) && leaving !== target.sessionId
            && snap?.byId?.[leaving]?.blank && !snap.byId[leaving].running) {
            const previous = parseDprSession(leaving)
            if (previous) api('/sessions/archive', {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ sessionId: leaving, topic: previous.topic, name: previous.name }),
            }).catch(() => {})
          }
        } catch { /* 目录未就绪就不归档（host 侧对账会兜底） */ }
        setCur({ topic, name, n: target.n })
        setCurrentPaper(topic, name, target.n)
        // P5：在 openTab 之前就声明「本插件页签要开」——applySwap 据此提前钉列
        noteSwapIntent()
        // 切换护栏：冻结右栏轨道/阅读器几何/面板过渡，只有对话区换内容（见 beginSwitchGuard）
        beginSwitchGuard()
        preOpenPdfTab(target.sessionId, () => {
          activateSession(target.sessionId)
          openPdfTab(target.sessionId) // 从开始激活才计时，不能让等待目录收录耗尽重试窗口
        })
      }, [activateSession, openPdfTab, preOpenPdfTab, uiWorkspace])

      useEffect(() => {
        const onReview = ({ detail }) => {
          const sid = detail?.sessionId
          if (!isPaperWorkspaceSession(sid)) return
          if (currentSessionOf(uiWorkspace.sessions?.list?.getSnapshot?.()) === sid) return
          noteSwapIntent()
          beginSwitchGuard()
          preOpenPdfTab(sid, () => {
            activateSession(sid)
            openPdfTab(sid)
          })
        }
        window.addEventListener('dpr:review-chat', onReview)
        return () => window.removeEventListener('dpr:review-chat', onReview)
      }, [activateSession, openPdfTab, preOpenPdfTab, uiWorkspace])

      // 快速切换时只有最后一次点击能切会话；读取失败不当作空列表，更不能误建会话。
      const chooseFile = useCallback((paper, primary) => {
        const input = attachmentInput.current
        if (!input || !lib?.libraryId) return
        attachmentTarget.current = {
          libraryId: lib.libraryId, id: paper.id || '', topic: paper.topic, name: paper.name,
          revision: paper.revision || 0, primary: primary ? '1' : '0',
        }
        input.accept = primary ? '.pdf,application/pdf' : ''
        input.value = ''
        input.click()
      }, [lib?.libraryId])
      const attachFile = async e => {
        const file = e.target.files?.[0]
        const target = attachmentTarget.current
        attachmentTarget.current = null
        if (!file || !target) return
        if (file.size > 128 * 1024 * 1024) { toast(t('fileTooLarge')); return }
        try {
          const params = new URLSearchParams({ ...target, filename: file.name })
          await api('/catalog/attachment?' + params, { method: 'POST', body: file })
          toast(t('fileAdded'))
        } catch (err) { toast(err.message) }
        await refresh()
      }

      const enter = useCallback(async (topic, name, n, fresh = false) => {
        const id = ++selectionId.current
        const row = lib?.papers?.find(p => p.topic === topic && p.name === name)
        if (row?.entryOnly) { chooseFile(row, true); return }
        if (row?.catalogError) { toast(row.catalogError); return }
        // PDF 先开始加载。首开需要宿主就绪后挂载页签，已有页签则可立即阅读。
        const preview = !fresh && !n && (!cur || dprSessionStale(cur, { topic, name }))
        if (preview) {
          setCur({ topic, name })
          window.dispatchEvent(new CustomEvent('dpr:paper', { detail: { topic, name, preparing: true } }))
        }
        try {
          let target
          if (!fresh) {
            const { sessions: list } = await api(`/sessions?topic=${encodeURIComponent(topic)}&name=${encodeURIComponent(name)}`)
            if (id !== selectionId.current) return
            if (!Array.isArray(list)) throw new Error(t('sessionRetry'))
            target = n ? list.find(s => s.n === n) : list[list.length - 1]
            if (n && !target) throw new Error(t('sessionRetry'))
          }
          if (!target) {
            target = await api('/sessions/new', {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ topic, name }),
            })
            if (id !== selectionId.current) return
          }
          activate(topic, name, target)
        } catch (e) {
          if (id !== selectionId.current) return
          // 伴读不可用时，若宿主已有可展示的面板，仍让用户读 PDF。不能将当前页绑定到其他会话。
          if (preview && !document.querySelector('[data-dpr-tab]')) {
            try { sidebarRight.openTab('dpr-reader', { revealIfOpened: true }) } catch { /* 宿主未挂载面板 */ }
          }
          toast(`${t('sessionFailed')}: ${e.message || e}`)
        }
      }, [activate, lib, chooseFile, cur, sidebarRight])

      const [askTopic, setAskTopic] = useState(false)
      const createTopic = useCallback(async (raw) => {
        const name = raw?.trim()
        if (!name) return
        await api('/library/topic', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name }),
        })
        refresh()
      }, [refresh])
      // 新建专题：window.prompt 在 Electron 渲染进程不可用（抛 "prompt() is not
      // supported"，点击无任何反应），改为 AskText 页内弹窗（见 LibraryTree return）。
      const newTopic = useCallback(() => setAskTopic(true), [])
      // 子专题：目标父路径（'' = 顶层）；目录即层级 ⇒ 后端 mkdir recursive + 父目录必须存在
      const [askSub, setAskSub] = useState(null) // { parent }
      const [moving, setMoving] = useState(null) // { topic }
      const [movingPaper, setMovingPaper] = useState(null) // { topic, name }
      const createSubTopic = useCallback(async (parent, name) => {
        const path = parent ? `${parent}/${name}` : name
        try {
          await api('/library/topic', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: path }),
          })
          // 新建后展开父节点，用户能立刻看到结果
          setClosed((c) => { const n = { ...c, [parent || path]: false }; try { localStorage.setItem('dpr.treeClosed', JSON.stringify(n)) } catch {} return n })
          refresh()
        } catch (err) { toast(t('newTopicFail') + ': ' + err.message) }
      }, [refresh])

      /* ---------- 库管理：改名/删除（用户反馈补齐） ----------
         已知代价（README 明示）：sessionId 编码旧 topic/name，改名后历史伴读会话从树上
         消失（会话本体仍在 dsh 全局列表）；study.json/译文/转录缓存随文件改名全部保留。 */
      const [renaming, setRenaming] = useState(null) // {kind:'topic'|'paper', topic, name}

      const doRename = useCallback(async (kind, topic, name, to) => {
        const newTopicName = kind === 'topic' ? to : topic
        const newName = kind === 'paper' ? to : name
        let r = null
        try {
          r = await api(`/library/rename-${kind}`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify(kind === 'topic' ? { topic, to } : { topic, name, to }),
          })
        } catch (err) {
          // 与删除一致：改名失败也可能带回 rollbackFailed（部分产物名字没能回滚）→ 必须给出恢复指引
          const f = clearFailureText(err, t)
          toast(t('renameFail') + ': ' + f.text + (f.recovery ? '　' + f.recovery : ''), f.recovery ? 15000 : 6000)
          return false
        }
        // 我们分支的加固实现会回 detachedSessions（会话 id 内嵌旧 topic/name → 改名后不再挂树上，
        // 但会话本体不删除）。上游 UI 不提示这一点，用户会以为会话丢了——保留我们的提示。
        if (r && r.detachedSessions) toast(t('renameDone') + ' · ' + t('renameDetached').replace('{n}', String(r.detachedSessions)), 6000)
        // 本地记忆（语言版本/会话序号/上次打开/折叠态）搬到新身份
        migrateLsKeys(topic, newTopicName, kind === 'paper' ? name : null, kind === 'paper' ? newName : null)
        saveOrders(map => dprMigrateOrders(map, topic, kind === 'paper' ? name : null, newTopicName, newName))
        if (kind === 'topic') {
          // 前缀感知（评审 H1）：折叠键里可能是更深的子专题（`A/B`），按精确相等搬会漏；
          // `A` vs 同级同前缀名 `AB` 由 dprReprefixTopic 的分隔符判定区分，绝不误伤。
          setClosed((c) => {
            const rekeyed = dprRekeyTopicState(topic, to, { closed: c }).closed
            const changed = Object.keys(rekeyed).length !== Object.keys(c).length
              || Object.entries(c).some(([k, v]) => rekeyed[k] !== v)
            if (!changed) return c
            try { localStorage.setItem('dpr.treeClosed', JSON.stringify(rekeyed)) } catch { /* 隐私模式 */ }
            return rekeyed
          })
          // 正在读的论文若在改名的专题（含子专题）下 ⇒ cur / iframe 身份整体换前缀。
          // 否则 iframe 还持 `?topic=A/B`：提问、翻译全 404，刷新后回落 papers[0]（阅读位置丢）。
          const rekeyed = dprRekeyTopicState(topic, to, { cur })
          if (rekeyed.cur && rekeyed.cur !== cur) {
            setCur(rekeyed.cur)
            window.dispatchEvent(new CustomEvent('dpr:paper', { detail: { topic: rekeyed.cur.topic, name: rekeyed.cur.name } }))
          }
        } else if (cur && cur.topic === topic && cur.name === name) {
          // 改的是当前论文 → 树与阅读器 iframe 跟到新身份
          setCur((c) => ({ ...c, topic: newTopicName, name: newName }))
          window.dispatchEvent(new CustomEvent('dpr:paper', { detail: { topic: newTopicName, name: newName } }))
        }
        refresh()
        return true
      }, [cur, refresh, saveOrders])

      const doMovePaper = useCallback(async (topic, name, toTopic) => {
        try {
          const r = await api('/library/move-paper', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ topic, name, toTopic }),
          })
          migrateLsKeys(topic, toTopic, name, name)
          saveOrders(map => dprMigrateOrders(map, topic, name, toTopic, name))
          setClosed((c) => {
            const next = { ...c, [toTopic]: false }
            try { localStorage.setItem('dpr.treeClosed', JSON.stringify(next)) } catch {}
            return next
          })
          if (cur && cur.topic === topic && cur.name === name) {
            setCur((c) => ({ ...c, topic: toTopic }))
            window.dispatchEvent(new CustomEvent('dpr:paper', { detail: { topic: toTopic, name } }))
          }
          toast(t('moveDone').replace('{topic}', toTopic) + (r.detachedSessions ? ' · ' + t('renameDetached').replace('{n}', String(r.detachedSessions)) : ''), r.detachedSessions ? 6000 : 3000)
          refresh()
          return true
        } catch (err) {
          const f = clearFailureText(err, t)
          toast(t('moveFail') + ': ' + f.text + (f.recovery ? '　' + f.recovery : ''), f.recovery ? 15000 : 6000)
          return false
        }
      }, [cur, refresh, saveOrders])

      // 删除不走上游的「同一按钮点两次（3s arm）」：改用我们的「服务端删除计划 + 页内确认框」
      // （文献列清单/总字节，专题要手输专题名）。语义上严格包含上游的两段式——第二击之前
      // 还多一次带清单的确认，且底层是移入回收站（可恢复）而不是 rmSync。

      const upload = useCallback((topic) => {
        if (uploadBusy.current) { toast(t('batchBusy')); return }
        uploadTopic.current = { topic, id: lib?.libraryId }
        fileInput.current?.click()
      }, [lib?.libraryId])

      const uploadFiles = useCallback(async (topic, files, id = lib?.libraryId) => {
        if (!files.length || !topic) return
        if (uploadBusy.current) { toast(t('batchBusy')); return }
        const selection = selectionId.current
        const autoOpen = files.length === 1 && !cur && !dprLastPaper()
        uploadBusy.current = true
        try {
          const { uploaded, failures } = await dprUploadBatch(files, async file => {
            const changed = () => Object.assign(new Error(t('batchChanged')), { code: 'library-changed' })
            if (!id || id !== lib?.libraryId) throw changed()
            if (!/\.pdf$/i.test(file.name) || !(await file.slice(0, 1024).text()).includes('%PDF-')) {
              throw new Error(t('batchInvalid'))
            }
            const r = await fetch(dprBase() + '/api/library/upload', {
              method: 'POST',
              headers: { 'x-dpr-library': id, 'x-dpr-topic': encodeURIComponent(topic), 'x-dpr-name': encodeURIComponent(file.name), 'content-type': 'application/pdf' },
              body: file,
            })
            const result = await r.json().catch(() => ({}))
            if (result.code === 'library-changed') throw changed()
            if (!r.ok || !result.ok || !result.name) throw new Error(result.error || result.reason || ('HTTP ' + r.status))
            return result
          }, (done, total, name) => setUploadStatus({ topic, done, total, name }))
          // 已手动排序的专题，新文件按文件选择器返回的顺序追加。
          if (uploaded.length) {
            saveOrders(map => {
              if (!map.has(topic)) return false
              const added = new Set(uploaded)
              map.set(topic, map.get(topic).filter(n => !added.has(n)).concat(uploaded))
            })
            setClosed(prev => {
              const next = { ...prev, [topic]: false }
              try { localStorage.setItem('dpr.treeClosed', JSON.stringify(next)) } catch {}
              return next
            })
          }
          const summary = t('batchSummary').replace('{ok}', uploaded.length).replace('{failed}', failures.length)
          setUploadStatus(failures.length ? { topic, summary, failures } : null)
          if (!failures.length) toast(summary)
          const next = await refresh()
          if (autoOpen && uploaded.length === 1 && !failures.length && selection === selectionId.current &&
              next?.libraryId === id && !dprLastPaper()) {
            await enter(topic, uploaded[0])
          }
        } finally { uploadBusy.current = false }
      }, [refresh, saveOrders, lib?.libraryId, cur, enter])

      const onFile = useCallback((e) => {
        const files = Array.from(e.target.files || [])
        e.target.value = ''
        void uploadFiles(uploadTopic.current.topic, files, uploadTopic.current.id)
      }, [uploadFiles])

      /* ---------- 每篇阅读进度：复用 dpr.page. 阅读位置，不另存一份 ----------
         阅读器落盘后通过 ReaderOverlay 转发事件；这里只让缓存失效并重读 localStorage。
         这样改名/移动仍走 migrateLsKeys，刷新、跨标签页和隐私模式也没有第二套状态要对账。 */
      const [progressRevision, setProgressRevision] = useState(0)
      useEffect(() => {
        const onProgress = (e) => {
          const d = e.detail
          if (d && typeof d.topic === 'string' && typeof d.name === 'string') setProgressRevision((n) => n + 1)
        }
        const onStorage = (e) => { if (e.key?.startsWith('dpr.page.')) setProgressRevision((n) => n + 1) }
        window.addEventListener('dpr:reading-progress', onProgress)
        window.addEventListener('storage', onStorage)
        return () => {
          window.removeEventListener('dpr:reading-progress', onProgress)
          window.removeEventListener('storage', onStorage)
        }
      }, [])
      const progressByPaper = React.useMemo(() => {
        const out = {}
        try {
          for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i)
            if (!key?.startsWith('dpr.page.')) continue
            const raw = localStorage.getItem(key)
            const progress = dprReadingProgress(raw)
            if (progress) out[key.slice('dpr.page.'.length)] = progress
            else if (dprReadingPositionLegacy(raw)) out[key.slice('dpr.page.'.length)] = { legacy: true }
          }
        } catch { /* 隐私模式：没有可读存档时全部按未读展示 */ }
        return out
      }, [lib, progressRevision])
      const topics = lib?.topics ?? []
      const papers = lib?.papers ?? []
      const [query, setQuery] = useState('')
      const [readingState, setReadingState] = useState('all')
      const [filteredClosed, setFilteredClosed] = useState({})
      const searchRef = useRef(null)
      const filtering = !!query.trim() || readingState !== 'all'
      const positions = readingState === 'all' ? null : progressByPaper
      const matches = React.useMemo(() => dprFilterPapers(papers, query, readingState, positions),
        [papers, query, readingState, positions])
      const sortProgress = ['recent', 'progressAsc', 'progressDesc'].includes(sortMode) ? progressByPaper : null
      const paperIndex = React.useMemo(() => {
        const index = dprPaperIndex(matches)
        const compare = dprPaperComparator(sortMode, sortProgress)
        for (const [topic, rows] of index.direct) {
          if (compare) rows.sort(compare)
          else index.direct.set(topic, dprOrderedPapers(rows, orders.get(topic)))
        }
        return index
      }, [matches, orders, sortMode, sortProgress])
      const filter = (text, state) => {
        setQuery(text)
        setReadingState(state)
        setFilteredClosed({})
        if (treeRef.current?.firstElementChild) treeRef.current.firstElementChild.scrollTop = 0
      }
      const trashCount = Array.isArray(trash?.items) ? trash.items.length : 0
      // 存储目录不可用：单独提示，且不再显示「文献库为空」（那是另一回事）
      const storageDown = !!(lib && lib.storage && lib.storage.available === false)
      const destinationTopics = []
      const collectDestinationTopics = (nodes) => {
        for (const node of nodes || []) {
          destinationTopics.push(node.path || node.name)
          collectDestinationTopics(node.children)
        }
      }
      collectDestinationTopics(lib?.tree)
      if (destinationTopics.length === 0) destinationTopics.push(...topics)

      // 头部「⬆」与空库按钮共用：定位目标专题，没有专题时先自动建「默认专题」
      // （宿主端 mkdir recursive，重名无害）再弹文件选择——空库不再是无入口的死路。
      const uploadSmart = useCallback(async () => {
        let topic = cur?.topic || topics[0]
        if (!topic) {
          topic = t('defaultTopic')
          try {
            await api('/library/topic', {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ name: topic }),
            })
          } catch { /* 已存在等情形忽略，继续走上传 */ }
          refresh()
        }
        upload(topic)
      }, [cur, topics, upload, refresh])

      /* ---------- 拖拽论文到别的专题 ----------
         HTML5 拖拽：dragover 阶段读不到数据（只暴露类型），所以 dragover 只认类型、drop 时才解出论文并校验。
         落点高亮直接改 DOM class（不走 state）：拖动经过每一行都重渲染整棵树会闪，也没必要。
         悬停在折叠的专题上一会儿会自动展开（VSCode 的做法），深层子专题不用先松手去点开。
         移动本身复用 doMovePaper（与「⋯ → 移动到…」同一条链路：服务端校验、提示、本地记忆键搬家）。 */
      const draggingRef = useRef(null) // { topic, name }：正在拖的论文（dragover 里读不到数据，靠它判断「拖回原专题」）
      const springRef = useRef(0)      // 悬停展开的定时器
      const insertionRef = useRef(null)
      const clearInsertion = () => {
        insertionRef.current?.removeAttribute('data-dpr-insert')
        insertionRef.current = null
      }
      const reorder = (topic, source, target, after) => {
        if (sortMode !== 'manual') return
        const visible = paperIndex.direct.get(topic).map(p => p.name)
        const full = filtering ? dprOrderedPapers(papers.filter(p => p.topic === topic), orders.get(topic)).map(p => p.name) : visible
        const names = dprReorderPapers(full, visible, source, target, after)
        if (names) saveOrders(map => map.set(topic, names))
      }
      const belowMiddle = e => {
        const rect = e.currentTarget.getBoundingClientRect()
        return e.clientY >= rect.top + rect.height / 2
      }
      const onPaperDragOver = (e, paper) => {
        const drag = draggingRef.current
        if (sortMode !== 'manual' || !drag || drag.topic !== paper.topic || drag.name === paper.name) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'move'
        if (insertionRef.current !== e.currentTarget) clearInsertion()
        insertionRef.current = e.currentTarget
        const edge = belowMiddle(e) ? 'after' : 'before'
        if (e.currentTarget.dataset.dprInsert !== edge) e.currentTarget.dataset.dprInsert = edge
      }
      const onPaperDrop = (e, paper) => {
        const drag = draggingRef.current
        if (!drag || drag.topic !== paper.topic) return
        e.preventDefault()
        const source = dprDecodeDrag(e.dataTransfer)
        clearDropHints()
        if (source?.topic === drag.topic && source.name === drag.name) {
          reorder(paper.topic, drag.name, paper.name, belowMiddle(e))
        }
      }
      const clearDropHints = () => {
        clearInsertion()
        for (const el of document.querySelectorAll('.dpr-drop-target')) el.classList.remove('dpr-drop-target')
        clearTimeout(springRef.current)
        springRef.current = 0
      }
      const onTopicDragOver = (e, path, collapsed) => {
        const dt = e.dataTransfer
        if (Array.from(dt?.types || []).includes('Files')) {
          e.preventDefault()
          dt.dropEffect = 'copy'
          e.currentTarget.classList.add('dpr-drop-target')
          return
        }
        if (!dt || !dt.types || !Array.from(dt.types).includes(dprDragMime())) return
        // 拖回自己所在的专题是空操作：不给落点（不 preventDefault ⇒ 浏览器不显示可放置）
        const dragging = draggingRef.current
        if (dragging && dragging.topic === path) return
        e.preventDefault()
        dt.dropEffect = 'move'
        e.currentTarget.classList.add('dpr-drop-target')
        if (collapsed && !springRef.current) {
          springRef.current = setTimeout(() => {
            springRef.current = 0
            setClosed((c) => { const n = { ...c, [path]: false }; try { localStorage.setItem('dpr.treeClosed', JSON.stringify(n)) } catch {} return n })
          }, 650)
        }
      }
      const onTopicDragLeave = (e) => {
        // 在行内的子元素之间移动也会触发 dragleave：只有真的离开这一行才撤高亮
        const next = e.relatedTarget
        if (next && e.currentTarget && e.currentTarget.contains(next)) return
        e.currentTarget.classList.remove('dpr-drop-target')
        clearTimeout(springRef.current)
        springRef.current = 0
      }
      const onTopicDrop = (e, path) => {
        e.preventDefault()
        const dragging = dprDecodeDrag(e.dataTransfer)
        clearDropHints()
        if (e.dataTransfer?.files?.length) {
          void uploadFiles(path, Array.from(e.dataTransfer.files))
          return
        }
        if (!dprCanDropPaper(path, dragging)) return
        void doMovePaper(dragging.topic, dragging.name, path)
      }

      /* ---------- 文献管理：重命名 / 删除（契约 §2）----------
         破坏性操作的 UI 规矩：
           · 一律页内 portal 弹窗（Electron 无 window.confirm/prompt）；
           · 删除前先打 /library/paper/delete-plan 拿服务端清单，把「将删除什么 / 不删什么」
             逐条写进确认框（前端不许自己拼清单）；
           · 服务端 409 用机器可读 code 分支（session-running / translation-busy /
             topic-not-empty / target-exists），不匹配中文文案。 */
      const [delDlg, setDelDlg] = useState(null) // {kind, topic, name, plan}

      const fmtBytes = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n >= 1024 ? Math.round(n / 1024) + ' KB' : n + ' B')
      const errText = (err) => {
        switch (err && err.code) {
          case 'session-running': return t('delBusySession')
          case 'translation-busy': return t('delBusyTranslate')
          case 'busy': return t('delBusy')
          // 上游必修 3：Windows 文件占用（EBUSY/EPERM）→ 409 file-busy，给「关掉占用程序再试」的可执行文案
          case 'file-busy': return t('delBusyFile')
          case 'session-unknown': return t('delSessionUnknown')
          case 'target-exists': return t('renameTargetExists')
          case 'topic-not-empty': return err.message || t('delTopicNotEmpty')
          default: return (err && err.message) || String(err)
        }
      }

      const openDelete = useCallback(async (kind, topic, name) => {
        try {
          if (kind === 'topic') {
            // 侧栏的论文数不包含普通文件，且可能已经过期。每次打开（包括 409 后重试）都重新预览。
            const plan = await api(`/library/topic/clear-plan?topic=${encodeURIComponent(name)}`)
            const n = plan.papersCount ?? dprTopicPaperCount(lib?.papers, name)
            if (n > 0 || plan.extras || plan.subtopicsCount) {
              setDelDlg({ kind: 'topic-clear', topic: name, name, plan })
              return
            }
            setDelDlg({ kind, topic: name, name, plan })
            return
          }
          const plan = await api(`/library/paper/delete-plan?topic=${encodeURIComponent(topic)}&name=${encodeURIComponent(name)}`)
          setDelDlg({ kind, topic, name, plan })
        } catch (e) {
          // 预览失败（含 409/400/404）：用 code 给出可读原因，不弹一个空壳确认框
          toast(t('delPlanFail') + '：' + errText(e))
        }
      }, [lib])

      /** 删掉的是当前打开的文献（或其所在专题）→ 切到剩余第一篇；全空则收起阅读器。
       *  （上游 v1.3.0 doDelete 的行为，整合时保留——否则 iframe 会指向已被删除的文件。） */
      const switchAfterDelete = useCallback(async (kind, topic, name) => {
        saveOrders(map => dprMigrateOrders(map, topic, name, null, null))
        const d = await refresh()
        if (!d || !cur || d.storage?.available === false) return
        const removed = kind === 'topic' ? cur.topic === topic || cur.topic.startsWith(topic + '/')
          : cur.topic === topic && cur.name === name
        if (!removed) return
        const next = d.papers?.find(p => !p.entryOnly && !p.catalogError) || null
        if (next) {
          setCur({ topic: next.topic, name: next.name })
          setCurrentPaper(next.topic, next.name, 0)
        } else {
          setCur(null)
          try { localStorage.removeItem('dpr.last') } catch { /* 隐私模式 */ }
          window.dispatchEvent(new CustomEvent('dpr:paper', { detail: { empty: true } }))
        }
      }, [cur, refresh, saveOrders])

      const doDeletePaper = useCallback(async () => {
        const d = delDlg
        if (!d) return
        setDelDlg(null)
        try {
          // O2（t4 评审）：删除也走**上游规范名**（与重命名的 /library/rename-${kind} 一致）；
          // 别名族仍保留在服务端（旧测试与旧客户端用），但本 UI 只用规范名这一条。
          const r = await api('/library/delete-paper', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ topic: d.topic, name: d.name }),
          })
          if (r.folderKept) toast(t('folderKept').replace('{name}', d.topic + '/' + d.name), 8000)
          else toast(t('delDone').replace('{files}', String((r.moved || []).length)))
          await switchAfterDelete('paper', d.topic, d.name)
        } catch (e) {
          const f = clearFailureText(e, t)
          toast(t('delFail') + '：' + f.text + (f.recovery ? '　' + f.recovery : ''), f.recovery ? 15000 : 6000)
          refresh()
        }
      }, [delDlg, refresh, switchAfterDelete])

      /** 批量清空 + 删除专题：**一次**确认（手输专题名保留在这一步），逐篇走回收站；
       *  失败由服务端「整体回滚」并把 rollbackFailed 如实带回，这里只按 code 给可读文案。 */
      const doClearTopic = useCallback(async (includeExtras) => {
        const d = delDlg
        if (!d) return
        setDelDlg(null)
        try {
          const r = await api('/library/topic/clear', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ topic: d.name, confirmName: d.name, contentsToken: d.plan.contentsToken, includeExtras }),
          })
          toast(r.archivedFolder ? t('archiveDone')
            : d.plan.extras ? t('extrasKept').replace('{topic}', d.name)
            : t('clearDone').replace('{topic}', d.name).replace('{papers}', String(r.cleared)).replace('{files}', String(r.movedFiles)), 5000)
          await switchAfterDelete('topic', d.name, undefined)
        } catch (e) {
          // F-B：clear 失败正是走 409 file-busy + rollbackFailed —— 必须把「文件还在回收站、
          // 在哪个回收站、怎么恢复」显示出来（只报「文件被占用」会让用户以为文献丢了）。
          const f = clearFailureText(e, t)
          toast(t('delFail') + '：' + f.text + (f.recovery ? '　' + f.recovery : ''), f.recovery ? 15000 : 8000)
          if (e.status === 409 && ['topic-not-empty', 'confirm-mismatch'].includes(e.code)) {
            await openDelete('topic', d.name, d.name)
          }
          refresh()
        }
      }, [delDlg, refresh, switchAfterDelete, openDelete])

      const doDeleteTopic = useCallback(async () => {
        const d = delDlg
        if (!d) return
        setDelDlg(null)
        try {
          await api('/library/delete-topic', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: d.name, confirmName: d.name, contentsToken: d.plan.contentsToken }),
          })
          toast(t('emptyTopicDone'))
          await switchAfterDelete('topic', d.name, undefined)
        } catch (e) {
          const f = clearFailureText(e, t)
          toast(t('delFail') + '：' + f.text + (f.recovery ? '　' + f.recovery : ''), f.recovery ? 15000 : 6000)
          // 竞态：确认框弹出后该专题又有了文献 → 服务端 409 topic-not-empty 且带 clearEndpoint，
          // 直接改走「批量清空」中间态（服务端同源清单），不让用户从头再来一次。
          // 判据走顶层纯函数（dprApiError 已把 clearEndpoint 透传到 Error）——此前 api() 没挂这个字段，
          // 该分支永远不可达（评审 H3 的死代码）。
          if (dprClearRetryNeeded(e) || (e.status === 409 && e.code === 'confirm-mismatch')) await openDelete('topic', d.name, d.name)
          refresh()
        }
      }, [delDlg, refresh, switchAfterDelete, openDelete])

      // 清空确认框里的「会被服务端拦下」提示：清单里的 translation.busy / sessions.running 篇名
      // （在用户点确认**之前**就提示，而不是等 409）
      const clearBlockedNames = delDlg?.kind === 'topic-clear'
        ? (delDlg.plan?.papers ?? []).filter((p) => p.translation?.busy || (p.sessions?.running ?? 0) > 0).map((p) => p.name)
        : []

      const deleteDetails = () => {
        const { plan, name, kind, topic } = delDlg
        const fileCount = n => t('delTopicClearFiles').replace('{n}', n)
        if (kind === 'topic') return {
          title: t('delEmptyTitle'), target: name, body: t('delEmptyBody'), confirmText: t('delTopic'),
        }
        // 文件清单、保留项及占用提示均来自服务端的本次预览。
        const kept = Array.isArray(delDlg.plan.notDeleted) ? delDlg.plan.notDeleted : []
        if (kind === 'paper') return {
          title: t('delConfirmTitle'), target: name, body: t('delConfirmBody'), kept,
          manifest: {
            summary: fileCount(plan.files.length), size: fmtBytes(plan.totalBytes),
            rows: plan.files.map(f => ({ name: f.name, meta: fmtBytes(f.bytes) })),
          },
          confirmText: t('delToTrash'),
        }
        return {
          title: t(plan.extras ? 'extrasTitle' : 'delTopicClearTitle'), target: topic, kept, extras: plan.extras,
          body: t(plan.papersCount ? 'delTopicClearBody' : 'extrasNoPapers'),
          manifest: plan.papersCount > 0 && {
            summary: t('delPapers').replace('{n}', plan.papersCount) + ' · ' + fileCount(plan.filesCount),
            size: fmtBytes(plan.totalBytes),
            rows: plan.papers.map(p => ({
              name: p.topic && p.topic !== topic ? p.topic + '/' + p.name : p.name,
              meta: fmtBytes(p.totalBytes), children: p.files.map(f => ({ name: f.name, size: fmtBytes(f.bytes) })),
            })),
          },
          warning: clearBlockedNames.length ? t('delTopicClearBlocked').replace('{names}', clearBlockedNames.join('、')) : '',
          confirmText: t(plan.extras ? 'delTopic' : 'delTopicClearConfirm'),
        }
      }

      // 收起态（rail）：官方契约 —— sidebar.workspaces 在窄栏里只该给一个图标入口，点击请求
      // 宿主展开。整棵树不渲染：塞进 56px 会被挤成竖排文字（实测）。
      /**
       * 递归渲染一个专题节点（含子专题与论文）。
       * 折叠：一级默认展开、子专题默认折叠（避免深层树一次铺开，方案 §B2.3）。
       */
      const renderNode = (node, depth) => {
        const path = node.path || node.name
        // 过滤时临时展开命中路径，不覆盖用户原本的折叠偏好。
        if (filtering && !paperIndex.totals.has(path)) return null
        const collapsed = filtering ? filteredClosed[path] === true : collapsedOf(path, depth)
        const childPapers = paperIndex.direct.get(path) || []
        const children = node.children || []
        const hasKids = children.length > 0 || childPapers.length > 0
        const paperCount = paperIndex.totals.get(path) || 0
        const renamingThis = renaming?.kind === 'topic' && renaming.topic === path
        const toggle = () => {
          if (filtering) {
            setFilteredClosed(prev => ({ ...prev, [path]: !collapsed }))
            return
          }
          const next = { ...closed, [path]: !collapsed }
          setClosed(next)
          try { localStorage.setItem('dpr.treeClosed', JSON.stringify(next)) } catch {}
        }
        const onRowKey = (e, action) => {
          if (e.target !== e.currentTarget) return
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); action() }
        }
        return h('div', { key: path, 'data-dpr-node': '' },
          h('div', {
            style: S.topicHead, className: 'dpr-topic-row', role: 'treeitem', tabIndex: 0,
            'aria-expanded': !collapsed, 'data-dpr-row': '', 'data-dpr-topic': path,
            onClick: toggle, onKeyDown: (e) => onRowKey(e, toggle),
            // 论文拖拽的落点（拖到哪个专题上就移到哪）
            onDragOver: (e) => onTopicDragOver(e, path, collapsed),
            onDragLeave: onTopicDragLeave,
            onDrop: (e) => onTopicDrop(e, path),
          },
            h('span', { style: { ...S.caret, visibility: hasKids ? 'visible' : 'hidden', transform: collapsed ? 'rotate(-90deg)' : 'none' } }, h(LibraryIcon, { name: 'chevron', size: 13 })),
            h('span', { className: 'dpr-topic-icon', 'aria-hidden': true }, h(LibraryIcon, { name: 'folder', size: 15 })),
            renamingThis
              ? h(InlineRename, {
                  initial: node.name || path.split('/').pop(), label: t('renameTopic'),
                  onSave: async (name) => {
                    const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : ''
                    const ok = await doRename('topic', path, null, parent + name)
                    if (ok) setRenaming(null)
                    return ok
                  },
                  onCancel: () => setRenaming(null),
                })
              : h('span', { style: S.rowLabel, title: path }, node.name || path),
            !renamingThis && paperCount > 0 ? h('span', { className: 'dpr-topic-count', title: `${paperCount} PDF` }, paperCount) : null,
            !renamingThis && h(RowMenu, {
              label: t('topicActions'), items: [
                { key: 'upload', icon: 'upload', label: t('uploadHere'), onSelect: () => upload(path) },
                { key: 'subtopic', icon: 'subtopic', label: t('newSubTopic'), onSelect: () => setAskSub({ parent: path }) },
                { key: 'rename', icon: 'rename', label: t('rename'), onSelect: () => setRenaming({ kind: 'topic', topic: path }) },
                { key: 'move', icon: 'move', label: t('moveTopic'), onSelect: () => setMoving({ topic: path }) },
                { key: 'del', icon: 'trash', label: t('delTopic'), danger: true, onSelect: () => openDelete('topic', path, path) },
              ],
            }),
          ),
          !collapsed && h('div', { style: S.items, role: 'group' },
            // 论文节点（叶子）：路径 = 父专题路径 + 论文名
            childPapers.map((p, index) => {
              const isCurrentPaper = cur && cur.topic === p.topic && cur.name === p.name
              const renamingThisPaper = renaming?.kind === 'paper' && renaming.topic === p.topic && renaming.name === p.name
              const progressKey = `${p.topic}/${p.name}`
              const progress = progressByPaper[progressKey] || null
              const legacy = !!progress?.legacy
              const hasProgress = !!progress && !legacy
              const complete = hasProgress && progress.p >= progress.n
              const progressState = p.entryOnly ? t('addOriginal') : legacy ? t('progressLegacyTitle') : hasProgress
                ? t('progressPages').replace('{p}', String(progress.p)).replace('{n}', String(progress.n))
                : t('progressNotStarted')
              return h('div', {
                key: progressKey,
                style: { ...S.item, ...S.paperItem, ...(isCurrentPaper ? S.active : {}) },
                className: `dpr-paper-row${isCurrentPaper ? ' dpr-active' : ''}${hasProgress ? ' dpr-has-progress' : ''}${complete ? ' dpr-progress-complete' : ''}`,
                role: 'treeitem', tabIndex: 0, 'aria-current': isCurrentPaper ? 'page' : undefined,
                'aria-label': `${p.name} · ${progressState}${hasProgress ? ` · ${t('progressAria').replace('{percent}', String(progress.percent))}` : ''}`,
                'data-dpr-row': '', 'data-dpr-paper': progressKey,
                draggable: !renamingThisPaper,
                onDragStart: (e) => {
                  // 从行尾「⋯」或改名输入框上按下并拖动，不该把整行拖走
                  if (e.target && e.target.closest && e.target.closest('.dpr-row-menu-trigger, .dpr-row-menu, input')) { e.preventDefault(); return }
                  e.dataTransfer.setData(dprDragMime(), dprEncodeDrag(p.topic, p.name))
                  e.dataTransfer.effectAllowed = 'move'
                  draggingRef.current = { topic: p.topic, name: p.name }
                },
                onDragEnd: () => { draggingRef.current = null; clearDropHints() },
                onDragOver: e => onPaperDragOver(e, p),
                onDragLeave: e => {
                  if (insertionRef.current === e.currentTarget && !e.currentTarget.contains(e.relatedTarget)) clearInsertion()
                },
                onDrop: e => onPaperDrop(e, p),
                title: p.name + ' · ' + t(sortMode === 'manual' ? 'orderHint' : 'autoOrderHint'),
                'aria-keyshortcuts': sortMode === 'manual' ? 'Alt+ArrowUp Alt+ArrowDown' : undefined,
                onClick: () => enter(p.topic, p.name),
                onKeyDown: e => {
                  if (sortMode === 'manual' && e.target === e.currentTarget && e.altKey && ['ArrowUp', 'ArrowDown'].includes(e.key)) {
                    e.preventDefault()
                    e.stopPropagation()
                    const down = e.key === 'ArrowDown'
                    const other = childPapers[index + (down ? 1 : -1)]
                    if (other) reorder(path, p.name, other.name, down)
                    return
                  }
                  onRowKey(e, () => enter(p.topic, p.name))
                },
              },
                h('span', { className: 'dpr-paper-icon', 'aria-hidden': true }, h(LibraryIcon, { name: 'paper', size: 14 })),
                renamingThisPaper
                  ? h(InlineRename, {
                      initial: p.name, label: t('renamePaper'),
                      onSave: async (name) => {
                        const ok = await doRename('paper', p.topic, p.name, name)
                        if (ok) setRenaming(null)
                        return ok
                      },
                      onCancel: () => setRenaming(null),
                    })
                  : h('div', { style: S.progressMain },
                      h('div', { style: S.progressTitle },
                        h('span', { style: S.rowLabel }, p.name),
                        (p.entryOnly || legacy || hasProgress) && h('span', {
                          style: { ...S.progressPct,
                            ...(isCurrentPaper ? { color: 'var(--dsw-alias-label-action-primary, #0969da)' } : {}),
                            ...(complete ? { color: 'var(--dsw-alias-state-success-primary, #1a7f37)' } : {}) },
                          className: 'dpr-progress-pct', 'aria-hidden': true, 'data-add-original': p.entryOnly || undefined,
                        },
                          complete ? h(LibraryIcon, { name: 'check', size: 11 }) : null,
                          p.entryOnly ? t('addOriginal') : legacy ? t('progressLegacyShort') : `${progress.percent}%`))),
                !renamingThisPaper && h(RowMenu, {
                  label: t('paperActions'), items: [
                    ...(!p.catalogError ? [{ key: 'attach', icon: 'upload', label: t('addFile'), onSelect: () => chooseFile(p, false) }] : []),
                    ...(p.attachments || []).map(file => ({
                      key: file.id, icon: 'paper', label: file.name, onSelect: () => {
                        const link = document.createElement('a')
                        link.href = dprBase() + '/api/catalog/attachment?' + new URLSearchParams({ libraryId: lib.libraryId, id: p.id, file: file.id })
                        link.download = file.name
                        link.click()
                      },
                    })),
                    { key: 'rename', icon: 'rename', label: t('rename'), onSelect: () => setRenaming({ kind: 'paper', topic: p.topic, name: p.name }) },
                    { key: 'move', icon: 'move', label: t('movePaper'), onSelect: () => setMovingPaper({ topic: p.topic, name: p.name }) },
                    { key: 'del', icon: 'trash', label: t('delPaper'), danger: true, onSelect: () => openDelete('paper', p.topic, p.name) },
                  ],
                }))
            }),
            // 子专题（递归）
            children.map((c) => renderNode(c, depth + 1)),
          ),
        )
      }

      // 用 wide === false 而非 !wide：宿主万一没传这个 prop 时按展开态走，即改动前的行为。
      const tree = wide === false
        ? h('div', { style: S.rail },
            h('button', {
              type: 'button', style: S.railBtn, 'data-dpr-rail': '', title: t('library'),
              'aria-label': t('library'), onClick: () => expandSidebar && expandSidebar(),
            }, h(LibraryIcon, { name: 'library', size: 19 })))
        : h(React.Fragment, null,
            h('div', { style: S.head, className: 'dpr-library-head' },
              h('span', { style: S.headTitle },
                h('strong', null, t('library')),
                papers.length > 0 ? h('span', { style: S.count, 'aria-live': 'polite' }, filtering ? matches.length : papers.length) : null),
              h('button', { type: 'button', style: S.iconBtn, title: t('refresh'), 'aria-label': t('refresh'), onClick: refresh }, h(LibraryIcon, { name: 'refresh', size: 15 })),
              h(LibraryMore, { key: lib?.libraryId || '-', libraryId: lib?.translationQueue && !storageDown ? lib.libraryId : null,
                trashCount, onBatch: () => setBatchOpen(true), onTrash: () => setTrashOpen(true) }),
              h(RowMenu, { add: true, label: t('addPaper'), items: [
                { key: 'upload', icon: 'upload', label: t('uploadBtn'), onSelect: () => uploadSmart() },
                { key: 'newTopic', icon: 'folder', label: t('newTopic'), onSelect: newTopic },
                { key: 'zotero', icon: 'import', label: t('zoteroEntry'), onSelect: () => setZoteroOpen(true) },
              ] }),
            ),
            uploadStatus && h('div', {
              role: 'status', 'data-dpr-upload-status': '', style: { padding: '6px 10px', fontSize: '12px', lineHeight: 1.5, overflowWrap: 'anywhere' },
            }, uploadStatus.failures
              ? h(React.Fragment, null,
                  h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between' } },
                    h('strong', null, uploadStatus.summary),
                    h('button', { type: 'button', style: S.iconBtn, 'aria-label': t('batchClose'), onClick: () => setUploadStatus(null) }, '×')),
                  h('div', { style: { maxHeight: '120px', overflowY: 'auto' } },
                    uploadStatus.failures.map((f, i) => h('div', { key: i }, f.name + ' · ' + f.reason))))
              : h(React.Fragment, null,
                  h('div', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: uploadStatus.topic + '/' + uploadStatus.name },
                    t('batchSending') + ' ' + (uploadStatus.done + 1) + '/' + uploadStatus.total + ' · ' + uploadStatus.name),
                  h('progress', { value: uploadStatus.done, max: uploadStatus.total, style: { display: 'block', width: '100%', height: '4px' } }))),
            !libraryError && !storageDown && (papers.length > 0 || filtering) && h('div', { className: 'dpr-filter' },
              h(LibraryIcon, { name: 'search', size: 15 }),
              h('input', {
                ref: searchRef, type: 'text', role: 'searchbox', value: query, placeholder: t('filterHint'), 'aria-label': t('filterHint'),
                onChange: e => filter(e.target.value, readingState),
                onKeyDown: e => {
                  if (e.nativeEvent.isComposing) return
                  if (e.key === 'Escape') { e.stopPropagation(); filter('', 'all') }
                  if (e.key === 'Enter' && matches.length === 1) {
                    e.preventDefault()
                    enter(matches[0].topic, matches[0].name)
                  }
                  if (e.key === 'ArrowDown') {
                    e.preventDefault()
                    treeRef.current?.querySelector('[data-dpr-paper]')?.focus()
                  }
                },
              }),
              query && h('button', { type: 'button', style: S.iconBtn, 'aria-label': t('filterClear'),
                onClick: () => { filter('', readingState); searchRef.current?.focus() } }, h(LibraryIcon, { name: 'clear', size: 14 })),
              h('select', { value: readingState, 'aria-label': t('filterStatus'), title: t('filterStatus'),
                onChange: e => filter(query, e.target.value) },
                h('option', { value: 'all' }, t('filterAll')), h('option', { value: 'reading' }, t('filterReading')),
                h('option', { value: 'unread' }, t('filterUnread')), h('option', { value: 'finished' }, t('filterFinished'))),
              h(RowMenu, {
                sortMode, label: t('sortLabel') + ' · ' + t(sortMode),
                items: dprSortOptions().map(key => ({ key, label: t(key), onSelect: () => changeSort(key) })),
              })),
            !libraryError && !storageDown && filtering && !matches.length && h('div', { style: S.empty, role: 'status' },
              t('filterEmpty'), h('button', { type: 'button', className: 'dpr-reset', onClick: () => {
                filter('', 'all'); searchRef.current?.focus()
              } }, t('filterReset'))),
            libraryError && h('div', { role: 'alert', style: S.storageDown }, t('libraryFailed') + ' ' + libraryError),
            !libraryError && storageDown && h('div', {
              style: S.storageDown, role: 'alert', 'data-dpr-storage-unavailable': '',
            }, t('storageUnavailable').replace('{dir}', lib.storage.dir).replace('{error}', lib.storage.error || '')),
            !libraryError && !filtering && lib && !storageDown && topics.length === 0 && h('div', { style: S.empty },
              `${t('empty')}：${t('hint')}`,
              h('div', { style: { display: 'flex', gap: '8px', margin: '10px 0 2px' } },
                h('button', { type: 'button', style: S.linkBtn, onClick: () => uploadSmart() }, h(LibraryIcon, { name: 'upload', size: 14 }), t('uploadBtn')),
                h('button', { type: 'button', style: S.linkBtn, onClick: newTopic }, h(LibraryIcon, { name: 'plus', size: 14 }), t('newTopic')))),
            // 递归渲染专题树（方案 §B2.3）：专题节点可折叠，论文节点是叶子。
            // 数据来自服务端 /api/library 的 `tree`（完整嵌套树）；`papers` 里的 topic 是相对路径，
            // 逐节点用 path 精确匹配（**不用前缀匹配** —— `A` 会误伤兄弟 `A/B`，R10 的教训）。
            // 树的外面套一层「限高」容器：量出来的可用高度落在这一层，树自己在里面滚——
            // 头部按钮固定不动，右侧是宿主全局样式的细滚动条（看得见、能拖）。
            h('div', {
              ref: treeRef, 'data-dpr-tree-max': treeMax || null,
              style: { flex: '1 1 auto', minHeight: 0, display: 'flex', flexDirection: 'column', ...(treeMax ? { maxHeight: treeMax + 'px' } : {}) },
            },
              h('div', { role: 'tree', style: S.treeScroll, 'aria-label': t('library') },
                (lib?.tree ?? topics.map((topic) => ({ name: topic, path: topic, papers: [], children: [] }))).map((node) => renderNode(node, 0)))),
          )

      return h('div', {
        style: S.root, 'data-dsh-plugin': 'dsh-paper-reader', 'data-dsh-surface': 'sidebar',
      },
        h('input', { ref: attachmentInput, type: 'file', hidden: true, onChange: attachFile }),
        h('input', { ref: fileInput, type: 'file', multiple: true, accept: '.pdf,application/pdf', style: { display: 'none' }, onChange: onFile }),
        // 会话动作依赖文献树的 enter；退出伴读后一起卸载，已打开的阅读器则继续常驻。
        h(SessionActions, { uiWorkspace, enter }),
        tree,
        askTopic && createPortal(
          h(AskText, {
            title: t('newTopic') + '：', confirmText: t('ok'), cancelText: t('cancel'),
            onConfirm: (name) => {
              setAskTopic(false)
              createTopic(name).catch((err) => toast(t('newTopicFail') + ': ' + err.message))
            },
            onCancel: () => setAskTopic(false),
          }),
          document.body),
        // 新建子专题（方案 §B2.3）：输入的是**相对父专题的名字**，服务端拼成路径后 mkdir
        askSub && createPortal(
          h(AskText, {
            title: `${t('newSubTopic')}：${askSub.parent}/`, confirmText: t('ok'), cancelText: t('cancel'),
            onConfirm: (name) => { const p = askSub.parent; setAskSub(null); createSubTopic(p, name) },
            onCancel: () => setAskSub(null),
          }),
          document.body),
        // 专题的「移动到…」（方案 §B2.3：专题不做 HTML5 拖拽，改用输入目标父路径；整棵子树跟着走）。
        // 论文则可以直接拖到别的专题上（见上方「拖拽论文到别的专题」）。
        moving && createPortal(
          h(AskText, {
            title: t('moveTopicTitle'),
            initial: (() => { const parts = moving.topic.split('/'); parts.pop(); return parts.join('/') })(),
            confirmText: t('ok'), cancelText: t('cancel'),
            onConfirm: (parent) => {
              const mv = moving
              setMoving(null)
              const name = mv.topic.split('/').pop()
              const to = parent.trim() ? `${parent.trim().replace(/\/+$/, '')}/${name}` : name
              doRename('topic', mv.topic, null, to)
            },
            onCancel: () => setMoving(null),
          }),
          document.body),
        // 论文移动：目标专题直接选，避免手输嵌套路径；重命名则在树行内联完成。
        movingPaper && createPortal(
          h(MovePaperDialog, {
            topics: destinationTopics, currentTopic: movingPaper.topic,
            onConfirm: (toTopic) => doMovePaper(movingPaper.topic, movingPaper.name, toTopic),
            onCancel: () => setMovingPaper(null),
          }),
          document.body),
        // 回收站面板：清单与「能否恢复」都以服务端为准；恢复、彻底删除之后树与角标一起刷新
        batchOpen && lib?.libraryId && createPortal(
          h(BatchTranslateDialog, { key: lib.libraryId, libraryId: lib.libraryId,
            papers: Array.from(paperIndex.direct.values()).flat(), onClose: () => setBatchOpen(false) }), document.body),
        trashOpen && createPortal(
          h(TrashDialog, { initial: trash, onData: setTrash, onChanged: refresh, onClose: () => setTrashOpen(false) }),
          document.body),
        // 从 Zotero 导入：头部图标 → 弹窗（检测/选择集合/进度/结果）；导入成功刷新文献树
        zoteroOpen && createPortal(
          h(ZoteroDialog, { onClose: () => setZoteroOpen(false) }),
          document.body),
        // 删除：确认框必须列出服务端给的清单；专题删除还要输入专题名
        delDlg && createPortal(
          h(ConfirmDelete, {
            ...deleteDetails(), destructive: true,
            cancelText: t('cancel'),
            // 手输专题名确认保留在「批量清空」这一步（与单篇删除同强度，不放松）
            requireText: delDlg.kind === 'paper' ? undefined : delDlg.name,
            onConfirm: delDlg.kind === 'topic-clear' ? doClearTopic : delDlg.kind === 'paper' ? doDeletePaper : doDeleteTopic,
            onCancel: () => setDelDlg(null),
          }),
          document.body),
      )
    }

    /* ---------- 论文伴读模式：默认不接管侧栏 ----------
       sidebar.workspaces 是 single slot，注册即遮蔽官方工作区列表——「一装就覆盖」
       对用户不礼貌。改为按需注册：默认不注册（官方侧栏原样），sidebar.footer.action
       （list slot，侧栏底部常驻）放一个开关行，点击注册/注销文献库树，localStorage 记忆。
       阅读器悬浮层走 shell.overlay 常驻注册，与本开关无关——退出模式时
       已打开的 PDF 页签和伴读会话照常工作，随时可切回。 */
    let paperMode = false
    let disposeLibrarySlot = null
    let disposeCitationSlot = null
    let clientApi = null // apply() 里注入 { slots, layout, uiWorkspace, sidebarRight }

    function applyPaperMode(on) {
      paperMode = on
      try { localStorage.setItem('dpr.mode', on ? 'paper' : '') } catch { /* 隐私模式写不了就算了 */ }
      if (!clientApi) return
      if (on && !disposeLibrarySlot) {
        // 注销整个 inject 而非只注销当前条目，避免关闭后侧栏重建又把阅读器挂回来。
        disposeLibrarySlot = clientApi.slots.inject('sidebar.workspaces', () => {
          return clientApi.slots.register({
            name: 'sidebar.workspaces', priority: -1000, locale: NS,
          }, function LibrarySection(slot) {
            return h(LibraryTree, {
              layout: clientApi.layout, uiWorkspace: clientApi.uiWorkspace,
              sidebarRight: clientApi.sidebarRight,
              wide: slot?.wide, expandSidebar: slot?.expandSidebar,
            })
          })
        })
      } else if (!on && disposeLibrarySlot) {
        disposeLibrarySlot()
        disposeLibrarySlot = null
      }
      if (on && !disposeCitationSlot) {
        const unsubscribe = clientApi.slots.inject('conversation.chat.turnTail', () => clientApi.slots.register({
          name: 'conversation.chat.turnTail', id: 'dpr-page-citations', locale: NS,
        }, PaperCitationTail))
        const unbind = bindCitationPreviews()
        disposeCitationSlot = () => { unbind(); unsubscribe() }
      } else if (!on && disposeCitationSlot) {
        disposeCitationSlot()
        disposeCitationSlot = null
      }
    }

    const MODE = {
      // 展开态：对齐官方 panelRow（36px 高、radius 8、hover 官方交互色）
      wide: { display: 'flex', alignItems: 'center', gap: '8px', width: '100%', minHeight: '36px', padding: '7px 8px', borderRadius: '8px', border: 'none', background: 'none', cursor: 'pointer', font: 'inherit', textAlign: 'left', color: 'var(--dsw-alias-label-secondary, #656d76)' },
      selected: { background: 'var(--dsw-alias-interactive-bg-active, var(--dsw-alias-interactive-bg-hover))', color: 'var(--dsw-alias-brand-primary)', fontWeight: 600 },
      // 收起态（rail）：36×36 圆形图标钮，对齐官方 rail 控件
      rail: { width: '36px', height: '36px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', borderRadius: '50%', border: 'none', background: 'none', cursor: 'pointer', font: 'inherit', color: 'var(--dsw-alias-label-primary, #24292f)' },
    }

    function WorkspaceVisibilityToggle() {
      const [count, setCount] = useState(0)
      const [hidden, setHidden] = useState(() => {
        try { return localStorage.getItem('dpr.hidePaperChats') === '1' } catch { return false }
      })
      useEffect(() => {
        if (!hidden) return
        const workspaces = clientApi?.uiWorkspace?.workspaces?.list
        if (!workspaces?.subscribe || !workspaces.getSnapshot
          || !window.CSS?.supports?.('selector(:has(*))')) {
          try { localStorage.removeItem('dpr.hidePaperChats') } catch { /* 本次会话恢复原列表 */ }
          setHidden(false)
          toast(t('filterUnavailable'))
          return
        }
        const style = document.createElement('style')
        document.head.appendChild(style)
        let frame = 0
        const update = () => {
          frame = 0
          const rows = dprPaperWorkspaceRows(workspaces.getSnapshot())
          setCount(rows.groups.size)
          const css = dprWorkspaceFilterCss(rows)
          if (style.textContent !== css) style.textContent = css
        }
        const schedule = () => { if (!frame) frame = requestAnimationFrame(update) }
        const offGroups = workspaces.subscribe(schedule)
        update()
        return () => {
          cancelAnimationFrame(frame)
          offGroups()
          style.remove()
        }
      }, [hidden])
      const label = hidden ? t('showWorkspaces').replace('{n}', String(count)) : t('hideWorkspaces')
      return h('button', {
        type: 'button', 'data-dpr-filter-chats': '', title: label, 'aria-label': label,
        style: { ...MODE.rail, width: 'auto', padding: '0 8px', gap: '5px', borderRadius: '8px', fontSize: '12px',
          whiteSpace: 'nowrap', flexShrink: 0, ...(hidden ? MODE.selected : {}) },
        onClick: () => {
          try { localStorage.setItem('dpr.hidePaperChats', hidden ? '0' : '1') } catch { /* 本次切换仍有效 */ }
          setHidden(!hidden)
        },
      }, h(LibraryIcon, { name: hidden ? 'eyeOff' : 'eye', size: 16 }),
      hidden ? t('showShort').replace('{n}', String(count)) : t('hideShort'))
    }

    function PaperModeToggle(props) {
      const wide = props?.wide !== false
      const [on, setOn] = useState(paperMode)
      const toggle = h('button', {
        type: 'button', 'data-dsh-plugin': 'dsh-paper-reader', 'data-dsh-surface': 'paper-mode', 'data-dpr-mode': '',
        title: on ? t('modeExitTip') : t('modeEnterTip'),
        'aria-label': t('mode'),
        'aria-pressed': on ? 'true' : 'false',
        style: { ...(wide ? MODE.wide : MODE.rail), minWidth: 0, ...(on ? MODE.selected : {}) },
        onClick: () => { applyPaperMode(!paperMode); setOn(paperMode) },
      }, h(LibraryIcon, { name: 'library', size: 18 }), wide && h('span', null, t('mode')))
      if (!wide) return toggle
      return h('div', { style: { display: 'flex', alignItems: 'center', width: '100%' } },
        toggle, !on && h(WorkspaceVisibilityToggle))
    }

    /* ---------- 设置面板：Jev 重排 + 翻译端点统一管理 ----------
       settings.section 面板（与官方 通用设置/模型 同款缝）。两张端点卡片共用一套
       读写口（GET 掩码回显 / POST 预检后落盘 / DELETE 回落默认），key 明文永不回传，
       留空即沿用已保存的那把。保存即生效：宿主每次调用都现读配置文件。 */
    const SET = {
      card: { border: '1px solid var(--dsw-alias-border-l1, #d0d7de)', borderRadius: '12px', padding: '18px 20px', margin: '0 0 12px', background: 'var(--dsw-alias-bg-layer-1, #fff)' },
      title: { fontSize: '15px', fontWeight: 600, color: 'var(--dsw-alias-label-primary, #24292f)', margin: '0 0 4px' },
      desc: { fontSize: '12px', lineHeight: '1.6', color: 'var(--dsw-alias-label-secondary, #656d76)', margin: '0 0 12px' },
      label: { display: 'block', fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #656d76)', margin: '10px 0 4px' },
      input: { width: '100%', boxSizing: 'border-box', fontSize: '13px', padding: '6px 8px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l1, #d0d7de)', background: 'var(--dsw-alias-bg-layer-2, #f6f8fa)', color: 'var(--dsw-alias-label-primary, #24292f)' },
      row: { display: 'flex', alignItems: 'center', gap: '10px', marginTop: '12px' },
      btn: { fontSize: '13px', padding: '6px 14px', borderRadius: '6px', border: 'none', cursor: 'pointer', background: 'var(--dsw-alias-button-primary-fill, #1f6feb)', color: 'var(--dsw-alias-label-primary-foreground, #fff)' },
      btnGhost: { fontSize: '12px', padding: '6px 10px', borderRadius: '6px', cursor: 'pointer', background: 'none', border: '1px solid var(--dsw-alias-border-l1, #d0d7de)', color: 'var(--dsw-alias-label-secondary, #656d76)' },
      ok: { fontSize: '12px', color: 'var(--dsw-alias-state-success-primary, #3fb950)' },
      err: { fontSize: '12px', color: 'var(--dsw-alias-state-error-primary, #f85149)' },
      meta: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #656d76)' },
    }

    function EndpointCard(props) {
      const [cfg, setCfg] = useState(null) // GET 结果（含 apiKeyHint/source）
      const [form, setForm] = useState({ baseUrl: '', model: '', apiKey: '', batchSize: '' })
      const [busy, setBusy] = useState(false)
      const [msg, setMsg] = useState(null) // { ok, text }
      const load = useCallback(() => {
        api(props.path).then((d) => {
          setCfg(d)
          setForm({
            baseUrl: d.baseUrl || '',
            model: d.model || '',
            apiKey: '',
            // null = 未显式配置（回落 profile / 默认 10），输入框留空展示占位符
            ...(props.batchSize ? { batchSize: d.batchSize != null ? String(d.batchSize) : '' } : {}),
          })
        }).catch((e) => setMsg({ ok: false, text: String(e.message || e) }))
      }, [props.path])
      useEffect(() => { void load() }, [load])
      const sourceText = !cfg ? '' : { file: t('setSourceFile'), profile: t('setSourceProfile'), env: t('setSourceEnv'), none: t('setSourceNone') }[cfg.source] || ''
      const save = async () => {
        setBusy(true); setMsg(null)
        try {
          await api(props.path, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify(form),
          })
          setMsg({ ok: true, text: t('setSaved') })
          load()
        } catch (e) { setMsg({ ok: false, text: String(e.message || e) }) } finally { setBusy(false) }
      }
      const clear = async () => {
        setBusy(true); setMsg(null)
        try {
          await api(props.path, { method: 'DELETE' })
          setMsg({ ok: true, text: t('setCleared') })
          load()
        } catch (e) { setMsg({ ok: false, text: String(e.message || e) }) } finally { setBusy(false) }
      }
      const field = (key, label, placeholder, type) => h('div', null,
        h('label', { style: SET.label }, label, props.optional && key !== 'apiKey' ? `（${t('setOptional')}）` : ''),
        h('input', {
          style: SET.input, type: type || 'text', value: form[key], placeholder, disabled: busy,
          onChange: (e) => setForm({ ...form, [key]: e.target.value }),
        }),
      )
      return h('div', { style: SET.card, 'data-dsh-plugin': 'dsh-paper-reader', 'data-dsh-part': 'settings-card' },
        h('details', { className: 'dpr-endpoint' },
          h('summary', null, h('strong', null, props.title), h('span', { style: SET.meta }, sourceText)),
          h('p', { style: SET.desc }, props.desc),
          field('baseUrl', t('setBaseUrl'), props.baseUrlPlaceholder),
          field('model', t('setModel'), props.modelPlaceholder),
          field('apiKey', t('setKey'), cfg?.hasApiKey ? t('setKeyKeep') + cfg.apiKeyHint : props.keyPlaceholder, 'password'),
          // 批大小仅嵌入卡片有（issue #14）：预检会按这个值真打一批，端点限流当场暴露而不是首次检索才失败
          props.batchSize ? field('batchSize', t('setEmbedBatchSize'), '10') : null,
          h('div', { style: SET.row },
            h('button', { type: 'button', style: SET.btn, disabled: busy, onClick: save }, busy ? t('setSaving') : t('setSave')),
            cfg?.source === 'file' ? h('button', { type: 'button', style: SET.btnGhost, disabled: busy, onClick: clear }, t('setClear')) : null,
          ),
        ),
        msg && h('p', { style: msg.ok ? SET.ok : SET.err, role: msg.ok ? 'status' : 'alert' }, msg.text),
      )
    }

    /* ---------- 全文翻译模型：默认跟随 Harness，可选插件内专用覆盖 ----------
       跟随只在每次任务开始时读 agentDefaultModel，由服务端经 ctx.llm 调用；
       自定义端点仍写插件自己的 translate.json，两个方向都不调用 Harness saveSelection。 */
    const TRANSLATE_PROVIDERS = [
      { id: 'deepseek', name: 'DeepSeek', mark: 'DS', icon: 'deepseek.svg', baseUrl: 'https://api.deepseek.com/v1', keyUrl: 'https://platform.deepseek.com/api_keys' },
      { id: 'openai', name: 'OpenAI', mark: '◎', icon: 'openai.svg', mono: true, baseUrl: 'https://api.openai.com/v1', keyUrl: 'https://platform.openai.com/api-keys' },
      { id: 'anthropic', name: 'Anthropic', mark: 'A', icon: 'anthropic.svg', baseUrl: 'https://api.anthropic.com/v1', keyUrl: 'https://console.anthropic.com/settings/keys' },
      { id: 'gemini', name: 'Gemini', mark: '✦', icon: 'gemini.svg', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', keyUrl: 'https://aistudio.google.com/app/apikey' },
      { id: 'zhipu', name: '智谱 GLM', mark: 'GL', icon: 'zhipu.svg', baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4', keyUrl: 'https://open.bigmodel.cn/usercenter/proj-mgmt/apikeys' },
      { id: 'custom', name: '自定义', mark: '+', baseUrl: '', keyUrl: '' },
    ]
    function translateProviderFor(baseUrl) {
      const u = (baseUrl || '').toLowerCase()
      if (/deepseek/.test(u)) return 'deepseek'
      if (/openai\.com/.test(u)) return 'openai'
      if (/anthropic/.test(u)) return 'anthropic'
      if (/googleapis\.com/.test(u)) return 'gemini'
      if (/bigmodel|z\.ai/.test(u)) return 'zhipu'
      return 'custom'
    }
    function TranslateProviderIcon({ provider, size = 22 }) {
      if (!provider.icon) return provider.mark || '+'
      return h('img', {
        src: dprBase() + '/vendor/' + provider.icon, alt: '', 'aria-hidden': 'true',
        'data-dpr-provider-icon': provider.id,
        style: { width: size, height: size, objectFit: 'contain', display: 'block', background: '#fff', borderRadius: 4 },
      })
    }
    function TranslationPlanCard() {
      const [plan, setPlan] = useState(null)
      const [saving, setSaving] = useState(false)
      const [message, setMessage] = useState('')
      const fields = [
        ['pages', 'planPages', 5, 200], ['memoryMiB', 'planMemory', 1024, 16384],
        ['rpm', 'planRpm', 0, 100000], ['tpm', 'planTpm', 0, 100000000],
      ]
      useEffect(() => {
        let live = true
        api('/translate/plan').then(data => { if (live) setPlan(data) })
          .catch(err => { if (live) setMessage(String(err.message || err)) })
        return () => { live = false }
      }, [])
      const save = async event => {
        event.preventDefault()
        if (!plan || saving) return
        setSaving(true)
        setMessage('')
        try {
          const body = Object.fromEntries(fields.map(([key]) => [key, Number(plan[key])]))
          setPlan(await api('/translate/plan', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
          }))
          setMessage(t('setTranslateOptionsSaved'))
        } catch (err) { setMessage(String(err.message || err)) } finally { setSaving(false) }
      }
      return h('form', { style: SET.card, onSubmit: save, 'aria-label': t('planTitle') },
        h('h3', { style: SET.title }, t('planTitle')),
        h('p', { style: { ...SET.desc, marginBottom: 0 } }, t('planHint')),
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%, 200px),1fr))', columnGap: 14 } },
          fields.map(([key, label, min, max]) => h('label', { key, style: SET.label }, t(label),
            h('input', { name: key, style: { ...SET.input, display: 'block', marginTop: 5 }, type: 'number', min, max,
              required: true, step: 1, disabled: !plan || saving, value: plan?.[key] ?? '',
              onChange: e => { setPlan({ ...plan, [key]: e.target.value }); setMessage('') } })))),
        h('div', { style: SET.row },
          h('button', { type: 'submit', style: SET.btn, disabled: !plan || saving }, t('setStorageSave')),
          h('span', { role: 'status', style: { ...SET.desc, margin: 0 } }, message)))
    }

    function TranslateSettingsCard() {
      const [cfg, setCfg] = useState(null)
      const [mode, setMode] = useState('follow')
      const [providerId, setProviderId] = useState('deepseek')
      const [draft, setDraft] = useState({ id: 'new', baseUrl: TRANSLATE_PROVIDERS[0].baseUrl, model: '', apiKey: '' })
      const [models, setModels] = useState([])
      const [options, setOptions] = useState({ splitTokens: 100000, maxOutputTokens: 32768, qps: 16, layoutDevice: 'cpu' })
      const [device, setDevice] = useState(null)
      const [deviceMsg, setDeviceMsg] = useState('')
      const [manualModel, setManualModel] = useState(false)
      const [busy, setBusy] = useState('')
      const [msg, setMsg] = useState(null)
      const [deleteArmed, setDeleteArmed] = useState(false)
      const modelRequest = useRef(0)
      const provider = TRANSLATE_PROVIDERS.find((p) => p.id === providerId) || TRANSLATE_PROVIDERS[0]
      const endpoints = (cfg?.endpoints || []).filter((e) => e.source !== 'harness')
      const endpointProvider = (e) => TRANSLATE_PROVIDERS.some((p) => p.id === e?.provider) ? e.provider : translateProviderFor(e?.baseUrl)
      const load = useCallback(() => {
        modelRequest.current += 1
        return api('/translate/config').then((d) => {
          setCfg(d)
          setOptions(d.options || { splitTokens: 100000, maxOutputTokens: 32768, qps: 16, layoutDevice: 'cpu' })
          setMode(d.mode === 'follow' ? 'follow' : 'custom')
          const saved = (d.endpoints || []).filter((e) => e.source !== 'harness')
          const active = saved.find((e) => e.id === d.activeId) || saved[0] || null
          if (active) {
            setProviderId(TRANSLATE_PROVIDERS.some((p) => p.id === active.provider) ? active.provider : translateProviderFor(active.baseUrl))
            setDraft({ id: active.id, baseUrl: active.baseUrl || '', model: active.model || '', apiKey: '' })
            setModels(active.model ? [active.model] : [])
          } else {
            setProviderId('deepseek')
            setDraft({ id: 'new', baseUrl: TRANSLATE_PROVIDERS[0].baseUrl, model: '', apiKey: '' })
            setModels([])
          }
          setMsg(null)
          setDeleteArmed(false)
        }).catch((e) => setMsg({ ok: false, text: String(e.message || e) }))
      }, [])
      useEffect(() => { void load() }, [load])

      const chooseProvider = (id) => {
        modelRequest.current += 1
        setBusy('')
        setProviderId(id)
        const preset = TRANSLATE_PROVIDERS.find((p) => p.id === id) || TRANSLATE_PROVIDERS[0]
        const saved = endpoints.find((e) => e.source === 'file' && endpointProvider(e) === id)
        setDraft({
          id: saved?.id || 'new',
          baseUrl: saved?.baseUrl || preset.baseUrl,
          model: saved?.model || '',
          apiKey: '',
        })
        setModels(saved?.model ? [saved.model] : [])
        setManualModel(false)
        setMsg(null)
        setDeleteArmed(false)
      }
      const discover = async () => {
        if (busy === 'save' || busy === 'follow') return
        const seq = ++modelRequest.current
        setBusy('models'); setMsg(null)
        try {
          const d = await api('/translate/models', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: draft.id, baseUrl: draft.baseUrl.trim(), apiKey: draft.apiKey.trim() }),
          })
          if (seq !== modelRequest.current) return
          setModels(d.models || [])
          setManualModel(false)
          setDraft((old) => ({ ...old, model: d.models?.includes(old.model) ? old.model : (d.models?.[0] || old.model) }))
          setMsg({ ok: true, text: t('setTranslateDiscovered').replace('{n}', String(d.models?.length || 0)) })
        } catch (e) {
          if (seq === modelRequest.current) { setManualModel(true); setMsg({ ok: false, text: String(e.message || e) }) }
        } finally {
          if (seq === modelRequest.current) setBusy('')
        }
      }
      // 输入停顿后自动获取；已有 Key 的端点不会仅因打开设置页就发请求。
      useEffect(() => {
        if (mode !== 'custom' || !draft.apiKey.trim()) return
        const timer = setTimeout(() => { void discover() }, 700)
        return () => clearTimeout(timer)
      }, [draft.apiKey, draft.baseUrl, providerId, mode])

      const follow = async () => {
        if (mode === 'follow') return
        modelRequest.current += 1
        setBusy('follow'); setMsg(null)
        try {
          await api('/translate/config/selection', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'harness' }),
          })
          await load()
          setMode('follow')
          toast(t('setTranslateFollowSet'))
        } catch (e) { setMsg({ ok: false, text: String(e.message || e) }) } finally { setBusy('') }
      }
      const saveModel = async (model) => {
        const name = (model || '').trim()
        if (!name) return
        modelRequest.current += 1
        setBusy('save'); setMsg(null)
        try {
          await api('/translate/config', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              id: draft.id, label: provider.name, provider: provider.id,
              baseUrl: draft.baseUrl.trim(), apiKey: draft.apiKey.trim(), model: name,
            }),
          })
          await load()
          setMode('custom')
          setMsg({ ok: true, text: t('setTranslateSaved') })
          toast(t('setTranslateSaved'))
        } catch (e) { setMsg({ ok: false, text: String(e.message || e) }) } finally { setBusy('') }
      }
      const saveOptions = async () => {
        setBusy('options'); setMsg(null)
        try {
          const d = await api('/translate/config/options', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ splitTokens: Number(options.splitTokens), maxOutputTokens: Number(options.maxOutputTokens), qps: Number(options.qps) }),
          })
          setOptions(d.options)
          setMsg({ ok: true, text: t('setTranslateOptionsSaved') })
          toast(t('setTranslateOptionsSaved'))
        } catch (e) { setMsg({ ok: false, text: String(e.message || e) }) } finally { setBusy('') }
      }
      const remove = async () => {
        if (!draft.id || draft.id === 'new' || draft.id === 'profile') return
        if (!deleteArmed) { setDeleteArmed(true); return }
        setBusy('delete'); setMsg(null)
        try {
          await api('/translate/config?id=' + encodeURIComponent(draft.id), { method: 'DELETE' })
          await api('/translate/config/selection', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'harness' }),
          })
          await load()
          setMode('follow')
          toast(t('setTranslateDeleted'))
        } catch (e) { setMsg({ ok: false, text: String(e.message || e) }) } finally { setBusy(''); setDeleteArmed(false) }
      }

      // DSH's primary fill can be white in dark mode. Tint the actual card surface instead.
      const ink = 'var(--dsw-alias-label-primary, #24292f)'
      const selectedBg = 'color-mix(in srgb, #5284ef 10%, var(--dsw-alias-bg-layer-1, #fff))'
      const accent = 'color-mix(in srgb, #3977eb 45%, ' + ink + ')'
      const modeStyle = (selected) => ({
        flex: 1, minWidth: 0, display: 'flex', alignItems: 'flex-start', gap: 9, textAlign: 'left',
        padding: '12px', borderRadius: '9px', cursor: 'pointer',
        border: `1px solid ${selected ? accent : 'var(--dsw-alias-border-l1, #d8dce4)'}`,
        color: ink, background: selected ? selectedBg : 'var(--dsw-alias-bg-layer-1, #fff)',
        boxShadow: selected ? '0 0 0 1px ' + accent : 'none',
      })
      const radio = (selected) => h('span', { style: { width: '15px', height: '15px', marginTop: 2, flex: 'none', borderRadius: '50%', border: `1.5px solid ${selected ? accent : '#b8bec9'}`, display: 'grid', placeItems: 'center' } },
        selected ? h('span', { style: { width: 7, height: 7, borderRadius: '50%', background: accent } }) : null)
      const small = { fontSize: '11px', lineHeight: 1.55, color: 'var(--dsw-alias-label-secondary, #6d7480)' }
      const badge = { width: 29, height: 29, flex: 'none', display: 'grid', placeItems: 'center', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l1, #e5e7ec)', color: 'var(--dsw-alias-label-secondary, #5269d8)', background: 'var(--dsw-alias-bg-layer-2, #fff)', fontSize: 10, fontWeight: 650 }
      const savedForProvider = endpoints.some((e) => e.source === 'file' && endpointProvider(e) === providerId)
      const savedCount = endpoints.filter((e) => e.source === 'file').length
      const optionField = (key, label, hint, min, max) => h('div', { style: { marginTop: 10 } },
        h('label', { style: { ...SET.label, margin: '0 0 4px' } }, label),
        h('input', {
          type: 'number', min, max, step: 1, value: options[key], 'data-dpr-translate-option': key,
          style: SET.input,
          onChange: (e) => setOptions({ ...options, [key]: e.target.value }),
        }),
        h('p', { style: { ...small, margin: '5px 0 0' } }, hint),
      )

      const LAYOUT_DEVICE_KEY = { cpu: 'setTranslateLayoutCpu', auto: 'setTranslateLayoutAuto', dml: 'setTranslateLayoutDml', cuda: 'setTranslateLayoutCuda' }
      // The inference device belongs to the PDF engine, independent of the model provider.
      const layoutDevice = device ?? options.layoutDevice ?? 'cpu'
      const deviceHint = { dml:'setTranslateDmlHint', cuda:'setTranslateCudaHint', auto:'setTranslateAutoHint' }[layoutDevice]
      const savePreference = async (key, value) => {
        if (busy || !cfg) return
        setBusy('preference')
        try {
          const d = await api('/translate/config/options', {
            method:'POST', headers:{ 'content-type':'application/json' }, body:JSON.stringify({ [key]:value }),
          })
          setOptions(prev => ({ ...prev, [key]:d.options[key] }))
        } catch (err) { toast(String(err.message || err)) }
        finally { setBusy('') }
      }
      const saveDevice = async () => {
        if (!cfg || busy) return
        setBusy('device')
        setDeviceMsg('')
        try {
          const result = await api('/translate/config/options', {
            method:'POST', headers:{ 'content-type':'application/json' }, body:JSON.stringify({ layoutDevice }),
          })
          setOptions(prev => ({ ...prev, layoutDevice:result.options.layoutDevice }))
          setDevice(null)
          setDeviceMsg(t('setTranslateOptionsSaved'))
        } catch (err) {
          setDeviceMsg(String(err.message || err))
        } finally { setBusy('') }
      }
      const layoutDeviceField = () => h('div', { style: { padding: '0 16px 15px' } },
        h('label', { htmlFor:'dpr-layout-device', style: { ...SET.label, color:ink, fontWeight:600, margin: '0 0 6px' } }, t('setTranslateLayoutDevice')),
        h('div', { style:{ ...SET.row, marginTop:0 } },
          h('select', {
            id:'dpr-layout-device', value:layoutDevice, 'data-dpr-translate-option':'layoutDevice',
            style:{ ...SET.input, background:'var(--dsw-alias-bg-layer-1, #fff)', minWidth:0, flex:1, color:ink },
            disabled:!cfg || busy==='device',
            onChange:e=>{setDevice(e.target.value);setDeviceMsg('')},
          }, Object.keys(LAYOUT_DEVICE_KEY).map(c=>h('option', { key:c, value:c }, t(LAYOUT_DEVICE_KEY[c])))),
          h('button',{type:'button', 'data-dpr-layout-save':'', onClick:saveDevice,
            style:{...SET.btnGhost, color:ink, opacity:!cfg || busy || layoutDevice===options.layoutDevice ? .6 : 1},
            disabled:!cfg || !!busy || layoutDevice===options.layoutDevice,
          }, busy==='device' ? t('setSaving') : t('setStorageSave'))),
        h('p', { style: { ...small, margin: '5px 0 0' } }, deviceHint ? t(deviceHint)+' ' : '', t('setTranslateLayoutDeviceHint')),
        deviceMsg && h('div', { role:'status', style:{ ...small, color:ink, marginTop:4 } }, deviceMsg),
      )

      return h('div', { style: { ...SET.card, padding: 0, overflow: 'hidden' }, 'data-dsh-plugin': 'dsh-paper-reader', 'data-dsh-part': 'settings-card', 'data-dpr-translate-settings': mode },
        h('div', { style: { padding: '16px 16px 14px', borderBottom: '1px solid var(--dsw-alias-border-l1, #e5e7ec)' } },
          h('h3', { style: SET.title }, t('setTranslateTitle')),
          h('p', { style: { ...SET.desc, margin: 0 } }, t('setTranslateDesc')),
        ),
        h('div', { style: { display: 'flex', gap: 9, padding: '14px 16px' }, role: 'radiogroup', 'aria-label': t('setTranslateTitle') },
          h('button', { type: 'button', role: 'radio', 'aria-checked': mode === 'follow', 'data-dpr-translate-follow': '', style: modeStyle(mode === 'follow'), onClick: follow },
            radio(mode === 'follow'),
            h('span', null,
              h('span', { style: { display: 'block', fontSize: 12, fontWeight: 650 } }, t('setTranslateFollow'), ' ', h('span', { style: { ...small, color: accent } }, t('setTranslateDefault'))),
              h('span', { style: { ...small, display: 'block', marginTop: 5 } }, t('setTranslateFollowDesc')),
            ),
          ),
          h('button', { type: 'button', role: 'radio', 'aria-checked': mode === 'custom', 'data-dpr-translate-custom': '', style: modeStyle(mode === 'custom'), onClick: () => { setMode('custom'); setMsg(null) } },
            radio(mode === 'custom'),
            h('span', null,
              h('span', { style: { display: 'block', fontSize: 12, fontWeight: 650 } }, t('setTranslateCustom')),
              h('span', { style: { ...small, display: 'block', marginTop: 5 } }, t('setTranslateCustomDesc')),
            ),
          ),
        ),
        h('div', {style:{padding:'0 16px 14px'}},
          h('div', {style:{...SET.row, marginTop:0, justifyContent:'space-between'}},
            h('label',{htmlFor:'dpr-thinking',style:{fontWeight:600,color:ink}}, t('setThinkMode')),
            h('select',{id:'dpr-thinking',style:{...SET.input,width:'auto',color:ink,background:'var(--dsw-alias-bg-layer-1, #fff)'},disabled:!cfg||!!busy,value:options.thinking||'off',
              onChange:e=>savePreference('thinking',e.target.value)},
              ...[['off','setThinkOff'],['on','setThinkOn'],['auto','setThinkAuto']].map(([value,label])=>h('option',{key:value,value},t(label))))),
          h('div',{style:{...small,marginTop:5}},t('setThinkHint')),
          h('label',{style:{...small,display:'flex',gap:6,alignItems:'center',marginTop:8}},
            h('input',{type:'checkbox',disabled:!cfg||!!busy,checked:!!options.reuseAcrossModels,onChange:e=>savePreference('reuseAcrossModels',e.target.checked)}), t('setReuseModels'))),
        layoutDeviceField(),
        mode === 'follow' ? h('div', { style: { margin: '0 16px 16px', padding: 14, display: 'flex', alignItems: 'center', gap: 12, borderRadius: 9, border: '1px solid var(--dsw-alias-border-l1, #dce1f4)', color: ink, background: selectedBg } },
          h('span', { style: { ...badge, width: 36, height: 36 } }, h(TranslateProviderIcon, { provider: TRANSLATE_PROVIDERS.find((p) => p.id === translateProviderFor(cfg?.harness?.providerName)) || TRANSLATE_PROVIDERS[5], size: 24 })),
          h('div', { style: { minWidth: 0 } },
            h('div', { style: small }, '● ', t('setTranslateCurrentFollow')),
            cfg?.harness ? h('div', { style: { marginTop: 4, fontSize: 13, fontWeight: 650, overflowWrap: 'anywhere' } }, cfg.harness.model, ' ', h('span', { style: { color: 'var(--dsw-alias-label-secondary, #6d7480)', fontWeight: 450 } }, '· ' + cfg.harness.providerName)) : h('div', { style: { ...SET.err, marginTop: 4 } }, t('setTranslateUnavailable')),
            h('div', { style: { ...small, marginTop: 5 } }, t('setTranslateFollowNote')),
          ),
        ) : h('div', null,
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0 16px 10px' } },
            h('strong', { style: { fontSize: 12 } }, t('setTranslateProviders')),
            h('span', { style: small }, t('setTranslateSavedCount').replace('{n}', String(savedCount))),
          ),
          h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 7, padding: '0 16px 14px' } },
            TRANSLATE_PROVIDERS.map((p) => {
              const selected = p.id === providerId
              const saved = endpoints.some((e) => e.source === 'file' && endpointProvider(e) === p.id)
              return h('button', { key: p.id, type: 'button', 'data-dpr-translate-provider': p.id, onClick: () => chooseProvider(p.id), style: { minWidth: 0, display: 'flex', alignItems: 'center', gap: 8, padding: 9, textAlign: 'left', cursor: 'pointer', borderRadius: 8, border: `1px solid ${selected ? accent : 'var(--dsw-alias-border-l1, #e5e7ec)'}`, color: ink, background: selected ? selectedBg : 'var(--dsw-alias-bg-layer-1, #fff)', boxShadow: selected ? '0 0 0 1px ' + accent : 'none' } },
                h('span', { style: badge }, h(TranslateProviderIcon, { provider: p, size: 22 })),
                h('span', { style: { minWidth: 0 } },
                  h('span', { style: { display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 11, fontWeight: 600 } }, p.name),
                  h('span', { style: { ...small, color: saved ? 'var(--dsw-alias-state-success-primary, #27845d)' : small.color } }, saved ? t('setTranslateSavedShort') : (p.id === 'custom' ? 'OpenAI API' : t('setOptional'))),
                ),
              )
            }),
          ),
          h('div', { style: { margin: '0 16px 16px', border: '1px solid var(--dsw-alias-border-l1, #e5e7ec)', borderRadius: 9, overflow: 'hidden' } },
            h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px 12px 8px', gap: 10 } },
              h('strong', { style: { fontSize: 12 } }, provider.name, savedForProvider ? h('span', { style: { ...small, marginLeft: 7, color: 'var(--dsw-alias-state-success-primary, #27845d)' } }, '● ' + t('setTranslateSavedShort')) : null),
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 9 } },
                provider.keyUrl ? h('a', { href: provider.keyUrl, target: '_blank', rel: 'noreferrer', style: { fontSize: 11, color: accent, textDecoration: 'none', whiteSpace: 'nowrap' } }, t('setTranslateApplyKey') + ' ↗') : null,
                draft.id !== 'new' && draft.id !== 'profile' ? h('button', { type: 'button', 'data-dpr-translate-delete': '', style: { ...SET.btnGhost, padding: '2px 5px', fontSize: 10, color: 'var(--dsw-alias-state-error-primary, #f85149)' }, disabled: busy === 'delete', onClick: remove }, deleteArmed ? t('setTranslateDeleteConfirm') : t('setTranslateDelete')) : null,
              ),
            ),
            h('div', { style: { padding: '0 12px 12px' } },
              h('label', { style: SET.label, htmlFor: 'dpr-translate-key' }, t('setKey')),
              h('input', { id: 'dpr-translate-key', 'data-dpr-translate-key': '', style: SET.input, type: 'password', autoComplete: 'off', disabled: busy === 'save', value: draft.apiKey, placeholder: savedForProvider ? t('setKeyKeep') + (endpoints.find((e) => e.id === draft.id)?.apiKeyHint || '') : 'sk-...', onChange: (e) => setDraft({ ...draft, apiKey: e.target.value }) }),
              h('p', { style: { ...small, margin: '6px 0 0', color: busy === 'models' ? accent : small.color } }, busy === 'models' ? t('setTranslateDiscovering') : t('setTranslateKeyAuto')),
              provider.id === 'custom' ? h('div', null,
                h('label', { style: SET.label, htmlFor: 'dpr-translate-url' }, t('setBaseUrl')),
                h('input', { id: 'dpr-translate-url', 'data-dpr-translate-url': '', style: SET.input, type: 'text', value: draft.baseUrl, onChange: (e) => setDraft({ ...draft, baseUrl: e.target.value }) }),
              ) : null,
              h('details', { style: { marginTop: 9 } },
                h('summary', { style: { ...small, cursor: 'pointer' } }, t('setTranslateAdvanced')),
                manualModel ? h('div', null,
                  h('label', { style: SET.label, htmlFor: 'dpr-translate-manual-model' }, t('setTranslateManualModel')),
                  h('div', { style: { display: 'flex', gap: 7 } },
                    h('input', { id: 'dpr-translate-manual-model', 'data-dpr-translate-manual-model': '', style: { ...SET.input, flex: 1, minWidth: 0 }, type: 'text', value: draft.model, placeholder: 'deepseek-chat', onChange: (e) => setDraft({ ...draft, model: e.target.value }) }),
                    h('button', { type: 'button', style: { ...SET.btnGhost, flex: 'none', whiteSpace: 'nowrap' }, disabled: busy === 'save' || !draft.model.trim(), onClick: () => saveModel(draft.model) }, busy === 'save' ? t('setSaving') : t('setTranslateUse')),
                  ),
                ) : null,
                optionField('splitTokens', t('setTranslateSplitTokens'), t('setTranslateSplitHint'), 200, 128000),
                optionField('maxOutputTokens', t('setTranslateMaxOutput'), t('setTranslateMaxOutputHint'), 0, 32768),
                optionField('qps', t('setTranslateQps'), t('setTranslateQpsHint'), 1, 32),
                h('button', { type: 'button', 'data-dpr-translate-options-save': '', style: { ...SET.btnGhost, marginTop: 12 }, disabled: !!busy, onClick: saveOptions }, busy === 'options' ? t('setSaving') : t('setTranslateOptionsSave')),
              ),
            ),
            h('div', { style: { borderTop: '1px solid var(--dsw-alias-border-l1, #e5e7ec)', padding: 12 } },
              h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 } },
                h('strong', { style: { fontSize: 12 } }, t('setTranslateModels'), ' ', h('span', { style: { ...small, fontWeight: 400 } }, models.length ? `(${models.length})` : '')),
                h('button', { type: 'button', 'data-dpr-translate-refresh': '', style: { ...SET.btnGhost, padding: '3px 7px', fontSize: 11 }, disabled: busy === 'models' || busy === 'save', onClick: discover }, t('setTranslateRefresh')),
              ),
              models.length ? h('div', { style: { display: 'grid', gap: 6, maxHeight: 260, overflowY: 'auto' } }, models.map((model) => {
                const using = cfg?.activeId === draft.id && cfg?.source !== 'harness' && draft.model === model
                return h('button', { key: model, type: 'button', 'data-dpr-translate-model': model, disabled: busy === 'save', onClick: () => saveModel(model), style: { display: 'flex', alignItems: 'center', gap: 9, width: '100%', padding: 10, textAlign: 'left', cursor: 'pointer', borderRadius: 7, border: `1px solid ${using ? accent : 'var(--dsw-alias-border-l1, #e5e7ec)'}`, color: ink, background: using ? selectedBg : 'var(--dsw-alias-bg-layer-1, #fff)' } },
                  radio(using),
                  h('span', { style: { flex: 1, minWidth: 0, overflowWrap: 'anywhere', fontSize: 12, fontWeight: 600 } }, model),
                  h('span', { style: { ...small, color: using ? accent : small.color } }, using ? t('setTranslateUsing') : t('setTranslateUse')),
                )
              })) : h('div', { style: { ...small, padding: 14, textAlign: 'center', border: '1px dashed var(--dsw-alias-border-l1, #d8dce4)', borderRadius: 7 } }, t('setTranslateEmpty')),
            ),
          ),
        ),
        h('div', { style: { padding: '0 16px 13px', textAlign: 'center', ...small } }, mode === 'follow' ? t('setTranslateScopeFollow') : t('setTranslateScopeCustom')),
        msg ? h('div', { style: { padding: '0 16px 13px', textAlign: 'center', ...(msg.ok ? SET.ok : SET.err) } }, msg.text) : null,
      )
    }

    /* ---------- 存储目录卡片：文献库放在哪 ----------
       文献库默认在 ~/.dsh-paper-reader/data（Windows 上落在系统盘 C:）。论文、转录缓存、译文都往里存，
       系统盘容易被吃满；这里可以把它指到别的磁盘，保存后立即生效（服务端每次请求都现算生效目录）。
       规矩：
         · 预览数字（多少篇、多大、多少会话会脱钩）来自 POST /storage/check，前端不自拼；
         · 执行必须过页内确认框（搬迁总是确认；只切换在当前库非空时确认），并带 confirm 栅栏；
         · 复制可能要几分钟：轮询 /storage/status 把进度显示出来，不让用户以为卡死；
         · 改完广播 dpr:library-relocated，侧栏树刷新并把当前论文对齐到新库。 */
    /** 宿主有没有「选目录」的原生弹窗：桌面端走全局桥，网页端走 uiWorkspace（远程部署没有这个能力 → 不显示按钮）。 */
    function canPickDirectory() {
      return typeof globalThis.__DSH_DIRECTORY_PICKER__?.pick === 'function'
        || typeof clientApi?.uiWorkspace?.pickDirectory === 'function'
    }
    function StorageCard() {
      const [cfg, setCfg] = useState(null)
      const [value, setValue] = useState('')
      const [migrate, setMigrate] = useState(true)
      const [busy, setBusy] = useState('') // '' | check | run | reset
      const [progress, setProgress] = useState(null)
      const [msg, setMsg] = useState(null) // { ok, text }
      const [confirm, setConfirm] = useState(null) // { plan, doMigrate } | { reset: true }
      const load = useCallback(() => {
        return api('/storage').then((d) => {
          setCfg(d)
          // 设置页指定过 ⇒ 输入框回显它；否则留空、占位符是当前生效位置
          setValue(d.source === 'file' ? d.dir : '')
          setMigrate(d.source !== 'file' && (d.stats?.papers || 0) > 0)
        }).catch((e) => setMsg({ ok: false, text: String(e.message || e) }))
      }, [])
      useEffect(() => { void load() }, [load])

      const pick = async () => {
        try {
          const desktop = globalThis.__DSH_DIRECTORY_PICKER__
          const picked = desktop ? await desktop.pick() : await clientApi.uiWorkspace.pickDirectory()
          if (typeof picked === 'string' && picked) { setValue(picked); setMsg(null) }
        } catch { setMsg({ ok: false, text: t('setStoragePickFail') }) }
      }
      /** 执行切换 + 轮询进度；结束后刷新回显并通知侧栏。 */
      const run = async (dir, withMigration) => {
        setBusy('run')
        const poll = new AbortController()
        const timer = setInterval(() => {
          api('/storage/status', { signal: poll.signal }).then(p => {
            if (!poll.signal.aborted) setProgress(p)
          }).catch(() => {})
        }, 800)
        try {
          const r = await api('/storage/relocate', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ dir, migrate: withMigration, confirm: 'relocate-library' }),
          })
          const result = dprRelocationResult(r, t)
          toast(result.text, !result.ok || r.detachedSessions ? 12000 : 5000)
          setMsg(result)
          window.dispatchEvent(new CustomEvent('dpr:library-relocated'))
          await load()
        } catch (e) {
          setMsg({ ok: false, text: (e && e.message) || String(e) })
        } finally {
          clearInterval(timer)
          poll.abort()
          setProgress(null)
          setBusy('')
        }
      }
      const save = async () => {
        const dir = value.trim()
        if (!dir) { setMsg({ ok: false, text: t('setStorageNeedDir') }); return }
        setBusy('check'); setMsg(null)
        let plan
        try {
          plan = await api('/storage/check', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ dir, migrate }),
          })
        } catch (e) {
          setMsg({ ok: false, text: t('setStorageCheckFail') + '：' + ((e && e.message) || e) })
          setBusy('')
          return
        }
        const papers = (plan.stats && plan.stats.papers) || 0
        // 搬迁总是确认；只切换时当前库非空才确认（空库直接切，没什么可丢）
        if (plan.migrate || papers > 0) { setConfirm({ plan, doMigrate: plan.migrate }); setBusy(''); return }
        await run(plan.dir, false)
      }
      const reset = async () => {
        setConfirm(null)
        setBusy('reset'); setMsg(null)
        try {
          const d = await api('/storage', { method: 'DELETE' })
          const done = t('setStorageResetDone').replace('{dir}', d.dir)
          toast(done)
          window.dispatchEvent(new CustomEvent('dpr:library-relocated'))
          await load()
          setMsg({ ok: true, text: done })
        } catch (e) {
          setMsg({ ok: false, text: (e && e.message) || String(e) })
        } finally { setBusy('') }
      }

      // 来源用短标签（「来源：」由下一行拼）；别复用 setSourceFile 那组——它们自带「当前来源：」前缀，拼起来会重复
      const sourceLabel = !cfg ? '' : { file: t('setStorageSrcFile'), profile: t('setStorageSrcProfile'), env: t('setStorageSrcEnv'), default: t('setStorageSrcDefault') }[cfg.source] || ''
      const progressText = !progress || !progress.busy ? ''
        : progress.phase === 'copy'
          ? t('setStorageBusy').replace('{done}', String(progress.files)).replace('{total}', String(progress.totalFiles))
          : progress.phase === 'verify' ? t('setStorageVerify') : t('setStorageSwitching')
      const small = { ...SET.meta, margin: '6px 0 0' }
      const input = { ...SET.input, flex: 1, minWidth: 0, fontSize: '12px', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' }
      const fill = (text, bag) => text.replace(/\{(\w+)\}/g, (m, k) => (bag && bag[k] !== undefined ? String(bag[k]) : m))
      const stats = cfg && cfg.stats ? fill(t('setStorageStats'), { papers: cfg.stats.papers, files: cfg.stats.files, size: trashBytes(cfg.stats.bytes) }) : ''
      const confirmDialog = (() => {
        if (!confirm) return null
        if (confirm.reset) {
          return h(ConfirmDelete, {
            title: t('setStorageResetConfirmTitle'),
            body: fill(t('setStorageResetConfirmBody'), { dir: cfg?.baseDir || '' }),
            confirmText: t('setStorageReset'), cancelText: t('cancel'),
            onConfirm: () => void reset(), onCancel: () => setConfirm(null),
          })
        }
        const p = confirm.plan
        const bag = {
          papers: p.stats?.papers ?? 0, files: p.stats?.files ?? 0, size: trashBytes(p.stats?.bytes || 0),
          dir: p.dir, from: p.from,
        }
        return h(ConfirmDelete, {
          title: t(confirm.doMigrate ? 'setStorageMigrateConfirmTitle' : 'setStorageSwitchConfirmTitle'),
          detail: fill(t(confirm.doMigrate ? 'setStorageMigrateConfirmBody' : 'setStorageSwitchConfirmBody'), bag)
            + (p.detachedSessions ? '\n' + fill(t('setStorageDetached'), { n: p.detachedSessions }) : ''),
          confirmText: t(confirm.doMigrate ? 'setStorageMove' : 'setStorageSwitch'), cancelText: t('cancel'),
          onConfirm: () => { const doMigrate = confirm.doMigrate; setConfirm(null); void run(p.dir, doMigrate) },
          onCancel: () => setConfirm(null),
        })
      })()
      return h('div', { style: SET.card, 'data-dsh-plugin': 'dsh-paper-reader', 'data-dsh-part': 'settings-card', 'data-dpr-storage-card': '' },
        h('h3', { style: SET.title }, t('setStorageTitle')),

        cfg ? h('p', { style: small, 'data-dpr-storage-current': '' },
          t('setStorageCurrent'), '：',
          h('code', { style: { overflowWrap: 'anywhere', userSelect: 'text' } }, cfg.dir),
          ` · ${t('setStorageSource')}${sourceLabel} · ${cfg.available ? t('setStorageAvailable') : fill(t('setStorageUnavailable'), { error: cfg.error || '' })}`) : null,
        stats && !/^\s*$/.test(stats) ? h('p', { style: small, 'data-dpr-storage-stats': '' }, stats) : null,
        h('details', { className: 'dpr-help' },
          h('summary', null, t('adjustStorage')),
          h('p', null, t('setStorageDesc')),
          h('div', { style: { ...SET.row, marginTop: '10px' } },
            h('input', {
              style: input, type: 'text', value, placeholder: cfg?.baseDir || '', spellCheck: false,
              'data-dpr-storage-input': '', 'aria-label': t('setStorageDir'), disabled: busy === 'run',
              onChange: (e) => setValue(e.target.value),
              onKeyDown: (e) => { if (e.key === 'Enter' && !busy) { e.preventDefault(); void save() } },
            }),
            canPickDirectory() ? h('button', { type: 'button', style: { ...SET.btnGhost, flex: 'none' }, disabled: !!busy, onClick: () => void pick(), 'data-dpr-storage-pick': '' }, t('setStoragePick')) : null,
            h('button', { type: 'button', style: { ...SET.btn, flex: 'none' }, disabled: !!busy || !value.trim(), onClick: () => void save(), 'data-dpr-storage-save': '' }, t('setStorageSave')),
          ),
          h('label', { style: { ...SET.label, display: 'flex', alignItems: 'flex-start', gap: '8px', margin: '10px 0 0' } },
            h('input', {
              type: 'checkbox', checked: migrate, disabled: !!busy, 'data-dpr-storage-migrate': '',
              style: { width: '16px', height: '16px', marginTop: '2px', cursor: 'pointer', flex: 'none', accentColor: 'var(--dsw-alias-button-primary-fill, #1f6feb)' },
              onChange: (e) => setMigrate(!!e.target.checked),
            }),
            h('span', null, t('setStorageMigrate'), h('span', { style: { ...small, display: 'block' } }, t('setStorageMigrateHint'))),
          ),
        ),
        h('div', { style: { ...SET.row, alignItems: 'flex-start', flexWrap: 'wrap' } },
          cfg?.source === 'file' ? h('button', { type: 'button', style: { ...SET.btnGhost, flex: 'none' }, disabled: !!busy, onClick: () => setConfirm({ reset: true }), 'data-dpr-storage-reset': '' }, t('setStorageReset')) : null,
          progressText ? h('span', { style: SET.meta, 'data-dpr-storage-progress': '' }, progressText)
            : msg ? h('span', { style: { ...(msg.ok ? SET.ok : SET.err), overflowWrap: 'anywhere' }, 'data-dpr-storage-msg': '', role: msg.ok ? 'status' : 'alert' }, msg.text) : null,
        ),
        confirmDialog ? createPortal(confirmDialog, document.body) : null,
      )
    }

    function ZoteroCard() {
      const [mode, setMode] = useState('')
      const [saving, setSaving] = useState(false)
      const [msg, setMsg] = useState(null)
      const [zoteroOpen, setZoteroOpen] = useState(false)
      const loadMode = async () => {
        try { setMode((await api('/zotero/config')).importMode); setMsg(null) }
        catch (e) { setMsg({ ok: false, text: String(e.message || e) }) }
      }
      useEffect(() => { void loadMode() }, [])

      const saveMode = async (next) => {
        setSaving(true); setMsg(null)
        try {
          const cfg = await api('/zotero/config', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ importMode: next }),
          })
          setMode(cfg.importMode)
          setMsg({ ok: true, text: t('setZoteroModeSaved') })
        } catch (e) { setMsg({ ok: false, text: String(e.message || e) }) }
        finally { setSaving(false) }
      }

      return h('div', { style: SET.card, 'data-dsh-plugin': 'dsh-paper-reader', 'data-dsh-part': 'settings-card', 'data-dpr-zotero': '' },
        h('h3', { style: SET.title }, t('setZoteroTitle')),
        h('p', { style: SET.desc }, t('setZoteroDesc')),
        h('label', { style: SET.label, htmlFor: 'dpr-zotero-mode' }, t('setZoteroMode')),
        h('select', { id: 'dpr-zotero-mode', style: SET.input, value: mode, disabled: !mode || saving, 'data-dpr-zotero-mode': '', onChange: (e) => saveMode(e.target.value) },
          !mode ? h('option', { value: '' }, '—') : null,
          h('option', { value: 'reference' }, t('setZoteroModeRef')),
          h('option', { value: 'lazy' }, t('setZoteroModeLazy')),
          h('option', { value: 'copy' }, t('setZoteroModeCopy'))),
        mode ? h('p', { style: SET.meta }, zoteroModeHint(mode)) : null,
        h('details', { className: 'dpr-help' }, h('summary', null, t('zoteroSetup')), h('p', null, t('setZoteroRequires'))),
        h('div', { style: SET.row },
          h('button', { type: 'button', style: SET.btn, disabled: saving, onClick: () => setZoteroOpen(true) }, t('zoteroEntry')),
          !mode && msg ? h('button', { type: 'button', style: SET.btnGhost, onClick: loadMode }, t('zoteroRetry')) : null),
        msg ? h('p', { style: msg.ok ? SET.ok : SET.err, role: msg.ok ? 'status' : 'alert' }, msg.text) : null,
        zoteroOpen && createPortal(h(ZoteroDialog, { onClose: () => setZoteroOpen(false) }), document.body),
      )
    }

    /* ---------- 分屏同步滚动卡片（模式 B 的**全局**偏好）----------
       本卡片与阅读器是**两个文档**（阅读器是同源 iframe ~ /paper-reader/），共享同一个 localStorage：
         · 这里勾/取消 → 写 `dpr.syncScroll` → 阅读器收到 storage 事件 → 开关与滚动行为立即跟着变
           （打开时还会自动把两列对齐回当前页）；
         · 反之在阅读器「分屏」控件旁点开关 → 这里收到 storage 事件 → 勾选态立即跟着变。
       ⇒ 两处入口互相同步，且都是**同一个键**（键名与 '1'/'0' 编码由文件顶层的纯函数定义，
          与 reader/index.html 逐字一致）。默认开 = 缺省值（与改造前行为一致）。 */
    function SyncScrollCard() {
      const readPref = () => { try { return dprSyncScrollFromRaw(localStorage.getItem(dprSyncScrollKey())) } catch { return true } }
      const [on, setOn] = useState(readPref)
      useEffect(() => {
        const onStorage = (e) => {
          if (!e || e.key !== dprSyncScrollKey()) return
          setOn(dprSyncScrollFromRaw(e.newValue))   // 另一处（阅读器/另一个窗口）改了 → 立即反映
        }
        window.addEventListener('storage', onStorage)
        return () => window.removeEventListener('storage', onStorage)
      }, [])
      const apply = (v) => {
        setOn(v)
        try { localStorage.setItem(dprSyncScrollKey(), dprSyncScrollRaw(v)) } catch { /* 隐私模式写不了：阅读器里仍可单独改 */ }
      }
      return h('div', { style: SET.card, 'data-dsh-plugin': 'dsh-paper-reader', 'data-dsh-part': 'settings-card' },
        h('h3', { style: SET.title }, t('setSyncScrollTitle')),
        h('p', { style: SET.desc }, t('setSyncScrollDesc')),
        h('div', { style: SET.row },
          h('label', { style: { ...SET.label, display: 'flex', alignItems: 'center', gap: '8px', margin: '0' }, 'data-dpr-sync-label': '' },
            h('input', {
              type: 'checkbox', checked: on, 'data-dpr-sync-input': '',
              // 与面板主题色对齐（原生 checkbox 的默认蓝与每套主题都对不上）：accent-color 是标准
              // 属性，不支持的旧壳只是回落成默认色，不影响可用性
              style: { width: '16px', height: '16px', cursor: 'pointer', accentColor: 'var(--dsw-alias-button-primary-fill, #1f6feb)' },
              onChange: (e) => apply(!!e.target.checked),
            }),
            t('setSyncScrollLabel'),
          ),
          h('span', { style: SET.meta, 'data-dpr-sync-state': '' }, on ? t('setSyncScrollOnHint') : t('setSyncScrollOffHint')),
        ),
      )
    }

    /* ---------- 深色模式卡片（方案 §A2.3 入口 1）----------
       与阅读器 ⚙ 浮层里的同一组控件读/写**同一个后端配置**（/api/theme/config），
       并写一份 localStorage 镜像：阅读器 iframe 的 <head> 首帧判定要在网络请求之前同步读到它，
       而 storage 事件会让已打开的阅读器立即跟着变（跨文档，无需轮询）。 */
    function ThemeCard() {
      const [cfg, setCfg] = useState(null)
      const [msg, setMsg] = useState(null)
      const [busy, setBusy] = useState(false)
      const load = useCallback(() => {
        api('/theme/config').then((d) => { setCfg(d); writeThemeMirror(d) })
          .catch((e) => setMsg({ ok: false, text: String(e.message || e) }))
      }, [])
      useEffect(() => { void load() }, [load])
      const save = async (patch) => {
        setBusy(true); setMsg(null)
        try {
          const r = await api('/theme/config', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch),
          })
          setCfg(r); writeThemeMirror(r); setMsg({ ok: true, text: t('setSaved') })
        } catch (e) { setMsg({ ok: false, text: String(e.message || e) }) } finally { setBusy(false) }
      }
      const modeOptions = [
        ['follow', t('setThemeModeFollow')], ['off', t('setThemeModeOff')],
        ['light', t('setThemeModeLight')], ['dark', t('setThemeModeDark')],
      ]
      const strengthOptions = [[0, t('setThemeStrength0')], [1, t('setThemeStrength1')], [2, t('setThemeStrength2')], [3, t('setThemeStrength3')]]
      const dark = cfg && (cfg.pdfTheme === 'dark' || (cfg.pdfTheme === 'follow' && dprHostDark))
      return h('div', { style: SET.card, 'data-dsh-plugin': 'dsh-paper-reader', 'data-dsh-part': 'settings-card', 'data-dpr-theme-card': '' },
        h('h3', { style: SET.title }, t('setThemeTitle')),

        h('div', { style: SET.row },
          h('label', { style: SET.label }, t('setThemeMode')),
          h('select', {
            style: SET.input, disabled: busy, 'data-dpr-theme-mode': '', value: cfg?.pdfTheme || 'follow',
            onChange: (e) => save({ pdfTheme: e.target.value }),
          }, modeOptions.map(([v, label]) => h('option', { key: v, value: v }, label))),
        ),
        h('div', { style: SET.row },
          h('label', { style: SET.label }, t('setThemeStrength')),
          h('select', {
            style: SET.input, disabled: busy, 'data-dpr-theme-strength': '', value: String(cfg?.pdfDarkStrength ?? 1),
            onChange: (e) => save({ pdfDarkStrength: Number(e.target.value), pdfDarkAdvanced: null }),
          }, strengthOptions.map(([v, label]) => h('option', { key: v, value: String(v) }, label))),
        ),
        h('div', { style: SET.row },
          h('label', { style: { ...SET.label, display: 'flex', alignItems: 'center', gap: '8px', margin: '0' }, 'data-dpr-theme-chrome-label': '' },
            h('input', {
              type: 'checkbox', checked: cfg?.pdfDarkChrome !== false, disabled: busy, 'data-dpr-theme-chrome': '',
              style: { width: '16px', height: '16px', cursor: 'pointer', accentColor: 'var(--dsw-alias-button-primary-fill, #1f6feb)' },
              onChange: (e) => save({ pdfDarkChrome: e.target.checked }),
            }),
            t('setThemeChrome'),
          ),
        ),
        h('details', { className: 'dpr-help' },
          h('summary', null, t('themeInfo')), h('p', null, t('setThemeDesc'))),
        h('p', { style: SET.desc, 'data-dpr-theme-hint': '' },
          t('setThemeHint').replace('{state}', dark ? t('setThemeStateDark') : t('setThemeStateLight'))),
        msg ? h('span', { style: msg.ok ? SET.ok : SET.err }, msg.text) : null,
      )
    }

    /* 卸载契约（设置分区切走即卸载）：本面板里所有 `useEffect` 的回调必须返回 **undefined 或清理函数**。
       React 会把 effect 的返回值当清理函数保存，切走分区卸载卡片时直接调用它。
       TranslateSettingsCard 的 load() 返回 api(...) 的 Promise；写成 `useEffect(load, [load])`
       等于把 Promise 存成 destroy，卸载时 React 调用它 → `TypeError: … is not a function`。
       提交阶段的错误越过本卡片的 SlotErrorBoundary，冒到 `sidebar.settings` 外壳，
       外壳按 single 槽 abdicate ⇒ 设置弹窗自动关闭 + 左下角账号/设置入口消失（刷新才恢复）。
       其余 load() 目前是块体（返回 undefined），仍统一包一层，避免以后加 `return` 时再踩。 */
    function SettingsPanel() {
      const [section, setSection] = useState('settingsLibrary')
      const sections = ['settingsLibrary', 'settingsReading', 'settingsTranslate', 'settingsSearch']
      // 隐藏非当前组，切换时保留未保存的表单、预检结果和导入任务。
      return h('div', { style: { maxWidth: '620px', minWidth: 0 }, 'data-dsh-plugin': 'dsh-paper-reader', 'data-dsh-surface': 'settings-modal' },
        h('div', { className: 'dpr-sections', role: 'group', 'aria-label': t('settings') },
          sections.map(id => h('button', { type: 'button', key: id, 'aria-pressed': section === id,
            onClick: () => setSection(id) }, t(id)))),
        h('div', { hidden: section !== 'settingsLibrary' }, h(StorageCard, null), h(ZoteroCard, null)),
        h('div', { hidden: section !== 'settingsReading' }, h(ThemeCard, null), h(SyncScrollCard, null)),
        h('div', { hidden: section !== 'settingsTranslate' }, h(TranslateSettingsCard, null), h(TranslationPlanCard, null)),
        h('div', { hidden: section !== 'settingsSearch' },
          h(MineruCard, null),
          h(EndpointCard, {
            path: '/typesafe/config', title: t('setRerankTitle'), desc: t('setRerankDesc'), optional: true,
            baseUrlPlaceholder: 'https://api.typesafe.ai', modelPlaceholder: 'jev-latest', keyPlaceholder: 'ts-...',
          }),
          h(EndpointCard, {
            path: '/embed/config', title: t('setEmbedTitle'), desc: t('setEmbedDesc'), optional: true,
            baseUrlPlaceholder: 'https://api.openai.com/v1', modelPlaceholder: 'text-embedding-3-small', keyPlaceholder: 'sk-...',
            batchSize: true,
          }),
        ),
      )
    }

    /* ---------- MinerU 卡片：模式 + 本地/云端参数 + 保存前预检 ---------- */
    function MineruCard() {
      const [cfg, setCfg] = useState(null)
      const [form, setForm] = useState({ mode: 'off', baseUrl: '', backend: 'pipeline', effort: 'medium', parseMethod: 'auto', apiKey: '', cloudApiKey: '' })
      const [busy, setBusy] = useState(false)
      const [msg, setMsg] = useState(null) // { ok, text }
      const load = useCallback(() => {
        api('/mineru/config').then((d) => {
          setCfg(d)
          setForm({
            mode: d.mode || 'off',
            baseUrl: d.local?.baseUrl || '',
            backend: d.local?.backend || 'pipeline',
            effort: d.local?.effort || 'medium',
            parseMethod: d.local?.parseMethod || 'auto',
            apiKey: '',
            cloudApiKey: '',
          })
        }).catch((e) => setMsg({ ok: false, text: String(e.message || e) }))
      }, [])
      useEffect(() => { void load() }, [load])
      const sourceText = !cfg ? '' : { file: t('setSourceFile'), profile: t('setSourceProfile'), env: t('setSourceEnv'), none: t('setSourceNone') }[cfg.source] || ''
      const payload = () => dprMineruPayload(form)
      const protocol = d => d.api === 'v1' ? ' · MinerU V1' : d.api === 'legacy' ? ' · MinerU legacy' : ''
      const save = async () => {
        setBusy(true); setMsg(null)
        try {
          const d = await api('/mineru/config', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload()) })
          setMsg({ ok: true, text: t('setSaved') + protocol(d) })
          load()
        } catch (e) { setMsg({ ok: false, text: String(e.message || e) }) } finally { setBusy(false) }
      }
      const clear = async () => {
        setBusy(true); setMsg(null)
        try {
          await api('/mineru/config', { method: 'DELETE' })
          setMsg({ ok: true, text: t('setCleared') })
          load()
        } catch (e) { setMsg({ ok: false, text: String(e.message || e) }) } finally { setBusy(false) }
      }
      const testConn = async () => {
        setBusy(true); setMsg(null)
        try {
          const d = await api('/mineru/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload()) })
          setMsg({ ok: d.reachable, text: d.reachable ? t('setMineruHealthOk') + protocol(d) : (t('setMineruHealthFail') + (d.error ? ': ' + d.error : '')) })
        } catch (e) { setMsg({ ok: false, text: String(e.message || e) }) } finally { setBusy(false) }
      }
      const field = (key, label, placeholder, type) => h('div', null,
        h('label', { style: SET.label }, label),
        h('input', {
          style: SET.input, type: type || 'text', value: form[key], placeholder, disabled: busy,
          onChange: (e) => setForm({ ...form, [key]: e.target.value }),
        }),
      )
      const select = (key, label, options) => h('div', null,
        h('label', { style: SET.label }, label),
        h('select', {
          style: SET.input, value: form[key], disabled: busy,
          onChange: (e) => setForm({ ...form, [key]: e.target.value }),
        }, options.map((o) => h('option', { value: o.value, key: o.value }, o.label))),
      )
      return h('div', { style: SET.card, 'data-dsh-plugin': 'dsh-paper-reader', 'data-dsh-part': 'settings-card' },
        h('h3', { style: SET.title }, t('setMineruTitle')),

        // 激活门槛人话（上游评审第 7 条）：说清「什么时候需要 + 配好之后入口出现在哪」，
        // 并按当前模式给一句取舍；「关闭」时明确 pdf.js 与 MinerU 各自能干什么（不夸大）。
        h('p', { style: SET.desc }, t('setMineruWhy')),
        h('p', { style: SET.meta },
          form.mode === 'local' ? t('setMineruWhyLocal') : form.mode === 'cloud' ? t('setMineruWhyCloud') : t('setMineruOffHint')),
        select('mode', t('setMineruMode'), [
          { value: 'off', label: t('setMineruModeOff') },
          { value: 'local', label: t('setMineruModeLocal') },
          { value: 'cloud', label: t('setMineruModeCloud') },
        ]),
        form.mode === 'local' && h(React.Fragment, null,
          field('baseUrl', t('setMineruLocalUrl'), 'http://127.0.0.1:8000'),
          select('backend', t('setMineruBackend'), [
            { value: 'pipeline', label: 'pipeline' },
            { value: 'hybrid-engine', label: 'hybrid-engine' },
            { value: 'vlm-engine', label: 'vlm-engine' },
            { value: 'vlm-http-client', label: 'vlm-http-client' },
            { value: 'hybrid-http-client', label: 'hybrid-http-client' },
          ]),
          select('parseMethod', t('setMineruParseMethod'), [
            { value: 'auto', label: 'auto' },
            { value: 'txt', label: 'txt' },
            { value: 'ocr', label: 'ocr' },
          ]),
          select('effort', t('setMineruEffort'), [
            { value: 'medium', label: 'medium' },
            { value: 'high', label: 'high' },
          ]),
          field('apiKey', t('setMineruLocalKey'), cfg?.local?.hasApiKey && form.baseUrl === cfg.local.baseUrl ? t('setKeyKeep') + cfg.local.apiKeyHint : '', 'password'),
        ),
        form.mode === 'cloud' && field('cloudApiKey', t('setMineruCloudKey'), cfg?.cloud?.hasApiKey ? t('setKeyKeep') + cfg.cloud.apiKeyHint : 'mineru.net token', 'password'),
        (form.mode !== 'off' || cfg?.mode !== 'off' || cfg?.source === 'file' || msg) && h('div', { style: SET.row },
          h('button', { type: 'button', style: SET.btn, disabled: busy, onClick: save }, busy ? t('setSaving') : form.mode === 'off' ? t('setStorageSave') : t('setSave')),
          form.mode !== 'off' && h('button', { type: 'button', style: SET.btnGhost, disabled: busy, onClick: testConn }, t('setMineruTestConnection')),
          cfg?.source === 'file' ? h('button', { type: 'button', style: SET.btnGhost, disabled: busy, onClick: clear }, t('setClear')) : null,
          msg ? h('span', { style: msg.ok ? SET.ok : SET.err }, msg.text) : h('span', { style: SET.meta }, sourceText),
        ),
      )
    }

    return {
      // 'theme' = 官方 dsh 主题服务（ctx.theme.getTheme() / ctx.on('theme/change')）。
      // 注入是可选的：拿不到时阅读器仍按「宿主属性 + prefers-color-scheme」自己判（方案 §A2.2 的降级链）。
      inject: ['slots', 'locale', 'layout', 'uiWorkspace', 'sidebarRight', 'sidebarRightTabs', 'theme'],
      apply(ctx) {
        try {
          ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-paper-reader: dicts')
          const bound = ctx.locale.bind(NS)
          setT(bound)

          // 切换护栏要挂到共享的 LayoutController 上（所有插件拿到的是同一实例）
          layoutService = ctx.layout
          try { paperMode = localStorage.getItem('dpr.mode') === 'paper' } catch { paperMode = false }
          // 官方 data-rightbar-instant 只瞬时化 grid 轨道和拖拽手柄；
          // 右栏面板自身是 transform 滑动过渡，补一条规则让它在切换窗口内也瞬时
          if (!document.getElementById('dpr-switch-instant')) {
            const styleEl = document.createElement('style')
            styleEl.id = 'dpr-switch-instant'
            // P5：面板本体之外，dsh 的页签格（._tabCell）自己带 `transform .3s` 过渡——换轨后
            // 它会把 tab 内容从旧轨位置「滑」到新轨位置（实测 1001→281 滑 300ms），阅读器是贴在
            // 锚点上的，于是 PDF 先出现在右边再滑到左边。护栏窗口内把面板子树的过渡一起瞬时化。
            styleEl.textContent = '[data-rightbar-instant] [data-sidebar-right-panel],[data-rightbar-instant] [data-sidebar-right-panel] *{transition:none!important}'
            ctx.effect(() => {
              document.head.appendChild(styleEl)
              return () => styleEl.remove()
            }, 'dsh-paper-reader: switch styles')
          }
          // 自绘元素里 :hover 这类伪类内联 style 表达不了。内联仍写死态（注入失败时有个安全默认），
          // 这里用 !important 盖过内联给出 hover。
          if (!document.getElementById('dpr-surface-css')) {
            const styleEl = document.createElement('style')
            styleEl.id = 'dpr-surface-css'
            styleEl.textContent = [
              `
              [data-dsh-surface="session-actions"] button:hover,[data-dsh-surface="session-history"] button:hover { background: var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.10)) !important }
              .dpr-library-head { flex-wrap: nowrap }
              [data-chat-flow] [data-dpr-citation] {
                appearance: none; display: inline; border: 0; padding: 0; margin: 0; background: none;
                color: var(--dsw-alias-label-action-primary, #4176e6); cursor: pointer; font: inherit;
                white-space: nowrap; vertical-align: baseline; text-decoration: none;
              }
              [data-chat-flow] [data-dpr-citation]:hover { text-decoration: underline; text-underline-offset: 3px }
              [data-chat-flow] a[data-dpr-citation] > svg:first-child { display: none }
              [data-chat-flow] [data-dpr-citation]:focus-visible { outline: 2px solid currentColor; outline-offset: 2px }
              [data-chat-flow] [data-dpr-citation][data-dpr-source] {
                display: inline-flex; align-items: center; justify-content: center; vertical-align: middle;
                min-width: 24px; height: 20px; box-sizing: border-box; margin: -2px 3px 0; padding: 0 5px;
                border-radius: 6px; text-decoration: none; font-size: 0; line-height: 0;
                color: var(--dsw-alias-label-secondary, #606975); background: color-mix(in srgb, currentColor 10%, transparent);
              }
              [data-chat-flow] [data-dpr-source] > * { display: none }
              [data-chat-flow] [data-dpr-source]::before {
                content: ''; flex: none; width: 14px; height: 14px; background: currentColor;
                mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='20' height='20' fill='none' stroke='black' stroke-width='1.6' stroke-linejoin='round'%3E%3Cpath d='M10 5Q6 2.5 2 4v12q4-1.5 8 1 4-2.5 8-1V4q-4-1.5-8 1v12'/%3E%3C/svg%3E") center / contain no-repeat;
              }
              [data-chat-flow] [data-dpr-source]:not([data-dpr-source=""])::after {
                content: attr(data-dpr-source); font-size: 12px; font-weight: 500; line-height: 18px;
                margin-left: 4px; max-width: 12em; overflow: hidden; text-overflow: ellipsis;
              }
              [data-chat-flow] [data-dpr-source]:is(:hover,:focus-visible) {
                color: var(--dsw-alias-label-action-primary, #4176e6); text-decoration: none;
                background: color-mix(in srgb, currentColor 14%, transparent);
              }
              @media (pointer: coarse) {
                [data-chat-flow] [data-dpr-citation][data-dpr-source] { height: 26px; min-width: 30px }
              }
              #dpr-citation-preview {
                position: fixed; z-index: 1000; pointer-events: none; box-sizing: border-box;
                width: max-content; max-width: min(400px, 100vw - 20px); padding: 11px 14px 12px;
                border: 1px solid var(--dsw-alias-border-l3, #e2e5ea); border-radius: 11px;
                color: var(--dsw-alias-label-primary, #24292f); background: var(--dsw-alias-bg-base, #fff);
                box-shadow: 0 4px 18px rgba(18,31,51,.13); font-size: 13px; line-height: 1.65;
              }
              #dpr-citation-preview > :first-child {
                margin-bottom: 4px; font-size: 11.5px; font-weight: 600; overflow-wrap: anywhere;
                color: var(--dsw-alias-label-secondary, #656d76);
              }
              #dpr-citation-preview > :last-child {
                overflow: hidden; overflow-wrap: anywhere; max-height: 50vh; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 12;
              }
              dialog.dpr-confirm {
                --paper:var(--dsw-alias-bg-layer-1,#fff); --ink:var(--dsw-alias-label-primary,#182231);
                --sub:var(--dsw-alias-label-secondary,#5e6877); --line:color-mix(in srgb,var(--ink) 12%,transparent);
                --tint:color-mix(in srgb,var(--ink) 4%,var(--paper)); --action:#2463d3;
                margin:auto; padding:0; width:min(460px,calc(100vw - 28px)); max-width:none; max-height:none;
                border:1px solid var(--line); border-radius:18px; background:var(--paper); color:var(--ink);
                box-shadow:0 20px 70px #0d172533,0 3px 12px #0d172512; overflow:hidden; text-align:left;
                font:13px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
                overflow-wrap:anywhere; user-select:text; -webkit-app-region:no-drag;
              }
              .dpr-confirm[data-danger=true] { --action:#c5303e }
              .dpr-confirm::backdrop { background:rgb(16 25 40 / 30%); backdrop-filter:blur(3px) }
              .dpr-confirm, .dpr-confirm * { box-sizing:border-box }
              .dpr-confirm :is(h2,p,ul) { margin:0; padding:0 }
              .dpr-confirm-shell { display:flex; flex-direction:column; max-height:calc(100dvh - 64px); overflow:auto }
              .dpr-confirm button {
                font:inherit; font-weight:550; border-radius:9px; padding:0 16px; height:34px; color:inherit;
                background:transparent; border:1px solid transparent; cursor:pointer; flex:none;
              }
              .dpr-confirm :focus-visible { outline:2px solid var(--dsw-alias-label-action-primary,#4083ed); outline-offset:2px }
              .dpr-confirm header { display:flex; align-items:center; gap:12px; padding:22px 22px 0; flex:none }
              .dpr-confirm header > div { min-width:0; flex:1 }
              .dpr-confirm h2 { color:inherit; font:inherit; font-size:17px; line-height:1.4; font-weight:650 }
              .dpr-confirm-target { margin-top:2px; color:var(--sub); max-height:16vh; overflow:auto }
              .dpr-confirm-symbol { display:grid; place-items:center; width:40px; height:40px; border-radius:12px; flex:none;
                color:color-mix(in srgb,var(--action) 80%,var(--ink)); background:color-mix(in srgb,var(--action) 10%,var(--paper)) }
              .dpr-confirm .dpr-confirm-close { display:grid; place-items:center; align-self:start; width:28px; height:28px; padding:0; margin:-4px -5px 0 0; color:var(--sub) }
              .dpr-confirm-content { display:flex; flex-direction:column; gap:14px; padding:17px 22px 20px; overflow:auto; min-height:min(90px,25vh) }
              .dpr-confirm-content > * { flex:none }
              .dpr-confirm-detail { white-space:pre-line }
              .dpr-manifest, .dpr-confirm-detail { border:1px solid var(--line); border-radius:11px; overflow:hidden }
              .dpr-manifest-heading, .dpr-confirm-detail { background:var(--tint); padding:9px 12px }
              .dpr-manifest-heading { display:flex; justify-content:space-between; border-bottom:1px solid var(--line); font-size:12px; font-weight:550 }
              .dpr-manifest ul { max-height:min(31vh,238px); padding:4px 0; overflow:auto; overscroll-behavior:contain; scrollbar-width:thin }
              .dpr-manifest ul:focus-visible { outline-offset:-2px }
              .dpr-manifest li { display:grid; align-items:center; grid-template-columns:auto 1fr auto; gap:4px 9px; padding:6px 12px; font-size:12.5px }
              .dpr-manifest li:hover, .dpr-confirm :is(.dpr-confirm-close,.dpr-confirm-cancel):hover { background:var(--tint) }
              .dpr-manifest li svg { color:var(--sub) }
              .dpr-manifest .dpr-is-pdf svg { color:#dc6262 }
              .dpr-manifest li.dpr-is-folder { display:block; padding:0 }
              .dpr-is-folder summary { display:grid; align-items:center; grid-template-columns:auto 1fr auto auto; gap:9px; padding:7px 12px; cursor:pointer; list-style:none }
              .dpr-is-folder summary svg:first-child { color:#ce9135 }
              .dpr-is-folder details[open] summary svg:last-child { transform:rotate(180deg) }
              .dpr-file-children { padding-left:12px; margin:0 12px 6px 19px; border-left:1px solid var(--line); color:var(--sub); font-size:12px }
              .dpr-file-children > div { display:flex; justify-content:space-between; gap:8px; padding:3px 0 }
              .dpr-file-size, .dpr-manifest-heading span:last-child { flex:none; white-space:nowrap; color:var(--sub); font-size:12px; font-variant-numeric:tabular-nums }
              .dpr-confirm-warning { color:var(--dsw-alias-state-danger-primary,#b83240) }
              .dpr-confirm-kept { color:var(--sub); font-size:12px }
              .dpr-confirm-kept summary { display:flex; gap:7px; align-items:center; list-style:none; cursor:pointer; width:fit-content }
              .dpr-confirm-kept summary:hover { color:var(--ink) }
              .dpr-confirm-kept[open] summary svg:last-child { transform:rotate(180deg) }
              .dpr-confirm-kept ul { padding:4px 0 0 22px }
              .dpr-confirm-kept li { margin-top:5px }
              .dpr-extras { padding:11px 12px; border-radius:11px; background:var(--tint); border:1px solid var(--line) }
              .dpr-extras[data-checked=true] { border-color:color-mix(in srgb,var(--action) 40%,var(--line)) }
              .dpr-extras label { display:flex; align-items:center; gap:9px; cursor:pointer; font-weight:550 }
              .dpr-extras input { margin:0; width:15px; height:15px; flex:none; accent-color:var(--action); cursor:pointer }
              .dpr-extras .dpr-file-size { margin-left:auto; font-weight:400 }
              .dpr-confirm .dpr-extras p, .dpr-extras details { color:var(--sub); font-size:12px; margin:4px 0 0 24px }
              .dpr-extras summary { color:var(--ink) }
              .dpr-confirm .dpr-extras ul { max-height:min(20vh,150px); overflow:auto; padding-left:16px; scrollbar-width:thin }
              .dpr-confirm-label { font-size:12.5px; color:var(--sub) }
              .dpr-confirm-field { display:block; position:relative; margin-top:7px }
              .dpr-confirm-field input { font:inherit; font-size:13px; width:100%; height:36px; padding:0 32px 0 10px; color:var(--ink); background:transparent; border:1px solid var(--line); border-radius:8px }
              .dpr-confirm-field input:focus { outline:none; border-color:#518bf0; box-shadow:0 0 0 3px #508bee20 }
              .dpr-confirm-field svg { position:absolute; right:10px; top:10px; color:#1b9d62 }
              .dpr-confirm footer { display:flex; justify-content:flex-end; flex-wrap:wrap; gap:9px; border-top:1px solid var(--line); padding:15px 22px }
              .dpr-confirm .dpr-confirm-cancel { border-color:var(--line); box-shadow:0 1px 2px #00000008 }
              .dpr-confirm .dpr-confirm-accept { color:#fff; background:var(--action) }
              .dpr-confirm .dpr-confirm-accept:enabled:hover { filter:brightness(.91) }
              .dpr-confirm .dpr-confirm-accept:disabled { color:var(--sub); background:var(--tint); cursor:not-allowed }
              @media(max-height:460px) {
                .dpr-confirm-shell { max-height:calc(100dvh - 28px) }
                .dpr-confirm-content { overflow:visible; flex:none }
              }
              @media(max-width:400px) {
                .dpr-confirm header, .dpr-confirm-content, .dpr-confirm footer { padding-inline:15px }
                .dpr-confirm button { padding-inline:11px }
              }
              .dpr-library-head > span { white-space: nowrap; overflow: hidden }
              .dpr-library-head > span > span:first-child { overflow: hidden; text-overflow: ellipsis }
              .dpr-library-more:focus-visible { outline: 2px solid #5284ef; outline-offset: 1px }
              @keyframes dpr-activity-pulse { 50% { opacity: .58 } }
              @media (prefers-reduced-motion:no-preference) { [data-dpr-activity="running"] { animation:dpr-activity-pulse 2s ease-in-out infinite } }
              .dpr-library-head strong { font-size:15px; font-weight:650; color:var(--dsw-alias-label-primary,#24292f) }
              .dpr-library-head .dpr-add { width:auto!important; height:27px!important; padding-inline:8px!important; gap:3px; margin-left:5px; font-size:12px; font-weight:550; background:var(--dsw-alias-bg-active,#2463d512)!important; color:var(--dsw-alias-label-action-primary,#245fce)!important }
              .dpr-library-head .dpr-add:is(:hover,[aria-expanded=true]) { box-shadow:inset 0 0 0 1px currentColor }
              .dpr-topic-count { font-size:11px; font-variant-numeric:tabular-nums; color:var(--dsw-alias-label-tertiary,#8c959f); font-weight:400 }
              [data-dpr-node] + [data-dpr-node] { margin-top:5px }
              @media (hover:hover) {
                [data-dpr-row]:not(:hover,:focus-within) .dpr-row-menu-trigger:not([aria-expanded=true]) { position:absolute; right:4px; pointer-events:none }
                [data-dpr-row]:not(:hover,:focus-within) { padding-right:10px!important }
                [data-dpr-row]:is(:hover,:focus-within) :is(.dpr-topic-count,.dpr-progress-pct:not([data-add-original])) { display:none!important }
              }
              .dpr-library-head button:hover, .dpr-filter button:hover { background: var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12)) !important }
              .dpr-filter {
                display:flex; flex:none; align-items:center; gap:5px; margin:6px 10px 10px; padding:0 6px 0 9px; height:34px;
                font-size:12px; color:var(--dsw-alias-label-secondary,#656d76); background:var(--dsw-alias-bg-layer-1,#fff);
                border:1px solid var(--dsw-alias-border-l2,#dce1e7); border-radius:9px;
              }
              .dpr-filter:focus-within { border-color:var(--dsw-alias-label-action-primary,#0969da); box-shadow:0 0 0 2px rgba(64,130,240,.12) }
              .dpr-filter input,.dpr-filter select { min-width:0; font:inherit; background:none; border:0; color:inherit; padding:0; outline:0 }
              .dpr-filter input { flex:1; color:var(--dsw-alias-label-primary,#24292f) }
              .dpr-filter select { cursor:pointer; max-width:43%; field-sizing:content; border-left:1px solid var(--dsw-alias-border-l2,#dce1e7); padding-left:5px }
              .dpr-filter .dpr-sort-trigger:not([data-dpr-sort="manual"]), .dpr-row-menu [aria-checked="true"] {
                color:var(--dsw-alias-label-action-primary,#0969da)!important; background:var(--dsw-alias-bg-active,rgba(9,105,218,.1))!important
              }
              .dpr-filter select option { background:var(--dsw-alias-bg-layer-1,#fff); color:var(--dsw-alias-label-primary,#24292f) }
              .dpr-filter select:not(:has(option:first-child:checked)),.dpr-reset { color:var(--dsw-alias-label-action-primary,#0969da) }
              .dpr-reset { cursor:pointer; margin-left:6px; background:none; border:0; font:inherit }
              .dpr-sections { display:flex; flex-wrap:wrap; gap:3px; margin:0 0 16px; padding:4px; background:var(--dsw-alias-bg-inset,rgba(127,127,127,.09)); border-radius:11px }
              .dpr-sections button { flex:auto; font:inherit; font-size:13px; padding:7px 9px; border:0; border-radius:8px; background:none; cursor:pointer; color:var(--dsw-alias-label-secondary,#656d76) }
              .dpr-sections button[aria-pressed=true] { background:var(--dsw-alias-bg-layer-1,#fff); box-shadow:0 1px 4px #121d3020; color:var(--dsw-alias-label-primary,#24292f); font-weight:600 }
              [data-dsh-plugin="dsh-paper-reader"] :is(button,input,select):focus-visible { outline:2px solid var(--dsw-alias-label-action-primary,#0969da); outline-offset:2px }
              [data-dsh-plugin="dsh-paper-reader"] .dpr-filter input:focus-visible { outline:0 }
              [data-dsh-plugin="dsh-paper-reader"] [data-dsh-part="settings-card"] { box-shadow:0 2px 5px rgba(15,23,42,.035); overflow-wrap:anywhere }
              .dpr-endpoint summary, .dpr-help summary { cursor:pointer; color:var(--dsw-alias-label-action-primary,#245fce); font-size:13px }
              .dpr-help { margin-top:12px; font-size:12px; line-height:1.6; color:var(--dsw-alias-label-secondary,#656d76) }
              .dpr-help p { margin:6px 0 }
              .dpr-endpoint summary { color:var(--dsw-alias-label-primary,#24292f); font-size:14px; line-height:22px }
              .dpr-endpoint summary span { float:right; font-weight:400 }
              .dpr-endpoint[open] summary { margin-bottom:8px }
              .dpr-endpoint summary:hover,.dpr-help summary:hover { text-decoration:underline; text-underline-offset:3px }
              [data-dsh-plugin="dsh-paper-reader"][data-dsh-part="settings-card"] > div:empty { display:none!important }
              [data-dsh-plugin="dsh-paper-reader"][data-dsh-part="settings-card"] label:has(+ select) { flex-shrink:0; margin:0!important }
              [data-dsh-plugin="dsh-paper-reader"][data-dsh-part="settings-card"] p { line-height:1.6 }
              .dpr-sections button:hover,[data-dsh-plugin="dsh-paper-reader"][data-dsh-part="settings-card"] button:enabled:hover { filter:brightness(.94); text-decoration:underline; text-underline-offset:3px }
              @media (hover:none) { [data-dpr-row] .dpr-row-menu-trigger { opacity:1!important } }
              `,
              '[data-dpr-rail]:hover,[data-dpr-mode]:hover,[data-dpr-filter-chats]:hover{background:var(--dsw-alias-interactive-bg-hover)!important}',
              '[data-dsh-plugin="dsh-paper-reader"] svg{display:block;flex:none}',
              '[data-dpr-row]{transition:background .12s ease,color .12s ease}',
              '[data-dpr-row]:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.09))!important}',
              '[data-dpr-row]:focus-visible{box-shadow:inset 0 0 0 2px var(--dsw-alias-label-action-primary,#0969da)}',
              '[data-dpr-row].dpr-active{background:var(--dsw-alias-bg-active,rgba(9,105,218,.12))!important}',
              // 拖拽论文时的落点：背景色 + 一圈内描边（瞬时反馈，松手即撤）
              '.dpr-paper-row[data-dpr-insert="before"]{box-shadow:inset 0 2px var(--dsw-alias-label-action-primary,#2383e2)!important}',
              '.dpr-paper-row[data-dpr-insert="after"]{box-shadow:inset 0 -2px var(--dsw-alias-label-action-primary,#2383e2)!important}',
              '.dpr-topic-row.dpr-drop-target{background:var(--dsw-alias-bg-active,rgba(9,105,218,.12))!important;box-shadow:inset 0 0 0 1px var(--dsw-alias-label-action-primary,#0969da)}',
              '.dpr-topic-icon{color:var(--dsw-alias-label-tertiary,#8c959f)}',
              '.dpr-paper-icon{color:var(--dsw-alias-label-tertiary,#8c959f)}',
              '.dpr-active .dpr-paper-icon,[data-dpr-row]:hover .dpr-topic-icon{color:currentColor}',
              '.dpr-row-menu-trigger{opacity:0!important;transition:opacity .12s,background .12s}',
              '[data-dpr-row]:hover .dpr-row-menu-trigger,[data-dpr-row]:focus-within .dpr-row-menu-trigger,.dpr-row-menu-trigger[aria-expanded="true"]{opacity:1!important}',
              '.dpr-row-menu-trigger:hover,.dpr-row-menu-trigger:focus-visible{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))!important;outline:none}',
              '.dpr-row-menu{z-index:100000;box-sizing:border-box;width:168px;padding:5px;border:1px solid var(--dsw-alias-border-l1,#d0d7de);border-radius:9px;background:var(--dsw-alias-bg-layer-1,#fff);box-shadow:0 10px 30px rgba(0,0,0,.18);color:var(--dsw-alias-label-primary,#24292f);font:13px -apple-system,"SF Pro","PingFang SC",sans-serif}',
              '.dpr-row-menu button{display:flex;align-items:center;gap:9px;width:100%;min-height:32px;padding:6px 8px;border:0;border-radius:6px;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer}',
              '.dpr-row-menu button:hover,.dpr-row-menu button:focus-visible{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.09));outline:none}',
              '.dpr-row-menu button.danger{color:var(--dsw-alias-state-danger-primary,#cf222e)}',
              '@media(prefers-reduced-motion:reduce){[data-dpr-row],[data-dpr-row] span,.dpr-row-menu-trigger{transition:none!important}}',
            ].join('')
            ctx.effect(() => {
              document.head.appendChild(styleEl)
              return () => styleEl.remove()
            }, 'dsh-paper-reader: surface styles')
          }

          // rightbar PDF 页签类型 + 内容
          ctx.effect(() => ctx.sidebarRightTabs.register({
            id: 'dpr-reader', kind: 'dpr-reader', title: () => bound('pdfTab'),
          }), 'dsh-paper-reader: tab type')
          ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
            name: 'sidebar.right.pane.tab', key: 'dpr-reader', locale: NS,
          }, PdfTab))

          // 设置面板（设置 → 论文伴读）：Jev 重排 + 翻译端点统一管理
          ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section', id: 'dsh-paper-reader', order: 70,
            label: () => bound('settings'), locale: NS,
          }, SettingsPanel))

          clientApi = { slots: ctx.slots, layout: ctx.layout, uiWorkspace: ctx.uiWorkspace, sidebarRight: ctx.sidebarRight }

          /* 深色模式：把 dsh 的主题**权威地**推给阅读器（方案 §A2.2 实装方式 1）。
             三处都包在 try 里：旧版 dsh 没有 theme 服务时，阅读器的四级降级链仍然工作，
             深色能力不会因为宿主缺接口而整体失灵（也绝不因此让 apply() 抛错）。 */
          try {
            const readHostTheme = () => {
              try {
                const snap = ctx.theme?.getTheme?.()
                const scheme = snap?.active?.colorScheme
                if (scheme === 'dark' || scheme === 'light') dprHostDark = scheme === 'dark'
              } catch { /* 保守：保持上一个值 / 默认亮色 */ }
            }
            readHostTheme()
            ctx.effect(() => {
              const off = ctx.on?.('theme/change', () => { readHostTheme(); pushThemeToReader() })
              return () => { try { off?.() } catch { /* 已释放 */ } }
            }, 'dsh-paper-reader: theme bridge')
          } catch { /* 宿主无 theme 服务：降级链接管 */ }

          // 在 dsh 处理外链之前接管旧阅读器链接。新页码按钮没有 href，键盘激活由浏览器处理。
          ctx.effect(() => {
            const jump = (e) => {
              const a = e.target?.closest?.('[data-dpr-citation],a[href*="/paper-reader"]')
              if (e.type === 'keydown' && (!a?.matches('a[data-dpr-citation]') || !['Enter', ' '].includes(e.key))) return
              const target = citationTarget(a)
              if (!target) return
              e.preventDefault()
              e.stopImmediatePropagation()
              jumpToPaperPage(target.topic, target.name, target.page, target.q, a)
            }
            document.addEventListener('click', jump, true)
            document.addEventListener('keydown', jump, true)
            return () => {
              document.removeEventListener('click', jump, true)
              document.removeEventListener('keydown', jump, true)
              clearTimeout(switchTimer)
              clearTimeout(swapIntentTimer)
              if (switching) document.querySelector('[data-rightbar-col]')?.parentElement?.removeAttribute('data-rightbar-instant')
              if (layoutService && realCloseRightbar !== null) layoutService.closeRightbar = realCloseRightbar
              realCloseRightbar = null
              switching = false
              swapIntentAt = 0
              pendingJump = null
              disposeLibrarySlot?.()
              disposeLibrarySlot = null
              disposeCitationSlot?.()
              disposeCitationSlot = null
              clientApi = null
              layoutService = null
            }
          }, 'dsh-paper-reader: navigation')

          // 常驻浮层（与模式开关无关）：阅读器 iframe。
          // shell.overlay 是官方钦定的整页浮层自留地（list slot，additive，不遮蔽任何人）。
          ctx.slots.inject('shell.overlay', () => ctx.slots.register({
            name: 'shell.overlay', id: 'dpr-paper-overlays', locale: NS,
          }, ReaderOverlay))

          // 侧栏底部常驻的模式开关行（list slot）——安装后官方侧栏原样，只是底部多一行
          // 「论文伴读」；点它才接管 workspaces 区，再点还原。
          ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
            name: 'sidebar.footer.action', id: 'dpr-paper-mode', locale: NS,
          }, PaperModeToggle))

          // 上次会话开过伴读模式的话恢复（默认/首次安装 = 关 = 官方侧栏）
          if (paperMode) applyPaperMode(true)
        } catch (e) {
          console.error('[dsh-paper-reader] client apply failed:', e)
        }
      },
    }
  },
})
