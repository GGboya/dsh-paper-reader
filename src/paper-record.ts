// 文献身份与可携带的书目信息。只读扫描不写盘；旧条目首次保存时才取得 id。
import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

export const RECORD_SUFFIX = '.paper.json'
export const UUID = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/
export const ID_TOPIC = '.dpr-id'
export interface Metadata {
  title: string
  authors: string[]
  year: string
  venue: string
  type: string
  volume: string
  issue: string
  pages: string
  publisher: string
  isbn: string
  url: string
  doi: string
  arxiv: string
  abstract: string
  tags: string[]
  collections: string[]
}
export type Attachment = { id: string; name: string; bytes: number }
export interface PaperRecord {
  v: 1
  id: string
  revision: number
  entryOnly: boolean
  fields: Metadata
  attachments: Attachment[]
  // 仅用于接续登记前在此位置创建的会话，不接受从外部传入任意会话 ID。
  legacyAt?: string
}

const limits = { type: 100, volume: 120, issue: 120, pages: 250, publisher: 1000, isbn: 250, url: 4096, title: 1000, year: 4, venue: 1000, doi: 512, arxiv: 128, abstract: 32000 }
export function emptyMetadata(title = ''): Metadata {
  return { title, type: '', volume: '', issue: '', pages: '', publisher: '', isbn: '', url: '', authors: [], year: '', venue: '', doi: '', arxiv: '', abstract: '', tags: [], collections: [] }
}
function cleanText(raw: unknown, limit: number, key: string) {
  if (typeof raw !== 'string' || raw.length > limit || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(raw)) {
    throw new Error('字段无效或超长：' + key)
  }
  return raw.trim()
}
export function mergeFields(current: Metadata, patch: unknown): Metadata {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('文献信息格式无效')
  const result = { ...current }
  for (const [k, value] of Object.entries(patch)) {
    if (k === 'authors' || k === 'tags' || k === 'collections') {
      if (!Array.isArray(value) || value.length > (k === 'authors' ? 3000 : 500)) throw new Error('列表无效或超长：' + k)
      const items = value.map(v => cleanText(v, 1000, k)).filter(Boolean)
      result[k] = k === 'authors' ? items : [...new Set(items)]
    } else if (Object.hasOwn(limits, k)) {
      const key = k as keyof typeof limits
      let s = cleanText(k === 'year' && typeof value === 'number' ? String(value) : value, limits[key], k)
      if (k === 'year' && s && !/^\d{4}$/.test(s)) throw new Error('年份应为四位数字')
      if (k === 'doi') s = s.replace(/^(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)/i, '')
      if (k === 'arxiv') s = s.replace(/^(?:arxiv:\s*|https?:\/\/arxiv\.org\/(?:abs|pdf)\/)/i, '').replace(/\.pdf$/i, '')
      result[key] = s
    } else throw new Error('未知文献字段：' + k)
  }
  return result
}
export function readRegularJson(path: string): unknown {
  const st = lstatSync(path, { throwIfNoEntry: false })
  if (!st) return undefined
  if (!st.isFile() || st.size > 2_000_000) throw new Error('文献信息文件异常或过大')
  return JSON.parse(readFileSync(path, 'utf8'))
}
export function readRecord(dir: string, name: string): PaperRecord | null {
  const raw = readRegularJson(join(dir, name + RECORD_SUFFIX))
  if (raw === undefined) return null
  const r = raw as PaperRecord
  if (r?.v !== 1 || typeof r.id !== 'string' || !UUID.test(r.id) || !Number.isSafeInteger(r.revision) || r.revision < 1 ||
      typeof r.entryOnly !== 'boolean' || !Array.isArray(r.attachments) ||
      (r.legacyAt !== undefined && typeof r.legacyAt !== 'string')) throw new Error('文献记录无效，已保留原文件')
  for (const item of r.attachments) {
    if (typeof item?.id !== 'string' || !UUID.test(item.id) || !Number.isSafeInteger(item.bytes) || item.bytes < 0 ||
        !cleanText(item.name, 250, 'name') || /[\\/\r\n]/.test(item.name)) throw new Error('附件清单无效')
  }
  const fields = mergeFields(emptyMetadata(), r.fields)
  if (Object.keys(fields).some(k => !Object.hasOwn(r.fields, k))) throw new Error('文献字段不完整')
  return { v: 1, id: r.id, revision: r.revision, entryOnly: r.entryOnly, fields,
    attachments: r.attachments.map(({ id, name, bytes }) => ({ id, name, bytes })),
    ...(r.legacyAt ? { legacyAt: r.legacyAt } : {}) }
}

export function isEntryOnly(dir: string, name: string) {
  try { return readRecord(dir, name)?.entryOnly === true } catch { return false }
}
export function newRecord(fields: Metadata, entryOnly = false): PaperRecord {
  return { v: 1, id: randomUUID(), revision: 1, entryOnly, fields: mergeFields(emptyMetadata(), fields), attachments: [] }
}
/** 单进程内同步提交，同目录临时文件 + 改名。坏文件、并发旧版本和路径复用都不能覆盖。 */
export function storeRecord(dir: string, name: string, next: PaperRecord, previous?: PaperRecord | null) {
  const current = readRecord(dir, name)
  if (current?.id !== previous?.id || current?.revision !== previous?.revision) throw new Error('文献信息已变动，请刷新后重试')
  const target = join(dir, name + RECORD_SUFFIX)
  const raw = JSON.stringify(next, null, 2) + '\n'
  if (Buffer.byteLength(raw) > 2_000_000) throw new Error('文献记录超过 2 MB')
  const tmp = join(dir, '.dpr-' + randomUUID())
  writeFileSync(tmp, raw, { flag: 'wx', mode: 0o600 })
  try { renameSync(tmp, target) } catch (err) { unlinkSync(tmp); throw err }
}

export function attachmentName(stem: string, id: string) {
  if (!UUID.test(id)) throw new Error('附件标识无效')
  return stem + '.attachment-' + id
}
