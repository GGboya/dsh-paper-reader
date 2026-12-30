// test/highlights.test.mjs — 划词高亮：铺色、批注、与笔记同窗口列出、跟着文献搬家。
//
// 背景：此前阅读器只有「笔记」（必须有正文，蓝色虚线框圈住原文）。用户要的是荧光笔式的「高亮」——
// 选中文字点一下色点就铺色，批注可写可不写。本文件守住：
//   P  纯函数（dist/highlights.js）：校验（锚点/颜色必填、批注可空）、读写、坏数据不连累整份文件；
//   A  产物登记：.highlights.json 随论文改名 / 移动 / 删除一起走（PAPER_STEM_SUFFIXES + 两份 README）；
//   H  HTTP 路由：读只认 topic+name、写要过写路径边界、错误 400 + 机器码且不含绝对路径；
//   R  阅读器：气泡里有四个色点、色带跟着笔记的时机铺、只画回锚点所在的那份文档（中文版里划的必须能画回
//      中文版——2026-12-07 真机上「高亮没生效」的根因就是一刀切不画）、铺之前核对引文、按行合并矩形的几何；
//   D  文档：两份 README / docs 交代用法、存放位置与已知限制。
//
// 只 import dist/*.js（Node 22 不能直接跑 TS）。跑前先 `npm run build`。
// 所有写操作一律在临时目录里做（绝不动 ~/.dsh-paper-reader 或真实文献库）。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { readReaderScript } from './reader-script.mjs'

const ROOT = dirname(fileURLToPath(import.meta.url))
const REPO = join(ROOT, '..')
const HOME = mkdtempSync(join(tmpdir(), 'dpr-hl-home-'))
process.env.DSH_HOME = HOME
const HL = await import(pathToFileURL(join(REPO, 'dist', 'highlights.js')).href)
const { normalizeAnchor } = await import(pathToFileURL(join(REPO, 'dist', 'notes.js')).href)
const { PAPER_STEM_SUFFIXES, movePaper, listTrash } = await import(pathToFileURL(join(REPO, 'dist', 'library-manage.js')).href)
const { renamePaper, deletePaper } = await import(pathToFileURL(join(REPO, 'dist', 'library.js')).href)
const { registerRoutes } = await import(pathToFileURL(join(REPO, 'dist', 'host.js')).href)

const dirs = []
function tempDir(prefix = 'dpr-hl-') {
  const d = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(d)
  return d
}
test.after(() => { for (const d of [...dirs, HOME]) rmSync(d, { recursive: true, force: true }) })

/** 临时库：专题 A 里有 P；专题 B 是空专题。返回 P 的 PDF 路径。 */
function newLibrary() {
  const root = tempDir()
  mkdirSync(join(root, 'A', 'P'), { recursive: true })
  mkdirSync(join(root, 'B'), { recursive: true })
  const pdf = join(root, 'A', 'P', 'P.pdf')
  writeFileSync(pdf, 'pdf-P')
  return { root, pdf }
}
const anchor = (page = 3, start = 10, end = 42) => ({ page, start, end })

// ═══════════════════════════════════════════════════════════════════════════
// P. 纯函数
// ═══════════════════════════════════════════════════════════════════════════

test('P1 路径约定：<论文>.pdf → <论文>.highlights.json（与笔记、学习档案同目录）', () => {
  assert.equal(HL.highlightsPathFor('/lib/A/P/P.pdf'), '/lib/A/P/P.highlights.json')
  assert.deepEqual([...HL.HIGHLIGHT_COLORS], ['yellow', 'green', 'blue', 'pink'])
})

test('P2 校验：锚点与颜色必填，批注可空；id 由服务端发；错误带机器码', () => {
  const ok = HL.validateHighlightInput({ quote: 'important', anchor: anchor(), color: 'green', body: '' })
  assert.equal(ok.color, 'green')
  assert.equal(ok.body, '')
  assert.match(ok.id, /^h-/)
  assert.deepEqual({ ...ok.anchor }, anchor())
  // 批注截断而不是报错
  assert.equal(HL.validateHighlightInput({ anchor: anchor(), color: 'pink', body: 'x'.repeat(9999) }).body.length, HL.MAX_HIGHLIGHT_BODY)
  const noAnchor = (() => { try { HL.validateHighlightInput({ color: 'yellow' }); return null } catch (e) { return e } })()
  assert.ok(noAnchor instanceof HL.HighlightError, '没有锚点必须拒')
  assert.equal(noAnchor.code, 'no-anchor')
  for (const bad of [{ start: 10, end: 10, page: 1 }, { page: 0, start: 1, end: 5 }, null, 'x']) {
    assert.throws(() => HL.validateHighlightInput({ anchor: bad, color: 'yellow' }), (e) => e.code === 'no-anchor')
  }
  assert.throws(() => HL.validateHighlightInput({ anchor: anchor(), color: 'purple' }), (e) => e.code === 'bad-color')
  assert.throws(() => HL.validateHighlightInput(null), (e) => e.code === 'bad-highlight')
})

test('P3 新建 → 读回一致；再存同 id = 更新（created 不变、颜色/批注可改）', async () => {
  const { pdf } = newLibrary()
  const file = await HL.upsertHighlight(pdf, { quote: 'first', anchor: anchor(), color: 'yellow' })
  assert.equal(file.v, 1)
  assert.equal(file.highlights.length, 1)
  const id = file.highlights[0].id
  assert.deepEqual(await HL.readHighlights(pdf), file, '落盘后读回一致')
  const updated = await HL.upsertHighlight(pdf, { id, quote: 'first', anchor: anchor(), color: 'pink', body: '批注' })
  assert.equal(updated.highlights.length, 1, '同 id 是更新，不是新增')
  assert.equal(updated.highlights[0].created, file.highlights[0].created, 'created 保持第一次的时间')
  assert.equal(updated.highlights[0].color, 'pink')
  assert.equal(updated.highlights[0].body, '批注')
  assert.equal(HL.isHighlightError(new HL.HighlightError('x')), true)
})

test('P4 删除：幂等；缺少 id 报错', async () => {
  const { pdf } = newLibrary()
  const file = await HL.upsertHighlight(pdf, { anchor: anchor(), color: 'blue' })
  const id = file.highlights[0].id
  assert.equal((await HL.deleteHighlight(pdf, id)).highlights.length, 0)
  assert.equal((await HL.deleteHighlight(pdf, id)).highlights.length, 0, '再删一次不报错')
  await assert.rejects(HL.deleteHighlight(pdf, undefined), (e) => e.code === 'bad-highlight')
})

test('P5 读：文件不存在 / 坏 JSON / 非对象 ⇒ 空列表；坏条目（无锚点、颜色不合法）单独丢弃，不连累整份文件', async () => {
  const { pdf } = newLibrary()
  assert.deepEqual(await HL.readHighlights(pdf), { v: 1, updated: null, highlights: [] })
  const path = HL.highlightsPathFor(pdf)
  writeFileSync(path, '{not json')
  assert.deepEqual(await HL.readHighlights(pdf), { v: 1, updated: null, highlights: [] }, '坏 JSON 不阻塞打开论文')
  writeFileSync(path, JSON.stringify({
    v: 1,
    highlights: [
      { id: 'ok', quote: 'a', anchor: anchor(), color: 'yellow' },
      { id: 'no-anchor', color: 'yellow' },
      { id: 'bad-color', anchor: anchor(), color: 'neon' },
      'junk',
    ],
  }))
  const file = await HL.readHighlights(pdf)
  assert.deepEqual(file.highlights.map((h) => h.id), ['ok'])
  writeFileSync(path, '42')
  assert.deepEqual((await HL.readHighlights(pdf)).highlights, [])
})

test('P6 单篇上限：超了报 too-many-highlights，而不是把文件越写越大', async () => {
  const { pdf } = newLibrary()
  writeFileSync(HL.highlightsPathFor(pdf), JSON.stringify({
    v: 1,
    highlights: Array.from({ length: HL.MAX_HIGHLIGHTS_PER_PAPER }, (_, i) => ({ id: `h${i}`, anchor: anchor(1, i, i + 1), color: 'yellow' })),
  }))
  await assert.rejects(
    HL.upsertHighlight(pdf, { anchor: anchor(), color: 'yellow' }),
    (e) => e.code === 'too-many-highlights',
  )
})

test('P7 锚点的 doc 认三份文档（orig / zh / dual）：对照版里的高亮不能被服务端抹成原文锚点', () => {
  for (const doc of ['orig', 'zh', 'dual']) {
    assert.deepEqual(normalizeAnchor({ page: 3, start: 2, end: 9, doc }), { page: 3, start: 2, end: 9, doc })
  }
  // 没写 doc（很早的笔记）与乱写的 doc：按原文处理（阅读器侧 (a.anchor.doc || 'orig')）
  assert.deepEqual(normalizeAnchor({ page: 3, start: 2, end: 9 }), { page: 3, start: 2, end: 9 })
  assert.deepEqual(normalizeAnchor({ page: 3, start: 2, end: 9, doc: 'en' }), { page: 3, start: 2, end: 9 })
  // 端到端：在对照版里划的高亮，存进去再读出来 doc 还是 dual
  const { pdf } = newLibrary()
  return HL.upsertHighlight(pdf, { anchor: { page: 1, start: 5, end: 9, doc: 'dual' }, color: 'pink', quote: '对照版里的字' })
    .then((file) => {
      assert.equal(file.highlights[0].anchor.doc, 'dual')
      return HL.readHighlights(pdf)
    })
    .then((file) => assert.equal(file.highlights[0].anchor.doc, 'dual'))
})

// ═══════════════════════════════════════════════════════════════════════════
// A. 产物登记：跟着论文走
// ═══════════════════════════════════════════════════════════════════════════

const read = (p) => readFileSync(join(REPO, p), 'utf8')

test('A1 .highlights.json 在 PAPER_STEM_SUFFIXES 里；两份 README 的产物清单 bullet 都列了它', () => {
  assert.ok(PAPER_STEM_SUFFIXES.includes('.highlights.json'))
  for (const p of ['README.md', 'README_EN.md', 'docs/features.md', 'docs/features_EN.md']) {
    assert.match(read(p), /\.study\.json`[、,]\s*`?\.notes\.json`?[、,]\s*`?\.highlights\.json`?/, `${p} 的产物清单必须包含 .highlights.json`)
  }
})

test('A2 改名 / 移动 / 删除：高亮文件跟着论文走（改名后仍读得到；删除进回收站）', async () => {
  const { root, pdf } = newLibrary()
  await HL.upsertHighlight(pdf, { quote: 'q', anchor: anchor(), color: 'green' })
  // 改名
  renamePaper(root, 'A', 'P', 'P2')
  assert.ok(existsSync(join(root, 'A', 'P2', 'P2.highlights.json')), '改名后高亮跟着换名')
  assert.equal((await HL.readHighlights(join(root, 'A', 'P2', 'P2.pdf'))).highlights.length, 1)
  // 移动到专题 B
  movePaper(root, 'A', 'P2', 'B')
  assert.ok(existsSync(join(root, 'B', 'P2', 'P2.highlights.json')), '移动后高亮跟着走')
  // 删除 → 回收站里有它
  deletePaper(root, 'B', 'P2')
  const item = listTrash(root).items[0]
  assert.ok(item, '删除后应进回收站')
  assert.ok(item.files >= 2, `回收站包里应有 PDF 与高亮文件（files=${item.files}）`)
  assert.deepEqual(readdirSync(join(root, 'B')), [], '专题里不再有残留产物（否则删专题会 409）')
})

// ═══════════════════════════════════════════════════════════════════════════
// H. HTTP 路由
// ═══════════════════════════════════════════════════════════════════════════

let spec = null
async function boot(dataDir) {
  registerRoutes({
    webServer: { register: (s) => { spec = s; return () => {} } },
    connection: { requestRejection: () => undefined },
    sessionController: { list: async () => ({ items: [] }) },
    workspaceController: {}, workspaceRegistry: {}, effect: (fn) => fn(),
  }, { dataDir })
  const srv = createServer((req, res) => spec.handler(req, res))
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${srv.address().port}/paper-reader`
  const call = async (p, opts) => {
    const r = await fetch(base + p, opts)
    let body = null
    try { body = JSON.parse(await r.text()) } catch { /* 非 JSON */ }
    return { status: r.status, body }
  }
  const post = (p, obj) => call(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(obj) })
  return { call, post, close: () => new Promise((r) => srv.close(r)) }
}

test('H1 GET /api/highlights：没有文件回空列表；只认 topic+name（path 参数被忽略）；找不到论文 404', async () => {
  const { root, pdf } = newLibrary()
  const { call, close } = await boot(root)
  try {
    assert.deepEqual((await call('/api/highlights?topic=A&name=P')).body, { v: 1, updated: null, highlights: [] })
    await HL.upsertHighlight(pdf, { quote: 'q', anchor: anchor(2, 0, 5), color: 'pink' })
    const r = await call('/api/highlights?topic=A&name=P')
    assert.equal(r.body.highlights.length, 1)
    assert.equal(r.body.highlights[0].color, 'pink')
    // path 指向库外/任意文件：被删掉后只剩 topic+name 定位，不会把任意文件读出来
    const viaPath = await call(`/api/highlights?path=${encodeURIComponent(join(root, 'B'))}&topic=A&name=P`)
    assert.equal(viaPath.body.highlights.length, 1, 'path 被忽略，仍按 topic+name')
    assert.equal((await call('/api/highlights?topic=A&name=Nope')).status, 404)
    // 不接受 path 直指库外文件
    const outside = join(tempDir('dpr-hl-outside-'), 'secret.highlights.json')
    writeFileSync(outside, '{"v":1,"highlights":[{"id":"x","anchor":{"page":1,"start":0,"end":1},"color":"yellow"}]}')
    const evil = await call(`/api/highlights?path=${encodeURIComponent(outside)}`)
    assert.equal(evil.status, 404, '只带 path 不给 topic+name ⇒ 定位不到论文')
  } finally { await close() }
})

test('H2 POST /api/highlights：保存 / 删除都回整份列表；缺 topic/name、坏锚点、带 path 一律 400 + 机器码，且不含绝对路径', async () => {
  const { root } = newLibrary()
  const { call, post, close } = await boot(root)
  try {
    const saved = await post('/api/highlights', { topic: 'A', name: 'P', action: 'save', highlight: { quote: 'keep this', anchor: anchor(1, 3, 9), color: 'blue', body: '' } })
    assert.equal(saved.status, 200, JSON.stringify(saved.body))
    assert.equal(saved.body.highlights.length, 1)
    assert.equal(saved.body.highlights[0].color, 'blue', '批注为空也保存')
    const id = saved.body.highlights[0].id
    assert.equal((await call('/api/highlights?topic=A&name=P')).body.highlights.length, 1, '真的落盘了')
    const del = await post('/api/highlights', { topic: 'A', name: 'P', action: 'delete', id })
    assert.equal(del.status, 200)
    assert.equal(del.body.highlights.length, 0)
    const miss = await post('/api/highlights', { name: 'P', action: 'save', highlight: { anchor: anchor(), color: 'yellow' } })
    assert.equal(miss.status, 400)
    assert.equal(miss.body.code, 'bad-request')
    const noAnchor = await post('/api/highlights', { topic: 'A', name: 'P', action: 'save', highlight: { color: 'yellow', quote: 'x' } })
    assert.equal(noAnchor.status, 400)
    assert.equal(noAnchor.body.code, 'no-anchor')
    const withPath = await post('/api/highlights', { topic: 'A', name: 'P', path: join(root, 'A', 'P', 'P.pdf'), action: 'save', highlight: { anchor: anchor(), color: 'yellow' } })
    assert.equal(withPath.status, 400)
    assert.equal(withPath.body.code, 'escape-rejected')
    assert.equal((await call('/api/highlights?topic=A&name=P')).body.highlights.length, 0, '被拒的请求一个字节都没写')
    for (const r of [miss, noAnchor, withPath]) assert.ok(!JSON.stringify(r.body).includes(root), '错误响应不得带服务端绝对路径')
  } finally { await close() }
})

// ═══════════════════════════════════════════════════════════════════════════
// R. 阅读器
// ═══════════════════════════════════════════════════════════════════════════

const { html: READER_HTML, script: SCRIPT_SRC } = readReaderScript(join(REPO, 'reader', 'index.html'))

/** 取 `name(` … `) {` 之后的函数体原文（从 `{` 起的配对代码块，跳过字符串/注释）。 */
function fnBlock(name) {
  return braceBlock(SCRIPT_SRC, SCRIPT_SRC.indexOf('{', SCRIPT_SRC.indexOf(')', SCRIPT_SRC.indexOf(name))))
}
/** 取 `src[at]`（一个 `{`）起的配对代码块原文（跳过字符串/注释）。 */
function braceBlock(src, at) {
  assert.equal(src[at], '{')
  let depth = 0
  let i = at
  let kind = 'code'
  while (i < src.length) {
    const c = src[i]
    const d = src[i + 1]
    if (kind === 'line') { if (c === '\n') kind = 'code' } else if (kind === 'block') { if (c === '*' && d === '/') { kind = 'code'; i++ } } else if (kind === 'str') { if (c === '\\') i++; else if (c === kind) kind = 'code' } else if (c === '/' && d === '/') { kind = 'line'; i++ } else if (c === '/' && d === '*') { kind = 'block'; i++ } else if (c === '\'' || c === '"' || c === '`') kind = c
    else if (c === '{') depth++
    else if (c === '}') { depth--; if (depth === 0) return src.slice(at, i + 1) }
    i++
  }
  throw new Error('braceBlock: 没有配对的 }')
}

test('R1 标记：气泡里有四个色点（调色板），笔记窗口标题与编辑态颜色行都在', () => {
  const pop = READER_HTML.slice(READER_HTML.indexOf('<div id="ask-pop">'), READER_HTML.indexOf('<!-- 划词译文气泡'))
  assert.match(pop, /<div id="ask-hl-row">/)
  const dots = [...pop.matchAll(/class="hl-dot" data-hl="(\w+)"/g)].map((m) => m[1])
  assert.deepEqual(dots, ['yellow', 'green', 'blue', 'pink'], '四个色点，顺序与服务端 HIGHLIGHT_COLORS 一致')
  assert.match(READER_HTML, /<div id="note-window" role="dialog" aria-label="笔记与高亮">/)
  const win = READER_HTML.slice(READER_HTML.indexOf('<div id="note-window"'), READER_HTML.indexOf('<div id="ask-pop">'))
  const colorDots = [...win.matchAll(/class="note-color-dot" data-hl="(\w+)"/g)].map((m) => m[1])
  assert.deepEqual(colorDots, ['yellow', 'green', 'blue', 'pink'])
  // 四种颜色都有色带样式与列表色点样式（少一种 ⇒ 那个颜色的高亮画不出来）
  for (const c of ['yellow', 'green', 'blue', 'pink']) {
    assert.match(READER_HTML, new RegExp(`\\.hl-band\\[data-color="${c}"\\] \\{ background:`), `缺 ${c} 色带样式`)
    assert.match(READER_HTML, new RegExp(`\\.note-item \\.ni-hl\\[data-hl="${c}"\\] \\{ background:`), `缺 ${c} 列表色点样式`)
  }
  assert.match(READER_HTML, /\.hlLayer \{ position: absolute; inset: 0; pointer-events: none;/, '色带层不得拦截鼠标（划词选字照常）')
})

test('R2 铺层时机与文档归属：色带跟着笔记的时机铺；只画锚点落在「这一页节点那份文档」上的条目', () => {
  const paint = fnBlock('function notePaintPageDiv(')
  assert.ok(paint.indexOf('hlPaintPageDiv(div)') > 0, 'notePaintPageDiv 必须调 hlPaintPageDiv')
  // 归属由页节点说了算（data-variant → pageAnchorDoc），再按 anchor.doc 过滤
  assert.match(paint, /const doc = pageAnchorDoc\(div\)/)
  assert.match(paint, /\(n\.anchor\.doc \|\| 'orig'\) === doc/)
  // 旧的「译文视图一律不画」守卫必须拿掉：用户主要在中文版里读，一刀切不画 = 「高亮没生效」
  assert.doesNotMatch(paint, /zhVariant !== null\) return;/, '不得再按视图一刀切：中文版里划的高亮要能画回中文版')
  assert.doesNotMatch(paint, /closest\('#pdf-pages-zh'\)/, '预加载也把译文画进隐藏的 #pdf-pages-zh：归属不能靠容器判断')
  // 色带层插在 textLayer 之前（否则 paintPage 的 firstChild/lastChild 会取错元素）
  const hlPaint = SCRIPT_SRC.slice(SCRIPT_SRC.indexOf('function hlPaintPageDiv('), SCRIPT_SRC.indexOf('function hlFindAt('))
  assert.match(hlPaint, /const doc = pageAnchorDoc\(div\)/)
  assert.match(hlPaint, /\(h\.anchor\.doc \|\| 'orig'\) === doc/)
  assert.match(hlPaint, /div\.insertBefore\(layer, tl\)/)
  assert.match(hlPaint, /querySelector\(':scope > \.hlLayer'\)/, '同一页重画先清旧层（不叠两层）')
  // 铺之前核对引文：重译 / 换译文版本后同一偏移已是别的字 ⇒ 不画（或跟着唯一的命中挪过去）
  assert.match(hlPaint, /dprAnchorRange\(hay\.hay, h\.anchor\.start, h\.anchor\.end, h\.quote\)/)
  assert.match(paint, /dprAnchorRange\(hay\.hay, n\.anchor\.start, n\.anchor\.end, n\.quote\)/)
  assert.match(SCRIPT_SRC.slice(SCRIPT_SRC.indexOf('async function openPaper'), SCRIPT_SRC.indexOf('async function refreshZhState')),
    /Promise\.all\(\[loadNotes\(\), loadHighlights\(\)\]\)/, '高亮必须和笔记一样赶在首帧之前到货')
  const clear = fnBlock('function noteClearLayers(')
  assert.match(clear, /\.hlLayer/, '清笔记层时一并清色带层')
})

test('R3 交互：色点只对文字选区出现（扫描件不给入口）；没有选区时点色带 = 编辑这条高亮，优先级在笔记之后、公式之前', () => {
  const pop = fnBlock('function showAskPop(')
  assert.match(pop, /textSel && !scannedPdfMode \? 'flex' : 'none'/)
  const up = SCRIPT_SRC.slice(SCRIPT_SRC.indexOf("addEventListener('mouseup'"), SCRIPT_SRC.indexOf("$('ask-cancel').onclick"))
  const atSel = up.indexOf('getSelection')
  const atNote = up.indexOf('noteFindAt(')
  const atHl = up.indexOf('hlFindAt(')
  const atEq = up.indexOf('hitTestFormula')
  assert.ok(atSel > 0 && atSel < atNote && atNote < atHl && atHl < atEq, `命中优先级必须是 选区 > 笔记 > 高亮 > 公式（${atSel}/${atNote}/${atHl}/${atEq}）`)
  assert.match(SCRIPT_SRC, /document\.querySelectorAll\('#ask-hl-row \.hl-dot'\)[\s\S]{0,300}void hlCreateFromSelection\(color\)/, '点色点即高亮')
  // 高亮存不下来时如实说，不存一条画不出来的高亮
  const create = fnBlock('async function hlCreateFromSelection(')
  assert.match(create, /if \(!anchor\) \{ toast\('这段选区没能精确锚定，无法高亮/)
})

test('R4 笔记窗口：笔记与高亮合成一份列表；高亮的批注可空，笔记仍必须有正文；换色立即生效', () => {
  const save = fnBlock('async function noteSave(')
  assert.match(save, /if \(!body && !asHl\) \{ toast\('笔记内容不能为空'\); return; \}/, '笔记必须有正文；高亮批注可空')
  assert.match(save, /highlightsPost\('save'/)
  const del = fnBlock('async function noteDoDelete(')
  assert.match(del, /if \(asHl\) await highlightsPost\('delete', note\)/)
  const entries = fnBlock('function noteEntries(')
  assert.match(entries, /notes\.list\.concat\(hl\.list\)/, '列表 = 笔记 + 高亮')
  // 列表里高亮条目带色点；删除按钮的文案区分高亮与笔记
  const list = fnBlock('function renderNoteList(')
  assert.match(list, /className = 'ni-hl'/)
  assert.match(list, /删除\$\{asHl \? '高亮' : '笔记'\}/)
  // 换色：立即落盘（不用再点保存）
  const setColor = fnBlock('async function hlSetColor(')
  assert.match(setColor, /highlightsPost\('save'/)
  assert.match(SCRIPT_SRC, /\$\('note-colors'\)\.addEventListener\('click'/)
})

test('R5 按行合并矩形（纯函数）：同行相邻并成一条、跨行分开、退化矩形丢弃、上下各留 1px', () => {
  const at = SCRIPT_SRC.indexOf('function hlLineRects(')
  const fn = vm.runInNewContext(SCRIPT_SRC.slice(at, SCRIPT_SRC.indexOf('/** 给一页铺高亮色带')) + '\nhlLineRects', {})
  const plain = (x) => JSON.parse(JSON.stringify(x))   // vm 里造出来的对象原型不同：按值比较
  const base = { left: 100, top: 200 }
  const r = (left, top, right, bottom) => ({ left, top, right, bottom, width: right - left, height: bottom - top })
  // 一行三个词（pdf.js 一个词一个 span）：并成一条
  const one = plain(fn([r(110, 210, 130, 222), r(131, 210, 170, 222), r(172, 210, 190, 222)], base))
  assert.deepEqual(one, [{ left: 10, top: 9, width: 80, height: 14 }], '同行相邻的矩形并成一条，上下各留 1px')
  // 跨两行：两条色带
  const two = fn([r(110, 210, 300, 222), r(110, 230, 160, 242)], base)
  assert.equal(two.length, 2)
  assert.deepEqual(plain(two.map((x) => x.top)), [9, 29])
  // 上标（顶端略高、略矮）仍算同一行；换行点产生的退化矩形丢弃
  const sup = plain(fn([r(110, 210, 140, 222), r(141, 206, 148, 215), r(148, 210, 200, 222), r(200, 210, 200, 222)], base))
  assert.equal(sup.length, 1, '上标并入本行')
  assert.equal(sup[0].height, 18, '行高取并集（含上标）')
  // 大间隙（栏间 / 表格空档）不并
  const gap = plain(fn([r(110, 210, 140, 222), r(600, 210, 640, 222)], base))
  assert.equal(gap.length, 2, '同一 top 但隔得很开的矩形不并成一条')
  // 真机回归（2026-12-07，论文首页的作者行）：上标比正文高，按 (top,left) 排序后排在整行前面。
  // 旧实现只拿「前一条」比相邻，把左边的整段正文并进了右边上标所在的行、却没撑开左边界——
  // 色带只剩三个上标和最后一个词。现在整行的每个成员都必须被盖到。
  const authors = [
    r(250, 206, 254, 215), r(300, 206, 304, 215), r(350, 206, 354, 215),                        // 三个上标（排在最前）
    r(160, 210, 249, 222), r(255, 210, 299, 222), r(305, 210, 349, 222), r(355, 210, 440, 222), // 正文
  ]
  const authorBands = plain(fn(authors, base))
  assert.equal(authorBands.length, 1, '作者行并成一条色带')
  assert.deepEqual(authorBands, [{ left: 60, top: 5, width: 280, height: 18 }])
  // 上标左边的字离得远：各画各的，左边的不能丢
  const apart = plain(fn([r(350, 206, 354, 215), r(110, 210, 160, 222)], base))
  assert.deepEqual(apart.map((b) => [b.left, b.width]), [[10, 50], [250, 4]], '上标左边的字也要有自己的色带')
  // 相邻两行：上一行偏矮的第二个矩形与下一行的上标只擦到一点边，不能并成一行
  const neighbours = plain(fn([r(110, 210, 300, 218), r(110, 212, 300, 225), r(110, 230, 300, 242), r(150, 226, 154, 235)], base))
  assert.equal(neighbours.length, 2, '两行就是两条')
  assert.deepEqual(neighbours.map((b) => b.top), [9, 25])
  // 乱序输入也按行归位
  const unsorted = fn([r(110, 230, 160, 242), r(110, 210, 160, 222), r(161, 210, 200, 222)], base)
  assert.deepEqual(plain(unsorted.map((x) => x.top)), [9, 29])
  assert.deepEqual(plain(fn([], base)), [])
  assert.deepEqual(plain(fn(null, base)), [])
})

test('R6 锚点记在哪一份文档上：页节点的 data-variant 说了算（原文 / 中文版 / 对照版 / 分屏中文列）', () => {
  const from = SCRIPT_SRC.indexOf('function pageAnchorDoc(')
  const pure = vm.runInNewContext(SCRIPT_SRC.slice(from, SCRIPT_SRC.indexOf('/** 一页文本层的', from)) + '\n;({ pageAnchorDoc, dprAnchorRange })', {})
  const { pageAnchorDoc } = pure
  assert.equal(pageAnchorDoc({ dataset: { variant: 'dual', doc: 'zh' } }), 'dual', '对照版：data-doc 只分原文/非原文，精确身份看 data-variant')
  assert.equal(pageAnchorDoc({ dataset: { variant: 'zh', doc: 'zh' } }), 'zh')
  assert.equal(pageAnchorDoc({ dataset: { variant: 'orig', doc: 'orig' } }), 'orig')
  assert.equal(pageAnchorDoc({ dataset: { doc: 'zh' } }), 'zh', '没有 data-variant 的节点（测试桩）退回 data-doc')
  assert.equal(pageAnchorDoc(null), 'orig')
  // 页节点两份都记：data-doc 维持两档（公式几何、选区归属在用），data-variant 记精确身份
  const nodeSrc = SCRIPT_SRC.slice(SCRIPT_SRC.indexOf('function appendPageVisuals('), SCRIPT_SRC.indexOf('/** 渲染单页内容'))
  const mk = vm.runInNewContext(nodeSrc + '\n;({ makePageNode, makeLazyPageNode })', { document: miniDom().document, dpr: 1, paintRatio: () => 1 })
  const vp = { width: 500, height: 700, scale: 1.5 }
  const dual = mk.makePageNode(3, vp, 'zh', 'dual')
  assert.equal(dual.dataset.doc, 'zh'); assert.equal(dual.dataset.variant, 'dual')
  const lazy = mk.makeLazyPageNode(7, vp, 'orig')
  assert.equal(lazy.dataset.doc, 'orig'); assert.equal(lazy.dataset.variant, 'orig', '不传 variant 时跟 doc')
  // 渲染入口：默认取主面板此刻的精确身份，建节点时两份都写；视图切换 / 预加载传精确的 key
  for (const name of ['function renderAllPages(', 'async function renderPaged(', 'async function renderLazy(']) {
    const body = fnBlock(name)
    assert.match(body, /const docKey = opts\.docKey \|\| zhVariant \|\| 'orig'/, `${name} 的默认身份要精确到 'dual'`)
    assert.match(body, /make(?:Lazy)?PageNode\([^)]*docKeyOf\(docKey\), docKey\)/, `${name} 建节点要带上精确身份`)
  }
  assert.match(fnBlock('async function renderColumn('), /makeLazyPageNode\(i, vp, docKey, docKey\)/, '分屏的中文列也记身份')
  assert.doesNotMatch(SCRIPT_SRC, /docKey: docKeyOf\(key\)/, '传给渲染入口的必须是精确身份，不能先压成两档')
  // 划词锚点：记的是划词时铺在屏上的那一份
  const anchorFn = fnBlock('function noteAnchorFromSelection(')
  assert.match(anchorFn, /doc: pageAnchorDoc\(pageEl\)/)
  assert.doesNotMatch(anchorFn, /closest\('#pdf-pages-zh'\)/)
})

test('R7 锚点核对 + 自愈（纯函数 dprAnchorRange）：对得上原样画；字挪了跟到唯一一处；找不到 / 有歧义不画', () => {
  const at = SCRIPT_SRC.indexOf('function dprSqueeze(')
  const fn = vm.runInNewContext(SCRIPT_SRC.slice(at, SCRIPT_SRC.indexOf('/** 一页文本层的', at)) + '\ndprAnchorRange', {})
  const range = (text, a, b, quote) => JSON.parse(JSON.stringify(fn(text, a, b, quote)))   // 沙箱对象原型不同：按值比较
  //                                      6..（i）                                         （j）
  const text = 'Intro 尽管大型\n语言模型（LLMs）在语言 理解 上很强。Repeat Repeat'
  const i = text.indexOf('尽管')
  const j = text.indexOf('上很强')
  // 1) 对得上：原样返回（选区末尾的空格、换行处的 "\n"、引文里不同的空白都不算差异）
  assert.deepEqual(range(text, i, j, '尽管大型\n语言模型（LLMs）在语言 理解'), { start: i, end: j }, '选区两端的空白被 trim')
  assert.deepEqual(range(text, i, j, '  尽管 大型\n\n语言模型（LLMs） 在语言理解  '), { start: i, end: j }, '空白的位置不同也是同一段字')
  // 引文被截断（只存了前一段）：前缀对得上也算
  assert.deepEqual(range(text, i, j, '尽管大型语言模型'), { start: i, end: j })
  // 2) 偏移已经指到别的字（重译 / 换版本后整页挪了几个字）：这段文字整页只出现一次 ⇒ 跟过去
  // 跟过去后的区间是原文下标：中间那个换行符不算字，end 落在「型」之后、「（」之前
  assert.deepEqual(range(text, i - 3, j - 3, '尽管大型语言模型'), { start: i, end: text.indexOf('（') })
  // 3) 同一页出现两次、偏移又对不上 ⇒ 分不清是哪一处，不画
  const r1 = text.indexOf('Repeat')
  assert.equal(range(text, 0, 6, 'Repeat'), null)
  assert.deepEqual(range(text, r1, r1 + 6, 'Repeat'), { start: r1, end: r1 + 6 }, '偏移对得上时出现两次也没问题')
  // 4) 找不到（做在中文版上的高亮被误当成原文锚点：中文引文在英文页里不存在）⇒ 不画，绝不画到别的字上
  assert.equal(range('Despite the impressive capabilities', 237, 314, '尽管大型语言模型'), null)
  // 5) 没有引文（很早的笔记没存 quote）⇒ 没依据校验，按偏移原样返回
  assert.deepEqual(range(text, 4, 9, ''), { start: 4, end: 9 })
  assert.equal(range(text, 9, 9, ''), null, '空区间不画')
  // 6) 越界的偏移先夹取
  assert.deepEqual(range('abcdef', 4, 99, 'ef'), { start: 4, end: 6 })
  assert.equal(range('', 0, 3, 'x'), null)
})

/** R 系列共用的迷你 DOM：只够把 notePaintPageDiv / hlPaintPageDiv 真的跑起来。
 *  文本节点各占一「行」（x, y），每个字宽 CW、行高 CH；Range.getClientRects 按覆盖到的字段出矩形。 */
const CW = 10, CH = 12
function miniDom() {
  const texts = (root) => { const out = []; const walk = (el) => { for (const c of el.childNodes) { if (c.nodeType === 3) out.push(c); else walk(c) } }; walk(root); return out }
  const findClass = (el, cls) => { for (const c of el.childNodes) { if (c.nodeType !== 3 && c.className === cls) return c; if (c.nodeType !== 3) { const hit = findClass(c, cls); if (hit) return hit } } return null }
  const el = (tag) => ({
    tagName: tag, nodeType: 1, className: '', dataset: {}, childNodes: [], parentElement: null,
    style: { setProperty() {} },
    appendChild(c) { this.childNodes.push(c); c.parentElement = this; return c },
    insertBefore(c, ref) { const i = this.childNodes.indexOf(ref); if (i < 0) this.childNodes.push(c); else this.childNodes.splice(i, 0, c); c.parentElement = this; return c },
    remove() { const a = this.parentElement && this.parentElement.childNodes; const i = a ? a.indexOf(this) : -1; if (i >= 0) a.splice(i, 1) },
    closest(sel) { for (let n = this; n; n = n.parentElement) if (n.className === sel.slice(1)) return n; return null },
    get childElementCount() { return this.childNodes.length },
    querySelector(sel) {
      if (sel === ':scope > .hlLayer') return this.childNodes.find((c) => c.className === 'hlLayer') || null
      if (sel === ':scope > .noteLayer') return this.childNodes.find((c) => c.className === 'noteLayer') || null
      if (sel === '.textLayer') return findClass(this, 'textLayer')
      return null
    },
    getBoundingClientRect() { return { left: 0, top: 0, width: 500, height: 700 } },
  })
  const document = {
    createElement: el,
    createTreeWalker(root) { const nodes = texts(root); let i = 0; return { nextNode: () => nodes[i++] || null } },
    createRange() {
      let sc, so, ec, eo
      return {
        setStart(n, o) { sc = n; so = o }, setEnd(n, o) { ec = n; eo = o }, collapse() {},
        getClientRects() {
          const nodes = texts(sc.parentElement)
          const out = []
          for (let k = nodes.indexOf(sc); k <= nodes.indexOf(ec); k++) {
            const n = nodes[k]
            const from = k === nodes.indexOf(sc) ? so : 0
            const to = k === nodes.indexOf(ec) ? eo : n.nodeValue.length
            if (to > from) out.push({ left: n.x + from * CW, top: n.y, right: n.x + to * CW, bottom: n.y + CH, width: (to - from) * CW, height: CH })
          }
          return out
        },
      }
    },
  }
  /** 一页节点：variant = 这页铺的是哪份文档；lines = 文本层里的几「行」 */
  const page = (no, variant, lines) => {
    const div = el('div')
    div.className = 'page'
    div.dataset.page = String(no)
    div.dataset.doc = variant === 'orig' ? 'orig' : 'zh'
    div.dataset.variant = variant
    const tl = el('div')
    tl.className = 'textLayer'
    lines.forEach((s, i) => tl.appendChild({ nodeType: 3, nodeValue: s, x: 10, y: 100 + i * 20, parentElement: null }))
    div.appendChild(tl)
    return div
  }
  return { document, page }
}
/** 把阅读器里「锚点 → 铺层」那几段真函数抽出来，在迷你 DOM 上跑。返回的 ctx 就是沙箱全局：
 *  高亮 / 笔记列表、当前选区都从它身上喂进去。 */
function painter() {
  const { document, page } = miniDom()
  const slice = (fromMark, toMark) => SCRIPT_SRC.slice(SCRIPT_SRC.indexOf(fromMark), SCRIPT_SRC.indexOf(toMark, SCRIPT_SRC.indexOf(fromMark)))
  const src = [
    slice('function pageAnchorDoc(', '/** 一页文本层的'),
    slice('function noteTextHay(', '/* ---------- 画笔记标注框'),
    slice('function notePaintPageDiv(', '/** 缩放/切模式/换文档会重建整个 DOM'),
    slice('function hlLineRects(', '/** 坐标命中高亮'),
  ].join('\n')
  const ctx = vm.createContext({
    document, NodeFilter: { SHOW_TEXT: 4 }, HL_COLORS: [...HL.HIGHLIGHT_COLORS],
    hl: { list: [], color: 'yellow' }, notes: { list: [] }, zhVariant: null, askSelection: null, current: null,
  })
  const fns = vm.runInContext(src + '\n;({ notePaintPageDiv, noteAnchorFromSelection, pageAnchorDoc })', ctx)
  return { ...fns, ctx, page }
}

test('R8 真跑一遍铺层（迷你 DOM）：中文版里划的只画回中文版、原文里划的只画回原文；对不上引文的不画', () => {
  const P = painter()
  const zhPage = P.page(1, 'zh', ['尽管大型语言模型（LLMs）在语言', '理解和交互式决策上很强'])
  const origPage = P.page(1, 'orig', ['Despite the impressive capabilities', 'of large language models'])
  const zhText = '尽管大型语言模型（LLMs）在语言理解和交互式决策上很强'
  // 中文版文本层里的字符偏移（两行之间没有分隔符，拼接即可）
  const zhAt = (quote, doc = 'zh') => { const a = zhText.indexOf(quote); return { page: 1, start: a, end: a + quote.length, doc } }
  const bands = (div) => Array.from(div.querySelector(':scope > .hlLayer')?.childNodes || []).map((b) => b.dataset.hl).sort()
  P.ctx.hl.list = [
    { id: 'zh1', anchor: zhAt('大型语言模型'), quote: '大型语言模型', color: 'yellow' },               // 中文版里划的
    { id: 'o1', anchor: { page: 1, start: 0, end: 7, doc: 'orig' }, quote: 'Despite', color: 'green' }, // 原文里划的
    { id: 'legacy', anchor: { page: 1, start: 8, end: 18 }, quote: 'the impress' },                    // 没写 doc = 原文
    { id: 'dual1', anchor: { page: 1, start: 0, end: 4, doc: 'dual' }, quote: '对照版' },              // 对照版里划的
  ]
  P.notePaintPageDiv(zhPage)
  P.notePaintPageDiv(origPage)
  assert.deepEqual(bands(zhPage), ['zh1'], '中文版页面上只有中文版的高亮')
  assert.deepEqual(bands(origPage), ['legacy', 'o1'], '原文页面上只有原文的高亮（对照版的不画）')
  // 色带落在被高亮的那几个字上：第 1 行第 2 个字起（x = 10 + 2*CW），宽 6 个字
  const band = zhPage.querySelector(':scope > .hlLayer').childNodes[0]
  assert.equal(band.dataset.color, 'yellow')
  assert.ok(Math.abs(parseFloat(band.style.left) - (10 + 2 * CW) / 500 * 100) < 0.01, `色带左端应在被高亮的字上（${band.style.left}）`)
  assert.ok(Math.abs(parseFloat(band.style.width) - 6 * CW / 500 * 100) < 0.01, '宽度 = 6 个字')
  // 在中文版里划、却被记成原文锚点（旧代码写坏的数据）：原文页面同一偏移是英文 ⇒ 不画，绝不压到别的字上
  P.ctx.hl.list = [{ id: 'bad', anchor: { page: 1, start: 2, end: 8, doc: 'orig' }, quote: '大型语言模型', color: 'yellow' }]
  P.notePaintPageDiv(origPage)
  P.notePaintPageDiv(zhPage)
  assert.deepEqual(bands(origPage), [])
  assert.deepEqual(bands(zhPage), [], 'doc 是 orig 的不在中文版页面画')
  // 重译后整页前面多了一句：偏移整体后移，这段字在页面上只出现一次 ⇒ 跟过去
  P.ctx.hl.list = [{ id: 'moved', anchor: { page: 1, start: 0, end: 6, doc: 'zh' }, quote: '理解和交互式决策', color: 'blue' }]
  P.notePaintPageDiv(zhPage)
  const moved = zhPage.querySelector(':scope > .hlLayer').childNodes[0]
  assert.equal(moved.dataset.hl, 'moved')
  assert.ok(parseFloat(moved.style.top) > 0.2, `跟到了第 2 行（原来记的偏移在第 1 行开头）：top=${moved.style.top}`)
  // 这段字已经不在这一页了（换了译文版本）⇒ 不铺，连空层都不留
  P.ctx.hl.list = [{ id: 'gone', anchor: { page: 1, start: 0, end: 5, doc: 'zh' }, quote: '这句话已经没有了', color: 'pink' }]
  P.notePaintPageDiv(zhPage)
  assert.equal(zhPage.querySelector(':scope > .hlLayer'), null)
  // 笔记的虚线框同一套规矩：中文版里记的只画回中文版
  P.ctx.hl.list = []
  P.ctx.notes.list = [{ id: 'nz', anchor: zhAt('大型语言模型'), quote: '大型语言模型', body: '批注' }]
  P.notePaintPageDiv(zhPage)
  P.notePaintPageDiv(origPage)
  assert.equal(zhPage.querySelector(':scope > .noteLayer').childNodes[0].dataset.note, 'nz', '中文版页面上有这条笔记的框')
  assert.equal(origPage.querySelector(':scope > .noteLayer'), null, '原文页面上不画中文版里记的笔记')
  // 划词 → 锚点：在对照版页面上划，记 dual（旧代码在这里记 'orig'，就是「高亮没生效」的起点）
  const dualPage = P.page(4, 'dual', ['Hello world'])
  const node = dualPage.querySelector('.textLayer').childNodes[0]
  P.ctx.askSelection = { range: { startContainer: node, startOffset: 6, endContainer: node, endOffset: 11 }, text: 'world' }
  P.ctx.current = { topic: 'A', name: 'P' }
  assert.deepEqual(JSON.parse(JSON.stringify(P.noteAnchorFromSelection())), { page: 4, start: 6, end: 11, doc: 'dual', quote: 'world' })
  // 没有引文的旧笔记：没依据校验，按偏移照画（行为与改造前一致，不倒退）
  P.ctx.notes.list = [{ id: 'old', anchor: { page: 1, start: 0, end: 7 }, quote: '', body: '旧笔记' }]
  P.notePaintPageDiv(origPage)
  assert.equal(origPage.querySelector(':scope > .noteLayer').childNodes[0].dataset.note, 'old')
})

test('R9 点列表条目：锚点所在的文档不在屏上就先切视图；切不了如实说；缓存视图挂回来时重画标注层', () => {
  const goto = fnBlock('async function noteGoto(')
  const atWant = goto.indexOf("const want = a.doc || 'orig'")
  const atSwitch = goto.indexOf('if (!noteDocShown(want) && !(await noteShowDoc(want))) return;')
  const atReady = goto.indexOf('await findReadyPage(a.page)')
  assert.ok(atWant > 0 && atWant < atSwitch && atSwitch < atReady, '先切到锚点所在的文档，再翻页')
  const show = fnBlock('async function noteShowDoc(')
  assert.match(show, /await setViewMode\(doc\)/)
  assert.match(show, /当前没有\$\{name\}，定位不了/, '那一版译文已经没有了：如实说，不假装跳到')
  // 分屏时中文列就在屏上，不必切
  assert.match(fnBlock('function noteDocShown('), /viewMode === 'split' && doc === 'zh'/)
  // 列表里标出做在中文版 / 对照版上的条目（看原文时它们不显示，得让人知道去哪找）
  const list = fnBlock('function renderNoteList(')
  assert.match(list, /NOTE_DOC_NAME\[n\.anchor\.doc \|\| 'orig'\]/)
  assert.match(SCRIPT_SRC, /const NOTE_DOC_NAME = \{ zh: '中文版', dual: '对照版' \}/)
  // 视图缓存里的页节点带着旧标注层：挂回主面板时重画，否则新加的高亮时有时无
  const activate = fnBlock('async function activateView(')
  assert.match(activate, /if \(attachView\(key, oldPage\)\) \{[\s\S]*?notesReapply\(\)/)
})

// ═══════════════════════════════════════════════════════════════════════════
// D. 文档
// ═══════════════════════════════════════════════════════════════════════════

test('D1 两份 README 与两份 docs/features 都交代高亮：入口、四色、存放位置、扫描件限制', () => {
  assert.match(read('README.md'), /划词高亮/)
  assert.match(read('README_EN.md'), /[Hh]ighlight/)
  const zh = read('docs/features.md'), en = read('docs/features_EN.md')
  assert.match(zh, /^## 高亮/m)
  assert.match(en, /^## Highlights/m)
  assert.match(zh, /<文献>\.highlights\.json/)
  assert.match(en, /<paper>\.highlights\.json/)
  assert.match(zh, /扫描件没有文本层，高亮不了/)
  assert.match(en, /[Ss]canned PDFs have no text layer and cannot be highlighted/)
  // 2026-12-07 真机：用户在中文版里读、在中文版里划，旧文档写的「译文视图里不画」等于功能不存在。
  // 现在的契约：三份文档里都能划，色带只出现在它所在的那一份；对不上引文不画。
  assert.match(zh, /原文、中文版、对照版里都能高亮/)
  assert.match(en, /Highlights work in the original, Chinese and bilingual views/)
  assert.match(zh, /宁可不画，也不画到别的字上/)
  assert.match(en, /better not drawn than drawn over other words/)
  assert.match(zh, /点条目会自动切到那一版再跳过去/)
  assert.match(en, /clicking one switches to that version before jumping/)
  assert.doesNotMatch(zh, /视图里不画色带/, '不得再写「译文视图里不画」')
  assert.doesNotMatch(en, /Bands are not drawn in the translated/, 'must not claim bands are absent in translated views')
  assert.match(read('README.md'), /原文、中文版、对照版里都能划/)
  assert.match(read('README_EN.md'), /in the original, Chinese and bilingual views/)
  assert.match(zh, /伴读模型目前\*\*不会\*\*自动读到它/, '不得暗示 AI 会读高亮')
  assert.match(en, /companion model does \*\*not\*\* read them automatically/)
  // 仓库说明同步登记新模块
  assert.match(read('AGENTS.md'), /highlights\.ts/)
  assert.match(read('AGENTS.md'), /\.highlights\.json/)
})

test('笔记窗口按类型、颜色、正文与引文组合过滤，保留原排序和完整列表', () => {
  const filter = vm.runInNewContext('(entries, query, type) => ' + fnBlock('function filterNoteEntries('), {
    HL_COLORS: ['yellow','green','blue','pink'], isHighlight: n => !!n.color,
  })
  const entries = [
    { body: '一条笔记', quote: 'Ａttention' },
    { color: 'pink', body: '核心观点', quote: 'Attention' },
    { color: 'blue', quote: 'Memory' },
  ]
  assert.deepEqual(filter(entries, 'attention 核心', 'highlight'), [entries[1]])
  assert.deepEqual(filter(entries, 'attention', 'note'), [entries[0]])
  assert.deepEqual(filter(entries, '', 'blue'), [entries[2]])
  assert.deepEqual(filter(entries, 'memory', 'pink'), [])
  assert.deepEqual(filter(entries, '', 'highlight'), entries.slice(1))
  assert.equal(filter(entries, ' ', 'all'), entries)
  assert.equal(entries.length, 3)
})
