import { copyFile, lstat, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { listTranslationVersions, translationStoreDir, translationVariantPath, type TranslationVersionState, type VersionPaperRef } from './translation-versions.ts'

export interface PageSelection {
  mode: 'fill' | 'retry' | 'reflow'
  pages: number[]
  total: number
  versionId: string | null
  revision: number
  includeUntranslated?: boolean
}

// Physical page numbers only. Both paths and coverage are resolved on the host.
export function validateSelection(input: unknown, state: TranslationVersionState): PageSelection {
  if (!input || typeof input !== 'object') throw new Error('请选择页码范围')
  const { mode, pages, total, versionId, revision, includeUntranslated } = input as PageSelection
  if (!['fill', 'retry', 'reflow'].includes(mode) || !Number.isSafeInteger(total) || total < 1 || total > 100000 ||
      !Array.isArray(pages) || !pages.length || pages.length > 100000 ||
      pages.some(n => !Number.isSafeInteger(n) || n < 1 || n > total)) throw new Error('页码范围无效，请重新选择')
  const base = state.versions.find(v => v.id === versionId)
  if (state.warning || (versionId === null ? state.versions.length > 0 || mode !== 'fill' : !base) ||
      revision !== (base?.revision ?? 0)) throw new Error('译文版本已变化，请刷新后重新选择')
  const known = new Set(base?.translatedPages)
  if (base?.translatedPages?.some(n => n > total)) throw new Error('文档页数已变化，请重新检查原文')
  const selected = [...new Set(pages)].sort((a, b) => a - b)
  const old = selected.filter(p => known.has(p))
  if (mode === 'retry' && old.length && old.length < selected.length && includeUntranslated !== true)
    throw new Error('请选择是否同时补译未译页')
  const targets = mode === 'fill' ? selected.filter(n => !known.has(n)) :
    mode === 'reflow' && base?.translatedPages ? old : selected
  if (!targets.length) throw new Error('所选范围没有可处理的页面')
  return { mode, pages: targets, total, versionId, revision, includeUntranslated: includeUntranslated === true }
}

export async function prepareSelection(ref: VersionPaperRef, input: PageSelection, file: string, replay: string) {
  const state = listTranslationVersions(ref)
  const selection = validateSelection(input, state)
  const base = state.versions.find(v => v.id === selection.versionId)
  if (base && (!base.variants.zh || !base.variants.dual))
    throw new Error('目标版本需要同时具有中文与双语 PDF，原译文保持不变')
  const baseZh = base?.variants.zh ? translationVariantPath(ref, 'zh', base.id) : null
  const baseDual = base?.variants.dual ? translationVariantPath(ref, 'dual', base.id) : null
  if (base && !base.legacy && (baseZh || baseDual)) {
    const dir = dirname((baseZh || baseDual)!)
    if (!(await lstat(translationStoreDir(ref))).isDirectory() || !(await lstat(dir)).isDirectory())
      throw new Error('译文目录异常')
    const previous = join(dir, 'replay.sqlite')
    const st = await lstat(previous).catch(err => { if (err.code !== 'ENOENT') throw err })
    if (st?.isFile()) await copyFile(previous, replay)
  }
  if (selection.mode === 'reflow' && !(await lstat(replay).catch(() => null))?.isFile())
    throw new Error('此版本缺少可复用的译文记录，无法离线重新排版。未调用模型。')
  await writeFile(file, JSON.stringify({ ...selection, baseZh, baseDual }), { flag: 'wx', mode: 0o600 })
  const translatedPages = [...new Set([...(base?.translatedPages ?? []), ...selection.pages])].sort((a,b) => a-b)
  return { base, translatedPages, selection }
}

export async function verifySelection(file: string, failures: number) {
  if (failures || await readFile(file + '.done', 'utf8').catch(() => '') !== 'ok')
    throw new Error('选页任务未完整完成，原译文保持不变')
}
