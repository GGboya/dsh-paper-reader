// test/zotero.test.mjs — Zotero 本地 API 读取 / 映射 / 导入的回归守卫。
//
// 守什么：
//   · 本地 API 的三种状态必须翻成可操作的提示（未运行 / 开关没开 403 / 正常），
//     403 不能静默成「空集合」——用户会以为 Zotero 没数据；
//   · file:// → 本地路径（盘符、空格、中文、百分号编码）——路径错一步就复制失败；
//   · 集合树 → 专题路径、条目 → 论文名的映射与去重（同名集合/已存在论文/多集合同一条目）；
//   · 主附件选择：优先 Zotero 主附件，跳过 `-zh/-en/-dual` 变体（别把中文对照版当原文导入）。
//
// 怎么守：起一个本地 mock HTTP 服务复刻 Zotero 本地 API 的真实响应形状（2026-12-13 真机抓包：
// Zotero 10.0.10 / schema 44），dist 里 import 真实现跑；不依赖真 Zotero、CI 三平台可跑。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { registerRoutes } from '../dist/host.js'
import { clearTopic, deletePaper, listTrash, movePaper, renamePaper, restoreTrashItem } from '../dist/library-manage.js'
import {
  DEFAULT_ZOTERO_BASE,
  ZOTERO_DISABLED_HINT,
  ZoteroError,
  collectionTopicPaths,
  ensurePaperPdf,
  fileUrlToPath,
  importFromZotero,
  listCollections,
  normalizeItem,
  paperNameFor,
  pickPdfAttachment,
  planImport,
  probeZotero,
  readZoteroConfig,
  resolveAttachmentPath,
  sanitizeSegment,
  sanitizeZoteroConfig,
  writeZoteroConfig,
} from '../dist/zotero.js'
import {
  isPaperDir,
  listPapers,
  paperRefFor,
  readZoteroSidecarAt,
  resolvePaper,
} from '../dist/library.js'

/* ---------------- 真实形状夹具（字段名取自真机响应） ---------------- */

const PDF_BYTES = Buffer.from('%PDF-1.7 fake zotero pdf')

function collection(key, name, parentCollection = false, numItems = 1, numCollections = 0) {
  return {
    key,
    version: 11,
    library: { type: 'user', id: 22869218, name: '我的文库' },
    meta: { numCollections, numItems },
    data: { key, version: 11, name, parentCollection, relations: {} },
  }
}

function item(key, title, opts = {}) {
  return {
    key,
    version: 280,
    library: { type: 'user', id: 22869218, name: '我的文库' },
    links: {
      self: { href: `http://localhost:23119/api/users/22869218/items/${key}`, type: 'application/json' },
      ...(opts.attachmentKey
        ? { attachment: { href: `http://localhost:23119/api/users/22869218/items/${opts.attachmentKey}`, type: 'application/json', attachmentType: 'application/pdf', attachmentSize: 9867202 } }
        : {}),
    },
    meta: { creatorSummary: 'Li 等', parsedDate: '2023-08', numChildren: 2 },
    data: {
      key,
      version: 280,
      itemType: 'journalArticle',
      title,
      date: opts.date ?? '2023-08',
      DOI: opts.doi ?? '10.1109/TWC.2022.3231379',
      creators: [
        { firstName: 'Xiaonan', lastName: 'Li', creatorType: 'author' },
        { firstName: 'Haijun', lastName: 'Zhang', creatorType: 'author' },
      ],
      tags: [{ tag: 'MADDPG', type: 1 }],
      collections: opts.collections ?? [],
      relations: {},
    },
  }
}

function attachment(key, filename, opts = {}) {
  return {
    key,
    version: 357,
    data: {
      key,
      version: 357,
      itemType: 'attachment',
      title: opts.title ?? filename.replace(/\.pdf$/i, ''),
      parentItem: opts.parentItem ?? '4Y54EMHP',
      linkMode: opts.linkMode ?? 'imported_file',
      contentType: 'application/pdf',
      filename,
      mtime: 1796959330642,
      md5: '0e643f6ec8cddd297ccd6dd57',
    },
  }
}

/* ---------------- mock 本地 API ---------------- */

/** 起一个 mock Zotero；routes 可整表替换，用于测 403 / 各类形状。 */
async function withZotero(routes, fn) {
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const handler = routes[url.pathname]
    if (!handler) {
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end('not found')
      return
    }
    handler(req, res, url)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const old = process.env.DPR_ZOTERO_BASE
  process.env.DPR_ZOTERO_BASE = `http://127.0.0.1:${port}/api`
  try {
    return await fn({ port })
  } finally {
    if (old === undefined) delete process.env.DPR_ZOTERO_BASE
    else process.env.DPR_ZOTERO_BASE = old
    await new Promise((r) => server.close(r))
  }
}

const ZOTERO_HEADERS = {
  'content-type': 'text/plain',
  'x-zotero-version': '10.0.10',
  'zotero-api-version': '3',
  'zotero-schema-version': '44',
  'zotero-server-id': 'Z9AtJIFRE88M',
}

function okJson(res, body) {
  res.writeHead(200, { ...ZOTERO_HEADERS, 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

/* ---------------- 状态探测 ---------------- */

test('Z1 状态探测：正常 / 403 未开启 / 未运行，三种情况都必须给可操作提示', async () => {
  // 正常
  await withZotero({ '/api/': (req, res) => { res.writeHead(200, ZOTERO_HEADERS); res.end('Nothing to see here.') } }, async () => {
    const st = await probeZotero()
    assert.equal(st.available, true)
    assert.equal(st.version, '10.0.10')
    assert.equal(st.schemaVersion, '44')
    assert.equal(st.serverId, 'Z9AtJIFRE88M')
  })

  // 403：开关没开 —— 不能说成「Zotero 没数据」
  await withZotero({ '/api/': (req, res) => { res.writeHead(403, ZOTERO_HEADERS); res.end('Local API is not enabled') } }, async () => {
    const st = await probeZotero()
    assert.equal(st.available, false)
    assert.equal(st.code, 'local-api-disabled')
    assert.match(st.error, /设置 → 高级/)
    assert.equal(st.version, '10.0.10', '403 响应仍应带出版本，方便用户确认装的是哪个 Zotero')
  })

  // 未运行：指向已关闭端口
  const old = process.env.DPR_ZOTERO_BASE
  process.env.DPR_ZOTERO_BASE = 'http://127.0.0.1:1/api'
  try {
    const st = await probeZotero()
    assert.equal(st.available, false)
    assert.equal(st.code, 'not-running')
    assert.match(st.error, /启动 Zotero/)
  } finally {
    if (old === undefined) delete process.env.DPR_ZOTERO_BASE
    else process.env.DPR_ZOTERO_BASE = old
  }
})

test('Z1b 403 时 listCollections 必须抛 local-api-disabled，而不是回空数组', async () => {
  await withZotero({ '/api/users/0/collections': (req, res) => { res.writeHead(403, ZOTERO_HEADERS); res.end('Local API is not enabled') } }, async () => {
    await assert.rejects(() => listCollections(), (err) => {
      assert.ok(err instanceof ZoteroError)
      assert.equal(err.code, 'local-api-disabled')
      assert.match(err.message, new RegExp(ZOTERO_DISABLED_HINT.slice(0, 12)))
      return true
    })
  })
})

/* ---------------- 路径与命名 ---------------- */

test('Z2 file:// → 本地路径：盘符、空格、中文、百分号编码都要还原', () => {
  const localPath = join(tmpdir(), '测试 100%.pdf')
  assert.equal(fileUrlToPath(pathToFileURL(localPath).href), localPath)
  // Zotero 返回本机文件路径；用该平台对应的 URL 格式验证盘符与百分号解码。
  const encodedName = 'Li%20%E7%AD%89%20100%25.pdf'
  if (process.platform === 'win32') {
    assert.equal(fileUrlToPath(`file:///E:/zotero/storage/${encodedName}`), 'E:\\zotero\\storage\\Li 等 100%.pdf')
  } else {
    assert.equal(fileUrlToPath(`file:///zotero/storage/${encodedName}`), '/zotero/storage/Li 等 100%.pdf')
  }
  assert.throws(() => fileUrlToPath('https://example.com/a.pdf'), /不是本地文件 URL/)
})

test('Z3 文件名清洗：非法字符/尾点/保留名/超长/空串', () => {
  assert.equal(sanitizeSegment('A/B:C*D?E"F<G>H|I', 'x'), 'A B C D E F G H I')
  assert.equal(sanitizeSegment('  Title.  ', 'x'), 'Title')
  assert.equal(sanitizeSegment('CON', 'x'), '_CON')
  assert.equal(sanitizeSegment('...', 'fallback'), 'fallback')
  assert.equal(sanitizeSegment('', 'fallback'), 'fallback')
  const long = 'x'.repeat(300)
  assert.equal(sanitizeSegment(long, 'f', 120).length, 120)
  // 中文与空格原样保留
  assert.equal(sanitizeSegment('多智能体 DRL 的资源分配', 'x'), '多智能体 DRL 的资源分配')
})

test('Z4 集合树 → 专题路径：嵌套、同名兄弟去重、深度上限', () => {
  const cols = [
    { key: 'A1', name: '每周阅读', parentKey: null },
    { key: 'A2', name: '2026', parentKey: 'A1' },
    { key: 'B1', name: '每周阅读', parentKey: null }, // 同名顶级集合
    { key: 'B2', name: '2026', parentKey: 'B1' },
    { key: 'C1', name: '深层', parentKey: 'A2' },
  ].map((c) => ({ ...c, numItems: 0, numCollections: 0 }))
  const map = collectionTopicPaths(cols)
  assert.equal(map.get('A1'), '每周阅读')
  assert.equal(map.get('A2'), '每周阅读/2026')
  assert.notEqual(map.get('B1'), map.get('A1'), '同名集合必须落成不同专题目录，否则导入会互相覆盖')
  assert.equal(map.get('B2'), `${map.get('B1')}/2026`, '子集合跟随消歧后的父路径')
  assert.equal(map.get('C1'), '每周阅读/2026/深层')

  // 深度上限：超过 maxDepth 只保留尾部
  const deep = []
  let parent = null
  for (let i = 0; i < 5; i++) {
    deep.push({ key: `K${i}`, name: `L${i}`, parentKey: parent, numItems: 0, numCollections: 0 })
    parent = `K${i}`
  }
  const deepMap = collectionTopicPaths(deep, 2)
  assert.equal(deepMap.get('K4'), 'L3/L4')
})

test('Z5 论文名：标题优先；标题清洗成空则回退「作者 - 年份」；再空回退 key', () => {
  const it = normalizeItem(item('4Y54EMHP', 'Multi-Agent DRL for Resource Allocation'))
  assert.ok(it)
  assert.equal(paperNameFor(it), 'Multi-Agent DRL for Resource Allocation')

  const weird = normalizeItem(item('AAAA1111', '///', { date: '2024-05' }))
  assert.ok(weird)
  assert.equal(paperNameFor(weird), 'Li - 2024', '标题清洗为空时回退第一作者姓氏 + 年份')

  const noCreator = normalizeItem({
    key: 'BBBB2222',
    version: 1,
    data: { title: '...', itemType: 'document', creators: [], date: '', collections: [] },
  })
  assert.ok(noCreator)
  assert.equal(paperNameFor(noCreator), 'Zotero-BBBB2222')
})

/* ---------------- 附件选择 ---------------- */

test('Z6 主附件：优先 links.attachment；跳过 -zh/-en/-dual 变体（别把译文当原文）', async () => {
  const parent = normalizeItem(item('4Y54EMHP', 'Paper', { attachmentKey: 'ZXIPR9CL' }))
  assert.ok(parent)
  assert.equal(parent.attachment?.key, 'ZXIPR9CL')

  const routes = {
    '/api/users/0/items/4Y54EMHP/children': (req, res) =>
      okJson(res, [
        attachment('PYHKVPCG', 'Paper-zh.pdf', { linkMode: 'imported_file' }),
        attachment('ZXIPR9CL', 'Paper.pdf', { linkMode: 'imported_url' }),
      ]),
  }
  await withZotero(routes, async () => {
    const picked = await pickPdfAttachment(parent)
    assert.equal(picked?.key, 'ZXIPR9CL', '有 -zh 变体时必须选中原文 PDF')
    assert.equal(picked?.filename, 'Paper.pdf')
  })

  // 只有变体 → 不导入（宁可不导，也别把中文对照版当原文塞进库）
  await withZotero(
    { '/api/users/0/items/4Y54EMHP/children': (req, res) => okJson(res, [attachment('PYHKVPCG', 'Paper-zh.pdf')]) },
    async () => {
      assert.equal(await pickPdfAttachment({ ...parent, attachment: null }), null)
    },
  )
})

test('Z7 /file 302 → Location → 磁盘路径；404 如实报 file-missing', async () => {
  const target = join(tmpdir(), 'Zotero storage', '论文 100%.pdf')
  await withZotero(
    {
      '/api/users/0/items/ZXIPR9CL/file': (req, res) => {
        res.writeHead(302, { location: pathToFileURL(target).href })
        res.end()
      },
    },
    async () => {
      assert.equal(await resolveAttachmentPath('ZXIPR9CL'), target)
    },
  )

  await withZotero(
    { '/api/users/0/items/ZXIPR9CL/file': (req, res) => { res.writeHead(404, ZOTERO_HEADERS); res.end('not found') } },
    async () => {
      await assert.rejects(() => resolveAttachmentPath('ZXIPR9CL'), (e) => {
        assert.equal(e.code, 'file-missing')
        assert.match(e.message, /没有本地文件/)
        return true
      })
    },
  )
})

/* ---------------- 规划与端到端导入 ---------------- */

test('Z8 planImport：无 PDF / 已存在 / 多集合重复条目都要如实跳过', () => {
  const a = normalizeItem(item('ITEM0001', 'Paper A', { collections: ['C1'] }))
  const b = normalizeItem(item('ITEM0002', 'Paper B', { collections: ['C1'] }))
  const c = normalizeItem(item('ITEM0003', 'Paper C', { collections: ['C2'] }))
  assert.ok(a && b && c)
  const topicPaths = new Map([
    ['C1', '专题一'],
    ['C2', '专题二'],
  ])
  const attachments = new Map([
    ['ITEM0001', { key: 'ATT00001', filename: 'a.pdf', linkMode: 'imported_file' }],
    ['ITEM0003', { key: 'ATT00003', filename: 'c.pdf', linkMode: 'imported_file' }],
  ])
  const plan = planImport({
    itemsByCollection: [
      { collectionKey: 'C1', items: [a, b] },
      { collectionKey: 'C2', items: [a, c] }, // a 同时在两个集合
    ],
    topicPaths,
    existsPaper: (topic, name) => topic === '专题二' && name === 'Paper C',
    unresolvedAttachments: attachments,
  })
  assert.deepEqual(plan.entries.map((e) => [e.topicPath, e.paperName]), [['专题一', 'Paper A']])
  const codes = plan.skipped.map((s) => s.code).sort()
  assert.deepEqual(codes, ['duplicate-item', 'exists', 'no-pdf'])
})

test('Z9 importFromZotero 端到端：复制并重命名 PDF、写溯源 sidecar、变体不导入', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dpr-zotero-'))
  const storage = join(root, 'zotero-storage')
  mkdirSync(storage, { recursive: true })
  const srcPdf = join(storage, 'Paper original.pdf')
  writeFileSync(srcPdf, PDF_BYTES)
  const dataDir = join(root, 'library')
  mkdirSync(dataDir, { recursive: true })

  const routes = {
    '/api/': (req, res) => { res.writeHead(200, ZOTERO_HEADERS); res.end('Nothing to see here.') },
    '/api/users/0/collections': (req, res) =>
      okJson(res, [collection('C1', '每周阅读', false, 1, 0)]),
    '/api/users/0/collections/C1/items/top': (req, res) =>
      okJson(res, [item('ITEM0001', 'Multi-Agent DRL for Resource Allocation', { attachmentKey: 'ZXIPR9CL', collections: ['C1'] })]),
    '/api/users/0/items/ITEM0001/children': (req, res) =>
      okJson(res, [attachment('PYHKVPCG', 'Multi-Agent DRL-zh.pdf'), attachment('ZXIPR9CL', 'Multi-Agent DRL.pdf')]),
    '/api/users/0/items/ZXIPR9CL/file': (req, res) => {
      res.writeHead(302, { location: pathToFileURL(srcPdf).href })
      res.end()
    },
  }
  try {
    await withZotero(routes, async () => {
      const result = await importFromZotero({
        rootDir: dataDir,
        mode: 'copy',
        existsPaper: (topic, name) => existsSync(join(dataDir, ...topic.split('/'), name)),
      })
      assert.equal(result.errors.length, 0, JSON.stringify(result.errors))
      assert.equal(result.imported.length, 1)
      const paperDir = join(dataDir, '每周阅读', 'Multi-Agent DRL for Resource Allocation')
      assert.ok(existsSync(join(paperDir, 'Multi-Agent DRL for Resource Allocation.pdf')), 'PDF 必须按论文标题重命名')
      const sidecar = JSON.parse(
        readFileSync(join(paperDir, 'Multi-Agent DRL for Resource Allocation.zotero.json'), 'utf8'),
      )
      assert.equal(sidecar.source, 'zotero')
      assert.equal(sidecar.itemKey, 'ITEM0001')
      assert.equal(sidecar.attachmentKey, 'ZXIPR9CL', 'sidecar 必须记主附件 key（不是 -zh 变体）')
      assert.equal(sidecar.doi, '10.1109/TWC.2022.3231379')
    })

    // 再导一次：已存在 → 跳过，不覆盖
    await withZotero(routes, async () => {
      const again = await importFromZotero({
        rootDir: dataDir,
        mode: 'copy',
        existsPaper: (topic, name) => existsSync(join(dataDir, ...topic.split('/'), name)),
      })
      assert.equal(again.imported.length, 0)
      assert.equal(again.skipped[0]?.code, 'exists')
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Z10 导入遇 403：整批失败并抛 local-api-disabled（不能假装导入了 0 篇）', async () => {
  await withZotero({ '/api/users/0/collections': (req, res) => { res.writeHead(403, ZOTERO_HEADERS); res.end('Local API is not enabled') } }, async () => {
    await assert.rejects(
      () => importFromZotero({ rootDir: mkdtempSync(join(tmpdir(), 'dpr-zotero-403-')), existsPaper: () => false }),
      (e) => e instanceof ZoteroError && e.code === 'local-api-disabled',
    )
  })
})

test('Z11 空集合列表 ≠ 未传：只勾「未分类」时不得把整个库导进来', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dpr-zotero-unfiled-'))
  const storage = join(root, 'zotero-storage')
  mkdirSync(storage, { recursive: true })
  const srcPdf = join(storage, 'U.pdf')
  writeFileSync(srcPdf, PDF_BYTES)
  const dataDir = join(root, 'library')
  mkdirSync(dataDir, { recursive: true })

  const unfiledItem = item('UNF00001', 'Unfiled Paper', { collections: [], attachmentKey: 'ATT00001' })
  const filedItem = item('FIL00001', 'Filed Paper', { collections: ['C1'], attachmentKey: 'ATT00002' })
  const routes = {
    '/api/users/0/collections': (req, res) => okJson(res, [collection('C1', '每周阅读', false, 1, 0)]),
    '/api/users/0/items/top': (req, res) => okJson(res, [unfiledItem, filedItem]),
    '/api/users/0/items/UNF00001/children': (req, res) => okJson(res, [attachment('ATT00001', 'U.pdf', { parentItem: 'UNF00001' })]),
    '/api/users/0/items/ATT00001/file': (req, res) => {
      res.writeHead(302, { location: pathToFileURL(srcPdf).href })
      res.end()
    },
  }
  try {
    await withZotero(routes, async () => {
      const result = await importFromZotero({
        rootDir: dataDir,
        mode: 'copy',
        collections: [], // 显式「一个集合都不选」
        includeUnfiled: true,
        existsPaper: () => false,
      })
      assert.deepEqual(result.imported.map((x) => x.name), ['Unfiled Paper'], '空集合数组时只能导未分类，绝不能回落成「全部集合」')
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('导入区分独立 PDF、仅有译文的条目和附件接口失败', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dpr-zotero-pick-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'original.pdf')
  writeFileSync(source, PDF_BYTES)
  const routes = {
    '/api/users/0/collections': (_req, res) => okJson(res, []),
    '/api/users/0/items/top': (_req, res) => okJson(res, [
      attachment('STANDPDF', 'Standalone.pdf', { title: 'Standalone.pdf' }),
      item('ONLYTRAN', 'Only translation', { attachmentKey: 'TRANSPDF' }),
      item('FAILITEM', 'Failed lookup', { attachmentKey: 'STANDPDF' }),
    ]),
    '/api/users/0/items/ONLYTRAN/children': (_req, res) => okJson(res, [attachment('TRANSPDF', 'Original-dual.pdf')]),
    '/api/users/0/items/FAILITEM/children': (_req, res) => { res.writeHead(500); res.end() },
    '/api/users/0/items/STANDPDF/file': (_req, res) => { res.writeHead(302, { location: pathToFileURL(source).href }); res.end() },
  }
  await withZotero(routes, async () => {
    const progress = []
    const result = await importFromZotero({
      rootDir: join(root, 'library'), collections: [], includeUnfiled: true,
      existsPaper: () => false, onProgress: (p) => progress.push(p),
    })
    assert.deepEqual(result.imported.map((x) => x.name), ['Standalone'])
    assert.deepEqual(result.skipped.map((x) => [x.title, x.code]), [['Only translation', 'no-pdf']])
    assert.equal(result.errors.length, 1)
    assert.equal(result.errors[0].title, 'Failed lookup')
    assert.match(result.errors[0].message, /HTTP 500/)
    assert.deepEqual(progress.filter((p) => p.phase === 'collect').map(({ done, total }) => [done, total]), [[0, 3], [1, 3], [2, 3]])
  })
})

test('导入拒绝论文祖先与专题符号链接，并保留已有平铺产物', async (t) => {
  const { symlinkSync } = await import('node:fs')
  const root = mkdtempSync(join(tmpdir(), 'dpr-zotero-layout-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const library = join(root, 'library')
  const external = join(root, 'external')
  const paper = join(library, 'Topic', 'Existing')
  mkdirSync(paper, { recursive: true })
  mkdirSync(external)
  const source = join(paper, 'Existing.pdf')
  writeFileSync(source, PDF_BYTES)
  writeFileSync(join(library, 'Topic', 'Flat.notes.json'), '[]')
  symlinkSync(external, join(library, 'Linked'), process.platform === 'win32' ? 'junction' : 'dir')
  const routes = {
    '/api/users/0/collections': (_req, res) => okJson(res, [
      collection('A', 'Topic'), collection('B', 'Existing', 'A'), collection('C', 'Linked'),
    ]),
    '/api/users/0/collections/A/items/top': (_req, res) => okJson(res, [attachment('PDFONE01', 'Flat.pdf')]),
    '/api/users/0/collections/B/items/top': (_req, res) => okJson(res, [attachment('PDFTWO02', 'New.pdf')]),
    '/api/users/0/collections/C/items/top': (_req, res) => okJson(res, [attachment('PDFTHR03', 'New.pdf')]),
  }
  for (const key of ['PDFONE01', 'PDFTWO02', 'PDFTHR03']) {
    routes[`/api/users/0/items/${key}/file`] = (_req, res) => { res.writeHead(302, { location: pathToFileURL(source).href }); res.end() }
  }
  await withZotero(routes, async () => {
    const result = await importFromZotero({ rootDir: library, existsPaper: () => false })
    assert.deepEqual(result.imported, [])
    assert.deepEqual(result.skipped.map((x) => x.code), ['exists'])
    assert.equal(result.errors.length, 2)
    assert.match(result.errors[0].message, /现有论文冲突/)
    assert.match(result.errors[1].message, /不是普通目录/)
    assert.equal(readFileSync(join(library, 'Topic', 'Flat.notes.json'), 'utf8'), '[]')
    assert.equal(existsSync(join(library, 'Topic', 'Flat')), false)
    assert.equal(existsSync(join(paper, 'New')), false)
    assert.equal(existsSync(join(external, 'New')), false)
  })
})

test('并发导入请求只占用一个任务槽，遗漏选择不会导入整个库', { timeout: 10_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dpr-zotero-route-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  let route
  registerRoutes({
    webServer: { register: (r) => { route = r; return () => {} } },
    connection: { requestRejection: () => undefined },
    sessionController: {}, workspaceController: {}, workspaceRegistry: {},
    effect: (fn) => fn(),
  }, { dataDir: root })

  let entered
  let remaining = 0
  const server = createServer((req, res) => {
    route.handler(req, res)
    if (remaining && --remaining === 0) entered()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const endpoint = `http://127.0.0.1:${server.address().port}/paper-reader/api/zotero/import`
  const missing = await fetch(endpoint, { method: 'POST', body: '{}' })
  assert.equal(missing.status, 400)
  await missing.text()
  const release = Promise.withResolvers()
  const requested = Promise.withResolvers()
  await withZotero({
    '/api/users/0/collections': (_req, res) => {
      requested.resolve()
      void release.promise.then(() => okJson(res, []))
    },
    '/api/users/0/items/top': (_req, res) => okJson(res, []),
  }, async () => {
    const arrived = new Promise((resolve) => { entered = resolve; remaining = 2 })
    const open = () => {
      let req
      const response = new Promise((resolve, reject) => {
        req = request(endpoint, { method: 'POST' }, async (res) => {
          let raw = ''
          for await (const chunk of res) raw += chunk
          resolve({ status: res.statusCode, body: JSON.parse(raw) })
        })
        req.on('error', reject)
        req.write('{')
      })
      return { finish: () => req.end('"collections":[],"includeUnfiled":true}'), response }
    }
    const first = open()
    const second = open()
    await arrived
    first.finish()
    second.finish()
    try {
      const results = await Promise.all([first.response, second.response])
      const accepted = results.find((r) => r.status === 200)
      assert.equal(results.find((r) => r.status === 409)?.body.code, 'busy')
      assert.equal(accepted?.body.job.running, true)
      await requested.promise
      const migration = await fetch(new URL('../library/migrate', endpoint), {
        method: 'POST', body: JSON.stringify({ confirm: 'migrate-library' }),
      })
      assert.equal(migration.status, 409)
      assert.equal((await migration.json()).code, 'busy')
    } finally { release.resolve() }
    for (let i = 0; i < 100; i++) {
      const state = await (await fetch(endpoint)).json()
      if (!state.running) {
        assert.equal(state.phase, 'done')
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.fail('导入任务未结束')
  })
})

test('引用和尚未复制的文献可离线改名、移动、删除、清空和恢复', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dpr-zotero-management-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'Target'))
  for (const mode of ['reference', 'lazy']) {
    const dir = join(root, 'Source', mode)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${mode}.zotero.json`), JSON.stringify({ source: 'zotero', mode, itemKey: mode, attachmentKey: 'ABSENT' }))
    writeFileSync(join(dir, `${mode}.notes.json`), '[]')
    const name = `renamed-${mode}`
    renamePaper(root, 'Source', mode, name)
    movePaper(root, 'Source', name, 'Target')
    deletePaper(root, 'Target', name)
    const deleted = listTrash(root).items.find((entry) => entry.name === name)
    assert.ok(deleted && deleted.blocked === null, '未落地 PDF 的论文应当能恢复')
    restoreTrashItem(root, deleted.id)
    assert.equal(readZoteroSidecarAt(join(root, 'Target', name), name)?.mode, mode)
    assert.equal(readFileSync(join(root, 'Target', name, `${name}.notes.json`), 'utf8'), '[]')
  }
  clearTopic(root, 'Target')
  assert.equal(existsSync(join(root, 'Target')), false)
  const deleted = listTrash(root).items.filter((entry) => entry.kind === 'paper')
  assert.equal(deleted.length, 2)
  for (const entry of deleted) {
    assert.equal(entry.blocked, null)
    restoreTrashItem(root, entry.id)
    assert.equal(existsSync(join(root, 'Target', entry.name, `${entry.name}.pdf`)), false)
  }
  assert.equal(listPapers(root, 'Target').length, 2)
})

test('Z12 客户端接线守卫：文献库头部图标 → 弹窗，检测/集合/导入/进度都在，且中英文案齐全', async () => {
  const { readFileSync } = await import('node:fs')
  const { dirname: d, join: j } = await import('node:path')
  const { fileURLToPath: f } = await import('node:url')
  const root = d(f(import.meta.url))
  const client = readFileSync(j(root, '..', 'lib', 'client.js'), 'utf8')

  // 入口：文献库头部按钮（显式点击才打开弹窗）
  assert.match(client, /'data-dpr-zotero-btn'/, '文献库头部必须有 Zotero 导入图标')
  assert.match(client, /onClick: \(\) => setZoteroOpen\(true\)/, '图标点击必须打开弹窗')
  assert.match(client, /zoteroOpen && createPortal\(\s*h\(ZoteroDialog/, '弹窗必须是 portal 挂 body（避免被侧栏裁剪）')

  // 弹窗能力：检测 → 集合 → 导入 → 进度
  assert.match(client, /function ZoteroDialog\(/, '必须有导入弹窗组件')
  assert.match(client, /api\('\/zotero\/status'\)/, '弹窗打开时必须检测 Zotero 状态')
  assert.match(client, /api\('\/zotero\/collections'\)/, '可用时必须列出集合供勾选')
  assert.match(client, /api\('\/zotero\/import'\)/, '必须能查询导入进度')
  assert.match(client, /method: 'POST'/, '必须能发起导入')
  assert.match(client, /onCancel: \(e\) => \{ e\.preventDefault\(\); close\(\) \}/, 'Esc 必须经过与关闭按钮相同的判断')
  assert.match(client, /const locked = running \|\| busy === 'import'[\s\S]*const close = \(\) => \{ if \(!locked\) onClose\(\) \}/)

  // 不能导入时的可操作指引（两步：运行 Zotero + 开本地 API）
  assert.match(client, /zoteroStepRun/, '必须提示先启动 Zotero')
  assert.match(client, /zoteroStepEnable/, '必须提示开启「允许其他应用程序通信」')
  assert.match(client, /zoteroRetry/, '必须能重新检测')

  // i18n：中英两份都要有入口/弹窗文案，避免英文界面出现硬编码中文或空串
  for (const key of ['zoteroEntry', 'zoteroDlgTitle', 'zoteroCannot', 'zoteroReady', 'zoteroImportDoneCounts']) {
    const hits = client.match(new RegExp(`${key}:`, 'g')) || []
    assert.ok(hits.length >= 2, `i18n 键 ${key} 必须中英各一份`)
  }

  // 导入方式：设置里三选一（默认引用），弹窗里显示当前方式
  assert.match(client, /'data-dpr-zotero-mode'/, '设置卡片必须有导入方式选择')
  for (const v of ['reference', 'lazy', 'copy']) {
    assert.match(client, new RegExp(`value: '${v}'`), `导入方式必须包含 ${v} 选项`)
  }
  assert.match(client, /zoteroModeLine/, '导入弹窗要显示当前导入方式')
  for (const key of ['setZoteroModeRef', 'setZoteroModeLazy', 'setZoteroModeCopy']) {
    const hits = client.match(new RegExp(`${key}:`, 'g')) || []
    assert.ok(hits.length >= 2, `i18n 键 ${key} 必须中英各一份`)
  }
})

/* ---------------- 导入方式：reference（默认）/ lazy / copy ---------------- */

test('Z13 导入方式配置：默认 reference、取值校验、落盘往返', async () => {
  assert.deepEqual(sanitizeZoteroConfig(undefined), { importMode: 'reference' }, '默认必须是「只引用」（用户指定 A 为默认）')
  assert.deepEqual(sanitizeZoteroConfig({ importMode: 'lazy' }), { importMode: 'lazy' })
  assert.deepEqual(sanitizeZoteroConfig({ importMode: 'bogus' }), { importMode: 'reference' }, '脏值回落默认，不阻断导入')

  const home = mkdtempSync(join(tmpdir(), 'dpr-zotero-cfg-'))
  try {
    assert.deepEqual(await readZoteroConfig(home), { importMode: 'reference' }, '没有配置文件时默认引用')
    assert.deepEqual(await writeZoteroConfig({ importMode: 'lazy' }, home), { importMode: 'lazy' })
    assert.deepEqual(await readZoteroConfig(home), { importMode: 'lazy' })
    await assert.rejects(() => writeZoteroConfig({ importMode: 'copyy' }, home), /导入方式/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

/** 起一套「1 集合 / 1 条带 PDF 条目」的 mock，返回源 PDF 路径。 */
async function withZoteroLibrary(fn, opts = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dpr-zotero-lib-'))
  const storage = join(root, 'zotero-storage')
  mkdirSync(storage, { recursive: true })
  const srcPdf = join(storage, 'Paper original.pdf')
  writeFileSync(srcPdf, PDF_BYTES)
  const dataDir = join(root, 'library')
  mkdirSync(dataDir, { recursive: true })
  const attKey = opts.attKey ?? 'ZXIPR9CL'
  const routes = {
    '/api/users/0/collections': (req, res) => okJson(res, [collection('C1', '每周阅读', false, 1, 0)]),
    '/api/users/0/collections/C1/items/top': (req, res) =>
      okJson(res, [item('ITEM0001', 'Multi-Agent DRL for Resource Allocation', { attachmentKey: attKey, collections: ['C1'] })]),
    '/api/users/0/items/ITEM0001/children': (req, res) => okJson(res, [attachment(attKey, 'Paper.pdf')]),
    [`/api/users/0/items/${attKey}/file`]: (req, res) => {
      res.writeHead(302, { location: pathToFileURL(opts.filePath ?? srcPdf).href })
      res.end()
    },
  }
  try {
    return await withZotero(routes, () => fn({ root, dataDir, srcPdf, attKey }))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('Z14 引用模式导入：不复制 PDF，只落 sidecar；论文仍被列表/解析认到', async () => {
  await withZoteroLibrary(async ({ dataDir, srcPdf }) => {
    const result = await importFromZotero({
      rootDir: dataDir,
      mode: 'reference',
      existsPaper: (topic, name) => existsSync(join(dataDir, ...topic.split('/'), name)),
    })
    assert.equal(result.errors.length, 0, JSON.stringify(result.errors))
    assert.equal(result.imported.length, 1)
    const paperDir = join(dataDir, '每周阅读', 'Multi-Agent DRL for Resource Allocation')
    assert.equal(existsSync(join(paperDir, 'Multi-Agent DRL for Resource Allocation.pdf')), false, '引用模式不得复制 PDF')
    const info = readZoteroSidecarAt(paperDir, 'Multi-Agent DRL for Resource Allocation')
    assert.equal(info?.mode, 'reference')
    assert.equal(info?.attachmentKey, 'ZXIPR9CL')
    assert.equal(info?.lastPath, srcPdf, 'sidecar 必须记住本次解析到的真实路径（Zotero 关着也能读）')
    assert.equal(isPaperDir(paperDir), true, '有 sidecar 的目录必须被认作论文目录')
    assert.ok(listPapers(dataDir).some((p) => p.name === 'Multi-Agent DRL for Resource Allocation'))

    // 解析出的 ref：虚拟 pdfPath 在库里，pdfSource 指向 Zotero 文件
    const ref = resolvePaper(dataDir, { topic: '每周阅读', name: 'Multi-Agent DRL for Resource Allocation' })
    assert.ok(ref.pdfPath.startsWith(dataDir), '产物路径必须仍在文献库内（绝不写进 Zotero）')
    assert.equal(ref.pdfSource, srcPdf)
    assert.equal(await ensurePaperPdf(ref), srcPdf)
  })
})

test('Z15 惰性模式：导入不复制，首次 ensure 才复制进库；之后纯本地', async () => {
  await withZoteroLibrary(async ({ dataDir, srcPdf }) => {
    await importFromZotero({
      rootDir: dataDir,
      mode: 'lazy',
      existsPaper: () => false,
    })
    const paperDir = join(dataDir, '每周阅读', 'Multi-Agent DRL for Resource Allocation')
    const pdfName = 'Multi-Agent DRL for Resource Allocation.pdf'
    assert.equal(existsSync(join(paperDir, pdfName)), false, '惰性模式导入时不得复制')
    const ref = paperRefFor(dataDir, '每周阅读', 'Multi-Agent DRL for Resource Allocation')
    assert.equal(await ensurePaperPdf(ref), join(paperDir, pdfName), '首次使用必须复制进文献库')
    assert.equal(existsSync(join(paperDir, pdfName)), true)
    assert.equal(readZoteroSidecarAt(paperDir, 'Multi-Agent DRL for Resource Allocation')?.mode, 'lazy')
    // 复制后不再依赖 Zotero：即使把源文件删掉也能读
    rmSync(srcPdf, { force: true })
    assert.equal(await ensurePaperPdf(paperRefFor(dataDir, '每周阅读', 'Multi-Agent DRL for Resource Allocation')), join(paperDir, pdfName))
  })
})

test('Z16 引用模式路径失效：lastPath 没了就按附件 key 现解析并回写；复制模式缺 PDF 如实报错', async () => {
  const moved = mkdtempSync(join(tmpdir(), 'dpr-zotero-moved-'))
  const movedPdf = join(moved, 'Paper moved.pdf')
  writeFileSync(movedPdf, PDF_BYTES)
  try {
    await withZoteroLibrary(async ({ dataDir }) => {
      await importFromZotero({ rootDir: dataDir, mode: 'reference', existsPaper: () => false })
      const paperDir = join(dataDir, '每周阅读', 'Multi-Agent DRL for Resource Allocation')
      const sidecarPath = join(paperDir, 'Multi-Agent DRL for Resource Allocation.zotero.json')
      // 模拟 Zotero 换了文件：侧车里的 lastPath 已失效（指向不存在的路径）
      const sidecar = JSON.parse(readFileSync(sidecarPath, 'utf8'))
      sidecar.lastPath = join(paperDir, 'gone.pdf')
      writeFileSync(sidecarPath, JSON.stringify(sidecar, null, 2))
      const ref = paperRefFor(dataDir, '每周阅读', 'Multi-Agent DRL for Resource Allocation')
      assert.equal(ref.pdfSource, undefined, '旧路径失效时 ref 不应带出坏路径')
      // resolveAttachmentPath 仍走 mock（file 路由指向 movedPdf）
      const resolved = await ensurePaperPdf(ref)
      assert.equal(resolved, movedPdf)
      assert.equal(readZoteroSidecarAt(paperDir, 'Multi-Agent DRL for Resource Allocation')?.lastPath, movedPdf, '解析成功后要回写 lastPath')
    }, { filePath: movedPdf })
  } finally {
    rmSync(moved, { recursive: true, force: true })
  }

  // 复制模式目录缺 PDF：不能静默当成可读
  const dataDir = mkdtempSync(join(tmpdir(), 'dpr-zotero-broken-'))
  try {
    const dir = join(dataDir, 'T', 'P')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'P.zotero.json'),
      JSON.stringify({ v: 1, source: 'zotero', mode: 'copy', itemKey: 'I', attachmentKey: 'A' }),
    )
    await assert.rejects(() => ensurePaperPdf(paperRefFor(dataDir, 'T', 'P')), (e) => {
      assert.ok(e instanceof ZoteroError)
      assert.match(e.message, /PDF/)
      return true
    })
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('Z17 引用与惰性复制拒绝非 PDF 文件，即使侧车中的路径存在', async () => {
  const data = mkdtempSync(join(tmpdir(), 'dpr-zotero-invalid-'))
  try {
    const lastPath = join(data, 'invalid.pdf')
    writeFileSync(lastPath, 'not a PDF')
    for (const mode of ['reference', 'lazy']) {
      const dir = join(data, 'Library', mode)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, mode + '.zotero.json'), JSON.stringify({ source: 'zotero', itemKey: 'X', mode, lastPath }))
      const ref = paperRefFor(data, 'Library', mode)
      assert.equal(ref.pdfSource, undefined)
      await assert.rejects(ensurePaperPdf(ref), { code: 'bad-response' })
      assert.equal(existsSync(ref.pdfPath), false)
    }
  } finally { rmSync(data, { recursive: true, force: true }) }
})

test('详细导入保留集合关系、文字笔记、主 PDF 标注原件、附加 PDF 与无原文条目', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dpr-zotero-details-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const src = join(root, 'original.pdf')
  writeFileSync(src, PDF_BYTES)
  const link = (_, res) => {
    res.writeHead(302, { location: pathToFileURL(src).href })
    res.end()
  }
  const main = item('ITEM0001', 'A', { collections: ['C1', 'C2'] })
  main.data.abstractNote = 'Abstract'
  main.data.publicationTitle = 'Journal'
  await withZotero({
    '/api/users/0/collections': (_, res) => okJson(res, [collection('C1', '甲'), collection('C2', '乙')]),
    '/api/users/0/collections/C1/items/top': (_, res) => okJson(res, [main, item('ITEM0002', 'B', { collections: ['C1'] })]),
    '/api/users/0/collections/C2/items/top': (_, res) => okJson(res, [main]),
    '/api/users/0/items/ITEM0001/children': (_, res) => okJson(res, [
      attachment('MAIN0001', 'a.pdf'), attachment('EXTRA001', 'data.pdf'),
      { data: { itemType: 'note', note: '<p>A &amp; B</p>' } },
    ]),
    '/api/users/0/items/ITEM0002/children': (_, res) => okJson(res, []),
    '/api/users/0/items/MAIN0001/children': (_, res) => okJson(res, [
      { data: { itemType: 'annotation', annotationText: 'private-highlight' } },
    ]),
    '/api/users/0/items/MAIN0001/file': link,
    '/api/users/0/items/EXTRA001/file': link,
  }, async () => {
    const rootDir = join(root, 'library')
    const result = await importFromZotero({ rootDir, includeDetails: true, mode: 'copy', existsPaper: () => false })
    assert.deepEqual(result.errors, [])
    assert.equal(result.imported.length, 2)
    const { paperDetails, attachmentFile } = await import('../dist/catalog.js')
    const a = paperDetails(rootDir, { topic: '甲', name: 'A' })
    assert.deepEqual(a.fields.collections, ['甲', '乙'])
    assert.equal(a.fields.venue, 'Journal')
    assert.equal(a.fields.abstract, 'Abstract')
    assert.deepEqual(a.attachments.map(f => f.name), ['data.pdf', 'Zotero.json'])
    assert.match(readFileSync(attachmentFile(rootDir, a.id, a.attachments[1].id).path, 'utf8'), /private-highlight/)
    const notes = readFileSync(join(rootDir, '甲', 'A', 'A.notes.json'), 'utf8')
    assert.doesNotMatch(notes, /private-highlight/)
    assert.equal(JSON.parse(notes).notes[0].body, 'A & B')
    assert.equal(paperDetails(rootDir, { topic: '甲', name: 'B' }).entryOnly, true)
    assert.deepEqual(readFileSync(src), PDF_BYTES)
  })
})
