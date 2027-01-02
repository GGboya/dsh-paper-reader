// translation-versions.ts — 每篇论文的译文版本清单与不可变版本文件。
//
// 布局：
//   新布局 <专题>/<论文>/<论文>.pdf       → <专题>/<论文>/.translations/
//   旧平铺 <专题>/<论文>.pdf              → <专题>/.<论文>.translations/
// 旧版 <论文>-zh.pdf / -dual.pdf 作为 v1（legacy）兼容读取；新产物发布到 .translations/vN/。
// activeId 只是指针：预览/切换/回滚不复制 PDF，重译也绝不先删当前版本。
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { copyFile, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve } from 'node:path'
import type { TranslationAlignment } from './translation-alignment.ts'
import { randomBytes } from 'node:crypto'

export interface VersionPaperRef { pdfPath: string; name?: string }
export type TranslationVariant = 'zh' | 'dual'
export interface TranslationVersion {
  id: string
  createdAt: string
  model: string | null
  provider: string | null
  endpointId: string | null
  variants: { zh: boolean; dual: boolean }
  bytes: number
  legacy?: boolean
  translatedPages?: number[]
  revision?: number
}
export interface TranslationVersionState {
  activeId: string | null
  versions: TranslationVersion[]
  warning?: string
}
export interface PublishVersionInput {
  target?: { versionId: string | null; revision: number }
  translatedPages?: number[]
  replaySource?: string
  isCancelled?: () => boolean
  alignment?: TranslationAlignment | null
  model?: string | null
  provider?: string | null
  endpointId?: string | null
  files: Array<{ source: string; variant: TranslationVariant }>
}

const VERSION_ID = /^v[1-9]\d*$/

function stemOf(ref: VersionPaperRef): string {
  return basename(ref.pdfPath, extname(ref.pdfPath))
}
export function translationStoreDir(ref: VersionPaperRef): string {
  const parent = dirname(ref.pdfPath)
  const stem = stemOf(ref)
  return basename(parent) === stem ? join(parent, '.translations') : join(parent, `.${stem}.translations`)
}
/** library-manage 在旧平铺改名/移动时按这个精确条目名连带处理。 */
export function translationStoreEntryName(ref: VersionPaperRef): string {
  return basename(translationStoreDir(ref))
}
function indexPath(ref: VersionPaperRef): string { return join(translationStoreDir(ref), 'index.json') }
function canonicalVariant(ref: VersionPaperRef, variant: TranslationVariant): string {
  return ref.pdfPath.slice(0, -extname(ref.pdfPath).length) + (variant === 'zh' ? '-zh.pdf' : '-dual.pdf')
}
function validVersionId(id: unknown): id is string { return typeof id === 'string' && VERSION_ID.test(id) && Number.isSafeInteger(Number(id.slice(1))) }
function normalizedPages(pages: number[]): number[] {
  if (!Array.isArray(pages) || !pages.every(p => Number.isSafeInteger(p) && p > 0)) throw new Error('已译页码无效')
  return [...new Set(pages)].sort((a, b) => a - b)
}
/** 非 legacy 版本的目录名，供 PDF、alignment.json 和 replay.sqlite 共用。 */
export function translationVersionFolder(version: Pick<TranslationVersion, 'id' | 'revision'>): string {
  const { id, revision = 0 } = version
  if (!validVersionId(id) || !Number.isSafeInteger(revision) || revision < 0) throw new Error('译文版本或修订号无效')
  return revision ? `${id}-r${revision}` : id
}
function safeFile(path: string): boolean {
  try { return lstatSync(path).isFile() } catch { return false }
}
function fileBytes(path: string): number {
  try { return statSync(path).size } catch { return 0 }
}
function versionFile(ref: VersionPaperRef, version: TranslationVersion, variant: TranslationVariant): string {
  return version.legacy ? canonicalVariant(ref, variant) : join(translationStoreDir(ref), translationVersionFolder(version), `${variant}.pdf`)
}
function hydrate(ref: VersionPaperRef, raw: Partial<TranslationVersion> & { id: string }): TranslationVersion | null {
  if (!validVersionId(raw.id)) return null
  const legacy = raw.legacy === true
  const base = { ...raw, legacy } as TranslationVersion
  const revision = raw.revision === undefined ? 0 : raw.revision
  const folder = translationVersionFolder({ id: raw.id, revision })
  if (legacy && (raw.id !== 'v1' || revision !== 0)) throw new Error('旧版译文记录异常')
  if (!legacy && !lstatSync(join(translationStoreDir(ref), folder)).isDirectory()) throw new Error('译文版本目录异常')
  const zh = safeFile(versionFile(ref, base, 'zh'))
  const dual = safeFile(versionFile(ref, base, 'dual'))
  if (!zh && !dual) return null
  return {
    id: raw.id,
    revision,
    ...(raw.translatedPages === undefined ? {} : { translatedPages: normalizedPages(raw.translatedPages) }),
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : '',
    model: typeof raw.model === 'string' && raw.model ? raw.model : null,
    provider: typeof raw.provider === 'string' && raw.provider ? raw.provider : null,
    endpointId: typeof raw.endpointId === 'string' && raw.endpointId ? raw.endpointId : null,
    variants: { zh, dual },
    bytes: (zh ? fileBytes(versionFile(ref, base, 'zh')) : 0) + (dual ? fileBytes(versionFile(ref, base, 'dual')) : 0),
    ...(legacy ? { legacy: true } : {}),
  }
}
function legacyVersion(ref: VersionPaperRef): TranslationVersion | null {
  const candidate = { id: 'v1', legacy: true } as TranslationVersion
  const hydrated = hydrate(ref, candidate)
  if (!hydrated) return null
  const paths = (['zh', 'dual'] as const).filter((v) => hydrated.variants[v]).map((v) => versionFile(ref, hydrated, v))
  const mtimes = paths.map((p) => { try { return statSync(p).mtimeMs } catch { return 0 } }).filter(Boolean)
  if (mtimes.length) hydrated.createdAt = new Date(Math.min(...mtimes)).toISOString()
  return hydrated
}
function byNewest(a: TranslationVersion, b: TranslationVersion): number {
  const ai = validVersionId(a.id) ? Number(a.id.slice(1)) : 0
  const bi = validVersionId(b.id) ? Number(b.id.slice(1)) : 0
  return bi - ai || b.createdAt.localeCompare(a.createdAt)
}
function fallbackState(ref: VersionPaperRef, warning?: string): TranslationVersionState {
  const legacy = legacyVersion(ref)
  return { activeId: legacy?.id ?? null, versions: legacy ? [legacy] : [], ...(warning ? { warning } : {}) }
}

/** 同步读取（zhStatus / pdfVariantPath 的既有同步契约不变）；坏清单回退旧版，但发布/删除会拒绝覆盖。 */
export function listTranslationVersions(ref: VersionPaperRef): TranslationVersionState {
  const store = translationStoreDir(ref)
  try {
    const storeStat = lstatSync(store)
    if (!storeStat.isDirectory() || storeStat.isSymbolicLink()) return fallbackState(ref, '译文版本目录异常，已回退到旧版译文；历史文件未改动')
  } catch { /* 目录不存在：仅旧版或尚未翻译 */ }
  const path = indexPath(ref)
  if (!existsSync(path)) return fallbackState(ref)
  try {
    if (!safeFile(path)) throw new Error('译文版本清单异常')
    const raw = readIndex(ref)
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.versions)) return fallbackState(ref, '译文版本清单损坏，已回退到旧版译文；历史文件未改动')
    const versions: TranslationVersion[] = []
    for (const item of raw.versions) {
      if (!item || typeof item !== 'object') continue
      const hydrated = hydrate(ref, item as Partial<TranslationVersion> & { id: string })
      if (hydrated && !versions.some((v) => v.id === hydrated.id)) versions.push(hydrated)
    }
    const legacy = legacyVersion(ref)
    if (!raw.legacyRetired && legacy && !versions.some((v) => v.id === legacy.id)) versions.push(legacy)
    versions.sort(byNewest)
    if (!versions.length) return { activeId: null, versions: [] }
    const activeId = typeof raw.activeId === 'string' && versions.some((v) => v.id === raw.activeId) ? raw.activeId : versions[0]!.id
    return { activeId, versions }
  } catch {
    return fallbackState(ref, '译文版本清单无法读取，已回退到旧版译文；历史文件未改动')
  }
}

export function activeTranslationVersion(ref: VersionPaperRef): string | null {
  return listTranslationVersions(ref).activeId
}

/** 解析某个变体的实际文件；显式 version 不存在时抛错，绝不静默换成另一版。 */
export function translationVariantPath(ref: VersionPaperRef, variant: TranslationVariant, versionId?: string | null): string {
  const state = listTranslationVersions(ref)
  const id = versionId || state.activeId
  const version = state.versions.find((v) => v.id === id)
  if (!version) throw new Error(versionId ? `译文版本不存在：${versionId}` : '当前没有可用的译文版本')
  if (!version.variants[variant]) throw new Error(`译文版本 ${version.id} 没有${variant === 'zh' ? '纯中文' : '中英对照'}产物`)
  return versionFile(ref, version, variant)
}

function assertWritableStore(ref: VersionPaperRef): void {
  const dir = translationStoreDir(ref)
  try {
    const st = lstatSync(dir)
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('译文版本目录不是普通目录，已拒绝写入')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  const index = indexPath(ref)
  if (existsSync(index)) {
    const state = listTranslationVersions(ref)
    if (state.warning) throw new Error('译文版本清单损坏，已停止发布以免覆盖历史记录；请先备份并修复 .translations/index.json')
  }
}
function readIndex(ref: VersionPaperRef) {
  return JSON.parse(readFileSync(indexPath(ref), 'utf8')) as {
    activeId?: unknown; versions?: unknown; lastId?: number; legacyRetired?: boolean; undo?: RepairUndo
  }
}

// 同一阅读器进程内，发布、切换和删除都在取得写入权后重新读取清单。
const writes = new Map<string, Promise<void>>()
async function serializeWrite<T>(ref: VersionPaperRef, action: () => Promise<T>): Promise<T> {
  const path = resolve(translationStoreDir(ref))
  const key = process.platform === 'win32' ? path.toLowerCase() : path
  const result = (writes.get(key) ?? Promise.resolve()).then(action)
  const done = result.then(() => {}, () => {})
  writes.set(key, done)
  try { return await result } finally { if (writes.get(key) === done) writes.delete(key) }
}
function checkCancelled(isCancelled?: () => boolean) {
  if (isCancelled?.()) throw new Error('翻译已取消')
}
async function writeState(ref: VersionPaperRef, state: TranslationVersionState, isCancelled?: () => boolean, undo?: RepairUndo): Promise<void> {
  assertWritableStore(ref)
  const dir = translationStoreDir(ref)
  await mkdir(dir, { recursive: true })
  const previous = existsSync(indexPath(ref)) ? readIndex(ref) : {}
  // 删除最高版本后也不复用 ID，避免旧任务通过 revision=0 检查。
  const lastId = highestVersionNumber(ref, state.versions, previous.lastId)
  const legacyRetired = previous.legacyRetired === true || state.versions.some(v => v.id === 'v1' && !!v.revision)
  const payload = JSON.stringify({ v: 1, lastId, legacyRetired, undo, activeId: state.activeId, versions: [...state.versions].sort(byNewest) }, null, 2)
  const tmp = join(dir, `index.json.tmp-${process.pid}-${randomBytes(4).toString('hex')}`)
  try {
    checkCancelled(isCancelled)
    await writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600 })
    checkCancelled(isCancelled)
    await rename(tmp, indexPath(ref))
  } finally {
    await rm(tmp, { force: true }).catch(() => {})
  }
}

function highestVersionNumber(ref: VersionPaperRef, versions: TranslationVersion[], max = 0): number {
  if (!Number.isSafeInteger(max) || max < 0) throw new Error('译文版本序号异常')
  for (const v of versions) if (validVersionId(v.id)) max = Math.max(max, Number(v.id.slice(1)))
  try {
    for (const e of readdirSync(translationStoreDir(ref), { withFileTypes: true })) {
      if (e.isDirectory() && validVersionId(e.name)) max = Math.max(max, Number(e.name.slice(1)))
    }
  } catch { /* 首次创建 */ }
  return max
}

/** 成功后一次发布：先完整搬入候选目录，再原子切换清单；任何失败都不改变当前版本。 */
export async function publishTranslationVersion(ref: VersionPaperRef, input: PublishVersionInput): Promise<TranslationVersion> {
  return serializeWrite(ref, () => publishLocked(ref, input))
}

async function publishLocked(ref: VersionPaperRef, input: PublishVersionInput, repairBase?: string): Promise<TranslationVersion> {
  checkCancelled(input.isCancelled)
  if (!input.files.length) throw new Error('没有可发布的译文产物')
  assertWritableStore(ref)
  const state = listTranslationVersions(ref)
  const { target } = input
  const previous = target && state.versions.find(v => v.id === target.versionId)
  if (target) {
    if (target.versionId === null) {
      if (state.versions.length || target.revision !== 0) throw new Error('译文版本已变化，请刷新后重试')
    } else {
      if (!previous) throw new Error('目标译文版本不存在或已删除，请刷新后重试')
      if (target.revision !== (previous.revision ?? 0)) throw new Error('目标译文版本已更新，请刷新后重试')
    }
  }
  const translatedPages = input.translatedPages === undefined ? previous?.translatedPages : normalizedPages(input.translatedPages)
  const id = 'v' + (highestVersionNumber(ref, state.versions,
    existsSync(indexPath(ref)) ? readIndex(ref).lastId : 0) + 1)
  const revision = 0
  const dir = join(translationStoreDir(ref), translationVersionFolder({ id, revision }))
  await mkdir(translationStoreDir(ref), { recursive: true })
  await mkdir(dir) // 已存在就失败：中断残留/孤儿目录绝不覆盖
  try {
    const variants = { zh: false, dual: false }
    let bytes = 0
    for (const file of input.files) {
      if (file.variant !== 'zh' && file.variant !== 'dual') throw new Error('未知译文变体')
      if (variants[file.variant] || !safeFile(file.source)) throw new Error('译文产物重复或文件无效')
      const target = join(dir, `${file.variant}.pdf`)
      // Drafts can live on a different drive. Keep them available if publication fails.
      if (repairBase) await copyFile(file.source, target)
      else await rename(file.source, target)
      variants[file.variant] = true
      bytes += fileBytes(target)
    }
    if (input.replaySource !== undefined) {
      if (!safeFile(input.replaySource)) throw new Error('译文复用缓存文件无效')
      await copyFile(input.replaySource, join(dir, 'replay.sqlite'))
    }
    if (input.alignment) {
      // 在 activeId 切换前随版本写入。索引是可选产物，写失败不影响已生成的 PDF。
      try {
        await writeFile(join(dir, 'alignment.json'), JSON.stringify(input.alignment), { flag: 'wx', mode: 0o600 })
      } catch { console.warn('[dsh-paper-reader] 无法保存译文段落索引，将按版面定位引用') }
    }
    const version: TranslationVersion = {
      id,
      revision,
      ...(translatedPages === undefined ? {} : { translatedPages }),
      createdAt: new Date().toISOString(),
      model: input.model === undefined ? previous?.model ?? null : input.model || null,
      provider: input.provider === undefined ? previous?.provider ?? null : input.provider || null,
      endpointId: input.endpointId === undefined ? previous?.endpointId ?? null : input.endpointId || null,
      variants,
      bytes,
    }
    // A selection reads its base, but never replaces the user's archived files.
    const undo = repairBase ? { id, base: repairBase, token: randomBytes(16).toString('hex') } : undefined
    await writeState(ref, { activeId: id, versions: [version, ...state.versions] }, input.isCancelled, undo)
    return version
  } catch (e) {
    // 只删这次新建的候选目录；index.json 尚未指向它，当前版本与历史版本都不动。
    await rm(dir, { recursive: true, force: true })
    throw e
  }
}

export async function activateTranslationVersion(ref: VersionPaperRef, id: string): Promise<TranslationVersionState> {
  return serializeWrite(ref, () => activateLocked(ref, id))
}

async function activateLocked(ref: VersionPaperRef, id: string): Promise<TranslationVersionState> {
  const state = listTranslationVersions(ref)
  if (state.warning) throw new Error(state.warning)
  if (!state.versions.some((v) => v.id === id)) throw new Error(`译文版本不存在：${id}`)
  await writeState(ref, { ...state, activeId: id })
  return { ...state, activeId: id }
}

export async function deleteTranslationVersion(ref: VersionPaperRef, id: string): Promise<TranslationVersionState> {
  return serializeWrite(ref, () => deleteLocked(ref, id))
}

async function deleteLocked(ref: VersionPaperRef, id: string): Promise<TranslationVersionState> {
  const state = listTranslationVersions(ref)
  if (state.warning) throw new Error(state.warning)
  const version = state.versions.find((v) => v.id === id)
  if (!version) throw new Error(`译文版本不存在：${id}`)
  if (state.activeId === id) throw new Error('当前版本不能直接删除；请先切换到另一个版本')
  const next = { activeId: state.activeId, versions: state.versions.filter((v) => v.id !== id) }
  const dir = join(translationStoreDir(ref), translationVersionFolder(version))
  if (!version.legacy && !lstatSync(dir).isDirectory()) throw new Error('译文版本目录异常，已拒绝删除')
  // 先更新清单，再删文件：中途失败时当前/剩余版本仍可解析，不会把清单指向残缺版本。
  await writeState(ref, next)
  if (version.legacy) {
    await rm(canonicalVariant(ref, 'zh'), { force: true })
    await rm(canonicalVariant(ref, 'dual'), { force: true })
  } else {
    await rm(dir, { recursive: true, force: true })
  }
  return next
}

// Publish the immutable version and its single undo link in one index write.
type RepairUndo = { id: string; base: string; token: string }

export async function publishRepair(ref: VersionPaperRef, input: PublishVersionInput, versionId: string,
  expectedActive: string | null = versionId): Promise<TranslationVersion> {
  return serializeWrite(ref, async () => {
    const state = listTranslationVersions(ref)
    const base = state.versions.find(v => v.id === versionId)
    if (state.warning || !base || state.activeId !== expectedActive || input.target?.versionId !== versionId)
      throw new Error('译文版本已变化，请刷新后重试')
    for (const variant of ['zh', 'dual'] as const) {
      const file = input.files.find(f => f.variant === variant)
      if (!!file !== base.variants[variant] || (file && !fileBytes(file.source))) throw new Error('校对文件不完整')
    }
    const replay = join(translationStoreDir(ref), translationVersionFolder(base), 'replay.sqlite')
    const replaySource = input.replaySource ?? (!base.legacy && safeFile(replay) ? replay : undefined)
    return publishLocked(ref, replaySource ? { ...input, replaySource } : input, versionId)
  })
}

function currentUndo(ref: VersionPaperRef, id: string) {
  const state = listTranslationVersions(ref)
  if (state.warning || state.activeId !== id || !existsSync(indexPath(ref))) return null
  const undo = readIndex(ref).undo
  if (!undo || undo.id !== id || typeof undo.token !== 'string' || !/^[a-f0-9]{32}$/.test(undo.token)) return null
  const base = state.versions.find(v => v.id === undo.base && v.id !== id)
  return base ? { base, token: undo.token } : null
}

export function repairUndoHandle(ref: VersionPaperRef, id: string) {
  try { return currentUndo(ref, id)?.token ?? null } catch { return null }
}

export async function undoRepair(ref: VersionPaperRef, id: string, token: string): Promise<TranslationVersion> {
  return serializeWrite(ref, async () => {
    const undo = currentUndo(ref, id)
    if (!undo || undo.token !== token) throw new Error('没有可撤销的修改')
    const { base } = undo
    for (const variant of ['zh', 'dual'] as const) {
      if (!base.variants[variant]) continue
      const path = translationVariantPath(ref, variant, base.id)
      if (!safeFile(path) || !fileBytes(path)) throw new Error('撤销文件不完整')
    }
    await activateLocked(ref, base.id)
    return base
  })
}
