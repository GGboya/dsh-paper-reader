// Real Chromium exercises for the viewport scheduler and bounded bitmap cache.
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { deflateSync } from 'node:zlib'

const browserName = process.env.DPR_BROWSER
const root = mkdtempSync(join(tmpdir(), 'dpr-render-pipeline-'))
process.env.DSH_HOME = join(root, 'home')
const dataDir = join(root, 'data')
let route, server, chromium, pdfFile
const ref = { topic: 'Render', name: 'Pipeline' }
const scanRef = { topic: 'Render', name: 'LargeScan' }

// Reuse one Flate-compressed grayscale stripe image across every page. At
// 4000×4001 it crosses PDF.js's old 16 MP worker cap while the PDF stays tiny.
function writeStripedScan(path, pages = 32, width = 4000, height = 4001) {
  const row = Buffer.allocUnsafe(width)
  for (let x = 0; x < width; x++) row[x] = Math.floor(x / 160) % 2 ? 248 : 8
  const raw = Buffer.allocUnsafe(width * height)
  for (let y = 0; y < height; y++) raw.set(row, y * width)
  const pixels = deflateSync(raw, { level: 9 })
  const total = 5 + pages
  const kids = Array.from({ length: pages }, (_, i) => (6 + i) + ' 0 R').join(' ')
  const content = Buffer.from('q 612 0 0 792 0 0 cm /Im0 Do Q\n' +
    'BT /F1 12 Tf 72 740 Td (Large scan pattern sample for rendering) Tj ET\n')
  const objects = new Map()
  objects.set(1, Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'))
  objects.set(2, Buffer.from('<< /Type /Pages /Kids [' + kids + '] /Count ' + pages + ' >>'))
  objects.set(3, Buffer.concat([Buffer.from('<< /Type /XObject /Subtype /Image /Width ' + width +
    ' /Height ' + height + ' /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ' +
    pixels.length + ' >>\nstream\n'), pixels, Buffer.from('\nendstream')]))
  objects.set(4, Buffer.concat([Buffer.from('<< /Length ' + content.length + ' >>\nstream\n'), content, Buffer.from('endstream')]))
  objects.set(5, Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'))
  for (let i = 0; i < pages; i++) objects.set(6 + i, Buffer.from('<< /Type /Page /Parent 2 0 R ' +
    '/MediaBox [0 0 612 792] /Resources << /XObject << /Im0 3 0 R >> /Font << /F1 5 0 R >> >> ' +
    '/Contents 4 0 R >>'))
  const chunks = [Buffer.from('%PDF-1.4\n')]
  let offset = chunks[0].length
  const offsets = []
  for (let n = 1; n <= total; n++) {
    offsets[n] = offset
    const body = objects.get(n)
    const chunk = Buffer.concat([Buffer.from(n + ' 0 obj\n'), body, Buffer.from('\nendobj\n')])
    chunks.push(chunk)
    offset += chunk.length
  }
  const xref = 'xref\n0 ' + (total + 1) + '\n0000000000 65535 f \n' +
    offsets.slice(1).map(n => String(n).padStart(10, '0') + ' 00000 n \n').join('') +
    'trailer\n<< /Size ' + (total + 1) + ' /Root 1 0 R >>\nstartxref\n' + offset + '\n%%EOF\n'
  chunks.push(Buffer.from(xref))
  return writeFileSync(path, Buffer.concat(chunks))
}

before(async () => {
  if (!browserName) return
  const { createRequire } = await import('node:module')
  ;({ chromium } = createRequire(import.meta.url)('playwright-core'))
  const { registerRoutes } = await import('../dist/host.js')
  registerRoutes({
    webServer: { register(s) { route = s; return () => {} } },
    connection: { requestRejection: () => undefined },
    sessionController: { list: async () => ({ items: [] }), create: async () => ({}) },
    workspaceController: {}, workspaceRegistry: {}, effect: fn => fn(),
  }, { dataDir })
  server = createServer((req, res) => route.handler(req, res))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))

  const dir = join(dataDir, ref.topic, ref.name)
  mkdirSync(dir, { recursive: true })
  pdfFile = join(dir, ref.name + '.pdf')
  const browser = await chromium.launch({ channel: browserName })
  try {
    const p = await browser.newPage()
    await p.setContent('<style>section+section{break-before:page}section{padding:28px}</style>' +
      Array.from({ length: 32 }, (_, i) => '<section><h2>Paper page ' + (i + 1) + '</h2>' +
        '<p>' + ('Readable vector text and a small table. '.repeat(12)) + '</p></section>').join(''))
    await p.pdf({ path: pdfFile, format: 'A4' })
    copyFileSync(pdfFile, join(dir, ref.name + '-zh.pdf'))
    copyFileSync(pdfFile, join(dir, ref.name + '-dual.pdf'))
  } finally { await browser.close() }
  const scanDir = join(dataDir, scanRef.topic, scanRef.name)
  mkdirSync(scanDir, { recursive: true })
  writeStripedScan(join(scanDir, scanRef.name + '.pdf'))
})
after(async () => {
  await new Promise(resolve => server ? server.close(resolve) : resolve())
  rmSync(root, { recursive: true, force: true })
})

const url = () => 'http://127.0.0.1:' + server.address().port + '/paper-reader/?' + new URLSearchParams(ref)
const scanUrl = () => 'http://127.0.0.1:' + server.address().port + '/paper-reader/?' + new URLSearchParams(scanRef)

test('高清位图移入有界缓存并在回访时复用，三档本地缓存上限均生效', {
  skip: browserName ? false : '需要 DPR_BROWSER 指向已安装的 Chromium/Edge',
}, async () => {
  const browser = await chromium.launch({ channel: browserName })
  try {
    for (const limit of [256, 512, 1024]) {
      const ctx = await browser.newContext({ viewport: { width: 1100, height: 820 } })
      const p = await ctx.newPage()
      p.setDefaultTimeout(15000)
      await p.addInitScript(value => localStorage.setItem('dpr.cacheMiB', String(value)), limit)
      await p.goto(url())
      await p.waitForFunction(() => !openingPaper && pdfDoc?.numPages === 32 && previewPools.size === 1)
      await p.waitForFunction(() => renderMetrics.workerHd >= 6 && previewPools.get(document.querySelector('#pdf-pages'))?.key)
      const budget = await p.evaluate(() => ({ limit: hdLimit, bytes: hdBytes, max: hdBudget, evicted: hdEvictions }))
      assert.equal(budget.limit, limit)
      assert.equal(budget.max, (limit - 208) * 1024 * 1024)
      assert.ok(budget.bytes <= budget.max, '高清缓存不得超过本档位预算')

      if (limit === 512) {
        const visit = async n => p.evaluate(n => {
          const pane = document.querySelector('#pdf-pane')
          const page = document.querySelector('#pdf-pages .page[data-page="' + n + '"]')
          pane.scrollTop += page.getBoundingClientRect().top - pane.getBoundingClientRect().top - 120
        }, n)
        await visit(8)
        await p.waitForSelector('#pdf-pages .page[data-page="8"] canvas[data-hd="high"]')
        await visit(24)
        await p.waitForSelector('#pdf-pages .page[data-page="24"] canvas[data-hd="high"]')
        await p.waitForFunction(() => !resumeAt && !runningPaint.size && !pendingPaint.size && !fineJob)
        await p.waitForFunction(() => previewPools.get(document.querySelector('#pdf-pages'))?.hd.has(8))
        assert.ok(await p.evaluate(() => hdBytes <= hdBudget))
        const before = await p.evaluate(() => ({ native: renderMetrics.native, fine: renderMetrics.fineDone, page8Starts: renderMetrics.workerTrace.filter(t => t.i === 8).length }))
        await visit(8)
        await p.waitForFunction(() => {
          const page = document.querySelector('#pdf-pages .page[data-page="8"]')
          return page.firstChild?.dataset.hd === 'high' && !pendingPaint.size && !runningPaint.size && !fineJob
        })
        const after = await p.evaluate(() => ({ native: renderMetrics.native, fine: renderMetrics.fineDone, page8Starts: renderMetrics.workerTrace.filter(t => t.i === 8).length }))
        assert.deepEqual(after, before, '回访应消费缓存，不再为第 8 页触发前景、空闲或 worker 栅格')
      }
      await ctx.close()
    }
  } finally { await browser.close() }
})

test('分屏两栏各自取得并行绘制槽，任一栏同时只有一个任务', {
  skip: browserName ? false : '需要 DPR_BROWSER 指向已安装的 Chromium/Edge',
}, async () => {
  const browser = await chromium.launch({ channel: browserName })
  try {
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } })
    const p = await ctx.newPage()
    p.setDefaultTimeout(15000)
    await p.addInitScript(() => localStorage.setItem('dpr.pdfQuality', 'fast'))
    await p.goto(url())
    await p.waitForFunction(() => !openingPaper && pdfDoc?.numPages === 32)
    await p.evaluate(() => setViewMode('split'))
    await p.waitForSelector('#pdf-pages-zh canvas')
    await p.waitForFunction(() => !resumeAt && !gesture && !runningPaint.size && !pendingPaint.size && paneViews.size === 2)
    await p.evaluate(() => {
      renderMetrics.maxParallel = 0
      renderMetrics.native = 0
      window.maxParallelSeen = 0
      window.parallelProbe = setInterval(() => {
        window.maxParallelSeen = Math.max(window.maxParallelSeen, runningPaint.size)
        const panes = [...runningPaint].map(j => j.lv.container.id)
        if (new Set(panes).size !== panes.length) window.samePaneCollision = true
      }, 2)
      return goPage(26)
    })
    await p.waitForSelector('#pdf-pages .page[data-page="26"] canvas')
    await p.waitForSelector('#pdf-pages-zh .page[data-page="26"] canvas')
    await p.waitForFunction(() => !resumeAt && !runningPaint.size && !pendingPaint.size && !fineJob)
    const result = await p.evaluate(() => {
      clearInterval(window.parallelProbe)
      return { metric: renderMetrics.maxParallel, seen: window.maxParallelSeen, collision: !!window.samePaneCollision, native: renderMetrics.native }
    })
    assert.equal(result.collision, false, '同一栏不得同时绘制两页')
    assert.ok(result.metric >= 2, '两栏应同时各有一个任务：' + JSON.stringify(result))
    assert.ok(result.metric <= 2 && result.seen <= 2, '全阅读器最多两个前景任务')
  } finally { await browser.close() }
})

test('扫描页的大图像不会被 worker 丢弃并标记为高清', {
  skip: browserName ? false : '需要 DPR_BROWSER 指向已安装的 Chromium/Edge',
}, async () => {
  const browser = await chromium.launch({ channel: browserName })
  try {
    const ctx = await browser.newContext({ viewport: { width: 1100, height: 820 } })
    const p = await ctx.newPage()
    p.setDefaultTimeout(30000)
    await p.goto(scanUrl())
    await p.waitForFunction(() => !openingPaper && pdfDoc?.numPages === 32 && previewPools.size === 1)
    // 4000×4001 = 16,004,000 pixels, just over the old worker-only cap.
    await p.waitForFunction(() => previewPools.get(document.querySelector('#pdf-pages'))?.hd.has(8))
    await p.evaluate(() => goPage(8))
    await p.waitForSelector('#pdf-pages .page[data-page="8"] canvas[data-hd="high"]')
    const result = await p.evaluate(() => {
      const page = document.querySelector('#pdf-pages .page[data-page="8"]')
      const c = page.querySelector('canvas')
      const pixels = c.getContext('2d').getImageData(0, 0, c.width, c.height).data
      let dark = 0, light = 0, total = 0
      for (let i = 0; i < pixels.length; i += 16) {
        const y = pixels[i]
        if (y < 70) dark++
        else if (y > 180) light++
        total++
      }
      return { width: c.width, height: c.height, hd: c.dataset.hd, rendered: page.dataset.rendered,
        dark: dark / total, light: light / total }
    })
    assert.equal(result.rendered, '1')
    assert.equal(result.hd, 'high')
    assert.ok(result.dark > 0.25 && result.light > 0.25,
      '扫描条纹必须真实画出，不能把跳过图像的白色位图当作高清：' + JSON.stringify(result))
  } finally { await browser.close() }
})

test('放大后回访旧页只采用当前倍率的新像素', {
  skip: browserName ? false : '需要 DPR_BROWSER 指向已安装的 Chromium/Edge',
}, async () => {
  const browser = await chromium.launch({ channel: browserName })
  try {
    const ctx = await browser.newContext({ viewport: { width: 1100, height: 820 } })
    const p = await ctx.newPage()
    p.setDefaultTimeout(30000)
    const idle = () => p.waitForFunction(() => !resumeAt && !gesture && !runningPaint.size && !fineJob)
    await p.goto(url())
    await p.waitForFunction(() => !openingPaper && pdfDoc?.numPages === 32 && previewPools.size === 1)
    await p.evaluate(() => goPage(7))
    await p.waitForSelector('#pdf-pages .page[data-page="7"] canvas[data-hd="high"]')
    await idle()
    await p.evaluate(() => goPage(8))
    await p.waitForSelector('#pdf-pages .page[data-page="8"] canvas[data-hd="high"]')
    await idle()
    await p.evaluate(() => setZoom(4.5))
    await p.waitForFunction(() => Math.abs(lazyView.scale - 4.5) < 0.001 && !gesture)
    await p.evaluate(() => goPage(24))
    await p.waitForSelector('#pdf-pages .page[data-page="24"] canvas[data-hd="high"]')
    await idle()
    await p.evaluate(() => goPage(7))
    await p.waitForSelector('#pdf-pages .page[data-page="7"] canvas[data-hd="high"]')
    await idle()
    const revisited = await p.locator('#pdf-pages .page[data-page="7"] canvas').evaluate(c => ({ width: c.width, height: c.height }))
    await p.evaluate(() => goPage(9))
    await p.waitForSelector('#pdf-pages .page[data-page="9"] canvas[data-hd="high"]')
    await idle()
    const fresh = await p.locator('#pdf-pages .page[data-page="9"] canvas').evaluate(c => ({ width: c.width, height: c.height }))
    assert.ok(fresh.width > 2000, '300% 新绘页应使用当前倍率的实际像素：' + JSON.stringify(fresh))
    assert.deepEqual(revisited, fresh, '回访旧页不得复用放大前的小画布')
  } finally { await browser.close() }
})

test('DPR 2 分屏的屏外高清预览不突破 canvas 像素预算', {
  skip: browserName ? false : '需要 DPR_BROWSER 指向已安装的 Chromium/Edge',
}, async () => {
  const browser = await chromium.launch({ channel: browserName })
  try {
    const ctx = await browser.newContext({ viewport: { width: 1920, height: 1200 }, deviceScaleFactor: 2 })
    const p = await ctx.newPage()
    p.setDefaultTimeout(45000)
    await p.goto(url())
    await p.waitForFunction(() => !openingPaper && pdfDoc?.numPages === 32)
    await p.evaluate(() => setViewMode('split'))
    await p.waitForSelector('#pdf-pages-zh canvas')
    await p.waitForFunction(() => paneViews.size === 2 && !runningPaint.size && !fineJob && !splitSyncing && !resumeAt && !gesture)
    await p.evaluate(() => goPage(8))
    await p.waitForSelector('#pdf-pages .page[data-page="8"] canvas[data-hd="high"]')
    await p.waitForSelector('#pdf-pages-zh .page[data-page="8"] canvas[data-hd="high"]')
    await p.waitForFunction(() => !runningPaint.size && !fineJob)
    const scale = await p.evaluate(() => lazyView.scale)
    await p.evaluate(s => setZoom(s * 1.3), scale)
    await p.evaluate(() => goPage(24))
    await p.evaluate(() => alignSplit(splitCols()[0]))
    await p.waitForSelector('#pdf-pages .page[data-page="24"] canvas[data-hd="high"]')
    await p.waitForSelector('#pdf-pages-zh .page[data-page="24"] canvas[data-sharp], #pdf-pages-zh .page[data-page="24"] canvas[data-hd="high"]')
    await p.waitForTimeout(3800)
    const result = await p.evaluate(() => {
      const domPixels = [...document.querySelectorAll('#pdf-pages canvas, #pdf-pages-zh canvas')]
        .reduce((sum, c) => sum + c.width * c.height, 0)
      const before = mountedCanvasPixels()
      trimCanvases()
      return { domPixels, before, after: mountedCanvasPixels(), budget: CANVAS_BUDGET,
        poolBytes: hdBytes, poolBudget: hdBudget,
        offscreen: [...document.querySelectorAll('#pdf-pages .page, #pdf-pages-zh .page')]
          .filter(page => ['23','25'].includes(page.dataset.page))
          .map(page => ({ page: page.dataset.page, pane: page.closest('#pdf-pages-zh') ? 'zh' : 'orig',
            canvas: !!page.querySelector(':scope > canvas') })) }
    })
    assert.equal(result.domPixels, result.before)
    assert.ok(result.before <= result.budget, '挂载 canvas 超过 32 MP 预算：' + JSON.stringify(result))
    assert.ok(result.after <= result.budget, '手动 trim 后仍应守住预算：' + JSON.stringify(result))
    assert.ok(result.poolBytes <= result.poolBudget, '位图池不得超过自身字节预算：' + JSON.stringify(result))
  } finally { await browser.close() }
})

