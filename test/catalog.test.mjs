import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  addAttachment, attachmentFile, byPaperId, catalogIndex, createEntry, createTopic,
  findDuplicates, paperDetails, updateMetadata,
} from '../dist/catalog.js'
import { librarySnapshot } from '../dist/library.js'
import { clearTopic, deletePaper, listTrash, movePaper, renamePaper, restoreTrashItem } from '../dist/library-manage.js'
import { registerRoutes } from '../dist/host.js'
import { registerTools } from '../dist/tools.js'
import { inspectPdf } from '../dist/catalog-tools.js'

const pdf = Buffer.from('%PDF-1.7 paper')
const at = { topic: '方法/图', name: '文献 A' }
const fields = { title: 'Test Paper', doi: 'https://doi.org/10.101/test', arxiv: 'arXiv:123.45v2',
  authors: ['Li, Y.', '王二'], year: '2025', tags: ['图', '图'], collections: ['组会', '毕设'] }

function library(t) {
  const root = mkdtempSync(join(tmpdir(), 'dpr-catalog-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('永久身份跟随无原文条目、附件、改名、跨专题移动、回收/恢复和补挂原文', t => {
  const root = library(t)
  const doc = createEntry(root, at, fields)
  assert.ok(doc.entryOnly)
  assert.deepEqual(doc.fields.tags, ['图'])
  assert.equal(doc.fields.doi, '10.101/test')
  const result = addAttachment(root, doc, 1, '数据.csv', Buffer.from('a,b'), false)
  const file = result.attachments[0].id
  assert.throws(() => addAttachment(root, doc, 2, 'fake.pdf', Buffer.from('bad'), true))
  assert.throws(() => updateMetadata(root, doc, 1, { title: 'old' }), /变动/)
  assert.throws(() => updateMetadata(root, at, 2, fields), /变动/)
  createTopic(root, '新专题')
  renamePaper(root, at.topic, at.name, '新名字')
  movePaper(root, at.topic, '新名字', '新专题')
  const current = { topic: '新专题', name: '新名字' }
  assert.deepEqual(byPaperId(root, doc.id), current)
  deletePaper(root, current.topic, current.name)
  const trash = listTrash(root).items[0]
  assert.equal(trash.blocked, null)
  restoreTrashItem(root, trash.id)
  assert.equal(readFileSync(attachmentFile(root, doc.id, file).path, 'utf8'), 'a,b')
  const updated = addAttachment(root, doc, 2, 'source.pdf', pdf, true)
  assert.equal(updated.entryOnly, false)
  assert.deepEqual(updated.fields.collections, fields.collections)
  assert.equal(paperDetails(root, current).id, doc.id)
  assert.throws(() => addAttachment(root, doc, 3, 'source.pdf', pdf, true), /无原文/)
  clearTopic(root, current.topic)
  restoreTrashItem(root, listTrash(root).items[0].id)
  assert.equal(attachmentFile(root, doc.id, file).name, '数据.csv')
})

test('旧库浏览零写入，首次修改自动分配 ID，损坏的记录和冲突 ID 不覆盖', t => {
  const root = library(t)
  mkdirSync(join(root, 'A'))
  const path = join(root, 'A', 'old.paper.json')
  writeFileSync(join(root, 'A', 'old.pdf'), pdf)
  const sel = { topic: 'A', name: 'old' }
  assert.equal(paperDetails(root, sel).revision, 0)
  assert.equal(existsSync(path), false)
  const first = updateMetadata(root, sel, 0, { authors: ['First'] })
  assert.equal(updateMetadata(root, first, 1, { year: '2025' }).id, first.id)
  const p = paperDetails(root, sel)
  assert.equal(p.legacyAt, 'A/old')
  cpSync(join(root, 'A'), join(root, 'B'), { recursive: true })
  assert.throws(() => updateMetadata(root, p, 1, fields), /重复/)
  assert.ok(catalogIndex(librarySnapshot(root).papers).every(x => x.catalogError))
  writeFileSync(path, '{broken')
  assert.throws(() => updateMetadata(root, sel, 0, fields))
  assert.equal(readFileSync(path, 'utf8'), '{broken')
})

test('查重分开列 DOI、标题、arXiv、同内容 PDF，不动原件', async t => {
  const root = library(t)
  createEntry(root, at, fields, pdf)
  createEntry(root, { ...at, name: 'B' }, { title: 'test  paper', doi: '10.101/TEST', arxiv: '123.45' }, pdf)
  createEntry(root, { ...at, name: 'C' }, {})
  assert.equal((await findDuplicates(root, false)).groups.length, 3)
  const { groups, skipped } = await findDuplicates(root, true)
  assert.equal(groups.length, 4)
  assert.deepEqual(skipped, [at.topic + '/C'])
  assert.equal(librarySnapshot(root).papers.length, 3)
})

function agent(root, hooks) {
  const tools = {}, ctx = {
    tools: { register: t => { tools[t.name] = t } },
    on: (event, handler) => { if (event === 'tools/pre-execute') ctx.gate = handler },
  }
  registerTools(ctx, { dataDir: root }, hooks)
  return { tools, gate: ctx.gate, run: async (name, args) => JSON.parse(await tools[name].execute(args, { signal: AbortSignal.timeout(5000) })) }
}

test('Agent 工具保留拒绝决定，写操作与读取笔记请求许可。检索不返回高亮、路径或摘要', async t => {
  const root = library(t)
  const { gate, run } = agent(root)
  for (const name of ['import_paper', 'read_annotations', 'create_note', 'manage_tags', 'update_paper_metadata', 'move_paper', 'manage_topics']) {
    assert.equal((await gate({ name }, async () => ({ kind: 'allow' }))).kind, 'ask')
    assert.equal((await gate({ name }, async () => ({ kind: 'deny' }))).kind, 'deny')
  }
  await run('manage_topics', { topic: at.topic })
  const { id } = await run('import_paper', { ...at, fields })
  await run('manage_tags', { id, revision: 1, add: ['推荐'], removeCollections: ['毕设'] })
  const result = await run('get_paper_metadata', { query: '2025 推荐 王二', collection: '组会' })
  assert.equal(result.total, 1)
  assert.equal(result.items[0].pdfPath, undefined)
  assert.equal(result.items[0].meta.abstract, undefined)
  assert.deepEqual(result.items[0].meta.collections, ['组会'])
  writeFileSync(join(root, at.topic, at.name, at.name + '.highlights.json'), '"private-highlight"')
  await run('create_note', { id, body: '文字笔记' })
  const notes = await run('read_annotations', { id })
  assert.equal(notes.notes[0].body, '文字笔记')
  assert.doesNotMatch(JSON.stringify(notes), /private-highlight/)
})


async function readerHost(t) {
  const root = library(t)
  let route
  const hooks = {}, sessions = [], workspaces = [], titles = []
  const { run, tools } = agent(root, hooks)
  registerRoutes({
    webServer: { register: r => { route = r; return () => {} } },
    connection: { requestRejection: () => undefined },
    workspaceController: { create: async ({ path }) => {
      workspaces.push(path)
      return { workspace: { workspaceId: 'workspace' }, created: true }
    }, rename: async ({ title }) => { titles.push(title) } },
    sessionController: {
      list: async () => ({ items: sessions }),
      create: async ({ sessionId }) => {
        sessions.push({ sessionId, running: false, blank: false, updatedAt: 123 })
        return { sessionId }
      },
    },
    effect: fn => fn(),
  }, { dataDir: root }, undefined, hooks)
  const server = createServer((req, res) => route.handler(req, res))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const endpoint = 'http://127.0.0.1:' + server.address().port + '/paper-reader/api/'
  const request = async (path, data, status = 200) => {
    const res = await fetch(endpoint + path, data ? { method: 'POST', body: Buffer.isBuffer(data) ? data : JSON.stringify(data) } : {})
    const value = await res.json()
    assert.equal(res.status, status, JSON.stringify(value))
    return value
  }
  const { libraryId } = await request('library')
  return { root, sessions, workspaces, titles, run, tools, endpoint, request, libraryId }
}

test('当前页按窗口、库、论文和会话隔离，检索保留原始引文编号，隐藏和迟到请求不能复活旧页', async t => {
  const { root, request, tools, libraryId, run } = await readerHost(t)
  const { id } = await run('import_paper', { ...at, fields })
  await request('catalog/attachment?' + new URLSearchParams({ libraryId, id, filename: 'main.pdf', primary: 1, revision: 1 }), pdf)
  const { sessionId: session } = await request('sessions/new', at)
  const stem = join(root, at.topic, at.name, at.name)
  const before = 'Page one. Do not expose this.'
  const second = 'Page two. The authors compared two methods.'
  writeFileSync(stem + '.txt', before + '\n\n' + second)
  const current = (sid = session) => tools.search_paper.execute({ query: ':current' }, { agent: { id: sid } })
  const report = (seq, extra = {}, status) => request('reading/page', {
    ...at, view: 'window-1', libraryId, session, seq, page: 2, total: 2, ...extra,
  }, status)
  await assert.rejects(current(), /无法确定/)
  await report(1, { libraryId: 'other' }, 400)
  await report(2, { session: session + '-9-2' }, 409)
  await report(3, { page: 3 }, 400)
  await report(4)
  await assert.rejects(current(), /无法可靠对应/)
  writeFileSync(stem + '.pages.json', JSON.stringify({ pageCount: 2, pages: [
    { page: 1, start: 0, end: before.length },
    { page: 2, start: before.length + 2, end: before.length + 2 + second.length },
  ] }))
  const result = await current()
  assert.deepEqual(result.hits.map(h => [h.page, h.chunk, h.text]), [[2, 2, second]])
  assert.equal(result.embedding.used, false)
  const out = tools.search_paper.output
  assert.match(out.render({}, result)[0].text, /〔引文 2\.1〕/)
  assert.deepEqual(out.presentationMeta({}, result).dprSearch.refs, [[2, 2]])
  await assert.rejects(current(session.replace(/-\d+$/, '-5')), /无法确定/)
  await report(1, { view: 'window-2', page: 1 })
  await assert.rejects(current(), /无法确定/)
  await report(2, { view: 'window-2', page: null })
  assert.equal((await current()).hits[0].page, 2)
  await report(6, { page: null })
  await report(5)
  await assert.rejects(current(), /无法确定/)
  await report(7, { total: 3 })
  await assert.rejects(current(), /无法可靠对应/)
  await report(8)
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + 66000)
  await assert.rejects(current(), /无法确定/)
})

test('路由验证库与版本，附件下载内容一致，注册后新会话随改名移动，运行中不能移动', async t => {
  const { root, sessions, workspaces, titles, run, tools, endpoint, request, libraryId } = await readerHost(t)
  const { id } = await run('import_paper', { ...at, fields })
  await request('catalog/attachment?' + new URLSearchParams({ id, filename: 'old.csv', revision: 1 }), Buffer.from('text'), 409)
  const attach = { libraryId, id, filename: '中文.csv', revision: 1 }
  const doc = await request('catalog/attachment?' + new URLSearchParams(attach), Buffer.from('text'))
  const res = await fetch(endpoint + 'catalog/attachment?' + new URLSearchParams({ libraryId, id, file: doc.attachments[0].id }))
  assert.equal(await res.text(), 'text')
  await request('catalog/attachment?' + new URLSearchParams(attach), Buffer.from('late'), 409)
  assert.equal((await request('library')).papers[0].attachments[0].name, '中文.csv')
  await request('catalog/attachment?' + new URLSearchParams({ ...attach, filename: 'a.pdf', primary: 1, revision: 2 }), pdf)
  const { sessionId } = await request('sessions/new', at)
  assert.deepEqual(titles, ['Test Paper'])
  assert.equal(workspaces[0].split(/[/\\]/).at(-1), id)
  const rename = await request('library/rename-paper', { ...at, to: '改名后' })
  assert.equal(rename.detachedSessions, 0)
  createTopic(root, '新专题')
  sessions[0].running = true
  await assert.rejects(run('move_paper', { id, toTopic: '新专题' }), /无法安全移动/)
  sessions[0].running = false
  await run('move_paper', { id, toTopic: '新专题' })
  const list = await request('sessions?' + new URLSearchParams({ topic: '新专题', name: '改名后' }))
  assert.equal(list.sessions[0].sessionId, sessionId)
  const exec = { agent: { id: sessionId } }
  const active = JSON.parse(await tools.get_paper_metadata.execute({ current: true }, exec))
  assert.deepEqual([active.id, active.topic, active.name], [id, '新专题', '改名后'])
  assert.deepEqual(await tools.study_progress.execute({}, exec), await tools.study_progress.execute({ id }, {}))
  await assert.rejects(tools.study_progress.execute({}, { agent: { id: sessionId.replace('dpr-', 'dps-123456789012-') } }), /位置已改变/)
})

test('首页读取或清理挂起时取消仍立即退出，且只销毁一次', { timeout: 2000 }, async () => {
  for (const phase of ['load', 'read', 'cleanup']) {
    const controller = new AbortController()
    const pending = Promise.withResolvers()
    const started = Promise.withResolvers()
    let destroyed = 0
    const task = {
      get promise() {
        if (phase === 'read') started.resolve()
        return phase === 'read' ? pending.promise : Promise.reject(new Error('invalid PDF'))
      },
      async destroy() {
        destroyed++
        if (phase === 'cleanup') started.resolve()
        await pending.promise
      },
    }
    const result = inspectPdf('fixture.pdf', controller.signal, async () => {
      if (phase === 'load') {
        started.resolve()
        await pending.promise
      }
      return task
    })
    await started.promise
    controller.abort()
    await assert.rejects(result, { name: 'AbortError' })
    pending.resolve()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(destroyed, 1, phase)
  }
})

test('只给 PDF 就能导入，按需取首页供 Agent 核对，不猜年份、不回填、不转录全文', async t => {
  const root = library(t)
  const file = join(root, 'download-42.pdf')
  const stream = 'BT /F1 12 Tf 72 720 Td (Actual title - Li - 2025 - doi:10.1234/example) Tj ET\n'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    '<< /Length ' + stream.length + ' >>\nstream\n' + stream + 'endstream',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Title (Document) /Author (Editor) >>',
  ]
  let body = '%PDF-1.4\n'
  const offsets = objects.map((obj, i) => {
    const offset = body.length
    body += (i + 1) + ' 0 obj\n' + obj + '\nendobj\n'
    return String(offset).padStart(10, '0') + ' 00000 n \n'
  })
  const xref = body.length
  writeFileSync(file, body + 'xref\n0 7\n0000000000 65535 f \n' + offsets.join('') +
    'trailer\n<< /Size 7 /Root 1 0 R /Info 6 0 R >>\nstartxref\n' + xref + '\n%%EOF\n')
  const { run } = agent(root)
  const { id, name, topic } = await run('import_paper', { path: file })
  assert.equal(name, 'download-42')
  assert.equal(topic, '默认专题')
  const before = await run('get_paper_metadata', { id })
  assert.equal(before.evidence, undefined)
  const { evidence, fields } = await run('get_paper_metadata', { id, inspect: true })
  assert.match(evidence.firstPage, /Actual title - Li - 2025 - doi:10.1234\/example/)
  assert.equal(evidence.embeddedAuthor, 'Editor')
  assert.equal(fields.year, '')
  assert.deepEqual(await run('get_paper_metadata', { id }), before)
  assert.equal(existsSync(join(root, topic, name, name + '.txt')), false)
})

test('侧栏不提供手填书目、手动登记、分类或查重面板，附件走文件选择器', () => {
  const client = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.doesNotMatch(client, /CatalogDialog|catalogInfo|catalogHome|catalogNew|保存资料|为旧文献登记|查找重复文献/)
  assert.match(client, /row\?\.entryOnly\) \{ chooseFile\(row, true\)/)
  assert.match(client, /ref: attachmentInput, type: 'file'/)
})
