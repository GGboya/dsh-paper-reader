// 本篇阅读工具。只在用户打开时读取 PDF 目录，无外部资源、无模型请求。
function createReadingDesk({ $, state, toast, livePos, goPage, setViewMode, restore, refit, noteWinPlace, noteEntries, isHighlight }) {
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
      btn.title = stack.length ? verb + '第 ' + stack.at(-1).p + ' 页' : verb
      btn.setAttribute('aria-label', btn.title)
    }
  }

  function remember(pos = position()) {
    if (traveling || !pos) return
    const last = back.at(-1)
    if (!last || last.p !== pos.p || last.mode !== pos.mode || Math.abs(last.r - pos.r) > 0.002) {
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
        to.push(current)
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

  function pageButton(title, page, depth = 0) {
    const button = element('button', '', 'desk-row')
    const label = element('span', title)
    button.style.paddingInlineStart = 12 + Math.min(4, depth) * 13 + 'px'
    button.append(label, element('span', page || '—'))
    button.disabled = !page
    if (page === state().page) button.setAttribute('aria-current', 'page')
    button.onclick = () => {
      remember()
      panel.close()
      void goPage(page)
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
  async function pageNumber(doc, destination) {
    try {
      const dest = typeof destination === 'string' ? await doc.getDestination(destination) : destination
      if (!Array.isArray(dest) || dest[0] == null) return null
      const index = Number.isInteger(dest[0]) ? dest[0] : await doc.getPageIndex(dest[0])
      return Number.isInteger(index) && index >= 0 && index < doc.numPages ? index + 1 : null
    } catch { return null }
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
    try { outline = await doc.getOutline() } catch { outline = null }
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
      const numbers = await Promise.all(batch.map(({ item }) => pageNumber(doc, item.dest)))
      if (stale()) return
      batch.forEach(({ item, depth }, j) => {
        if (numbers[j]) valid++
        rows.append(pageButton(item.title?.trim() || '未命名章节', numbers[j], depth))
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
  return { reset, remember, dock }
}
