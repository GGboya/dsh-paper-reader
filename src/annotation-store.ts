// 笔记和高亮各自存盘。整个读改写过程排队，避免两个请求都从同一份快照开始。
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

const tails = new Map<string, Promise<void>>()

export async function serializeAnnotation<T>(path: string, change: () => Promise<T>): Promise<T> {
  const key = resolve(path)
  const result = (tails.get(key) ?? Promise.resolve()).then(change)
  // 失败只交给本次请求，后续请求仍可执行；只允许队尾清理自己的记录。
  const done = result.then(() => {}, () => {})
  tails.set(key, done)
  try { return await result } finally {
    if (tails.get(key) === done) tails.delete(key)
  }
}

export class AnnotationError extends Error {
  constructor(readonly code: 'annotation-conflict' | 'annotation-protected', message: string) {
    super(message)
  }
}

export function checkRevision(expected: unknown, item: { updated: string } | undefined) {
  // 未传版本的旧客户端仍然可用；带版本的更新不能复活别人刚删除的条目。
  if (expected !== undefined && (!item || expected !== item.updated)) {
    throw new AnnotationError('annotation-conflict', '这条标注已在别处修改或删除。请保留草稿，重新加载后核对。')
  }
}

export function nextRevision(previous?: string | null) {
  return new Date(Math.max(Date.now(), (Date.parse(previous ?? '') || 0) + 1)).toISOString()
}

export function protectOriginal(message: string): never {
  throw new AnnotationError('annotation-protected', message)
}

export type ReportProblem = (message: string) => void

/** 展示时保留可读条目；修改时传入 protectOriginal，避免把损坏、超限或暂时读不到的文件当空表覆盖。 */
export async function loadAnnotations<T extends { id: string; body: string; quote: string; anchor?: { doc?: string } }>(
  path: string, key: 'notes' | 'highlights', normalize: (item: unknown, fallbackTime: string) => T | null,
  limit: number, report?: ReportProblem
): Promise<{ updated: string | null; items: T[] }> {
  const empty = { updated: null, items: [] }
  const type = key === 'notes' ? '笔记' : '高亮'
  let raw: string, fallbackTime: string
  try {
    const info = await lstat(path)
    if (!info.isFile()) {
      report?.(type + '路径不是普通文件，已停止写入。请检查文献目录。')
      return empty
    }
    // 旧数据可能没有时间戳。用文件时间，保证只读操作不会凭空产生编辑冲突。
    fallbackTime = info.mtime.toISOString()
    raw = await readFile(path, 'utf8')
  } catch (err) {
    if (err instanceof AnnotationError) throw err
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') report?.(type + '文件读取失败，已停止写入。请检查文件权限。')
    return empty
  }
  let data: Record<string, unknown> | null
  try { data = JSON.parse(raw) } catch { data = null }
  const list = data?.[key]
  const problem = type + '文件格式异常，已保留原文件并停止写入。请先备份并修复 .' + key + '.json。'
  if (!Array.isArray(list)) {
    report?.(problem)
    return empty
  }
  const items: T[] = []
  let lossy = false
  for (const entry of list) {
    const item = normalize(entry, fallbackTime)
    if (!item) { lossy = true; continue }
    // 展示时允许限长或忽略不合法的锚点，但不得在下一次保存时丢掉磁盘上的文字和位置。
    if ((entry.body != null && entry.body !== item.body) ||
        (entry.quote != null && entry.quote !== item.quote) ||
        (entry.anchor != null && !item.anchor) ||
        (entry.anchor?.doc != null && entry.anchor.doc !== item.anchor?.doc)) lossy = true
    items.push(item)
  }
  if ((data?.v !== undefined && data.v !== 1) || list.length > limit ||
      lossy || new Set(items.map(x => x.id)).size !== items.length) {
    report?.(problem)
  }
  return { updated: typeof data?.updated === 'string' ? data.updated : null, items: items.slice(0, limit) }
}

/** 临时文件名与 library-manage.ts 中的 TMP_RE 一致。 */
export async function writeAnnotations(path: string, file: object): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const tmp = path + '.tmp-' + process.pid + '-' + randomUUID().slice(0, 8)
  try {
    await writeFile(tmp, JSON.stringify(file, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    await rename(tmp, path)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') await unlink(tmp).catch(() => {})
    throw err
  }
}
