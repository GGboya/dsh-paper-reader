// zotero.ts — Zotero 本地 API（只读）读取与「Zotero → 文献库」导入。
//
// 为什么走本地 API 而不是读 zotero.sqlite：
//   · Zotero 桌面端在 `http://127.0.0.1:23119/api/` 暴露只读 Web API v3 子集，
//     读请求**无需认证**、无速率限制；
//   · `/users/0/items/<附件 key>/file` 返回 302 → `file://` 真实路径，
//     不用猜 `storage/<KEY>/` 结构，linked attachment / 自定义数据目录也一并覆盖；
//   · Zotero 运行时 sqlite 被独占，直接读库要么失败要么拿到 WAL 不一致快照。
// 官方文档：https://www.zotero.org/support/dev/web_api/v3/local_api
//
// 前提（用户侧，一次性）：Zotero → 设置 → 高级 → 「允许其他应用程序与本机上的 Zotero 通信」。
// 未开启时本地 API 返回 403（本模块把它翻译成可操作的中文提示，不静默）。
//
// 设计取舍（MVP）：
//   · 只读、单向导入：默认只引用 PDF，也可选择复制；绝不写回 Zotero。
//   · 不复用符号链接：文献库安全边界（assertInside/realpath）一律拒符号链接逃逸，
//     软链会与既有守卫冲突，也怕 Zotero 换附件 key 后链接悬空。
//   · 集合树 → 专题树；条目 → 论文目录；条目主 PDF → `<论文>.pdf`。
//   · 去重：同专题下同名目录已存在 → 跳过；同一次导入内同一条目只导一次。
//   · 溯源：落 `<论文>.zotero.json`（key/version/DOI/附件 key/路径），
//     供 UI 与后续「重新导入/更新」判断，也是「这条论文从哪来」的答案。

import { collectDetails } from './zotero-details.ts'
import { prepareTopic, zoteroFields } from './catalog.ts'
import { isEntryOnly, newRecord, storeRecord } from './paper-record.ts'
import { constants, copyFileSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir as mkdirAsync, readFile as readFileAsync, writeFile as writeFileAsync } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  dshHome,
  caseVariantCollisions,
  encodedEscapeError,
  flatArtifactNames,
  MAX_TOPIC_DEPTH,
  MAX_TOPIC_SEG,
  readZoteroSidecarAt,
  zoteroSidecarAt,
  validZoteroPdf,
  type PaperRef,
  type ZoteroImportMode,
} from './library.ts'

/** 导入方式：引用（默认，不复制）/ 惰性复制 / 直接复制。 */
export const ZOTERO_IMPORT_MODES: readonly ZoteroImportMode[] = ['reference', 'lazy', 'copy']

export interface ZoteroConfig {
  /** 默认 reference：不复制 PDF，只引用 Zotero 里的文件；产物（译文/笔记/转录）仍落文献库。 */
  importMode: ZoteroImportMode
}

export const DEFAULT_ZOTERO_CONFIG: Readonly<ZoteroConfig> = Object.freeze({ importMode: 'reference' })

export function zoteroConfigPath(home: string = dshHome()): string {
  return join(home, '.dsh-paper-reader', 'zotero.json')
}

/** 坏配置逐字段回落默认（不因一个脏值让导入不可用）。 */
export function sanitizeZoteroConfig(input: unknown): ZoteroConfig {
  const rec = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {}
  const mode = ZOTERO_IMPORT_MODES.includes(rec.importMode as ZoteroImportMode)
    ? (rec.importMode as ZoteroImportMode)
    : DEFAULT_ZOTERO_CONFIG.importMode
  return { importMode: mode }
}

export async function readZoteroConfig(home: string = dshHome()): Promise<ZoteroConfig> {
  try {
    return sanitizeZoteroConfig(JSON.parse(await readFileAsync(zoteroConfigPath(home), 'utf8')))
  } catch {
    return { ...DEFAULT_ZOTERO_CONFIG }
  }
}

export async function writeZoteroConfig(input: unknown, home: string = dshHome()): Promise<ZoteroConfig> {
  // 严格校验：设置页写错值要报错，不能静默回落（与 translation-options 同口径）
  const rec = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {}
  if (!ZOTERO_IMPORT_MODES.includes(rec.importMode as ZoteroImportMode)) {
    throw new Error(`导入方式必须是 ${ZOTERO_IMPORT_MODES.join(' / ')} 之一`)
  }
  const cfg: ZoteroConfig = { importMode: rec.importMode as ZoteroImportMode }
  const file = zoteroConfigPath(home)
  await mkdirAsync(dirname(file), { recursive: true })
  await writeFileAsync(file, JSON.stringify(cfg, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  return cfg
}

/** 本地 API 默认基址；测试用 DPR_ZOTERO_BASE 覆盖。 */
export const DEFAULT_ZOTERO_BASE = 'http://127.0.0.1:23119/api'

function zoteroBase(): string {
  const raw = process.env.DPR_ZOTERO_BASE?.trim()
  return (raw || DEFAULT_ZOTERO_BASE).replace(/\/+$/, '')
}

/** 用户可见的「本地 API 未开启」提示（附可照做的设置路径）。 */
export const ZOTERO_DISABLED_HINT =
  'Zotero 本地 API 未启用：Zotero → 设置 → 高级 → 勾选「允许其他应用程序与本机上的 Zotero 通信」。开启后无需重启，立即生效。'

export const ZOTERO_NOT_RUNNING_HINT = '没有连上 Zotero：请先启动 Zotero 桌面端（它会在 127.0.0.1:23119 提供本地 API）。'

export type ZoteroErrorCode = 'not-running' | 'local-api-disabled' | 'http-error' | 'bad-response' | 'file-missing'

export class ZoteroError extends Error {
  constructor(
    message: string,
    readonly code: ZoteroErrorCode,
    readonly status: number | null = null,
  ) {
    super(message)
    this.name = 'ZoteroError'
  }
}

export interface ZoteroStatus {
  available: boolean
  /** Zotero 客户端版本（响应头 x-zotero-version，例如 10.0.10）。 */
  version?: string | undefined
  /** 数据库 schema 版本（响应头 zotero-schema-version）。 */
  schemaVersion?: string | undefined
  /** 实例标识（响应头 zotero-server-id，用于分区缓存；本 MVP 只做展示）。 */
  serverId?: string | undefined
  error?: string | undefined
  code?: ZoteroErrorCode | undefined
}

/** 一次本地 API 请求；连接失败统一翻成 not-running（不把 Node 的 ECONNREFUSED 原文抛给用户）。 */
async function zoteroFetch(path: string, init: RequestInit = {}): Promise<Response> {
  let res: Response
  try {
    res = await fetch(`${zoteroBase()}${path}`, {
      headers: { 'Zotero-API-Version': '3' },
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
      ...init,
    })
  } catch {
    throw new ZoteroError(ZOTERO_NOT_RUNNING_HINT, 'not-running')
  }
  return res
}

/** 把非 2xx 响应翻成带 code 的 ZoteroError（403 专门给「开关没开」）。 */
function statusError(status: number, version?: string): ZoteroError {
  if (status === 403) {
    const suffix = version ? `（检测到 Zotero ${version}）` : ''
    return new ZoteroError(`${ZOTERO_DISABLED_HINT}${suffix}`, 'local-api-disabled', 403)
  }
  return new ZoteroError(`Zotero 本地 API 返回 HTTP ${status}`, 'http-error', status)
}

function headerVersion(res: Response): string | undefined {
  return res.headers.get('x-zotero-version') ?? undefined
}

async function getList(path: string): Promise<unknown[]> {
  const res = await zoteroFetch(path)
  if (!res.ok) throw statusError(res.status, headerVersion(res))
  try {
    const data: unknown = await res.json()
    if (Array.isArray(data)) return data
  } catch {
    throw new ZoteroError('Zotero 返回了无法解析的数据（版本不兼容？）', 'bad-response')
  }
  throw new ZoteroError('Zotero 返回的数据不是列表（版本不兼容？）', 'bad-response')
}

/** 探测 Zotero 是否在跑、本地 API 是否已开启。永不抛错——状态对象就是结果。 */
export async function probeZotero(): Promise<ZoteroStatus> {
  try {
    const res = await zoteroFetch('/')
    const base = {
      version: headerVersion(res),
      schemaVersion: res.headers.get('zotero-schema-version') ?? undefined,
      serverId: res.headers.get('zotero-server-id') ?? undefined,
    }
    if (res.status === 403) {
      return { available: false, ...base, code: 'local-api-disabled', error: ZOTERO_DISABLED_HINT }
    }
    if (!res.ok) {
      return { available: false, ...base, code: 'http-error', error: `Zotero 本地 API 返回 HTTP ${res.status}` }
    }
    return { available: true, ...base }
  } catch (e) {
    const err = e as ZoteroError
    return { available: false, code: err.code ?? 'not-running', error: err.message ?? String(e) }
  }
}

// ---------------------------- 集合 / 条目 / 附件 ----------------------------

export interface ZoteroCollection {
  key: string
  name: string
  parentKey: string | null
  numItems: number
  numCollections: number
}

interface RawCollection {
  key?: unknown
  meta?: { numItems?: unknown; numCollections?: unknown }
  data?: { name?: unknown; parentCollection?: unknown }
}

/** 拉个人库全部集合（本地 API 默认不分页，一次返回）。 */
export async function listCollections(): Promise<ZoteroCollection[]> {
  const raw = await getList('/users/0/collections')
  const out: ZoteroCollection[] = []
  for (const c of raw as RawCollection[]) {
    const key = typeof c?.key === 'string' ? c.key : ''
    const name = typeof c?.data?.name === 'string' ? c.data.name : ''
    if (!key || !name) continue
    out.push({
      key,
      name,
      parentKey: typeof c?.data?.parentCollection === 'string' ? c.data.parentCollection : null,
      numItems: typeof c?.meta?.numItems === 'number' ? c.meta.numItems : 0,
      numCollections: typeof c?.meta?.numCollections === 'number' ? c.meta.numCollections : 0,
    })
  }
  return out
}

export interface ZoteroPdfAttachment {
  key: string
  filename: string
  linkMode: string
}

/** 条目里我们关心的字段（其余原样丢弃，不让 Zotero 的 schema 变化穿透到调用方）。 */
export interface ZoteroItem {
  key: string
  version: number
  itemType: string
  title: string
  date: string
  doi: string
  venue?: string
  abstract?: string
  volume?: string
  issue?: string
  pages?: string
  publisher?: string
  isbn?: string
  url?: string
  creators: string[]
  collections: string[]
  tags: string[]
  /** 主 PDF 附件；没有 PDF 时为 null。 */
  attachment: ZoteroPdfAttachment | null
}

interface RawItem {
  key?: unknown
  version?: unknown
  links?: { attachment?: { href?: unknown; attachmentType?: unknown } }
  data?: {
    itemType?: unknown
    title?: unknown
    date?: unknown
    DOI?: unknown
    publicationTitle?: string
    conferenceName?: string
    abstractNote?: string
    proceedingsTitle?: string
    bookTitle?: string
    volume?: string
    issue?: string
    pages?: string
    publisher?: string
    ISBN?: string
    url?: string
    creators?: unknown
    collections?: unknown
    tags?: unknown
    contentType?: unknown
    filename?: unknown
    linkMode?: unknown
  }
}

const PDF_MIME = 'application/pdf'

function creatorName(c: unknown): string {
  const rec = c as { firstName?: unknown; lastName?: unknown; name?: unknown }
  const first = typeof rec?.firstName === 'string' ? rec.firstName.trim() : ''
  const last = typeof rec?.lastName === 'string' ? rec.lastName.trim() : ''
  if (first || last) return [first, last].filter(Boolean).join(' ')
  return typeof rec?.name === 'string' ? rec.name.trim() : ''
}

function isPdfAttachment(a: { contentType?: unknown } | null | undefined): boolean {
  return a?.contentType === PDF_MIME
}

/** 把 Zotero 条目 JSON 归一成 ZoteroItem（附件先用 links.attachment 快路径）。 */
export function normalizeItem(raw: RawItem): ZoteroItem | null {
  const key = typeof raw?.key === 'string' ? raw.key : ''
  const data = raw?.data ?? {}
  const title = typeof data.title === 'string' ? data.title : ''
  if (!key || !title) return null
  const creators = Array.isArray(data.creators) ? data.creators.map(creatorName).filter(Boolean) : []
  const collections = Array.isArray(data.collections) ? data.collections.filter((k): k is string => typeof k === 'string') : []
  const tags = Array.isArray(data.tags)
    ? (data.tags as Array<{ tag?: unknown }>).map((t) => (typeof t?.tag === 'string' ? t.tag : '')).filter(Boolean)
    : []
  const venue = data.publicationTitle || data.conferenceName || data.proceedingsTitle || data.bookTitle
  const fast = raw?.links?.attachment
  let attachment: ZoteroPdfAttachment | null = null
  if (data.itemType === 'attachment' && isPdfAttachment(data)) {
    attachment = {
      key,
      filename: typeof data.filename === 'string' && data.filename ? data.filename : title,
      linkMode: typeof data.linkMode === 'string' ? data.linkMode : '',
    }
  } else if (fast && fast.attachmentType === PDF_MIME && typeof fast.href === 'string') {
    // href 形如 http://localhost:23119/api/users/<id>/items/<ATTACH_KEY>
    const m = /\/([A-Z0-9]{8})$/.exec(fast.href)
    const attachKey = m?.[1]
    if (attachKey) attachment = { key: attachKey, filename: '', linkMode: '' }
  }
  return {
    key,
    version: typeof raw.version === 'number' ? raw.version : 0,
    itemType: typeof data.itemType === 'string' ? data.itemType : 'unknown',
    title,
    date: typeof data.date === 'string' ? data.date : '',
    ...(venue ? { venue } : {}),
    ...(data.volume ? { volume: data.volume } : {}),
    ...(data.issue ? { issue: data.issue } : {}),
    ...(data.pages ? { pages: data.pages } : {}),
    ...(data.publisher ? { publisher: data.publisher } : {}),
    ...(data.ISBN ? { isbn: data.ISBN } : {}),
    ...(data.url ? { url: data.url } : {}),
    ...(data.abstractNote ? { abstract: data.abstractNote } : {}),
    doi: typeof data.DOI === 'string' ? data.DOI : '',
    creators,
    collections,
    tags,
    attachment,
  }
}

/** 子条目（附件）列表；只返回 PDF。 */
export async function listPdfChildren(itemKey: string): Promise<ZoteroPdfAttachment[]> {
  return parsePdfChildren(await listChildren(itemKey))
}

function listChildren(key: string) {
  return getList('/users/0/items/' + encodeURIComponent(key) + '/children')
}
function parsePdfChildren(raw: unknown[]) {
  const out: ZoteroPdfAttachment[] = []
  for (const child of raw as Array<{ key?: unknown; data?: { contentType?: unknown; filename?: unknown; linkMode?: unknown } }>) {
    const key = typeof child?.key === 'string' ? child.key : ''
    const data = child?.data ?? {}
    if (!key || !isPdfAttachment(data)) continue
    out.push({
      key,
      filename: typeof data.filename === 'string' ? data.filename : '',
      linkMode: typeof data.linkMode === 'string' ? data.linkMode : '',
    })
  }
  return out
}

/**
 * 选主 PDF：优先 Zotero 的 links.attachment（用户/插件指定的主附件），
 * 否则在子条目里挑第一个 PDF——但跳过本插件/翻译工具生成的 `-zh/-en/-dual` 变体，
 * 避免把中文对照版当成原文导入。
 */
export async function pickPdfAttachment(item: ZoteroItem, children?: unknown[]): Promise<ZoteroPdfAttachment | null> {
  const isVariant = (a: ZoteroPdfAttachment) => /-(?:zh|en|dual)\.pdf$/i.test(a.filename)
  if (item.itemType === 'attachment') return item.attachment && !isVariant(item.attachment) ? item.attachment : null
  const candidates = children ? parsePdfChildren(children) : await listPdfChildren(item.key)
  if (item.attachment?.key) {
    const exact = candidates.find((c) => c.key === item.attachment!.key)
    if (exact && !isVariant(exact)) return exact
  }
  return candidates.find((c) => !isVariant(c)) ?? null
}

/** 条目列表（给某个集合，或全库顶层条目）。 */
export async function listItems(opts: { collectionKey?: string } = {}): Promise<ZoteroItem[]> {
  const path = opts.collectionKey
    ? `/users/0/collections/${encodeURIComponent(opts.collectionKey)}/items/top`
    : '/users/0/items/top'
  const raw = await getList(path)
  return (raw as RawItem[]).map(normalizeItem).filter((x): x is ZoteroItem => x !== null)
}

// ---------------------------- 文件路径 ----------------------------

/** `file:///E:/x/a%20b.pdf` → `E:\x\a b.pdf`（fileURLToPath 处理盘符与百分号解码）。 */
export function fileUrlToPath(fileUrl: string): string {
  if (!/^file:\/\//i.test(fileUrl)) throw new ZoteroError(`不是本地文件 URL：${fileUrl.slice(0, 80)}`, 'bad-response')
  try {
    return fileURLToPath(fileUrl)
  } catch {
    throw new ZoteroError(`无法解析 Zotero 返回的文件路径：${fileUrl.slice(0, 120)}`, 'bad-response')
  }
}

/** 附件 → 磁盘路径。走 /file 的 302 Location（与 /file/view/url 等价，少一次请求污染）。 */
export async function resolveAttachmentPath(attachmentKey: string): Promise<string> {
  const res = await zoteroFetch(`/users/0/items/${encodeURIComponent(attachmentKey)}/file`)
  if (res.status === 302 || res.status === 307) {
    const loc = res.headers.get('location')
    if (!loc) throw new ZoteroError('Zotero 没有返回附件文件地址', 'bad-response')
    return fileUrlToPath(loc)
  }
  if (res.status === 403) throw statusError(403, headerVersion(res))
  if (res.status === 404) {
    throw new ZoteroError('Zotero 里这条附件没有本地文件（可能尚未下载/同步完成）', 'file-missing', 404)
  }
  throw new ZoteroError(`Zotero 附件接口返回 HTTP ${res.status}`, 'http-error', res.status)
}

// ---------------------------- 纯映射 ----------------------------

/** Windows/跨平台文件名清洗：非法字符换空格、压缩空白、去首尾点与空格、限长。 */
export function sanitizeSegment(raw: string, fallback: string, maxLen = 120): string {
  let s = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[. ]+/, '')
    .replace(/\.{2,}/g, '.')
    .replace(/[. ]+$/g, '')
  if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(s)) s = `_${s}`
  if (encodedEscapeError(s)) s = s.replace(/%/g, '_')
  if (s.length > maxLen) s = s.slice(0, maxLen).replace(/[. ]+$/g, '').trim()
  // 跨平台也要留出最长产物后缀的 UTF-8 字节预算。
  while (Buffer.byteLength(s) > 220) s = Array.from(s).slice(0, -1).join('').trimEnd().replace(/\.+$/, '')
  return s || fallback
}

const UNFILED_TOPIC = '未分类'

/** 集合 key → 专题相对路径（`父/子`，段数上限 16，与 library 的 MAX_TOPIC_DEPTH 一致）。 */
export function collectionTopicPaths(collections: readonly ZoteroCollection[], maxDepth = MAX_TOPIC_DEPTH): Map<string, string> {
  const byKey = new Map(collections.map((c) => [c.key, c]))
  const cache = new Map<string, string>()
  const used = new Set([UNFILED_TOPIC])

  const pathOf = (key: string): string => {
    const hit = cache.get(key)
    if (hit !== undefined) return hit
    const chain: ZoteroCollection[] = []
    let cur: ZoteroCollection | undefined = byKey.get(key)
    const seen = new Set<string>()
    while (cur && !seen.has(cur.key) && !cache.has(cur.key)) {
      seen.add(cur.key)
      chain.push(cur)
      cur = cur.parentKey ? byKey.get(cur.parentKey) : undefined
    }
    let parent = cur ? cache.get(cur.key) ?? '' : ''
    for (const collection of chain.reverse()) {
      const fallback = sanitizeSegment(`集合-${collection.key}`, '集合')
      const prefix = parent.split('/').filter(Boolean).slice(-Math.max(0, maxDepth - 1))
      if (maxDepth <= 1) prefix.length = 0
      const name = sanitizeSegment(collection.name, fallback, MAX_TOPIC_SEG)
      let final = [...prefix, name].join('/')
      for (let n = 1; used.has(final.toLowerCase()); n++) {
        const suffix = `-${sanitizeSegment(collection.key, 'Z', 4)}${n > 1 ? n : ''}`
        final = [...prefix, sanitizeSegment(name, '集合', MAX_TOPIC_SEG - suffix.length) + suffix].join('/')
      }
      used.add(final.toLowerCase())
      cache.set(collection.key, final)
      parent = final
    }
    return parent
  }

  for (const c of collections) pathOf(c.key)
  return cache
}

/** 条目 → 论文目录名：标题优先，回退「第一作者 年份」，再回退 Zotero key。 */
export function paperNameFor(item: ZoteroItem): string {
  const year = (item.date.match(/\d{4}/) ?? [])[0] ?? ''
  const firstAuthor = item.creators[0]?.split(/\s+/).filter(Boolean).pop() ?? ''
  const fallback = sanitizeSegment([firstAuthor, year].filter(Boolean).join(' - '), sanitizeSegment(`Zotero-${item.key}`, 'Zotero'), 100)
  const name = sanitizeSegment(item.title.trim().replace(/(?:\.pdf)+$/i, ''), fallback, 120)
  return /-(en|zh|dual)$/i.test(name) ? `${sanitizeSegment(name, 'Zotero', 111)} (Zotero)` : name
}

/** 主 PDF 文件名（按论文名重命名，满足「按标题命名」诉求）。 */
export function pdfNameFor(paperName: string): string {
  return `${paperName}.pdf`
}

/** 溯源文件路径：`<专题>/<论文>/<论文>.zotero.json`。 */
export function zoteroSidecarName(paperName: string): string {
  return `${paperName}.zotero.json`
}

export interface ZoteroImportPlanEntry {
  item: ZoteroItem
  topicPath: string
  paperName: string
  attachment: ZoteroPdfAttachment | null
}

export interface ZoteroImportPlanSkip {
  title: string
  reason: string
  code: 'no-pdf' | 'exists' | 'duplicate-item'
}

export interface ZoteroImportPlan {
  entries: ZoteroImportPlanEntry[]
  skipped: ZoteroImportPlanSkip[]
}

/**
 * 纯规划：条目 + 集合映射 + 「目标是否已存在」判定 → 导入清单。
 * 不碰磁盘、不发请求（existsPaper 由调用方注入），方便单测。
 * 同一 item 在多个集合里出现时只导一次（先到先得），其余记 duplicate-item。
 */
export function planImport(args: {
  itemsByCollection: ReadonlyArray<{ collectionKey: string | null; items: readonly ZoteroItem[] }>
  topicPaths: ReadonlyMap<string, string>
  /** 目标是否已有同名论文（按专题+论文名） */
  existsPaper: (topicPath: string, paperName: string) => boolean
  includeDetails?: boolean
  includeUnfiled?: boolean | undefined
  unresolvedAttachments: ReadonlyMap<string, ZoteroPdfAttachment | null>
}): ZoteroImportPlan {
  const entries: ZoteroImportPlanEntry[] = []
  const skipped: ZoteroImportPlanSkip[] = []
  const seenItems = new Set<string>()

  for (const { collectionKey, items } of args.itemsByCollection) {
    const topicPath = collectionKey ? (args.topicPaths.get(collectionKey) ?? '') : UNFILED_TOPIC
    for (const item of items) {
      if (!collectionKey && item.collections.length > 0) continue
      if (seenItems.has(item.key)) {
        skipped.push({ title: item.title, reason: '同一条目已从其它集合导入', code: 'duplicate-item' })
        continue
      }
      seenItems.add(item.key)
      const picked = args.unresolvedAttachments.get(item.key)
      const attachment = picked === undefined ? item.attachment : picked
      if (!attachment && (!args.includeDetails || ['attachment', 'note', 'annotation'].includes(item.itemType))) {
        skipped.push({ title: item.title, reason: '条目没有 PDF 附件', code: 'no-pdf' })
        continue
      }
      const paperName = paperNameFor(item)
      if (args.existsPaper(topicPath, paperName)) {
        skipped.push({ title: item.title, reason: `文献库里已存在：${topicPath}/${paperName}`, code: 'exists' })
        continue
      }
      entries.push({ item, topicPath, paperName, attachment })
    }
  }
  return { entries, skipped }
}

// ---------------------------- 导入执行 ----------------------------

export interface ZoteroImportProgress {
  phase: 'collect' | 'copy'
  total: number
  done: number
  current?: string
}

export interface ZoteroImportResult {
  imported: Array<{ topic: string; name: string; itemKey: string }>
  skipped: ZoteroImportPlanSkip[]
  errors: Array<{ title: string; message: string }>
}

/**
 * 执行导入：按模式保存 PDF 或引用，再写溯源 sidecar。状态只通过返回值/onProgress 传递。
 * 失败逐条记录（不中断整批）；落盘失败会回滚刚建的论文目录。
 */
export async function importFromZotero(opts: {
  rootDir: string
  collections?: readonly string[]
  includeUnfiled?: boolean
  includeDetails?: boolean
  /** 导入方式（引用/惰性/复制）；省略时按默认设置（reference）。 */
  mode?: ZoteroImportMode
  existsPaper: (topicPath: string, paperName: string) => boolean
  onProgress?: (p: ZoteroImportProgress) => void
}): Promise<ZoteroImportResult> {
  const importMode: ZoteroImportMode = opts.mode ?? DEFAULT_ZOTERO_CONFIG.importMode
  const colls = await listCollections()
  const topicPaths = collectionTopicPaths(colls)
  // 空数组 ≠ 未传：[] 表示「一个集合都不选（可只导未分类）」，undefined 才表示导全部集合。
  const keys = opts.collections && new Set(opts.collections)
  const selected = keys ? colls.filter((c) => keys.has(c.key)) : colls
  if (keys && selected.length !== keys.size) {
    throw new ZoteroError('部分所选集合已不存在，请刷新集合后重新选择', 'bad-response')
  }

  // 先获取条目，按唯一条目数展示进度；重复出现的条目只查询一次主附件。
  const groups: Array<{ collectionKey: string | null; items: ZoteroItem[] }> = []
  for (const c of selected) {
    groups.push({ collectionKey: c.key, items: await listItems({ collectionKey: c.key }) })
  }
  if (opts.includeUnfiled) {
    groups.push({ collectionKey: null, items: (await listItems()).filter((item) => item.collections.length === 0) })
  }
  const items = new Map<string, ZoteroItem>()
  for (const group of groups) for (const item of group.items) if (!items.has(item.key)) items.set(item.key, item)
  const attachments = new Map<string, ZoteroPdfAttachment | null>()
  const failed = new Map<string, ZoteroImportResult['errors'][number]>()
  let scanned = 0
  const details = new Map<string, unknown[]>()
  for (const item of items.values()) {
    opts.onProgress?.({ phase: 'collect', total: items.size, done: scanned, current: item.title })
    try {
      if (opts.includeDetails && item.itemType !== 'attachment') details.set(item.key, await listChildren(item.key))
      attachments.set(item.key, await pickPdfAttachment(item, details.get(item.key)))
    } catch (e) {
      if (e instanceof ZoteroError && (e.code === 'local-api-disabled' || e.code === 'not-running')) throw e
      failed.set(item.key, { title: item.title, message: e instanceof Error ? e.message : String(e) })
    }
    scanned += 1
  }

  const plan = planImport({
    itemsByCollection: groups.map((group) => ({ ...group, items: group.items.filter((item) => !failed.has(item.key)) })),
    topicPaths,
    existsPaper: opts.existsPaper,
    includeUnfiled: opts.includeUnfiled ?? false,
    includeDetails: !!opts.includeDetails,
    unresolvedAttachments: attachments,
  })

  const result: ZoteroImportResult = { imported: [], skipped: plan.skipped, errors: [...failed.values()] }
  const topicPrefixes = new Set<string>()
  for (const path of [...selected.map((collection) => topicPaths.get(collection.key)!), ...(opts.includeUnfiled ? [UNFILED_TOPIC] : [])]) {
    const segments = path.split('/')
    for (let i = 1; i <= segments.length; i++) topicPrefixes.add(segments.slice(0, i).join('/').toLowerCase())
  }
  if (plan.entries.length) mkdirSync(opts.rootDir, { recursive: true })
  const root = plan.entries.length ? realpathSync(opts.rootDir) : opts.rootDir
  const total = plan.entries.length
  let done = 0
  for (const entry of plan.entries) {
    opts.onProgress?.({ phase: 'copy', total, done, current: entry.paperName })
    const paperDir = join(root, entry.topicPath, entry.paperName)
    let created = false
    try {
      if (topicPrefixes.has(`${entry.topicPath}/${entry.paperName}`.toLowerCase())) {
        throw new Error(`论文名称与所选专题冲突：${entry.paperName}`)
      }
      const src = entry.attachment ? await resolveAttachmentPath(entry.attachment.key) : null
      if (src !== null && !validZoteroPdf(src)) {
        throw new ZoteroError('Zotero 附件不存在或不是有效的 PDF 文件', 'file-missing')
      }
      const collections = entry.item.collections.flatMap(key => topicPaths.get(key) || [])
      const record = newRecord(zoteroFields(entry.paperName, { ...entry.item }, collections), !src)
      const saveDetails = opts.includeDetails
        ? await collectDetails(details.get(entry.item.key) ?? [], entry.attachment?.key, listChildren, resolveAttachmentPath)
        : undefined
      const topicDir = prepareTopic(root, entry.topicPath)
      if (lstatSync(paperDir, { throwIfNoEntry: false }) || flatArtifactNames(topicDir, entry.paperName).length ||
          caseVariantCollisions(topicDir, entry.paperName).length) {
        result.skipped.push({ title: entry.item.title, reason: `文献库里已有同名条目或产物：${entry.topicPath}/${entry.paperName}`, code: 'exists' })
        continue
      }
      mkdirSync(paperDir)
      created = true
      // 引用/惰性模式不复制 PDF：只记附件 key + 本次解析到的真实路径（Zotero 没开也能靠它读）
      if (src && importMode === 'copy') copyFileSync(src, join(paperDir, pdfNameFor(entry.paperName)))
      writeZoteroSidecar(paperDir, entry.paperName, {
        mode: src ? importMode : 'copy',
        itemKey: entry.item.key,
        version: entry.item.version,
        doi: entry.item.doi || null,
        title: entry.item.title,
        date: entry.item.date || null,
        creators: entry.item.creators,
        tags: entry.item.tags,
        collections: entry.item.collections,
        attachmentKey: entry.attachment?.key ?? null,
        attachmentFilename: entry.attachment?.filename || null,
        lastPath: src,
        importedAt: new Date().toISOString(),
      })
      saveDetails?.(paperDir, entry.paperName, record)
      storeRecord(paperDir, entry.paperName, record)
      result.imported.push({ topic: entry.topicPath, name: entry.paperName, itemKey: entry.item.key })
    } catch (e) {
      if (created) {
        try { rmSync(paperDir, { recursive: true, force: true }) } catch { /* 尽力回滚 */ }
      }
      const msg = e instanceof ZoteroError ? e.message : e instanceof Error ? e.message : String(e)
      result.errors.push({ title: entry.item.title, message: msg })
    } finally {
      done += 1
    }
  }
  return result
}

// ---------------------------- 引用模式的 PDF 解析 ----------------------------

interface SidecarPayload {
  mode?: ZoteroImportMode
  itemKey?: string
  attachmentKey?: string | null
  lastPath?: string | null
  [key: string]: unknown
}

/** 写 `<论文>.zotero.json`（保留调用方给的字段；固定带 source/v 便于 library 识别）。 */
function writeZoteroSidecar(dir: string, stem: string, payload: SidecarPayload): void {
  const body = { v: 1, source: 'zotero', ...payload }
  writeFileSync(zoteroSidecarAt(dir, stem), JSON.stringify(body, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
}

/** 只更新侧车里的少数字段（lastPath / materializedAt），读不到就忽略（不拖垮阅读）。 */
function patchZoteroSidecar(dir: string, stem: string, patch: Record<string, unknown>): void {
  try {
    const file = zoteroSidecarAt(dir, stem)
    if (!lstatSync(file).isFile()) return
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    if (!raw || raw.source !== 'zotero') return
    writeZoteroSidecar(dir, stem, { ...(raw as SidecarPayload), ...patch })
  } catch { /* 侧车损坏/无写权限：下次仍会走 API 解析，功能不中断 */ }
}

/**
 * 拿到一篇论文 PDF 的**物理路径**（读/转录/翻译前调用）。
 *  - 库里已有 PDF（复制模式、或惰性模式已落地）→ 直接返回；
 *  - 引用模式：先试侧车 lastPath（Zotero 没开也能读），失效再按附件 key 调本地 API；
 *  - 惰性模式：第一次真正要读时把 PDF 复制进库，之后就是本地文件（不会每次访问 Zotero）。
 * 失败给可操作错误：Zotero 没开 / 附件已从 Zotero 删除 / 侧车损坏。
 */
export async function ensurePaperPdf(ref: PaperRef): Promise<string> {
  // 1) 本地已有（复制 / 惰性已落地）
  try {
    if (lstatSync(ref.pdfPath, { throwIfNoEntry: false })?.isFile()) return ref.pdfPath
  } catch { /* 继续按引用解析 */ }

  const dir = dirname(ref.pdfPath)
  const stem = basename(ref.pdfPath, extname(ref.pdfPath))
  if (isEntryOnly(dir, stem)) throw new ZoteroError('这条文献还没有原文，点击侧栏中的文献即可选择 PDF', 'file-missing')
  const info = readZoteroSidecarAt(dir, stem)
  if (!info || info.mode === 'copy') {
    throw new ZoteroError('这篇论文的 PDF 不在文献库里，也没有可用的 Zotero 引用信息；请在导入窗口重新导入', 'file-missing')
  }

  const materialize = (source: string): string => {
    // 等待 Zotero 响应时，论文可能已移动、删除或由另一次读取完成落地。
    // 不重新创建目录，也不覆盖已存在的目标。
    try {
      copyFileSync(source, ref.pdfPath, constants.COPYFILE_EXCL)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || !lstatSync(ref.pdfPath, { throwIfNoEntry: false })?.isFile()) throw e
    }
    patchZoteroSidecar(dir, stem, { lastPath: source, materializedAt: new Date().toISOString() })
    return ref.pdfPath
  }

  // 2) 上次解析过的路径（Zotero 没开也能读；Zotero 换了文件/删了附件会失败，再走 API）
  if (info.lastPath && validZoteroPdf(info.lastPath)) {
    return info.mode === 'lazy' ? materialize(info.lastPath) : info.lastPath
  }

  // 3) 按附件 key 现解析（需要 Zotero 在运行）
  if (!info.attachmentKey) {
    throw new ZoteroError('这篇 Zotero 引用缺少附件信息，无法定位 PDF；请在导入窗口重新导入', 'bad-response')
  }
  const resolved = await resolveAttachmentPath(info.attachmentKey)
  if (!validZoteroPdf(resolved)) {
    throw new ZoteroError('Zotero 附件不存在或不是有效的 PDF 文件；请在导入窗口重新导入', 'file-missing')
  }
  if (info.mode === 'lazy') return materialize(resolved)
  patchZoteroSidecar(dir, stem, { lastPath: resolved })
  return resolved
}
