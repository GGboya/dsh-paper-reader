// 物理主专题仍由文件夹决定；集合是独立的多对多索引，同一条记录只有一份文件。
import { createHash, randomUUID } from 'node:crypto'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { constants, copyFileSync, createReadStream, lstatSync, mkdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import {
  caseVariantCollisions, flatArtifactNames, hasTopicMarker, isPaperDir, librarySnapshot,
  listPapers, TOPIC_MARKER, validateEntryBoundary, validZoteroPdf,
} from './library.ts'
import { ManageError, realDataDir, resolveExistingPaperDir, validateNewPaperName, validateTopicPath } from './library-manage.ts'
import { attachmentName, emptyMetadata, mergeFields, newRecord, readRecord, readRegularJson, storeRecord, UUID, type PaperRecord } from './paper-record.ts'

export type Position = { topic: string; name: string }
type Selector = { id?: string; topic?: string; name?: string }
export function byPaperId(root: string, id: string): Position {
  if (typeof id !== 'string' || !UUID.test(id)) throw new Error('无效的文献 ID')
  let match: Position | undefined
  for (const p of librarySnapshot(root).papers) {
    let r
    try { r = readRecord(dirname(p.pdfPath), p.name) } catch { continue }
    if (r?.id !== id) continue
    if (match) throw new Error('文献 ID 重复，请检查是否复制了整个论文目录')
    match = { topic: p.topic, name: p.name }
  }
  if (!match) throw new Error('找不到此文献，请刷新文献库')
  return match
}
export function catalogPosition(root: string, selector: Selector): Position {
  if (selector.id) return byPaperId(root, selector.id)
  const { topic, name } = selector
  if (!topic || !name || !listPapers(root).some(p => p.topic === topic && p.name === name)) {
    throw new Error('请指定文献 ID 或准确的专题和文献名')
  }
  return { topic, name }
}

export function paperDetails(root: string, selector: Selector) {
  const at = catalogPosition(root, selector)
  const dir = resolveExistingPaperDir(root, at.topic, at.name)
  const r = readRecord(dir, at.name)
  if (r) return { ...at, ...r }
  const old = readRegularJson(join(dir, at.name + '.zotero.json')) as Record<string, unknown> | undefined
  const fields = old?.source === 'zotero' ? zoteroFields(at.name, old) : emptyMetadata(at.name)
  return { ...at, id: '', revision: 0, fields, entryOnly: false, attachments: [] }
}

export function zoteroFields(name: string, item: Record<string, unknown>, collections: string[] = []) {
  const date = String(item.date ?? '').match(/\b\d{4}\b/)?.[0] || ''
  return mergeFields(emptyMetadata(), {
    title: item.title || name, authors: item.creators ?? [], year: date, doi: item.doi || '',
    tags: item.tags ?? [], venue: item.venue ?? '', abstract: item.abstract ?? '', collections,
    type: item.itemType ?? '', volume: item.volume ?? '', issue: item.issue ?? '', pages: item.pages ?? '',
    publisher: item.publisher ?? '', isbn: item.isbn ?? '', url: item.url ?? '',
  })
}

// 保持旧 /library 快照结构，详情和摘要按需读取。
export function catalogIndex(papers: ReturnType<typeof librarySnapshot>['papers']) {
  const ids = new Map<string, number>()
  type Row = typeof papers[number] & {id?: string; revision?: number; entryOnly?: boolean; attachments?: PaperRecord['attachments']; meta?: Omit<PaperRecord['fields'], 'abstract'>; catalogError?: string}
  const rows = papers.map((p): Row => {
    try {
      const r = readRecord(dirname(p.pdfPath), p.name)
      if (!r) return p
      ids.set(r.id, (ids.get(r.id) ?? 0) + 1)
      const { abstract: _, ...meta } = r.fields
      return { ...p, id: r.id, revision: r.revision, entryOnly: r.entryOnly, ...(r.attachments.length ? { attachments: r.attachments } : {}), meta }
    } catch {
      return { ...p, catalogError: '文献记录无法读取，请检查 .paper.json' }
    }
  })
  return rows.map((p): Row => p.id && ids.get(p.id) !== 1
    ? { topic: p.topic, name: p.name, pdfPath: p.pdfPath, catalogError: '文献 ID 冲突，请检查重复目录' } : p)
}

function modify(root: string, selector: Selector, revision: unknown, change: (draft: PaperRecord, dir: string, p: Position) => void) {
  const p = catalogPosition(root, selector)
  const dir = resolveExistingPaperDir(root, p.topic, p.name)
  const old = readRecord(dir, p.name)
  if (revision !== (old?.revision ?? 0) || (old && selector.id !== old.id)) {
    throw new ManageError('busy', 409, '文献已变动，请刷新后重试')
  }
  const draft = old ? { ...old, revision: old.revision + 1, attachments: [...old.attachments] }
    : { ...newRecord(paperDetails(root, p).fields), legacyAt: p.topic + '/' + p.name }
  change(draft, dir, p)
  storeRecord(dir, p.name, draft, old)
  return { ...p, ...draft }
}

export function updateMetadata(root: string, selector: Selector, revision: unknown, patch: unknown) {
  return modify(root, selector, revision, r => { r.fields = mergeFields(r.fields, patch) })
}

/** 传入真实根目录。逐段检查后建目录，防止符号链接、平铺论文、大小写异名遮蔽。 */
export function prepareTopic(root: string, topic: string) {
  let parent = root
  for (const [index, segment] of validateTopicPath(topic).split('/').entries()) {
    const dir = join(parent, segment)
    const entry = lstatSync(dir, { throwIfNoEntry: false })
    const clash = caseVariantCollisions(parent, segment)
    if (clash.length) throw new Error('专题与现有条目大小写冲突：' + clash.join('、'))
    if (entry && !entry.isDirectory()) throw new Error('专题路径不是普通目录：' + segment)
    if (index > 0 && (flatArtifactNames(parent, segment).length || (entry && isPaperDir(dir)))) {
      throw new Error('专题与现有论文冲突：' + segment)
    }
    if (!entry) mkdirSync(dir)
    parent = dir
  }
  return parent
}
export function createTopic(root: string, topic: string) {
  const path = prepareTopic(realDataDir(root), topic)
  if (!hasTopicMarker(path)) mkdirSync(join(path, TOPIC_MARKER), { mode: 0o700 })
  return { topic }
}

export function createEntry(root: string, at: Position, fields: unknown, source?: string | Buffer) {
  const topic = validateTopicPath(at.topic)
  // HTTP 上传已经通过边界校验，保留对旧命名的兼容。
  const name = Buffer.isBuffer(source) ? at.name : validateNewPaperName(at.name, '')
  const err = validateEntryBoundary(name)
  if (err) throw new Error(err)
  if (typeof source === 'string' && (!isAbsolute(source) || !validZoteroPdf(source))) throw new Error('请选择有效的本地 PDF 文件')
  const r = newRecord(mergeFields(emptyMetadata(name.replace(/[\x00-\x1f]/g, ' ')), fields), source === undefined)
  const dest = prepareTopic(realDataDir(root), topic)
  const dir = join(dest, name)
  if (lstatSync(dir, { throwIfNoEntry: false }) || flatArtifactNames(dest, name).length || caseVariantCollisions(dest, name).length) {
    throw new ManageError('target-exists', 409, '同名文献、目录或产物已存在')
  }
  mkdirSync(dir)
  const pdf = join(dir, name + '.pdf')
  let copied = false
  try {
    if (typeof source === 'string') copyFileSync(source, pdf, constants.COPYFILE_EXCL)
    else if (source) writeFileSync(pdf, source, { flag: 'wx', mode: 0o600 })
    copied = source !== undefined
    storeRecord(dir, name, r)
    return { topic, name, ...r }
  } catch (e) {
    if (copied) unlinkSync(pdf)
    rmdirSync(dir)
    throw e
  }
}

/** 附件名只展示，磁盘路径来自内部 UUID。无原文条目可补挂主 PDF，不允许替换。 */
export function addAttachment(root: string, selector: Selector, revision: number, filename: string, data: Buffer, primary: boolean) {
  if (typeof filename !== 'string' || !filename.trim() || filename.length > 250 || /[\\/\x00-\x1f]/.test(filename) || !data.length) throw new Error('附件名或内容无效')
  let created: string | undefined
  try {
    return modify(root, selector, revision, (r, dir, p) => {
      const id = randomUUID()
      if (primary) {
        if (!r.entryOnly || !/\.pdf$/i.test(filename) || data.subarray(0, 5).toString() !== '%PDF-') throw new Error('只能为无原文条目补充有效 PDF')
        r.entryOnly = false
      } else r.attachments.push({ id, name: filename, bytes: data.length })
      const path = join(dir, primary ? p.name + '.pdf' : attachmentName(p.name, id))
      writeFileSync(path, data, { flag: 'wx', mode: 0o600 })
      created = path
    })
  } catch (e) {
    if (created) unlinkSync(created)
    throw e
  }
}
export function attachmentFile(root: string, id: string, attachment: string) {
  const p = paperDetails(root, { id })
  const info = p.attachments.find(a => a.id === attachment)
  if (!info) throw new Error('附件不存在')
  const path = join(resolveExistingPaperDir(root, p.topic, p.name), attachmentName(p.name, info.id))
  const st = lstatSync(path)
  if (!st.isFile() || st.size !== info.bytes || st.nlink !== 1) throw new Error('附件异常')
  return { path, name: info.name }
}

function canonical(s: string) { return s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim() }
export async function findDuplicates(root: string, fingerprint: boolean, signal?: AbortSignal) {
  const groups = new Map<string, Position[]>()
  const skipped: string[] = []
  const sizes = new Map<number, Array<Position & { pdfPath: string }>>()
  for (const p of librarySnapshot(root).papers) {
    function index(key: string, value: string) {
      if (!value) return
      const group = key + ' · ' + canonical(value)
      if (!groups.has(group)) groups.set(group, [])
      groups.get(group)!.push({ topic: p.topic, name: p.name })
    }
    try {
      const r = readRecord(dirname(p.pdfPath), p.name)
      index('标题', r?.fields.title || p.name)
      index('DOI', r?.fields.doi || '')
      index('arXiv', r?.fields.arxiv.replace(/v\d+$/i, '') || '')
      index('ID', r?.id || '')
      if (!fingerprint) continue
      const stat = lstatSync(p.pdfPath, { throwIfNoEntry: false })
      if (!stat?.isFile()) { skipped.push(p.topic + '/' + p.name); continue }
      if (!sizes.has(stat.size)) sizes.set(stat.size, [])
      sizes.get(stat.size)!.push(p)
    } catch { skipped.push(p.topic + '/' + p.name) }
  }
  // 仅对大小相同的本地 PDF 流式比较，绝不解析/联网读取 Zotero 外链。
  for (const files of sizes.values()) {
    if (files.length < 2) continue
    for (const p of files) {
      signal?.throwIfAborted()
      try {
        const path = join(resolveExistingPaperDir(root, p.topic, p.name), basename(p.pdfPath))
        if (realpathSync(path) !== path || !lstatSync(path).isFile()) throw new Error('文件变化')
        const h = createHash('sha256')
        for await (const chunk of createReadStream(path, { signal })) h.update(chunk)
        const key = 'PDF · ' + h.digest('hex')
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key)!.push({ topic: p.topic, name: p.name })
      } catch { signal?.throwIfAborted(); skipped.push(p.topic + '/' + p.name) }
    }
  }
  return { groups: [...groups].filter(([, rows]) => rows.length > 1).map(([reason, papers]) => ({ reason, papers })), skipped }
}

export function sessionRecord(root: string, p: Position) {
  const dir = resolveExistingPaperDir(root, p.topic, p.name)
  return readRecord(dir, p.name)
}

// 新会话的 cwd 不绑定可改名的论文目录；文件定位由工具按 ID 解析。
export function paperWorkspace(root: string, id: string) {
  if (typeof id !== 'string' || !UUID.test(id)) throw new Error('无效文献 ID')
  let dir = realDataDir(root)
  for (const part of ['.dpr-workspaces', id]) {
    dir = join(dir, part)
    if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 })
    if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== dir) throw new Error('文献工作区路径异常')
  }
  return dir
}

export interface CatalogHooks {
  readingPage?: (dir: string, session: string, paper: Position) => { page: number; total: number } | undefined
  guard?: (dir: string) => void
  move?: (dir: string, p: Position, target: string, signal: AbortSignal) => Promise<unknown>
  note?: (dir: string, p: Position, save: () => Promise<unknown>) => Promise<unknown>
}
