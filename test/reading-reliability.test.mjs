// Exercise real HTTP handlers against a disposable library. No DSH profile or external services.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileLinkSkip } from './fs-probe.mjs'

const root = mkdtempSync(join(tmpdir(), 'dpr-reliability-'))
process.env.DSH_HOME = join(root, 'home')
const dataDir = join(root, 'data')
const { registerRoutes } = await import('../dist/host.js')

function paper(topic, name, text) {
  const dir = join(dataDir, topic, name)
  mkdirSync(dir, { recursive: true })
  const base = join(dir, name)
  writeFileSync(base + '.pdf', '%PDF-1.4\n%%EOF\n')
  if (text) writeFileSync(base + '.txt', text)
  return base
}

let route
let sessionCheck
registerRoutes({
  webServer: { register(s) { route = s; return () => {} } },
  connection: { requestRejection: () => undefined },
  sessionController: {
    list: async () => {
      if (sessionCheck) await sessionCheck()
      return { items: [] }
    },
    create: async () => ({}),
  },
  workspaceController: {}, workspaceRegistry: {}, effect: fn => fn(),
}, { dataDir })
const server = createServer((req, res) => route.handler(req, res))
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
after(() => { server.close(); rmSync(root, { recursive: true, force: true }) })

async function api(path, data, expected = 200) {
  const res = await fetch('http://127.0.0.1:' + server.address().port + '/paper-reader/api/' + path,
    data ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) } : {})
  const json = await res.json()
  assert.equal(res.status, expected, JSON.stringify(json))
  return json
}

for (const kind of ['note', 'highlight']) {
  const group = kind + 's'
  const entry = (id, body = 'initial') => ({ id, body, color: 'blue', anchor: { page: 1, start: 0, end: 1 } })
  test(group + ' 并发新建全部保存，旧版本不能覆盖修改、删除或复活已删条目', async () => {
    const ref = { name: kind, topic: 'parallel' }
    paper(ref.topic, ref.name)
    const read = () => api(group + '?' + new URLSearchParams(ref))
    const save = (item, version, status) => api(group, { ...ref, [kind]: item, expectedUpdated: version }, status)
    const remove = (id, version, status) => api(group, { ...ref, action: 'delete', id, expectedUpdated: version }, status)
    const ids = Array.from({ length: 20 }, (_, i) => 'item' + i)
    await Promise.all(ids.map(id => save(entry(id))))
    const rows = (await read())[group]
    assert.deepEqual(rows.map(x => x.id).sort(), ids.sort())
    const first = rows[0]
    const next = (await save(entry(first.id, 'new'), first.updated))[group].find(x => x.id === first.id)
    assert.equal((await save(first, first.updated, 409)).code, 'annotation-conflict')
    await remove(first.id, first.updated, 409)
    assert.equal((await read())[group].find(x => x.id === first.id).body, 'new')
    await Promise.all([remove(first.id, next.updated), save(entry('extra'))])
    await save(next, next.updated, 409)
    const final = (await read())[group]
    assert.equal(final.length, ids.length)
    assert.ok(!final.some(x => x.id === first.id))
  })

  test(group + ' 损坏文件可查看有效条目，写入受保护，修复后可继续保存', async () => {
    const ref = { name: kind, topic: 'damage' }
    const file = paper(ref.topic, ref.name) + '.' + group + '.json'
    for (const bad of ['{"incomplete":', 'null', JSON.stringify({ [group]: [entry('valid'), {}] }),
      JSON.stringify({ [group]: [entry('valid', 'x'.repeat(21000))] })]) {
      writeFileSync(file, bad)
      const result = await api(group + '?' + new URLSearchParams(ref))
      assert.match(result.warning, /保留原文件/)
      assert.equal(result[group].length, bad.includes('valid') ? 1 : 0)
      const error = await api(group, { ...ref, [kind]: entry('new') }, 409)
      assert.equal(error.code, 'annotation-protected')
      assert.equal(readFileSync(file, 'utf8'), bad)
    }
    writeFileSync(file, JSON.stringify({ v: 1, [group]: [entry('legacy')] }))
    const [legacy] = (await api(group + '?' + new URLSearchParams(ref)))[group]
    const saved = await api(group, { ...ref, [kind]: entry('legacy', 'edited'), expectedUpdated: legacy.updated })
    assert.equal(saved[group][0].body, 'edited')
    assert.equal((await api(group, { ...ref, [kind]: entry('new') }))[group].length, 2)
  })
}

test('论文改名时拒绝旧路径的写入，其他文献仍可保存，改名后标注随论文迁移', async () => {
  const ref = { topic: 'nested/books', name: 'before' }
  paper(ref.topic, ref.name)
  paper(ref.topic, 'other')
  await api('notes', { ...ref, note: { body: 'existing' } })
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  sessionCheck = () => { entered.resolve(); return release.promise }
  const renaming = api('library/rename-paper', { ...ref, newName: 'after' })
  try {
    await Promise.race([entered.promise, renaming.then(() => assert.fail('改名没有检查会话'))])
    assert.equal((await api('notes', { ...ref, note: { body: 'race' } }, 409)).code, 'busy')
    await api('notes', { ...ref, name: 'other', note: { body: 'other' } })
  } finally {
    sessionCheck = undefined
    release.resolve()
    await renaming
  }
  const result = await api('notes', { ...ref, name: 'after', note: { body: 'after move' } })
  assert.deepEqual(result.notes.map(n => n.body), ['existing', 'after move'])
})

test('阅读器独立资源可下载、禁止沿用旧缓存，未开放任意源码路径', async () => {
  const base = 'http://127.0.0.1:' + server.address().port + '/paper-reader/'
  const html = await (await fetch(base)).text()
  for (const asset of ['desk.js', 'desk.css', 'evidence.js']) {
    assert.ok(html.includes('/paper-reader/' + asset))
    const r = await fetch(base + asset)
    assert.equal(r.status, 200)
    assert.equal(r.headers.get('cache-control'), 'no-cache')
    assert.ok(r.headers.get('content-type').startsWith(asset.endsWith('.js') ? 'text/javascript' : 'text/css'))
    assert.ok((await r.text()).includes(asset === 'evidence.js' ? 'dprEvidence' : 'desk-nav'))
  }
  assert.equal((await fetch(base + 'src/host.ts')).status, 404)
})

// 可选真浏览器回归：DPR_BROWSER=chrome node --test test/reading-reliability.test.mjs
// 用 Playwright 的打印功能生成有目录的长 PDF。fixture 和宿主服务都只用本测试的临时目录。
test('划词、目录、返回、书签、停靠与 Markdown 导出（Chromium）', {
  skip: process.env.DPR_BROWSER ? false : '设置 DPR_BROWSER=chrome 并安装 playwright-core 后启用',
}, async () => {
  const { createRequire } = await import('node:module')
  const { chromium } = createRequire(import.meta.url)('playwright-core')
  const browser = await chromium.launch({ channel: process.env.DPR_BROWSER, headless: true })
  try {
    const ref = { topic: 'Browser', name: 'Outline' }
    const base = paper(ref.topic, ref.name, 'retrieval method')
    const context = await browser.newContext({ viewport: { width: 900, height: 800 } })
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    page.setDefaultTimeout(10000)
    const sections = Array.from({ length: 15 }, (_, i) =>
      '<section><h1>Chapter ' + (i + 1) + '</h1><p>' + 'We study retrieval in large documents. '.repeat(30) + '</p></section>')
    await page.setContent('<style>section+section{break-before:page}</style>' + sections.join(''))
    await page.pdf({ path: base + '.pdf', format: 'A4', outline: true, tagged: true })
    writeFileSync(base + '-zh.pdf', readFileSync(base + '.pdf'))
    await api('notes', { ...ref, note: { body: '测试笔记', quote: 'Chapter', anchor: { page: 1, start: 0, end: 7 } } })
    await api('notes', { ...ref, note: { body: '独立笔记' } })
    await api('highlights', { ...ref, highlight: {
      body: '译文批注', color: 'green', quote: 'Chapter', anchor: { page: 3, start: 0, end: 7, doc: 'zh' },
    } })
    const click = id => page.locator('#' + id).click()
    const ready = () => page.waitForFunction(() => document.getElementById('page-total').textContent.includes('15')
      && document.querySelector('.page .textLayer span') && !openingPaper)
    const at = n => page.waitForFunction(number => document.getElementById('page-input').value === String(number), n)
    const url = 'http://127.0.0.1:' + server.address().port + '/paper-reader/?' + new URLSearchParams(ref)
    const posts = []
    page.on('request', req => { if (req.method() === 'POST') posts.push(new URL(req.url()).pathname) })
    await page.goto(url)
    await ready()
    const firstLine = page.locator('.page[data-page="1"] .textLayer span').filter({ hasText: 'We study' }).first()
    const selectWord = async () => {
      await firstLine.dblclick({ position: { x: 6, y: 6 } })
      await page.waitForSelector('#ask-pop.compact:visible')
      assert.equal(await page.locator('#ask-input').isVisible(), false)
      assert.equal(await page.locator('#ask-scope').isVisible(), false)
      assert.equal(await page.evaluate(() => String(getSelection()).trim()), 'We')
      assert.ok(await page.evaluate(() => {
        const rect = getSelection().getRangeAt(0).getBoundingClientRect()
        const tool = document.getElementById('ask-pop').getBoundingClientRect()
        return tool.left >= 0 && tool.right <= innerWidth && (tool.bottom <= rect.top || tool.top >= rect.bottom)
      }))
    }
    await selectWord()
    await click('ask-expand')
    await page.waitForSelector('#ask-input:focus')
    assert.equal(await page.locator('#ask-input').inputValue(), '')
    assert.equal((await page.locator('#ask-quote').textContent()).trim(), 'We')
    await page.keyboard.press('Escape')
    assert.equal(await page.locator('#ask-pop').isVisible(), false)
    await selectWord()
    await page.locator('#pdf-pane').evaluate(pane => { pane.scrollTop = 32 })
    await page.waitForSelector('#ask-pop', { state: 'hidden' })
    assert.deepEqual(posts, [], '阅读、划词与展开输入框不会发起任何写入或提问')
    await page.locator('#pdf-pane').evaluate(pane => { pane.scrollTop = 0 })
    await click('desk-nav')
    await page.locator('#desk-rows button').filter({ hasText: 'Chapter 13' }).click()
    await at(13)
    await click('desk-nav')
    await click('desk-mark')
    await page.keyboard.press('Escape')
    await click('desk-back')
    await at(1)
    await click('desk-forward')
    await at(13)
    await click('desk-back')
    await at(1)
    await page.reload()
    await ready()
    await click('desk-nav')
    await page.locator('#desk-bookmarks button').click()
    await at(13)
    await click('focus-toggle')
    await click('focus-notes')
    await click('note-dock')
    const bounds = async id => page.locator('#' + id).boundingBox()
    const pane = await bounds('pdf-pane')
    assert.ok(pane.x + pane.width <= (await bounds('note-window')).x + 1)
    const [download] = await Promise.all([page.waitForEvent('download'), click('note-export')])
    const md = readFileSync(await download.path(), 'utf8')
    assert.match(md, /测试笔记/)
    assert.match(md, /page=1&doc=orig/)
    assert.match(md, /译文批注/)
    const linked = new URL(md.match(/<([^>]+page=3&doc=zh[^>]*)>/)[1])
    // 没有锚点的笔记也能从列表重新编辑。两个窗口同时打开编辑器，第二次保存保留草稿。
    await page.locator('.note-item-main').filter({ hasText: '独立笔记' }).click()
    assert.equal(await page.locator('#note-body').inputValue(), '独立笔记')
    await click('note-cancel')
    const other = await context.newPage()
    await other.goto(url)
    await other.waitForFunction(() => !openingPaper && !!pdfDoc)
    await other.locator('#note-open').click()
    for (const tab of [page, other]) {
      await tab.locator('.note-item').filter({ hasText: '测试笔记' }).locator('.note-item-edit').click()
    }
    const save = async (tab, text) => {
      await tab.locator('#note-body').fill(text)
      const res = tab.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/notes'))
      await tab.locator('#note-save').click()
      return (await res).status()
    }
    assert.equal(await save(other, '先保存的版本'), 200)
    assert.equal(await save(page, '后提交的草稿'), 409)
    await page.waitForFunction(() => document.getElementById('toast').textContent.includes('别处修改'))
    assert.equal(await page.locator('#note-body:visible').inputValue(), '后提交的草稿')
    await other.close()
    await click('note-cancel')
    await page.setViewportSize({ width: 320, height: 800 })
    await page.waitForSelector('#note-window:not(.docked)')
    await click('note-window-close')
    await click('focus-toggle')
    const pager = await bounds('pager')
    assert.ok(pager.y + pager.height <= (await bounds('pdf-pane')).y)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320)
    await click('desk-nav')
    const panel = await bounds('desk-panel')
    assert.ok(panel.x >= 0 && panel.x + panel.width <= 320)
    await page.keyboard.press('Escape')
    await page.setViewportSize({ width: 300, height: 800 })
    // 极窄侧栏、四位数总页数及前进/返回同时可见，翻页与缩放两组仍各自可点。
    assert.ok(await page.evaluate(() => {
      const el = id => document.getElementById(id)
      el('desk-back').hidden = el('desk-forward').hidden = false
      el('page-total').textContent = '/ 1234'
      return el('desk-forward').getBoundingClientRect().right <= el('zoom-out').getBoundingClientRect().left
    }))
    await page.goto(linked.href)
    await ready()
    await at(3)
    assert.equal(await page.evaluate(() => viewMode), 'zh')
    assert.ok(!await page.evaluate(() => localStorage.getItem('dpr.variant.Browser/Outline')))
    linked.searchParams.set('name', 'Moved')
    await page.goto(linked.href)
    await page.waitForSelector('#empty:visible')
    assert.match(await page.locator('#empty').textContent(), /找不到标注对应的论文/)
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
  }
})

test('同一条引用跟随当前视图，中文版重开、返回、歧义、分屏与翻页（Chromium）', {
  skip: process.env.DPR_BROWSER ? false : '设置 DPR_BROWSER=chrome 并安装 playwright-core 后启用',
}, async () => {
  const { createRequire } = await import('node:module')
  const { chromium } = createRequire(import.meta.url)('playwright-core')
  const browser = await chromium.launch({ channel: process.env.DPR_BROWSER })
  try {
    const ref = { topic: 'Browser', name: 'Evidence' }
    const base = paper(ref.topic, ref.name, 'Test')
    const page = await browser.newPage({ viewport: { width: 1080, height: 720 } })
    page.setDefaultTimeout(10000)
    const quote = 'Elapsed time fell by 37% for 1234 tasks.'
    const zh = '共计 1234 个任务，耗时下降 37%。'
    const enText = 'Workers read the input. Work continues without interruption.'
    const zhText = '工作进程读取输入后，继续运算而不受影响。'
    for (const [file, sentence] of [['.pdf', quote], ['-zh.pdf', zh]]) {
      await page.setContent('<style>section{break-before:page;padding-top:280px;font-size:16px}</style>' +
        ['First page.', file === '.pdf' ? enText : zhText, sentence, file === '.pdf' ? quote : zh + zh].map(s => '<section>' + s + '</section>').join(''))
      await page.pdf({ path: base + file, format: 'A4' })
    }
    const { publishTranslationVersion } = await import('../dist/translation-versions.js')
    const candidate = base + '.candidate'
    writeFileSync(candidate, readFileSync(base + '-zh.pdf'))
    await publishTranslationVersion({ pdfPath: base + '.pdf' }, {
      files: [{ source: candidate, variant: 'zh' }],
      alignment: { v: 1, pages: [[], [[enText, zhText]], [], []] },
    })
    const url = 'http://127.0.0.1:' + server.address().port + '/paper-reader/?' + new URLSearchParams(ref)
    const errors = [], posts = []
    page.on('pageerror', e => errors.push(e.message))
    page.on('request', req => { if (req.method() === 'POST') posts.push(req.url()) })
    await page.goto(url)
    await page.waitForFunction(() => !openingPaper && pdfDoc?.numPages === 4 && document.querySelector('.textLayer span'))
    const jump = n => page.evaluate(([p, s]) => jumpTo(p, s), [n, quote])
    const match = (variant, n = 3) => page.locator('.page[data-variant="' + variant + '"][data-page="' + n + '"] .dpr-hl').first()
    const peek = (n, q, hints, name = ref.name) => page.evaluate(([n, q, hints, name]) =>
      window.dpr.previewCitation('Browser', name, n, q, hints), [n, q, hints, name])
    const saved = () => page.evaluate(() => {
      savePosNow()
      return readPos(current.topic, current.name)
    })
    assert.match((await peek(3, quote)).text, /1234/)
    assert.equal(await peek(3, quote, {}, 'Other'), null)
    assert.equal(await peek(8, quote), null)
    await page.evaluate(() => setViewMode('zh'))
    const origin = await saved()
    const fragments = [{ body: enText, quote: 'Workers read the input.' }]
    const preview = await peek(2, '', { fragments })
    assert.equal(preview.kind, 'paragraph')
    assert.ok(preview.zh && preview.retrieved)
    assert.equal(preview.text.replace(/\s/g, ''), zhText)
    assert.equal((await peek(4, quote)).kind, 'page')
    assert.deepEqual(await saved(), origin)
    assert.equal(await page.locator('.evidenceLayer').count(), 0)
    assert.ok(!await page.locator('#desk-back').isVisible())
    await page.evaluate(fragments => window.dpr.jumpPage(2, '', [], { fragments }), fragments)
    await match('zh', 2).waitFor({ state: 'visible' })
    await jump(3)
    await match('zh').waitFor({ state: 'visible' })
    await page.evaluate(() => window.dispatchEvent(new Event('pagehide')))
    assert.deepEqual(await saved(), origin, '连续查证和关闭页面保留出发位置')
    await page.locator('#desk-back').click()
    await page.waitForFunction(() => curPage === 1)
    assert.deepEqual(await saved(), origin)
    await page.locator('#desk-forward').click()
    await page.waitForFunction(() => curPage === 3)
    assert.deepEqual(await saved(), origin, '前进到查证页仍不覆盖进度')
    await page.locator('#desk-back').click()
    await page.waitForFunction(() => curPage === 1)
    await page.evaluate(() => jumpTo(2, 'Workers read the input.'))
    await match('zh', 2).waitFor({ state: 'visible' })
    assert.match(await page.locator('#toast').textContent(), /对应中文段落/)
    await page.locator('#zoom-in').click()
    await page.waitForFunction(() => !activeRender && activeEvidence?.band.isConnected)
    await match('zh', 2).waitFor({ state: 'visible' })
    await page.evaluate(() => setViewMode('orig'))
    await match('orig', 2).waitFor({ state: 'visible' })
    await page.locator('#desk-back').click()
    await page.waitForFunction(() => curPage === 1 && viewMode === 'zh')
    const hintJump = () => page.evaluate(() => window.dpr.jumpPage(3, undefined, ['1234', '37%']))
    await hintJump()
    await match('zh').waitFor({ state: 'visible' })
    assert.match(await page.locator('#toast').textContent(), /数值定位到相关句子/)
    const checkSentence = async (variant, expected) => {
      await match(variant).waitFor({ state: 'visible' })
      const { coverage, distance } = await page.evaluate(variant => {
        const el = document.querySelector('.page[data-page="3"][data-variant="' + variant + '"]')
        const pane = el.closest('#pdf-pane, #pdf-pane-zh').getBoundingClientRect()
        const width = selector => [...el.querySelectorAll(selector)].reduce((sum, n) => sum + n.getBoundingClientRect().width, 0)
        const bands = el.querySelectorAll('.evidenceLayer .dpr-hl')
        return {
          coverage: width('.evidenceLayer .dpr-hl') / width('.textLayer span'),
          distance: Math.abs(bands[0].getBoundingClientRect().top + bands[bands.length - 1].getBoundingClientRect().bottom -
            pane.top - pane.bottom) / 2,
        }
      }, variant)
      assert.ok(coverage > 0.92, '应标出整句 ' + expected + '，实际覆盖率 ' + coverage)
      assert.ok(distance < 5, '整句距阅读区中心 ' + distance)
    }
    await checkSentence('zh', zh)
    await page.evaluate(() => setViewMode('orig'))
    await checkSentence('orig', quote)
    await page.evaluate(() => setViewMode('zh'))
    await checkSentence('zh', zh)
    await page.locator('#desk-back').click()
    await page.waitForFunction(() => curPage === 1)
    await jump(3)
    await match('zh').waitFor({ state: 'visible' })
    assert.equal(await page.evaluate(() => viewMode), 'zh')
    await page.locator('#desk-back').click()
    await page.waitForFunction(() => curPage === 1)
    assert.equal(await page.evaluate(() => viewMode), 'zh')
    await jump(4)
    await page.waitForFunction(() => curPage === 4)
    assert.equal(await page.locator('.dpr-hl').count(), 0)
    await page.reload()
    await page.waitForFunction(() => !openingPaper && !!pdfDoc && curPage === 1)
    await jump(3)
    await page.mouse.move(400, 460)
    await page.mouse.wheel(0, 60)
    await page.waitForTimeout(450)
    assert.deepEqual(await saved(), origin, '小幅滚动上下文不转为续读')
    await page.mouse.wheel(0, 620)
    await page.waitForFunction(() => !citationVisit)
    const resumed = await saved()
    assert.ok(resumed.p >= 3, '继续滚读后恢复正常进度写入')
    await page.goto(url + '&page=3&q=' + encodeURIComponent(quote))
    await match('zh').waitFor({ state: 'visible' })
    assert.ok(await page.locator('#pager').isVisible())
    await page.locator('#mode-toggle').click()
    await page.waitForSelector('#pdf-pages.paged .textLayer span')
    await match('zh').waitFor({ state: 'visible' })
    assert.deepEqual(await saved(), resumed, '从引文地址直接进入并切换翻页模式保留已有进度')
    assert.equal((await peek(2, '', { fragments })).kind, 'paragraph')
    assert.equal(await page.evaluate(() => curPage), 3)
    await page.evaluate(() => setViewMode('orig'))
    await match('orig').waitFor({ state: 'visible' })
    await page.evaluate(() => setViewMode('split'))
    for (const variant of ['orig', 'zh']) await match(variant).waitFor({ state: 'visible' })
    await page.locator('#page-next').click()
    await page.waitForFunction(() => curPage === 4 && !activeRender)
    assert.equal((await saved()).p, 4)
    assert.deepEqual(posts, [])
    assert.deepEqual(errors, [])
  } finally { await browser.close() }
})

test('段落索引绑定不可变译文版本，预览、重译、损坏和无匹配页数都不会串版', async () => {
  const { collectAlignment } = await import('../dist/translation-alignment.js')
  const { publishTranslationVersion, translationStoreDir, activateTranslationVersion,
    listTranslationVersions, deleteTranslationVersion } = await import('../dist/translation-versions.js')
  const { existsSync, statSync, symlinkSync } = await import('node:fs')
  const ref = { name: 'Align', topic: 'Translation' }
  const base = paper(ref.topic, ref.name)
  const doc = { ...ref, pdfPath: base + '.pdf' }
  const rootDir = translationStoreDir(doc)
  const work = join(root, 'work')
  mkdirSync(join(work, ref.name), { recursive: true })
  const log = join(work, ref.name, 'translate_tracking.json')
  const source = 'The workers read their input.'
  const publish = async output => {
    writeFileSync(log, JSON.stringify({ page: [{ paragraph: [{ pdf_unicode: source, output,
      llm_translate_trackers: [{ input: 'prompt data', output: 'raw response' }] }] }, { paragraph: [] }] }))
    const candidate = join(work, 'zh.pdf')
    writeFileSync(candidate, '%PDF-local')
    return publishTranslationVersion(doc, { files: [{ source: candidate, variant: 'zh' }], alignment: await collectAlignment(work, ref.name) })
  }
  const get = async (version, page = 1, total = 2) =>
    (await api('zh/alignment?' + new URLSearchParams({ ...ref, version, page, total }))).pairs
  const one = await publish('工作进程读取各自的输入。')
  const two = await publish('每个工作进程都要读取自己的输入。')
  assert.deepEqual(await get(one.id), [[source, '工作进程读取各自的输入。']])
  assert.deepEqual(await get(two.id), [[source, '每个工作进程都要读取自己的输入。']])
  assert.equal(listTranslationVersions(doc).activeId, two.id)
  assert.deepEqual(await get(one.id, 1, 3), [])
  assert.deepEqual(await get(one.id, 2), [])
  assert.deepEqual(await get('../' + one.id), [])
  const file = join(rootDir, two.id, 'alignment.json')
  assert.ok(!readFileSync(file, 'utf8').includes('prompt data'))
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
  await activateTranslationVersion(doc, one.id)
  writeFileSync(file, '{bad')
  assert.deepEqual(await get(two.id), [])
  if (!fileLinkSkip()) {
    rmSync(file)
    symlinkSync(join(rootDir, one.id, 'alignment.json'), file, 'file')
    assert.deepEqual(await get(two.id), [])
    rmSync(file)
  }
  await deleteTranslationVersion(doc, two.id)
  assert.ok(!existsSync(file))
  assert.deepEqual(await get(two.id), [])
  assert.ok(existsSync(join(rootDir, one.id, 'alignment.json')))
  assert.equal(await collectAlignment(work, '..'), null)
})
