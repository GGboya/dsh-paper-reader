// 只在发布前读取 BabelDOC 工作目录。跟踪文件还有完整提示、响应和错误信息，绝不原样归档或返回。
import { lstat, readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { listTranslationVersions, translationStoreDir, translationVersionFolder, type TranslationVersion, type VersionPaperRef } from './translation-versions.ts'

export type ParagraphPair = [source: string, target: string]
export type TranslationAlignment = { v: 1; pages: ParagraphPair[][] }
const MAX_ALIGNMENT = 8 * 1024 * 1024
const validText = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length >= 4 && value.length <= 8192

// 页数组的下标是原始页号减一。跨页和跨栏记录没有可信页号，不参与推断。
export function extractAlignment(raw: unknown): TranslationAlignment | null {
  if (!raw || typeof raw !== 'object' || !('page' in raw) || !Array.isArray(raw.page) ||
      !raw.page.length || raw.page.length > 10000) return null
  const pages: ParagraphPair[][] = []
  let count = 0
  for (const entry of raw.page) {
    const pairs: ParagraphPair[] = []
    pages.push(pairs)
    if (!Array.isArray(entry?.paragraph)) continue
    for (const row of entry.paragraph) {
      const source = row?.pdf_unicode
      if (!validText(source) || !validText(row?.output)) continue
      let target: string = row.output
      // 仅替换本段记录过的格式标记和公式占位符。最终还须在两份实际 PDF 上唯一匹配。
      if (Array.isArray(row.placeholders)) {
        for (const p of row.placeholders.slice(0, 128)) {
          if (p?.type === 'rich_text') {
            for (const token of [p.left_placeholder, p.right_placeholder]) {
              if (typeof token === 'string' && token) target = target.replaceAll(token, '')
            }
          } else if (p?.type === 'formula' && typeof p.placeholder === 'string' && p.placeholder &&
              typeof p.formula_chars === 'string' && p.formula_chars.length <= 512) {
            target = target.replaceAll(p.placeholder, () => p.formula_chars)
          }
          if (target.length > 8192) break
        }
      }
      if (!validText(target) || source === target || !/\p{Script=Han}/u.test(target)) continue
      pairs.push([source, target])
      count++
    }
  }
  return count ? { v: 1, pages } : null
}

async function readLocalJson(root: string, folder: string, name: string, limit: number) {
  // 两级目录都不可是软链，目录名不能从参数拼出相对路径。
  if (!folder || folder === '.' || folder === '..' || basename(folder) !== folder) return null
  const dir = join(root, folder)
  if (!(await lstat(root)).isDirectory() || !(await lstat(dir)).isDirectory()) return null
  const file = join(dir, name)
  const st = await lstat(file)
  if (!st.isFile() || st.size > limit) return null
  return JSON.parse(await readFile(file, 'utf8'))
}

/** 旧引擎无跟踪数据或文件损坏时不阻断正常的译文发布。 */
export async function collectAlignment(work: string | null, stem: string): Promise<TranslationAlignment | null> {
  if (!work) return null
  try {
    const raw = await readLocalJson(work, stem, 'translate_tracking.json', 64 * 1024 * 1024)
    const data = extractAlignment(raw)
    return data && Buffer.byteLength(JSON.stringify(data)) <= MAX_ALIGNMENT ? data : null
  } catch { return null }
}

export async function mergeAlignment(ref: VersionPaperRef, base: TranslationVersion, selection: { total: number, pages: number[] }, fresh: TranslationAlignment | null): Promise<TranslationAlignment | null> {
  if (base.legacy) return fresh
  const old = await readLocalJson(translationStoreDir(ref), translationVersionFolder(base), 'alignment.json', MAX_ALIGNMENT).catch(() => null)
  if (old?.v !== 1 || !Array.isArray(old.pages) || old.pages.length !== selection.total) return fresh
  for (const n of selection.pages) old.pages[n-1] = fresh?.pages[n-1] ?? []
  return { v: 1, pages: old.pages }
}

export async function alignmentPage(ref: VersionPaperRef, version: string, page: number, total: number): Promise<ParagraphPair[]> {
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(total) || page > total) return []
  const state = listTranslationVersions(ref)
  const entry = state.versions.find(v => v.id === version && !v.legacy)
  if (state.warning || !entry) return []
  try {
    const data = await readLocalJson(translationStoreDir(ref), translationVersionFolder(entry), 'alignment.json', MAX_ALIGNMENT)
    if (data?.v !== 1 || !Array.isArray(data.pages) || data.pages.length !== total) return []
    const pairs = data.pages[page - 1]
    if (!Array.isArray(pairs)) return []
    return pairs.filter((p): p is ParagraphPair => Array.isArray(p) && p.length === 2 && validText(p[0]) && validText(p[1]))
  } catch { return [] }
}
