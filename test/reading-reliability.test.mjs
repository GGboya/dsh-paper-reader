// Exercise real HTTP handlers against a disposable library. No DSH profile or external services.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { directoryLinkSync, fileLinkSkip } from './fs-probe.mjs'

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

test('论文已删但留有 56 个条目：预览、二次核对、整目录回收，不覆盖同名目录', async () => {
  const ref = { topic: '论文', name: 'coil_discretization' }
  paper(ref.topic, ref.name)
  const topic = ref.topic + '/' + ref.name
  const dir = join(dataDir, topic)
  for (let i = 1; i <= 54; i++) writeFileSync(join(dir, i + '.py'), String(i))
  const original = '{"kind":"paper","topic":"unrelated","name":"arbitrary"}'
  writeFileSync(join(dir, 'manifest.json'), original)
  mkdirSync(join(dir, '图片'))
  writeFileSync(join(dir, '图片', '线圈.png'), 'plot')
  assert.equal((await api('library/delete-paper', ref)).folderKept, true)
  const folderNode = async () => (await api('library')).tree.find(x => x.name === ref.topic)?.children.find(x => x.path === topic)
  assert.equal(await folderNode(), undefined)
  const args = { topic, confirmName: topic }
  const error = await api('library/delete-topic', args, 409)
  assert.equal(error.entries.length, 56)
  assert.equal(error.papers.length, 0)
  assert.deepEqual(error.subtopics, ['图片'])
  const preview = () => api('library/topic/clear-plan?topic=' + encodeURIComponent(topic))
  const { archive, papersCount } = await preview()
  assert.equal(papersCount, 0)
  assert.equal(archive.files, 56)
  assert.equal(archive.folders, 1)
  assert.ok(archive.entries.includes('图片/线圈.png'))
  assert.ok(!JSON.stringify(archive).includes(dataDir))
  const clear = 'library/topic/clear'
  await api(clear, { topic, archiveToken: archive.token }, 400)
  await api(clear, args, 409)
  const stale = { ...args, archiveToken: archive.token }
  writeFileSync(join(dir, 'overlap.pdf'), 'new paper')
  assert.equal((await api(clear, stale, 409)).code, 'topic-not-empty')
  assert.equal(readFileSync(join(dir, 'overlap.pdf'), 'utf8'), 'new paper')
  rmSync(join(dir, 'overlap.pdf'))
  writeFileSync(join(dir, '图片', '线圈.png'), 'updated plot')
  assert.equal((await api(clear, stale, 409)).code, 'confirm-mismatch')
  await api(clear, { ...args, archiveToken: (await preview()).archive.token })
  assert.equal(await folderNode(), undefined)
  const item = (await api('library/trash')).items.find(x => x.topic === topic)
  assert.equal(item.files, 56)
  assert.equal(item.blocked, null)
  const restore = status => api('library/trash/restore', { id: item.id }, status)
  mkdirSync(dir)
  assert.equal((await restore(409)).code, 'target-exists')
  rmSync(dir, { recursive: true })
  await restore(200)
  assert.equal(readFileSync(join(dir, 'manifest.json'), 'utf8'), original)
  assert.equal(readFileSync(join(dir, '图片', '线圈.png'), 'utf8'), 'updated plot')
  assert.equal(await folderNode(), undefined)
})

test('文献树保留主动创建的专题和旧空专题，普通输出目录不冒充专题', async () => {
  const topic = '实验'
  const dir = join(dataDir, topic)
  mkdirSync(join(dir, 'plots', 'empty'), { recursive: true })
  writeFileSync(join(dir, 'plots', 'image.png'), 'image')
  mkdirSync(join(dataDir, '历史空专题'))
  const { listTopics, listTopicTree } = await import('../dist/library.js')
  assert.ok(!listTopics(dataDir).includes(topic))
  assert.ok(listTopics(dataDir).includes('历史空专题'))
  assert.deepEqual(listTopicTree(dataDir, topic), [])
  // 手动新建同名专题可重新管理这些文件，重启后仍然有效。
  await api('library/topic', { name: topic })
  await api('library/topic', { name: topic + '/准备阅读' })
  assert.deepEqual(listTopicTree(dataDir, topic)[0].children.map(x => x.name), ['准备阅读'])
  const preview = await api('library/topic/clear-plan?topic=' + encodeURIComponent(topic))
  assert.equal(preview.papersCount, 0)
  assert.equal(preview.extras.files, 1)
  assert.ok(!JSON.stringify(preview).includes('.dpr-topic'))
  const before = await api('library/trash')
  const r = await api('library/topic/clear', { topic, confirmName: topic, contentsToken: preview.contentsToken })
  assert.equal(r.keptFiles, 1)
  assert.equal(readFileSync(join(dir, 'plots', 'image.png'), 'utf8'), 'image')
  assert.deepEqual(await api('library/trash'), before)
  assert.ok(!(await api('library')).topics.includes(topic))
})

for (const includeExtras of [false, true]) {
  test('4 篇文献、61 个其他文件，' + (includeExtras ? '整专题回收和恢复' : '默认原地保留输出，论文可单独恢复'), async () => {
    const topic = includeExtras ? '整包' : '保留'
    const dir = join(dataDir, topic)
    await api('library/topic', { name: topic })
    const base = paper(topic, '原文', 'transcript')
    writeFileSync(base + '.notes.json', '[]')
    mkdirSync(join(dir, '原文', '.translations', 'v2'), { recursive: true })
    writeFileSync(join(dir, '原文', '.translations', 'v2', 'zh.pdf'), 'translation')
    paper(topic, '第二篇')
    paper(topic + '/子专题', '第三篇')
    writeFileSync(join(dir, '旧版.pdf'), 'legacy')
    writeFileSync(join(dir, '旧版.txt'), 'transcript')
    const outputs = join(dir, 'coil_discretization')
    mkdirSync(join(outputs, 'coilfun'), { recursive: true })
    for (let i = 0; i < 61; i++) writeFileSync(join(outputs, i < 55 ? '' : 'coilfun', i + '.py'), 'abc')
    const node = (await api('library')).tree.find(n => n.path === topic)
    assert.deepEqual(node.children.map(x => x.name), ['子专题'])
    assert.ok(!('otherFiles' in node))
    const preview = () => api('library/topic/clear-plan?topic=' + encodeURIComponent(topic))
    const plan = await preview()
    assert.equal(plan.papersCount, 4)
    assert.equal(plan.extras.files, 61)
    assert.equal(plan.extras.totalBytes, 183)
    assert.ok(plan.extras.entries.includes('coil_discretization/coilfun/60.py'))
    assert.ok(!JSON.stringify(plan.extras).includes(dataDir))
    assert.equal(plan.archive, null)
    const path = 'library/topic/clear'
    const args = { topic, confirmName: topic, contentsToken: plan.contentsToken, includeExtras }
    await api(path, { ...args, confirmName: '错' }, 400)
    await api(path, { ...args, includeExtras: 'false' }, 400)
    await api(path, { topic, confirmName: topic, includeExtras: true }, 400)
    await api(path, { topic, confirmName: topic, archiveToken: plan.contentsToken }, 409)
    // 模拟查询会话期间文件发生变化，检查提交前最后一道校验。
    sessionCheck = () => { sessionCheck = undefined; writeFileSync(join(outputs, '1.py'), 'changed') }
    try { assert.equal((await api(path, args, 409)).code, 'confirm-mismatch') } finally { sessionCheck = undefined }
    assert.ok(existsSync(base + '.pdf'))
    const result = await api(path, { ...args, contentsToken: (await preview()).contentsToken })
    assert.equal(result.cleared, 4)
    assert.equal(existsSync(dir), !includeExtras)
    assert.ok(!(await api('library')).topics.includes(topic))
    const items = (await api('library/trash')).items.filter(x => x.topic === topic || x.topic === topic + '/子专题')
    if (includeExtras) {
      assert.equal(items.length, 1)
      assert.equal(items[0].topicFolder, true)
      assert.equal(result.archivedFolder, true)
    } else {
      assert.equal(items.length, 4)
      assert.ok(items.every(x => x.kind === 'paper'))
      assert.equal(result.keptFiles, 61)
      assert.equal(readFileSync(join(outputs, '1.py'), 'utf8'), 'changed')
    }
    for (const item of items) await api('library/trash/restore', { id: item.id })
    assert.equal(readFileSync(join(outputs, 'coilfun', '60.py'), 'utf8'), 'abc')
    assert.equal(readFileSync(join(outputs, '1.py'), 'utf8'), 'changed')
    assert.equal(readFileSync(base + '.txt', 'utf8'), 'transcript')
    assert.equal(readFileSync(join(dir, '原文', '.translations', 'v2', 'zh.pdf'), 'utf8'), 'translation')
    assert.equal((await preview()).papersCount, 4)
  })
}

test('论文目录内的普通文件、点文件和专题里的隐藏文件都受默认保留保护', async () => {
  const topic = '论文内文件'
  const base = paper(topic, 'P')
  const dir = join(dataDir, topic)
  const names = ['P/run.py', 'P/.env', '.notes', 'P/result.csv']
  for (const name of names) writeFileSync(join(dir, name), 'kept')
  const plan = await api('library/topic/clear-plan?topic=' + encodeURIComponent(topic))
  assert.equal(plan.extras.files, 4)
  assert.equal(plan.extras.totalBytes, 16)
  assert.equal(plan.extras.keptPaperDirs, 1)
  await api('library/topic/clear', { topic, confirmName: topic, contentsToken: plan.contentsToken })
  assert.ok(!existsSync(base + '.pdf'))
  for (const name of names) assert.equal(readFileSync(join(dir, name), 'utf8'), 'kept')
  assert.ok(!(await api('library')).topics.includes(topic))
})

test('整包删除仍检查子专题的会话、链接和文件占用，失败时内容和回收站不变', async () => {
  const { clearTopic } = await import('../dist/library-manage.js')
  const topic = '正在阅读'
  const dir = join(dataDir, topic)
  const base = paper(topic + '/下级', 'P')
  writeFileSync(join(dir, 'plot.py'), 'keep')
  const preview = () => api('library/topic/clear-plan?topic=' + encodeURIComponent(topic))
  const { contentsToken } = await preview()
  const args = { topic, confirmName: topic, contentsToken, includeExtras: true }
  const before = await api('library/trash')
  sessionCheck = () => { throw new Error('unavailable') }
  try {
    assert.equal((await api('library/topic/clear', args, 503)).code, 'session-unknown')
  } finally { sessionCheck = undefined }
  assert.throws(() => clearTopic(dataDir, topic, () => {
    throw Object.assign(new Error('locked'), { code: 'EBUSY' })
  }, { token: contentsToken, includeExtras: true }), { code: 'file-busy' })
  directoryLinkSync(root, join(dir, 'junction'))
  assert.equal((await api('library/topic/clear', args, 400)).code, 'escape-rejected')
  assert.deepEqual(await api('library/trash'), before)
  assert.equal(readFileSync(join(dir, 'plot.py'), 'utf8'), 'keep')
  assert.ok(existsSync(base + '.pdf'))
})

test('空专题在确认后出现隐藏文件需重新核对，原有的用户文件不能当成标记', async () => {
  const topic = '空专题'
  const dir = join(dataDir, topic)
  await api('library/topic', { name: topic })
  const preview = () => api('library/topic/clear-plan?topic=' + encodeURIComponent(topic))
  const { contentsToken, extras } = await preview()
  assert.equal(extras, null)
  writeFileSync(join(dir, '.env'), 'private')
  const req = { topic, confirmName: topic, contentsToken }
  assert.equal((await api('library/delete-topic', req, 409)).code, 'confirm-mismatch')
  assert.equal(readFileSync(join(dir, '.env'), 'utf8'), 'private')
  const next = await preview()
  assert.equal(next.extras.files, 1)
  await api('library/topic/clear', { ...req, contentsToken: next.contentsToken, includeExtras: true })
  const item = (await api('library/trash')).items.find(x => x.topic === topic)
  assert.equal(item.files, 1)
  await api('library/trash/restore', { id: item.id })
  assert.ok((await api('library')).topics.includes(topic))
  assert.equal(readFileSync(join(dir, '.env'), 'utf8'), 'private')
  const other = '同名文件'
  mkdirSync(join(dataDir, other))
  writeFileSync(join(dataDir, other, '.dpr-topic'), 'file')
  await api('library/topic', { name: other }, 409)
  assert.equal(readFileSync(join(dataDir, other, '.dpr-topic'), 'utf8'), 'file')
})

test('目录预览拒绝链接，Windows 文件占用时保留原件且不产生空回收记录', async () => {
  const { archiveTopic, planTopicArchive, listTrash } = await import('../dist/library-manage.js')
  const topic = '占用'
  const dir = join(dataDir, topic)
  mkdirSync(dir)
  writeFileSync(join(dir, 'example.txt'), 'test')
  const plan = planTopicArchive(dataDir, topic)
  const before = listTrash(dataDir)
  for (const code of ['EBUSY', 'EPERM']) {
    assert.throws(() => archiveTopic(dataDir, topic, plan.token, () => {
      throw Object.assign(new Error('locked'), { code })
    }), { code: 'file-busy' })
    assert.deepEqual(listTrash(dataDir), before)
    assert.equal(readFileSync(join(dir, 'example.txt'), 'utf8'), 'test')
  }
  directoryLinkSync(root, join(dir, 'junction'))
  assert.throws(() => archiveTopic(dataDir, topic, plan.token), { code: 'escape-rejected' })
  assert.equal(readFileSync(join(dir, 'example.txt'), 'utf8'), 'test')
})

test('删完文献和专题后，延迟到达的缓存、标注和学习计划写入不能重新建目录', async () => {
  const { writeEmbedCache } = await import('../dist/embed.js')
  const { writeAnnotations } = await import('../dist/annotation-store.js')
  const { setPlan } = await import('../dist/study.js')
  const ref = { topic: 'Late', name: 'Removed' }
  const base = paper(ref.topic, ref.name)
  await api('library/delete-paper', ref)
  await api('library/delete-topic', { topic: ref.topic })
  await assert.rejects(writeEmbedCache(base + '.embeddings.json', {}), { code: 'ENOENT' })
  await assert.rejects(writeAnnotations(base + '.notes.json', {}), { code: 'ENOENT' })
  await assert.rejects(setPlan({ ...ref, pdfPath: base + '.pdf' }, ['read']), { code: 'ENOENT' })
  assert.equal(existsSync(join(dataDir, ref.topic)), false)
})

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
test('Windows 专注阅读：原生标题栏下方能点缩放、笔记和退出，窄窗不遮挡', {
  skip: process.env.DPR_BROWSER ? false : '需要 Chromium 和 playwright-core',
}, async () => {
  const { createRequire } = await import('node:module')
  const { chromium } = createRequire(import.meta.url)('playwright-core')
  const browser = await chromium.launch({ channel: process.env.DPR_BROWSER, headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 1282, height: 822 }, userAgent: 'Windows NT 10.0 Electron/39.0' })
    page.setDefaultTimeout(7000)
    const ref = { topic: 'Windows', name: 'Focus' }
    await page.setContent('<h1>Reading test</h1>')
    await page.pdf({ path: paper(ref.topic, ref.name) + '.pdf' })
    // 同源父窗口模拟 Windows 拖拽条和系统按钮的命中区域，尺寸计算和消息用真实客户端与阅读器。
    const base = 'http://127.0.0.1:' + server.address().port
    await page.route(base + '/shell', route => route.fulfill({ contentType: 'text/html',
      body: '<div style="position:fixed;inset:0 0 auto;height:40px;z-index:99"></div>' }))
    await page.goto(base + '/shell')
    await page.evaluate(() => { window.__ModuleLoader__ = { load() {} } })
    await page.addScriptTag({ content: readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8') })
    await page.evaluate(ref => {
      const iframe = document.createElement('iframe')
      const resize = active => Object.assign(iframe.style, { position: 'fixed', border: 'none' },
        dprReaderBounds({ left: 281, top: 80, width: 980, height: 730 }, active, navigator, location.protocol))
      resize(false)
      window.addEventListener('message', e => { if (e.data?.type === 'dpr:focus') resize(e.data.enabled) })
      iframe.src = '/paper-reader/?' + new URLSearchParams(ref)
      document.body.append(iframe)
    }, ref)
    const frame = page.frameLocator('iframe')
    const click = id => frame.locator('#' + id).click()
    await frame.locator('.page .textLayer span').first().waitFor()
    await click('focus-toggle')
    const atTop = y => page.waitForFunction(y => document.querySelector('iframe').getBoundingClientRect().top === y, y)
    await atTop(40)
    for (const [width, height] of [[1915, 881], [320, 680], [1282, 822]]) {
      await page.setViewportSize({ width, height })
      const box = await page.locator('iframe').boundingBox()
      assert.equal(box.y + box.height, height)
      for (const id of ['desk-nav', 'page-input', 'zoom-in', 'zoom-label', 'zoom-out', 'zoom-fit', 'focus-notes', 'focus-toggle']) {
        const button = frame.locator('#' + id)
        await button.click({ trial: true })
        const rect = await button.boundingBox()
        assert.ok(rect.y >= 40 && rect.x >= 0 && rect.x + rect.width <= width, id)
      }
    }
    await click('zoom-in')
    const enlarged = parseInt(await frame.locator('#zoom-label').innerText())
    await click('zoom-out')
    assert.ok(parseInt(await frame.locator('#zoom-label').innerText()) < enlarged)
    await click('zoom-fit')
    await frame.locator('#zoom-fit.active').waitFor()
    await click('focus-toggle')
    await atTop(80)
    await click('focus-toggle')
    await atTop(40)
    await page.keyboard.press('Escape')
    await atTop(80)
  } finally { await browser.close() }
})

test('工具栏隐藏版本与转录，全文翻译预选默认模型，仅确认后启动（Chromium）', {
  skip: process.env.DPR_BROWSER ? false : '需要 Chromium 和 playwright-core',
}, async () => {
  const { createRequire } = await import('node:module')
  const { chromium } = createRequire(import.meta.url)('playwright-core')
  const browser = await chromium.launch({ channel: process.env.DPR_BROWSER, headless: true })
  try {
    const ref = { topic: 'Browser', name: 'Translate' }
    const base = paper(ref.topic, ref.name)
    const page = await browser.newPage()
    page.setDefaultTimeout(6000)
    await page.setContent('<p>' + 'Read the paper first. '.repeat(50) + '</p>')
    await page.pdf({ path: base + '.pdf' })
    const harness = { id: 'harness', source: 'harness', model: 'example', complete: true }
    const saved = { id: 'saved', source: 'file', model: 'second', complete: true, baseUrl: 'https://example.invalid' }
    const endpoints = [harness], jobs = []
    await page.route('**/api/translate/config', route => route.fulfill({
      json: { endpoints, activeId: endpoints.at(-1).id },
    }))
    await page.route('**/api/zh/generate', route => {
      jobs.push(route.request().postDataJSON())
      return route.fulfill({ status: 409, json: { error: 'Test only' } })
    })
    await page.goto('http://127.0.0.1:' + server.address().port + '/paper-reader/?' + new URLSearchParams(ref))
    await page.waitForFunction(() => window.dpr?.readingPage()?.page === 1)
    assert.equal(await page.locator('#bar #ver, #bar #transcribe-open').count(), 0)
    assert.equal(await page.locator('#cfg-head #ver').count(), 1)
    await page.click('#reader-more-btn')
    await page.click('#cfg-open')
    assert.equal(await page.locator('#cfg-plan, #plan-fields').count(), 0)
    await page.locator('#cfg-follow').waitFor({ state: 'visible' })
    await page.click('#cfg-cancel')
    await page.click('#view-menu-btn')
    await page.click('#view-menu [data-act="pages"]')
    await page.locator('.pj-scopes button').last().click()
    assert.ok(await page.isVisible('#pj-notice'))
    assert.match(await page.innerText('#pj-notice'), /发送.*费用/)
    await page.keyboard.press('Escape')
    await page.click('#view-menu-btn')
    assert.equal(await page.locator('#view-menu #transcribe-open').isVisible(), true)
    await page.click('[data-act="zh"]')
    await page.waitForSelector('#generate-model')
    assert.equal(await page.locator('#generate-endpoint').isVisible(), false)
    assert.match(await page.innerText('#generate-model'), /example/)
    assert.match(await page.innerText('#generate-hint'), /费用/)
    await page.click('#generate-cancel')
    endpoints.push(saved)
    await page.click('#view-menu-btn')
    await page.click('[data-act="zh"]')
    await page.waitForSelector('#generate-endpoint')
    assert.equal(await page.inputValue('#generate-endpoint'), saved.id)
    assert.deepEqual(jobs, [])
    await Promise.all([page.waitForResponse('**/api/zh/generate'), page.click('#generate-start')])
    assert.deepEqual(jobs, [{ ...ref, endpointId: saved.id }])
    const changes = []
    await page.route('**/api/zh/pool', route => {
      const body = route.request().postDataJSON()
      if (body.entries) changes.push(body.entries)
      return route.fulfill({ json: { job: 'task', primary: 'harness', model: 'example',
        revision: 'one', supported: true, entries: body.entries || [], qps: 2, stats: null } })
    })
    await page.evaluate(() => { zhState.busy = true; zhState.supportsPool = true; updateZhProgress() })
    await page.click('#pool-open')
    await page.check('#pool-rows input[type=checkbox]')
    await page.fill('#pool-rows input[type=number] >> nth=0', '5')
    await Promise.all([page.waitForResponse('**/api/zh/pool'), page.click('#pool-save')])
    assert.deepEqual(changes, [[{ id: saved.id, qps: 5, limit: 2 }]])
    await page.uncheck('#pool-rows input[type=checkbox]')
    await Promise.all([page.waitForResponse('**/api/zh/pool'), page.click('#pool-save')])
    assert.deepEqual(changes.at(-1), [])
    await page.click('#pool-dismiss')
  } finally { await browser.close() }
})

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
      '<section id="part-' + (i + 1) + '"><h1>Chapter ' + (i + 1) + '</h1><p>' +
      'We study retrieval in large documents. '.repeat(30) + '</p>' +
      (i === 0 ? '<a href="#part-8">See methods</a>' : '') + '</section>')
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
    const scope = page.locator('#ask-scope')
    assert.equal(await scope.inputValue(), 'paper')
    await scope.selectOption('topic')
    assert.match(await scope.locator(':checked').textContent(), /含子专题/)
    assert.deepEqual(Object.keys(await page.evaluate(() => window.dpr.readingPage())).sort(),
      ['libraryId', 'name', 'page', 'topic', 'total'], '不发送选区、正文或笔记')
    await page.keyboard.press('Escape')
    assert.equal(await page.locator('#ask-pop').isVisible(), false)
    await selectWord()
    await page.locator('#pdf-pane').evaluate(pane => { pane.scrollTop = 32 })
    await page.waitForSelector('#ask-pop', { state: 'hidden' })
    assert.deepEqual(posts, [], '阅读、划词与展开输入框不会发起任何写入或提问')
    await page.locator('#pdf-pane').evaluate(pane => { pane.scrollTop = 0 })
    const internal = page.locator('.page[data-page="1"] .textLayer span').filter({hasText:'See methods'}).first()
    await internal.click()
    await at(8)
    assert.equal(await page.evaluate(() => window.dpr.readingPage().page), 8)
    await click('desk-back')
    await at(1)
    assert.equal(await page.evaluate(() => window.dpr.readingPage().page), 1)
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
    assert.equal(await scope.inputValue(), 'topic')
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
    await page.locator('#note-search').fill('没有这条引文')
    await page.locator('#note-empty button').click()
    assert.equal(await page.locator('.note-item').count(), 3)
    const highlight = page.locator('.note-item').filter({ hasText: '译文批注' })
    await highlight.locator('.note-item-delete').click()
    assert.equal(await highlight.locator('.note-item-delete').innerText(), '确认删除')
    assert.deepEqual(posts, [], '首次点删除只显示二次确认')
    await highlight.locator('.note-item-main').focus()
    await page.keyboard.press('Escape')
    await click('focus-notes')
    await highlight.locator('.note-item-edit').click()
    assert.match(await page.locator('#note-quote').innerText(), /第 3 页 · 中文版/)
    assert.ok(await page.locator('#note-colors').isVisible())
    assert.ok(await page.locator('#note-new').isHidden())
    await click('note-cancel')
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
    await click('note-new')
    assert.ok(await page.locator('#note-quote').isHidden())
    for (const id of ['note-window', 'note-save', 'note-window-close']) {
      const rect = await bounds(id)
      assert.ok(rect.x >= 0 && rect.x + rect.width <= 320 && rect.y + rect.height <= 800, id)
    }
    await click('note-cancel')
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
    const oldSize = page.viewportSize()
    await page.setViewportSize({width: 1000, height: 800})
    await page.locator('#zoom-fit').click()
    const wheelZoom = async (clientX, clientY, deltaY) => {
      await page.evaluate(init => document.querySelector('#pdf-pane').dispatchEvent(
        new WheelEvent('wheel', { ...init, ctrlKey: true, cancelable: true })), {clientX, clientY, deltaY})
      await page.waitForFunction(() => !gesture && !runningPaint.size && !pendingPaint.size)
    }
    await wheelZoom(80, 122, 350)
    await wheelZoom(530, 130, -350)
    assert.ok(await page.evaluate(() => {
      const pane = document.querySelector('#pdf-pane')
      const p = pane.querySelector('.page').getBoundingClientRect()
      const b = pane.getBoundingClientRect()
      return p.left + pane.scrollLeft >= b.left - 1 && p.top + pane.scrollTop >= b.top - 1 &&
        p.right + pane.scrollLeft <= b.left + pane.scrollWidth + 1 && !lazyView.container.style.translate
    }), '连续反向缩放后边界仍可达')
    await page.setViewportSize(oldSize)
    await page.locator('#zoom-fit').click()
    assert.match((await peek(3, quote)).text, /1234/)
    assert.equal(await peek(3, quote, {}, 'Other'), null)
    assert.equal(await peek(8, quote), null)
    const numbered = { chunk: 12, fragments: [{ chunk: 12, page: 3, body: quote, quote },
      { chunk: 12, page: 3, body: quote, quote: '' }] }
    const excerpt = await peek(3, '', numbered)
    assert.equal(excerpt.kind, 'excerpt')
    assert.equal(excerpt.text, quote)
    const unrelated = { chunk: 11, fragments: [{ chunk: 11, page: 3, body: enText, quote: '' }], values: ['1234'] }
    assert.equal((await peek(3, '', unrelated)).kind, 'page', '不能借同页别处的数值')
    await page.evaluate(hints => window.dpr.jumpPage(3, '', [], hints), numbered)
    await match('orig').waitFor({ state: 'visible' })
    const bandWidth = async () => (await match('orig').boundingBox()).width
    const normalWidth = await bandWidth()
    const wider = await page.addStyleTag({ content: '.page[data-page="3"] .textLayer span { scale: 1.1 1 }' })
    await page.evaluate(hints => window.dpr.jumpPage(3, '', [], hints), numbered)
    assert.ok(Math.abs(await bandWidth() - normalWidth) < 1, '透明文本层的字体宽度误差不能传递给引用色带')
    await wider.evaluate(el => el.remove())
    await page.locator('#desk-back').click()
    await page.waitForFunction(() => curPage === 1)
    await page.evaluate(() => setViewMode('zh'))
    const origin = await saved()
    const fragments = [{ body: enText, quote: 'Workers read the input.' }]
    const preview = await peek(2, '', { fragments })
    assert.equal(preview.kind, 'paragraph')
    assert.ok(preview.zh && preview.retrieved)
    assert.equal(preview.text.replace(/\s/g, ''), zhText)
    assert.equal((await peek(4, quote)).kind, 'page')
    const nearby = await peek(4, quote, { chunk: 12 })
    assert.ok(nearby.nearby && !nearby.zh)
    assert.equal(nearby.text, quote)
    assert.deepEqual(await saved(), origin)
    assert.equal(await page.locator('.evidenceLayer').count(), 0)
    assert.ok(!await page.locator('#desk-back').isVisible())
    await page.evaluate(q => window.dpr.jumpPage(4, q, [], { chunk: 12 }), quote)
    assert.equal(await match('zh', 4).count(), 0, '译句重复不误标')
    await page.locator('#toast .show-source').click()
    await match('orig', 4).waitFor({ state: 'visible' })
    await page.locator('#desk-back').click()
    await page.waitForFunction(() => curPage === 1 && viewMode === 'zh')
    assert.deepEqual(await saved(), origin)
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
    await wheelZoom(320, 260, -60)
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
    await page.evaluate(() => {
      setSyncScroll(false)
      $('pdf-pane-zh').dispatchEvent(new WheelEvent('wheel', {
        ctrlKey:true, clientX:800, clientY:310, deltaY:-60, cancelable:true,
      }))
    })
    await page.waitForFunction(() => !gesture && !runningPaint.size && !pendingPaint.size)
    for (const variant of ['orig','zh']) await match(variant).waitFor({state:'visible'})
    await page.evaluate(() => setViewMode('orig'))
    assert.ok(await page.evaluate(() => Math.abs(
      document.querySelector('#pdf-pages .page').getBoundingClientRect().width - fitPaneWidth()) < 2),
      '退出分屏时适宽恢复到整栏')
    await page.locator('#page-next').click()
    await page.waitForFunction(() => curPage === 4 && !activeRender)
    assert.equal((await saved()).p, 4)
    await page.evaluate(() => setViewMode('orig'))
    await page.locator('#mode-toggle').click()
    await page.waitForSelector('#pdf-pages:not(.paged) .textLayer span')
    await jump(3)
    await match('orig').waitFor({ state: 'visible' })
    await page.evaluate(() => { document.querySelector('#pdf-pane').scrollTop = 0 })
    await page.waitForFunction(() => !visibleEvidence())
    await wheelZoom(160, 110, -60)
    assert.ok(await page.evaluate(() => document.querySelector('#pdf-pane').scrollTop < 100),
      '滚离引用后缩放不会拉回旧页')
    await jump(3)
    await page.evaluate(() => {
      document.querySelector('#pdf-pane').dispatchEvent(new WheelEvent('wheel', {
        ctrlKey: true, clientX: 330, clientY: 300, deltaY: -40, cancelable: true,
      }))
      return jumpTo(2, 'Workers read the input.')
    })
    await page.waitForFunction(() => !gesture && activeEvidence?.page === 2 && activeEvidence.band.isConnected)
    assert.equal(await match('orig', 3).count(), 0, '缩放期间换到另一条引用不会恢复旧高亮')
    assert.deepEqual(posts, [])
    assert.deepEqual(errors, [])
  } finally { await browser.close() }
})

test('阅读器工具栏适应窄栏，更多工具可用键盘关闭并打开翻译设置', {
  skip: process.env.DPR_BROWSER ? false : '需要 Chromium 和 playwright-core',
}, async () => {
  const { createRequire } = await import('node:module')
  const { chromium } = createRequire(import.meta.url)('playwright-core')
  const browser = await chromium.launch({ channel: process.env.DPR_BROWSER })
  try {
    const ref = { topic: 'Browser', name: 'An unusually long title for a paper in a narrow reading pane' }
    const base = paper(ref.topic, ref.name, 'toolbar')
    const page = await browser.newPage()
    page.setDefaultTimeout(8000)
    await page.setContent('<p>Text in the original document. </p>'.repeat(60))
    await page.pdf({ path: base + '.pdf', format: 'A4' })
    await page.goto('http://127.0.0.1:' + server.address().port + '/paper-reader/?' + new URLSearchParams(ref))
    await page.locator('#pager').waitFor()
    const more = page.locator('#reader-more-btn')
    for (const width of [1100, 511, 360, 320]) {
      await page.setViewportSize({ width, height: 720 })
      assert.ok(await page.locator('#bar').evaluate(el => el.scrollWidth <= el.clientWidth), String(width))
      for (const id of ['view-menu-btn', 'page-next', 'zoom-fit', 'reader-more-btn']) {
        const box = await page.locator('#' + id).boundingBox()
        assert.ok(box && box.x >= 0 && box.x + box.width <= width, id + ' @ ' + width)
      }
    }
    await more.press('ArrowDown')
    for (const id of ['dl-btn', 'eq-toggle', 'cfg-open']) assert.ok(await page.locator('#' + id).isVisible())
    await page.keyboard.press('Escape')
    assert.equal(await more.getAttribute('aria-expanded'), 'false')
    assert.ok(await more.evaluate(el => document.activeElement === el))
    await more.click()
    await page.locator('#cfg-open').click()
    await page.locator('#cfg-pop').waitFor()
    assert.ok(await page.locator('#reader-more').isHidden())
  } finally {
    await browser.close()
  }
})

test('连续滚动 30 页后回收远页文本、批注和公式，返回时重建', {
  skip: process.env.DPR_BROWSER ? false : '需要 Chromium 和 playwright-core',
}, async () => {
  const { createRequire } = await import('node:module')
  const { chromium } = createRequire(import.meta.url)('playwright-core')
  const browser = await chromium.launch({channel:process.env.DPR_BROWSER})
  try {
    const ref = {topic:'Browser', name:'LongScroll'}
    const base = paper(ref.topic, ref.name, 'long')
    const page = await browser.newPage({viewport:{width:1280,height:760}})
    page.setDefaultTimeout(10000)
    await page.setContent('<style>section+section{break-before:page}</style>' +
      Array.from({length:30}, (_,i) => '<section>Chapter ' + (i+1) + '<br>' +
        'The motor controller receives the input signal.<br>'.repeat(26) + '</section>').join(''))
    await page.pdf({path:base+'.pdf',format:'A4'})
    await api('highlights', {...ref,highlight:{body:'test',color:'green',quote:'Chapter',anchor:{page:1,start:0,end:7,doc:'orig'}}})
    await page.goto('http://127.0.0.1:'+server.address().port+'/paper-reader/?'+new URLSearchParams(ref))
    const visit = async n => {
      const node = page.locator('#pdf-pages .page[data-page="'+n+'"]')
      await node.evaluate(el => el.scrollIntoView({behavior:'instant'}))
      await node.locator('.textLayer span').first().waitFor()
    }
    await page.waitForSelector('.hlLayer .hl-band')
    const start = Date.now()
    for (let n=2;n<=30;n++) await visit(n)
    await page.waitForFunction(() => !resumeAt && !runningPaint.size && !pendingPaint.size)
    const stats = await page.evaluate(() => ({
      layers: document.querySelectorAll('#pdf-pages .textLayer').length,
      spans: document.querySelectorAll('#pdf-pages .textLayer span').length,
      geometry: EQ_BY_PAGE.size,
    }))
    console.log('30-page scroll', stats, Date.now()-start, 'ms')
    assert.ok(stats.layers <= 5 && stats.spans <= 150 && stats.geometry <= 5)
    assert.equal(await page.locator('#pdf-pages .page[data-page="1"] > :not(canvas)').count(),0)
    assert.equal(await page.evaluate(() => EQ_BY_PAGE.has(1)),false)
    await visit(1)
    await page.waitForSelector('.hlLayer .hl-band')
    assert.ok(await page.evaluate(() => EQ_BY_PAGE.has(1)))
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

test('对照 PDF 仅原文半边提供翻译（Chromium）', {
  skip: process.env.DPR_BROWSER ? false : '需要 Chromium 和 playwright-core',
}, async () => {
  const { createRequire } = await import('node:module')
  const { chromium } = createRequire(import.meta.url)('playwright-core')
  const browser = await chromium.launch({ channel: process.env.DPR_BROWSER, headless: true })
  try {
    const ref = { topic: 'Browser', name: 'TwoColumns' }
    const base = paper(ref.topic, ref.name, 'original')
    const page = await browser.newPage()
    page.setDefaultTimeout(8000)
    await page.setContent('<div style="display:flex;font:24px Arial"><span style="width:50%">Original</span><span>Translated</span></div>')
    await page.pdf({ path: base + '.pdf', format: 'A4', landscape: true })
    writeFileSync(base + '-dual.pdf', readFileSync(base + '.pdf'))
    await page.goto('http://127.0.0.1:' + server.address().port + '/paper-reader/?' + new URLSearchParams(ref))
    await page.waitForFunction(() => !openingPaper && !!pdfDoc && !!document.querySelector('.textLayer span'))
    await page.evaluate(() => setViewMode('dual'))
    for (const word of ['Original', 'Translated']) {
      const span = page.locator('.page[data-variant="dual"] .textLayer span').filter({hasText:word}).first()
      await span.dblclick()
      await page.waitForSelector('#ask-pop.compact:visible')
      assert.equal(await page.locator('#ask-translate').isVisible(), word === 'Original')
      await page.keyboard.press('Escape')
    }
  } finally { await browser.close() }
})

test('独立右栏内部链接按 1 → 2 → 3 返回两次再前进，左栏不动', {
  skip: process.env.DPR_BROWSER ? false : '需要 Chromium 和 playwright-core',
}, async () => {
  const { createRequire } = await import('node:module')
  const { chromium } = createRequire(import.meta.url)('playwright-core')
  const browser = await chromium.launch({channel:process.env.DPR_BROWSER})
  try {
    const ref = { topic:'Browser', name:'SplitLinks' }
    const base = paper(ref.topic,ref.name,'history')
    const page = await browser.newPage({viewport:{width:1280,height:760}})
    page.setDefaultTimeout(10000)
    await page.setContent('<style>section+section{break-before:page}section{padding-top:80px}</style>' +
      Array.from({length:30}, (_,i) => '<section id="p'+i+'"><a href="#p'+(i+1)+'">Next chapter</a></section>').join(''))
    await page.pdf({path:base+'.pdf',format:'A4',tagged:true})
    writeFileSync(base+'-zh.pdf',readFileSync(base+'.pdf'))
    await page.goto('http://127.0.0.1:'+server.address().port+'/paper-reader/?'+new URLSearchParams(ref))
    await page.waitForFunction(() => !openingPaper && !!pdfDoc && !!document.querySelector('.textLayer span'))
    await page.evaluate(async () => { await setViewMode('split'); setSyncScroll(false) })
    const left = () => page.locator('#pdf-pane').evaluate(el => el.scrollTop)
    const initial = await left()
    const at = async n => {
      await page.waitForFunction(n => captureScrollAnchor($('pdf-pane-zh'),$('pdf-pages-zh')).page === n,n)
      assert.equal(await left(),initial)
    }
    for (const n of [1,2]) {
      await page.locator('#pdf-pages-zh .page[data-page="'+n+'"] .textLayer span').filter({hasText:'Next chapter'}).first().click()
      await at(n+1)
    }
    for (const [button,n] of [['back',2],['back',1],['forward',2]]) {
      const btn = page.locator('#desk-'+button)
      assert.match(await btn.getAttribute('title'),new RegExp('右栏第 '+n+' 页'))
      await btn.click()
      await at(n)
    }
  } finally { await browser.close() }
})
test('空闲精绘遵守像素预算，切换档位保持文本层和阅读位置', {
  skip: process.env.DPR_BROWSER ? false : '需要 Chromium 和 playwright-core',
}, async () => {
  const { createRequire } = await import('node:module')
  const { chromium } = createRequire(import.meta.url)('playwright-core')
  const browser = await chromium.launch({channel: process.env.DPR_BROWSER})
  try {
    const ref = {topic:'Browser', name:'FineText'}
    const base = paper(ref.topic, ref.name, 'fine')
    const p = await browser.newPage({viewport:{width:900,height:650}, deviceScaleFactor:1.25})
    p.setDefaultTimeout(10000)
    await p.setContent('<p>Fine text 123</p>'.repeat(60))
    await p.pdf({path:base+'.pdf',format:'A4'})
    await p.goto('http://127.0.0.1:'+server.address().port+'/paper-reader/?'+new URLSearchParams(ref))
    const canvas = '#pdf-pages .page[data-page="1"] canvas'
    await p.waitForSelector(canvas+'[data-hd="high"]')
    assert.ok(await p.evaluate(() => fineScale(700,990,32000000) === 2 &&
      fineScale(700,990,720000) === 1 && fineScale(3500,2500,32000000) === 1))
    await p.evaluate(() => {
      window.savedLayer = document.querySelector('#pdf-pages .textLayer')
      document.querySelector('#pdf-pane').scrollTop = 128
    })
    await p.locator('#theme-toggle').click()
    for (const q of ['fast','balanced','max']) {
      await p.selectOption('#pdf-quality',q)
      await p.waitForSelector(canvas+'[data-hd="'+q+'"]')
      assert.ok(await p.evaluate(() => window.savedLayer.isConnected &&
        Math.abs(document.querySelector('#pdf-pane').scrollTop-128)<1))
    }
    await p.reload()
    await p.waitForSelector(canvas+'[data-hd="max"]')
    assert.equal(await p.inputValue('#pdf-quality'),'max')
  } finally { await browser.close() }
})

test('单页快速往返立即显示目标页预览，停止后恢复文本层，远跳后预览仍有上限', {
  skip: process.env.DPR_BROWSER ? false : '需要 Chromium 和 playwright-core',
}, async () => {
  const { createRequire } = await import('node:module')
  const { chromium } = createRequire(import.meta.url)('playwright-core')
  const browser = await chromium.launch({channel:process.env.DPR_BROWSER})
  try {
    const ref = {topic:'Browser',name:'FastTurn'}
    const base = paper(ref.topic,ref.name,'turn')
    const p = await browser.newPage({viewport:{width:960,height:720}})
    p.setDefaultTimeout(12000)
    await p.setContent('<style>section+section{break-before:page}</style>' +
      Array.from({length:40},(_,i)=>'<section>Marker '+(i+1)+'</section>').join(''))
    await p.pdf({path:base+'.pdf',format:'A4'})
    await p.addInitScript(()=>localStorage.setItem('dpr.pageMode','paged'))
    await p.goto('http://127.0.0.1:'+server.address().port+'/paper-reader/?'+new URLSearchParams(ref))
    await p.waitForFunction(()=>previewPools.get(document.querySelector('#pdf-pages'))?.images.size===28)
    const hits = await p.evaluate(() => [2,3,4,5,4,3].map(i=>{
      void goPage(i)
      return !!document.querySelector('#pdf-pages .page[data-page="'+i+'"] canvas[data-preview]')
    }))
    assert.ok(hits.every(Boolean))
    await p.waitForSelector('#pdf-pages .page[data-page="3"] canvas[data-hd="high"]')
    assert.match(await p.innerText('#pdf-pages .textLayer'),/Marker 3/)
    await p.evaluate(()=>goPage(38))
    await p.waitForFunction(()=>previewPools.get(document.querySelector('#pdf-pages')).images.has(39))
    await p.keyboard.press('PageDown')
    await p.waitForSelector('#pdf-pages .page[data-page="39"] .textLayer span')
    assert.match(await p.innerText('#pdf-pages .textLayer'),/Marker 39/)
    assert.equal(await p.evaluate(()=>previewPools.get(document.querySelector('#pdf-pages')).images.size),28)
    await p.evaluate(()=>teardownLazy())
    assert.equal(await p.evaluate(()=>previewPools.size),0)
  } finally { await browser.close() }
})

test('滚动急停后可见预览直接切到高清，优先于离屏预取且文本层可用', {
  skip: process.env.DPR_BROWSER ? false : '需要 Chromium 和 playwright-core',
}, async () => {
  const { createRequire } = await import('node:module')
  const { chromium } = createRequire(import.meta.url)('playwright-core')
  const browser = await chromium.launch({channel:process.env.DPR_BROWSER})
  try {
    const ref = {topic:'Browser',name:'WheelStop'}
    const base = paper(ref.topic,ref.name,'stop')
    const p = await browser.newPage({viewport:{width:960,height:800}})
    p.setDefaultTimeout(10000)
    await p.setContent('<style>section+section{break-before:page}</style>' +
      Array.from({length:12},(_,i)=>'<section>Stop '+(i+1)+'</section>').join(''))
    await p.pdf({path:base+'.pdf',format:'A4'})
    await p.goto('http://127.0.0.1:'+server.address().port+'/paper-reader/?'+new URLSearchParams(ref))
    await p.waitForFunction(()=>previewPools.get(document.querySelector('#pdf-pages'))?.images.size===12)
    await p.evaluate(()=>{
      const pane = document.querySelector('#pdf-pane')
      const box = document.querySelector('#pdf-pages')
      window.paints = []
      new MutationObserver(records=>{
        for (const record of records) for (const node of record.addedNodes) {
          if (node.nodeName==='CANVAS' && !node.dataset.preview)
            paints.push([Number(record.target.dataset.page),node.dataset.hd])
        }
      }).observe(box,{subtree:true,childList:true})
      pane.scrollTop += box.querySelector('[data-page="8"]').getBoundingClientRect().top -
        pane.getBoundingClientRect().top - 220
    })
    for (const n of [7,8]) {
      const node = p.locator('#pdf-pages .page[data-page="'+n+'"]')
      await node.locator('canvas[data-hd="high"]').waitFor()
      await node.locator('.textLayer span').first().waitFor()
      assert.match(await node.innerText(),new RegExp('Stop '+n))
    }
    const result = await p.evaluate(()=>paints.filter(([n])=>n>=6 && n<=9))
    assert.equal(result[0][0],8)
    for (const n of [7,8]) assert.equal(result.find(([i])=>i===n)[1],'high')
    await p.waitForFunction(()=>!pendingPaint.size && !runningPaint.size && !fineJob)
  } finally { await browser.close() }
})

test('批量翻译限定文献库，跳过已有译文，暂停中去重和移除均不启动模型', async () => {
  const folder = join(root, 'home', '.dsh-paper-reader')
  mkdirSync(folder, {recursive:true})
  const file = join(folder, 'translate.json')
  const old = existsSync(file) ? readFileSync(file) : null
  const endpoint = { id: 'batch', model: 'offline', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'unused' }
  writeFileSync(file, JSON.stringify({activeId:'batch',endpoints:[endpoint]}))
  const first = {topic:'Batch',name:'First'}, second = {topic:'Batch',name:'Second'}
  paper(first.topic,first.name)
  writeFileSync(paper(second.topic,second.name)+'-zh.pdf','%PDF')
  const { libraryId } = await api('library')
  const send = (action, extra = {}, expected = 200) => api('zh/queue', {libraryId,action,...extra}, expected)
  try {
    await send('list',{libraryId:'wrong'},409)
    await send('pause')
    const {available} = await send('list')
    assert.deepEqual(available.filter(p=>p.topic==='Batch'),[first])
    const choices = {papers:[first,first,second],endpointId:endpoint.id,model:endpoint.model}
    await send('add',{...choices,model:'changed'},409)
    const queued = await send('add',choices)
    assert.equal(queued.added,1)
    assert.equal(queued.rows[0].state,'waiting')
    assert.deepEqual(queued.active,[])
    await send('reorder',{papers:[second]},409)
    assert.deepEqual((await send('reorder',{papers:[first]})).rows,queued.rows)
    const summary = await send('summary')
    assert.equal(summary.paused,true)
    assert.equal(summary.waiting,1)
    assert.equal('available' in summary,false)
    await send('summary',{libraryId:'wrong'},409)
    assert.equal((await send('add',choices)).added,0)
    const switchTo = dir => api('storage/relocate', {dir, migrate:false, confirm:'relocate-library'})
    await switchTo(join(root,'second-library'))
    try {
      const other = (await api('library')).libraryId
      assert.notEqual(other, libraryId)
      assert.equal((await send('status',{libraryId:other})).paused,false)
      assert.deepEqual((await send('resume',{libraryId:other})).rows,[])
    } finally {
      await switchTo(dataDir)
    }
    const restored = await send('status')
    assert.equal(restored.paused,true)
    assert.deepEqual(restored.rows,queued.rows)
    assert.equal((await send('remove',{papers:[first]})).rows.length,0)
    assert.equal(JSON.stringify(queued).includes('unused'), false)
  } finally {
    await send('clear')
    await send('resume')
    if (old) writeFileSync(file,old)
    else rmSync(file,{force:true})
  }
})
