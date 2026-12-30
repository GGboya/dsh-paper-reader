// 本篇阅读工具。只在用户打开时读取 PDF 目录，无外部资源、无模型请求。
function createReadingDesk({ $, state, originalDoc, toast, livePos, goPage, setViewMode, restore, refit, noteWinPlace, noteEntries, isHighlight }) {
  const panel = $('desk-panel')
  const rows = $('desk-rows')
  const back = [], forward = []
  let traveling = false
  let generation = 0
  let preferDock = false
  try { preferDock = localStorage.getItem('dpr.noteDock') === '1' } catch {}

  function reset() {
    generation++
    back.length = forward.length = 0
    if (panel.open) panel.close()
    refreshTravel()
  }

  function position() {
    const { doc, mode, opening, checking } = state()
    if (opening || !doc) return null
    return { ...livePos(), mode, checking }
  }

  function refreshTravel() {
    for (const [id, stack, verb] of [['desk-back', back, '返回'], ['desk-forward', forward, '前进到']]) {
      const btn = $(id)
      btn.hidden = stack.length === 0
      btn.disabled = traveling
      const pos = stack.at(-1)
      const right = pos?.fromRight && pos.right?.page
      btn.title = pos ? verb + (right ? '右栏' : '') + '第 ' + (right || pos.p) + ' 页' : verb
      btn.setAttribute('aria-label', btn.title)
    }
  }

  function remember(pos = position()) {
    if (traveling || !pos) return
    const last = back.at(-1)
    if (!last || last.p !== pos.p || last.mode !== pos.mode || Math.abs(last.r - pos.r) > 0.002 ||
        last.right?.page !== pos.right?.page || Math.abs((last.right?.ratio ?? 0) - (pos.right?.ratio ?? 0)) > 0.002) {
      back.push(pos)
      if (back.length > 60) back.shift()
    }
    forward.length = 0
    refreshTravel()
  }

  async function travel(from, to) {
    const current = position()
    if (traveling || !current || !from.length) return
    const paper = state().paper
    const target = from.at(-1)
    traveling = true
    refreshTravel()
    try {
      if (current.mode !== target.mode) await setViewMode(target.mode)
      if (state().paper !== paper) return
      if (state().mode !== target.mode) {
        toast('先前的阅读视图不可用，已保留返回位置。')
        return
      }
      await restore(target)
      if (state().paper === paper) {
        from.pop()
        to.push({ ...current, fromRight: target.fromRight })
      }
    } catch { toast('暂时无法恢复阅读位置，请重试。') }
    finally { traveling = false; refreshTravel() }
  }
  $('desk-back').onclick = () => travel(back, forward)
  $('desk-forward').onclick = () => travel(forward, back)

  function showNavigation() {
    const btn = $('desk-nav')
    rows.replaceChildren()
    panel.style.top = Math.max(8, Math.min(btn.getBoundingClientRect().bottom + 6, innerHeight * 0.25)) + 'px'
    panel.showModal()
    rows.scrollTop = 0
    return ++generation
  }

  $('desk-close').onclick = () => panel.close()
  panel.addEventListener('click', e => {
    if (e.target !== panel) return
    const box = panel.getBoundingClientRect()
    if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) panel.close()
  })
  // 原生 dialog 自己处理 Esc，避免一次按键同时关掉下层笔记、退出专注。
  panel.addEventListener('keydown', e => { if (e.key === 'Escape') e.stopPropagation() })
  panel.addEventListener('close', () => { generation++ })

  function element(tag, text, className) {
    const el = document.createElement(tag)
    el.textContent = text
    if (className) el.className = className
    return el
  }

  function pageButton(title, page, depth = 0, destination = null) {
    const button = element('button', '', 'desk-row')
    const label = element('span', title)
    button.style.paddingInlineStart = 12 + Math.min(4, depth) * 13 + 'px'
    button.append(label, element('span', page || '—'))
    button.disabled = !page
    if (page === state().page) button.setAttribute('aria-current', 'page')
    button.onclick = () => {
      remember()
      panel.close()
      void goPage(page, false, destination)
    }
    return button
  }

  function bookmarkKey() {
    const { topic, name } = state().paper
    return 'dpr.bookmarks.' + topic + '/' + name
  }
  function bookmarks() {
    const data = JSON.parse(localStorage.getItem(bookmarkKey()) || '[]')
    if (!Array.isArray(data)) throw new Error()
    return data.filter(x => x && Number.isInteger(x.page) && x.page > 0 && ['orig','zh','dual'].includes(x.variant))
  }
  function renderMarks() {
    const { page, doc, mode } = state()
    const variant = mode === 'split' ? 'orig' : mode
    const box = $('desk-bookmarks')
    const toggle = $('desk-mark')
    box.replaceChildren()
    let list
    try { list = bookmarks() } catch {
      toggle.disabled = true
      toggle.textContent = '本地书签不可用'
      return
    }
    const mine = list.filter(x => x.variant === variant && x.page <= doc.numPages).sort((a, b) => a.page - b.page)
    for (const item of mine) {
      const b = pageButton('第 ' + item.page + ' 页', item.page)
      b.lastChild.remove()
      box.append(b)
    }
    const isCurrent = x => x.variant === variant && x.page === page
    const marked = list.some(isCurrent)
    toggle.disabled = false
    toggle.textContent = (marked ? '移除' : '添加') + '第 ' + page + ' 页书签'
    toggle.setAttribute('aria-pressed', String(marked))
    toggle.onclick = () => {
      try {
        const fresh = bookmarks().filter(x => !isCurrent(x))
        if (!marked) fresh.push({ variant, page })
        localStorage.setItem(bookmarkKey(), JSON.stringify(fresh))
        renderMarks()
      } catch { toggle.textContent = '书签未保存，请检查浏览器存储' }
    }
  }

  // 逐批解析 PDF 命名目标和间接页引用。单个错误的目录项不会阻断其余章节。
  async function destinationOf(doc, destination) {
    try {
      const dest = typeof destination === 'string' ? await doc.getDestination(destination) : destination
      if (!Array.isArray(dest) || dest[0] == null) return null
      const index = Number.isInteger(dest[0]) ? dest[0] : await doc.getPageIndex(dest[0])
      if (!Number.isInteger(index) || index < 0 || index >= doc.numPages) return null
      const type = dest[1]?.name
      const top = type === 'XYZ' ? dest[3] : ['FitH', 'FitBH'].includes(type) ? dest[2] : null
      return { page: index + 1, top: Number.isFinite(top) ? top : null }
    } catch { return null }
  }
  // BabelDOC 的译文和对照页往往保留书签，却没有 Link 注释。按需读取原文页，
  // 只接受当前文档的内部目的地。用归一化坐标命中，不在文本层上盖可点击元素。
  const links = new WeakMap()
  async function readLinks(div, snapshot) {
    const source = await originalDoc()
    if (!source || source.numPages !== snapshot.doc.numPages) return []
    const page = await source.getPage(Number(div.dataset.page))
    const vp = page.getViewport({ scale: 1 })
    const cols = div.dataset.variant === 'dual' ? 2 : 1
    const aspect = parseFloat(div.style.width) / parseFloat(div.style.height)
    if (Math.abs(aspect / (cols * vp.width / vp.height) - 1) > .025) return []
    const annotations = await page.getAnnotations({ intent: 'display' })
    const items = []
    for (const a of annotations) {
      if (a.subtype !== 'Link' || !a.dest || a.url || a.unsafeUrl || a.action || a.rect?.length !== 4) continue
      const [x1,y1] = vp.convertToViewportPoint(a.rect[0], a.rect[1])
      const [x2,y2] = vp.convertToViewportPoint(a.rect[2], a.rect[3])
      const left = Math.min(x1,x2)/vp.width, right = Math.max(x1,x2)/vp.width
      const top = Math.min(y1,y2)/vp.height, bottom = Math.max(y1,y2)/vp.height
      // 目录标题和右侧页码通常是分开的同一目标，让中间的点线也能点击。
      const key = JSON.stringify(a.dest)
      const prev = items.at(-1)
      if (prev && prev.key === key && Math.abs(prev.top-top) < .002 && Math.abs(prev.bottom-bottom) < .002) {
        prev.left = Math.min(prev.left, left)
        prev.right = Math.max(prev.right, right)
      } else items.push({source, dest:a.dest, key, left, right, top, bottom, cols})
    }
    return items
  }
  async function linkAt(div, x, y) {
    if (!div?.isConnected || !state().doc || state().opening) return
    const r = div.getBoundingClientRect()
    if (!r.width || !r.height) return
    const fx = (x-r.left)/r.width, fy = (y-r.top)/r.height
    if (fx < 0 || fx >= 1 || fy < 0 || fy > 1) return
    if (!links.has(div)) links.set(div, readLinks(div, state()).catch(() => { links.delete(div); return [] }))
    const items = await links.get(div)
    return items.find(a => fy >= a.top-.002 && fy <= a.bottom+.002 &&
      (fx*a.cols)%1 >= a.left && (fx*a.cols)%1 <= a.right)
  }
  let pointerSeq = 0
  for (const id of ['pdf-pages','pdf-pages-zh']) {
    $(id).addEventListener('pointermove', async e => {
      const seq = ++pointerSeq
      const div = e.target.closest('.page')
      if (!div || e.buttons || e.pointerType !== 'mouse') return
      const hit = await linkAt(div, e.clientX, e.clientY)
      if (seq === pointerSeq && div.isConnected) div.classList.toggle('has-pdf-link', !!hit)
    }, { passive:true })
  }
  let jumpSeq = 0
  document.addEventListener('pointerdown', () => { jumpSeq++ }, true)
  async function followLink(div, x, y) {
    const seq = jumpSeq, { doc, paper } = state()
    const hit = await linkAt(div, x, y)
    if (!hit) return
    const target = await destinationOf(hit.source, hit.dest)
    if (!target || seq !== jumpSeq || !div.isConnected || doc !== state().doc || paper !== state().paper) return
    if (window.getSelection()?.toString().trim()) return
    const fromRight = div.closest('#pdf-pages-zh') !== null
    const pos = position()
    if (pos) remember({ ...pos, fromRight })
    await goPage(target.page, false, target.top, fromRight)
  }

  function pageGrid(doc) {
    const grid = element('div', '', 'desk-grid')
    let n = 1
    const more = element('button', '更多页码', 'tbtn')
    function appendPages() {
      const stop = Math.min(doc.numPages, n + 99)
      for (; n <= stop; n++) {
        const btn = pageButton(String(n), n)
        btn.lastChild.remove()
        grid.append(btn)
      }
      more.hidden = n > doc.numPages
    }
    more.onclick = appendPages
    rows.append(grid, more)
    appendPages()
  }

  $('desk-nav').onclick = async () => {
    const { doc, opening, paper } = state()
    if (opening || !doc || !paper) { toast('请先打开一篇论文'); return }
    const token = showNavigation()
    renderMarks()
    rows.textContent = '正在读取章节…'
    let outline
    let source = doc
    try {
      const orig = await originalDoc()
      if (orig?.numPages === doc.numPages) source = orig
      outline = await source.getOutline()
    } catch { outline = null }
    if (!outline?.length && source !== doc) {
      source = doc
      try { outline = await doc.getOutline() } catch { outline = null }
    }
    const stale = () => generation !== token || !panel.open || doc !== state().doc
    if (stale()) return
    rows.replaceChildren()
    const entries = []
    function collect(items, depth) {
      for (const item of items || []) {
        entries.push({ item, depth })
        if (item.items?.length) collect(item.items, depth + 1)
      }
    }
    collect(outline, 0)
    let valid = 0
    for (let i = 0; i < entries.length; i += 20) {
      const batch = entries.slice(i, i + 20)
      const targets = await Promise.all(batch.map(({ item }) => destinationOf(source, item.dest)))
      if (stale()) return
      batch.forEach(({ item, depth }, j) => {
        if (targets[j]) valid++
        rows.append(pageButton(item.title?.trim() || '未命名章节', targets[j]?.page, depth, targets[j]?.top))
      })
    }
    if (!valid) {
      rows.replaceChildren(element('div', '这份 PDF 没有可跳转的目录，可按页浏览。', 'desk-hint'))
      pageGrid(doc)
    }
  }

  function dock(resize = true) {
    const win = $('note-window')
    const { mode, splitMin } = state()
    const enough = innerWidth >= (mode === 'split' ? splitMin + 340 : 800)
    const active = preferDock && win.classList.contains('on') && enough
    const changed = active !== win.classList.contains('docked')
    win.classList.toggle('docked', active)
    const btn = $('note-dock')
    btn.setAttribute('aria-pressed', String(active))
    btn.disabled = !enough
    btn.title = !enough ? '拉宽阅读器或进入专注模式后可停靠' : active ? '改为浮动笔记' : '将笔记停靠到右侧'
    btn.setAttribute('aria-label', btn.title)
    if (changed && !active && win.classList.contains('on')) noteWinPlace()
    if (resize && changed) refit()
  }
  $('note-dock').onclick = () => {
    preferDock = !preferDock
    try { localStorage.setItem('dpr.noteDock', preferDock ? '1' : '0') } catch {}
    dock()
  }
  // 先切换停靠形态，再由阅读器原有 resize 路径统一适宽。
  window.addEventListener('resize', () => dock(false), true)
  dock(false)

  $('note-export').onclick = () => {
    const { paper } = state()
    const entries = noteEntries()
    if (!paper || !entries.length) { toast('暂无可导出的标注'); return }
    const markdown = ['# ' + paper.name, '', '专题 · ' + paper.topic, '']
    for (const entry of entries) {
      const a = entry.anchor
      const version = ({ zh: '中文版', dual: '对照版' })[a?.doc] || '原文'
      const type = isHighlight(entry) ? ({ yellow:'黄色', pink:'粉色', blue:'蓝色', green:'绿色' })[entry.color] + '高亮' : '笔记'
      const where = a?.page ? ' · ' + version + '第 ' + a.page + ' 页' : ''
      markdown.push('## ' + type + where, '')
      if (a?.page) {
        const url = new URL(location.pathname, location.origin)
        url.search = new URLSearchParams({ topic: paper.topic, name: paper.name, page: a.page, doc: a.doc || 'orig' })
        if (entry.quote) url.searchParams.set('q', Array.from(entry.quote.trim()).slice(0, 60).join(''))
        markdown.push('[打开阅读器](<' + url.href + '>)', '')
      }
      if (entry.quote) markdown.push('> ' + entry.quote.replace(/\r?\n/g, '\n> '), '')
      if (entry.body) markdown.push(entry.body, '')
    }
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([markdown.join('\n')], { type:'text/markdown;charset=utf-8' }))
    link.download = paper.name + '-标注.md'
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 30000)
  }

  document.addEventListener('keydown', e => {
    if (e.defaultPrevented || panel.open || e.target.closest?.('input,textarea,select,[contenteditable=true]')) return
    if (e.key === 'Escape' && $('bar').classList.contains('focused')) {
      if (document.querySelector('#find-window.on,#note-window.on,#eq-panel.on,.bar-menu:not([hidden])')) return
      $('focus-toggle').click()
    }
    if (e.altKey && !e.ctrlKey && !e.metaKey && ['ArrowLeft','ArrowRight'].includes(e.key)) {
      const btn = $(e.key === 'ArrowLeft' ? 'desk-back' : 'desk-forward')
      if (!btn.hidden) { e.preventDefault(); btn.click() }
    }
  })
  return { reset, remember, dock, followLink }
}
