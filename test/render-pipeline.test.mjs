// Real Chromium exercises for the viewport scheduler and bounded bitmap cache.
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

const browserName = process.env.DPR_BROWSER
const root = mkdtempSync(join(tmpdir(), 'dpr-render-pipeline-'))
process.env.DSH_HOME = join(root, 'home')
const dataDir = join(root, 'data')
let route, server, chromium, pdfFile
const ref = { topic: 'Render', name: 'Pipeline' }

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
})
after(async () => {
  await new Promise(resolve => server ? server.close(resolve) : resolve())
  rmSync(root, { recursive: true, force: true })
})

const url = () => 'http://127.0.0.1:' + server.address().port + '/paper-reader/?' + new URLSearchParams(ref)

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

