// storage-config.ts — 存储目录（文献库放在哪）的解析、校验与整库搬迁（纯函数，不依赖 Cordis）。
//
// 为什么需要它：默认文献库在 ~/.dsh-paper-reader/data（Windows 上落在系统盘 C:）。打开库外 PDF 时
// 插件会把 PDF 复制进文献库，生成译文后还会再多存一份，C 盘容易被吃满。这个模块让用户把文献库
// 指到别的磁盘——入口在「设置 → 论文伴读 → 存储目录」，保存后**立即生效**，不用重启。
//
// 优先级（与其它配置同一约定：设置页 > profile > 环境变量 > 默认）：
//   1. 设置页落的 `$DSH_HOME/.dsh-paper-reader/storage.json`（0600）
//   2. profile `cordis.patch.yml` 里插件配置的 `dataDir`
//   3. 环境变量 `DSH_PAPER_READER_DATA`
//   4. 默认 `~/.dsh-paper-reader/data`
// 配置文件**刻意不放 dataDir**：它就是用来找到 dataDir 的（搬走文献库之后插件仍然找得到设置）。
//
// 解析是**同步**的：host / tools 里几十处调用点都是同步的 `listPapers(dataDir)` / `resolvePaper(dataDir)`，
// 不可能逐个改成 await。小文件按 mtime+size 缓存，自己写完立刻清缓存。
//
// 搬迁 = **复制 + 校验 + 切换**，绝不删除原目录：
//   · 先整个复制到目标旁边的临时目录 `<目标>.dpr-copying-<时间>`，逐文件校验（文件清单 + 大小）通过后
//     才改名成目标、最后才切换配置——中途失败时原库与配置都一字未动；
//   · 原目录的文件**保留**（由用户确认新位置无误后自行删除）：伴读会话的工作目录是绝对路径，
//     自动删原目录会让还在运行的旧会话踩空，也会在复制出错时造成不可恢复的损失。
//
// 伴读会话 id：老位置沿用 `dpr-<b64(topic/name)>`；设置页指定了**别的**存储目录时改用
// `dps-<位置>-<b64(topic/name)>`——会话的工作目录是创建时的绝对路径，换盘之后旧会话对不上新位置，
// 按位置区分后旧会话「脱钩」而不是留下一批工作目录已失效的会话（与论文移动/改名的既有语义一致）。

import { accessSync, constants as fsConstants, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { chmod, copyFile, mkdir, readdir, readlink, rename, rm, rmdir, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { posix as pathPosix, win32 as pathWin32 } from 'node:path'
import { createHash } from 'node:crypto'
import { dshHome, listPapers } from './library.ts'

export type StorageSource = 'file' | 'profile' | 'env' | 'default'

export interface LibraryLocation {
  /** 文献库根目录（已 resolve；不保证存在） */
  dir: string
  source: StorageSource
}

// ═══════════════════════════════════════════════════════════════════════════
// 路径比较
// ═══════════════════════════════════════════════════════════════════════════

/** 某个平台语义下的 path 模块：校验规则可以按「目标平台」算（测试在 macOS/Linux 上也能验 Windows 路径）。 */
function pathOf(platform: NodeJS.Platform): typeof pathPosix {
  return platform === 'win32' ? pathWin32 : pathPosix
}

/** 默认文件系统是否大小写不敏感（Windows / macOS）。Linux 上大小写敏感，不做折叠。 */
function caseInsensitive(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' || platform === 'darwin'
}

/** 比较用的归一化：大小写折叠 + NFC（macOS 上 homedir 可能是 NFD、用户输入是 NFC）+ 分隔符统一成 `/`。
 *  统一分隔符是为了让比较与「路径是哪个平台语义下算出来的」无关（校验可以按目标平台算）。 */
function foldPath(p: string, platform: NodeJS.Platform = process.platform): string {
  const n = platform === 'darwin' ? p.normalize('NFC') : p
  return (caseInsensitive(platform) ? n.toLowerCase() : n).replace(/\\/g, '/')
}

/** 去掉末尾分隔符（根目录 `/` 保留）。 */
function stripSep(p: string): string {
  const q = p.replace(/[\\/]+$/, '')
  return q === '' ? p : q
}

/** 比较用：保证以 `/` 结尾（子路径判定用）。 */
function withSep(p: string): string {
  return p.endsWith('/') ? p : p + '/'
}

/**
 * 一个路径的几种等价写法（都过 fold）：字面 resolve 结果 + 存在时的真实路径
 * （符号链接、macOS 的 /tmp → /private/tmp）。比较时任取一对命中即可。
 */
function pathForms(p: string): string[] {
  const out = [foldPath(stripSep(resolve(p)))]
  try {
    const real = foldPath(stripSep(realpathSync(p)))
    if (!out.includes(real)) out.push(real)
  } catch {
    // 不存在：只有字面形态
  }
  return out
}

/** 同一个目录（大小写不敏感盘上 `Papers` 与 `papers` 是同一处）。 */
export function sameDir(a: string, b: string): boolean {
  const fa = pathForms(a)
  return pathForms(b).some((fb) => fa.includes(fb))
}

/** `child` 是否落在 `parent` **内部**（不含相等）。 */
function isInside(parent: string, child: string): boolean {
  return pathForms(parent).some((fp) => pathForms(child).some((fc) => fc.startsWith(withSep(fp))))
}

/** `target` 等于 `p` 或是 `p` 的上级（`C:\Users` 是 `C:\Users\me` 的上级）。 */
function isSelfOrAncestor(target: string, p: string): boolean {
  return pathForms(p).some((fp) => pathForms(target).some((ft) => fp === ft || fp.startsWith(withSep(ft))))
}

// ═══════════════════════════════════════════════════════════════════════════
// 解析：设置页 > profile > 环境变量 > 默认
// ═══════════════════════════════════════════════════════════════════════════

/** 默认文献库：`~/.dsh-paper-reader/data`（与 library.ts resolveDataDir 的默认值同源）。 */
export function defaultLibraryDir(): string {
  return join(homedir(), '.dsh-paper-reader', 'data')
}

export function storageConfigPath(home: string = dshHome()): string {
  return join(home, '.dsh-paper-reader', 'storage.json')
}

/**
 * **不含**设置页覆盖的基准位置：profile 显式配置 > 环境变量 > 默认。
 * 空串/空白按「没配」处理（`resolve('')` 会落到进程工作目录，绝不是用户想要的文献库）。
 */
export function baseLibraryDir(configured?: string, env: NodeJS.ProcessEnv = process.env): LibraryLocation {
  const fromProfile = typeof configured === 'string' ? configured.trim() : ''
  if (fromProfile) return { dir: resolve(fromProfile), source: 'profile' }
  const fromEnv = (env['DSH_PAPER_READER_DATA'] ?? '').trim()
  if (fromEnv) return { dir: resolve(fromEnv), source: 'env' }
  return { dir: defaultLibraryDir(), source: 'default' }
}

interface OverrideCache { home: string; mtimeMs: number; size: number; value: string | null }
let overrideCache: OverrideCache | null = null

/** 从 storage.json 文本里取目录：必须是**绝对路径**字符串；相对路径/坏 JSON 一律当作没设（不回落到进程工作目录）。 */
export function parseStorageOverride(text: string): string | null {
  try {
    const data = JSON.parse(text) as unknown
    const dir = data && typeof data === 'object' ? (data as { dir?: unknown }).dir : undefined
    return typeof dir === 'string' && isAbsolute(dir.trim()) ? resolve(dir.trim()) : null
  } catch {
    return null
  }
}

/** 设置页落的覆盖值（同步、带 mtime+size 缓存）；文件缺失/损坏 ⇒ null。 */
export function readStorageOverride(home: string = dshHome()): string | null {
  const file = storageConfigPath(home)
  let st: { mtimeMs: number; size: number }
  try {
    st = statSync(file)
  } catch {
    overrideCache = null
    return null
  }
  if (overrideCache && overrideCache.home === home
    && overrideCache.mtimeMs === st.mtimeMs && overrideCache.size === st.size) {
    return overrideCache.value
  }
  let value: string | null = null
  try {
    value = parseStorageOverride(readFileSync(file, 'utf8'))
  } catch {
    value = null
  }
  overrideCache = { home, mtimeMs: st.mtimeMs, size: st.size, value }
  return value
}

/** 生效的文献库位置：设置页 > profile > 环境变量 > 默认。**不创建目录、不抛错**（调用方按需 mkdir）。 */
export function resolveLibraryDir(configured?: string, home?: string): LibraryLocation {
  const override = readStorageOverride(home)
  if (override) return { dir: override, source: 'file' }
  return baseLibraryDir(configured)
}

/** 读配置（给设置面板回显）；文件缺失/损坏返回 null。 */
export async function readStorageConfig(home: string = dshHome()): Promise<{ dir: string } | null> {
  const dir = readStorageOverride(home)
  return dir ? { dir } : null
}

/** 写配置（0600，与其它配置文件同一约定）；写完清缓存，下一次解析立刻看到新目录。 */
export async function writeStorageConfig(dir: string, home: string = dshHome()): Promise<void> {
  const trimmed = dir.trim()
  if (!isAbsolute(trimmed)) throw new Error('存储目录必须是绝对路径')
  const file = storageConfigPath(home)
  await mkdir(dirname(file), { recursive: true })
  // mode 只在新建时生效；已存在的文件要显式收紧
  await writeFile(file, JSON.stringify({ dir: resolve(trimmed) }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  await chmod(file, 0o600)
  overrideCache = null
}

/** 删除配置：回落到 profile 的 dataDir / 环境变量 / 默认。文件不存在也算成功。 */
export async function clearStorageConfig(home: string = dshHome()): Promise<void> {
  await rm(storageConfigPath(home), { force: true })
  overrideCache = null
}

// ═══════════════════════════════════════════════════════════════════════════
// 可用性：设置页指向的磁盘没接上时，界面要如实说「不可用」，不能显示成「文献库为空」
// ═══════════════════════════════════════════════════════════════════════════

export type StorageUnavailable = {
  ok: false
  code: 'missing' | 'not-dir' | 'unreadable' | 'unwritable'
  error: string
}

/** 目录现在能不能当文献库用（存在、是目录、可读可写）。 */
export function storageAvailability(dir: string): { ok: true } | StorageUnavailable {
  let st
  try {
    st = statSync(dir) // 跟随符号链接：存储目录本身可以是链接（库内专题才禁止链接）
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return { ok: false, code: 'missing', error: '目录不存在（磁盘没连接，或目录被移走/改名了）' }
    return { ok: false, code: 'unreadable', error: '目录读不了（没有访问权限）' }
  }
  if (!st.isDirectory()) return { ok: false, code: 'not-dir', error: '这个位置是一个文件，不是目录' }
  try {
    accessSync(dir, fsConstants.R_OK | fsConstants.W_OK)
  } catch {
    return { ok: false, code: 'unwritable', error: '目录不可写（没有写入权限，或是只读磁盘）' }
  }
  return { ok: true }
}

/**
 * 基准位置（profile / 环境变量 / 默认）是我们自己的目录：不存在就建——与改造前「启动时 mkdir」一致，
 * 全新安装不会一上来就报「存储目录不可用」。设置页指定的目录**不代建**：那是用户选的位置，
 * 磁盘没接上时要如实显示「不可用」，而不是悄悄建出一个空库。
 */
export function ensureLibraryDir(loc: LibraryLocation): { ok: true } | StorageUnavailable {
  if (loc.source !== 'file') {
    try {
      mkdirSync(loc.dir, { recursive: true })
    } catch {
      // 建不出来：交给下面的可用性检查如实报原因
    }
  }
  return storageAvailability(loc.dir)
}

/** 这个目录看起来是不是一个文献库：能列出论文，或者有我们自己的回收站。 */
export function looksLikeLibrary(dir: string): boolean {
  try {
    if (listPapers(dir).length > 0) return true
  } catch {
    // 读不了：不算
  }
  return existsSync(join(dir, '.trash'))
}

// ═══════════════════════════════════════════════════════════════════════════
// 目标目录校验
// ═══════════════════════════════════════════════════════════════════════════

export type StorageErrorCode =
  | 'bad-path'            // 空值 / 不是字符串
  | 'relative-path'      // 不是绝对路径
  | 'reserved-location'  // 系统目录、用户目录、dsh 数据目录、临时目录本身或它们的上级
  | 'mount-root'         // 磁盘根 / 挂载点根
  | 'same-dir'           // 与当前存储目录相同
  | 'nested'             // 搬迁时目标与当前库互相包含
  | 'not-a-directory'    // 已存在但不是目录
  | 'unreadable'         // 已存在但读不了
  | 'unwritable'         // 已存在但没有写权限
  | 'target-not-empty'   // 搬迁要求空目录（不合并、不覆盖）
  | 'not-a-library'      // 只切换时：非空目录却不是文献库
  | 'copy-failed'        // 复制中途失败
  | 'verify-failed'      // 复制后校验不一致

export type StorageVerdict =
  | { ok: true; dir: string }
  | { ok: false; code: StorageErrorCode; error: string }

export interface StorageEnv {
  platform?: NodeJS.Platform
  homedir?: string
  /** dsh home（$DSH_HOME） */
  home?: string
  tmpdir?: string
  /** Windows：系统目录（%SystemRoot%，如 C:\Windows）；POSIX 忽略 */
  systemRoot?: string
}

/** POSIX 上不许当文献库（也不许当它们上级）的系统目录。 */
const POSIX_SYSTEM_DIRS = [
  '/etc', '/usr', '/bin', '/sbin', '/lib', '/lib64', '/boot', '/dev', '/proc', '/sys',
  '/System', '/Library', '/Applications', '/private', '/var', '/opt',
]

/** 受保护的位置：它们**本身**和它们的**上级**都不能当存储目录（否则 `C:\Users` 这类目录下的每个文件夹都会被当成专题）。 */
function protectedDirs(env: StorageEnv): string[] {
  const platform = env.platform ?? process.platform
  const home = env.home ?? dshHome()
  const out = [env.homedir ?? homedir(), home, env.tmpdir ?? tmpdir(), join(home, '.dsh-paper-reader')]
  if (platform === 'win32') {
    // 按 Windows 路径语义拼（在 macOS/Linux 上校验 Windows 路径时 host 的 join 会拼出正斜杠）
    const wp = pathOf('win32')
    const systemRoot = env.systemRoot ?? process.env['SystemRoot'] ?? process.env['windir']
    if (systemRoot) {
      const root = wp.parse(systemRoot).root
      out.push(systemRoot, wp.join(root, 'Program Files'), wp.join(root, 'Program Files (x86)'), wp.join(root, 'ProgramData'))
    }
  } else {
    out.push(...POSIX_SYSTEM_DIRS)
  }
  return out.filter((p) => !!p)
}

/**
 * 把用户输入整理成绝对路径：去首尾空白与包裹的引号（资源管理器「复制为路径」会带引号）、
 * 展开 POSIX 的 `~`、统一分隔符。不是字符串/为空 ⇒ null；是否绝对路径由调用方判。
 */
export function normalizeStorageInput(raw: unknown, env: StorageEnv = {}): { value: string; absolute: boolean } | null {
  if (typeof raw !== 'string') return null
  let s = raw.trim()
  // 成对引号只剥最外层；路径中间的引号保留（交给「绝对路径」判定去拒）
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")) || (s.startsWith('“') && s.endsWith('”')))) {
    s = s.slice(1, -1).trim()
  }
  if (!s) return null
  const platform = env.platform ?? process.platform
  if (platform !== 'win32' && (s === '~' || s.startsWith('~/'))) {
    s = join(env.homedir ?? homedir(), s.slice(1))
  }
  const p = pathOf(platform)
  const absolute = p.isAbsolute(s)
  return { value: absolute ? p.resolve(s) : s, absolute }
}

/** 这个目录是不是挂载点根（外接盘/U 盘的根、被挂载的卷）：根下的系统文件夹会被当成专题。 */
function isMountRoot(dir: string): boolean {
  try {
    const parent = dirname(dir)
    if (parent === dir) return false
    return statSync(dir).dev !== statSync(parent).dev
  } catch {
    return false
  }
}

export interface RelocateTarget {
  dir: string
  /** new = 还不存在（会创建）；empty = 已存在的空目录；library = 已是一个文献库 */
  state: 'new' | 'empty' | 'library'
}

export type RelocateTargetCheck =
  | { ok: true; target: RelocateTarget }
  | { ok: false; code: StorageErrorCode; error: string }

/**
 * 校验「能不能把文献库换到这个目录」。每条规则都能用一句话向用户解释：
 *   · 必须是绝对路径；
 *   · 不能是磁盘根 / 挂载点根，不能是系统目录、用户目录、dsh 数据目录、临时目录**或它们的上级**；
 *   · 不能与当前存储目录相同；
 *   · 搬迁（migrate）：目标必须是空目录或还不存在，且不与当前库互相包含；
 *   · 只切换：目标可以不存在/为空，否则必须已经是一个文献库——不把无关文件夹硬认成文献库。
 */
export function checkStorageTarget(raw: unknown, opts: { from: string | null; migrate: boolean; env?: StorageEnv }): RelocateTargetCheck {
  const env = opts.env ?? {}
  const input = normalizeStorageInput(raw, env)
  if (!input) return { ok: false, code: 'bad-path', error: '存储目录不能为空' }
  if (!input.absolute) return { ok: false, code: 'relative-path', error: '请填写绝对路径（Windows 如 D:\\Papers，macOS 如 /Users/你/Papers）' }
  const dir = input.value
  if (pathOf(env.platform ?? process.platform).parse(dir).root === dir) {
    return { ok: false, code: 'mount-root', error: '不能直接用磁盘根目录：根下的系统文件夹会被当成专题' }
  }
  for (const p of protectedDirs(env)) {
    if (isSelfOrAncestor(dir, p)) {
      return { ok: false, code: 'reserved-location', error: '存储目录不能是系统目录、用户目录、dsh 数据目录、临时目录，也不能是它们的上级' }
    }
  }
  if (isMountRoot(dir)) {
    return { ok: false, code: 'mount-root', error: '不能直接用磁盘根目录：根下的系统文件夹会被当成专题' }
  }
  if (opts.from && sameDir(dir, opts.from)) return { ok: false, code: 'same-dir', error: '新目录与当前存储目录相同' }
  if (opts.migrate && opts.from && (isInside(opts.from, dir) || isInside(dir, opts.from))) {
    return { ok: false, code: 'nested', error: '新目录不能在当前文献库里面，也不能把它包住（否则会自己复制自己）' }
  }
  if (!existsSync(dir)) return { ok: true, target: { dir, state: 'new' } }
  const avail = storageAvailability(dir)
  // 悬空符号链接：existsSync 为假但建不出来——按「不是可用目录」如实报
  if (!avail.ok) {
    const code: StorageErrorCode = avail.code === 'missing' || avail.code === 'not-dir' ? 'not-a-directory' : avail.code
    return { ok: false, code, error: avail.error }
  }
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return { ok: false, code: 'unreadable', error: '目录读不了（没有访问权限）' }
  }
  if (names.length === 0) return { ok: true, target: { dir, state: 'empty' } }
  if (opts.migrate) {
    return { ok: false, code: 'target-not-empty', error: '这个目录不是空的。迁移需要一个空目录（或填一个还不存在的路径），不会合并或覆盖已有文件' }
  }
  if (!looksLikeLibrary(dir)) {
    return { ok: false, code: 'not-a-library', error: '这个目录里没有识别出文献库（既没有论文，也不是空目录）。请换一个空目录，或勾选「把已有论文一起搬过去」' }
  }
  return { ok: true, target: { dir, state: 'library' } }
}

// ═══════════════════════════════════════════════════════════════════════════
// 整库搬迁：复制 + 校验 + 切换
// ═══════════════════════════════════════════════════════════════════════════

export interface RelocateProgress {
  phase: 'copy' | 'verify' | 'switch' | 'done'
  files: number
  totalFiles: number
  bytes: number
  totalBytes: number
  /** 正在复制的文件（相对文献库根，用 `/` 分隔） */
  current: string
}

export interface RelocateResult {
  ok: true
  from: string
  dir: string
  migrated: boolean
  files: number
  bytes: number
  /** 没能搬过去的东西（相对路径）：符号链接建不出来、非常规文件（FIFO/socket 等） */
  skipped: string[]
}

export class RelocateError extends Error {
  readonly code: StorageErrorCode
  /** 失败前已经复制了几个文件（原库与配置都未动） */
  readonly files: number
  constructor(code: StorageErrorCode, message: string, files = 0) {
    super(message)
    this.name = 'RelocateError'
    this.code = code
    this.files = files
  }
}

export function isRelocateError(err: unknown): err is RelocateError {
  return err instanceof RelocateError
}

type ScanType = 'file' | 'dir' | 'link' | 'other'
interface ScanEntry { rel: string; type: ScanType; size: number; mtime?: Date; atime?: Date; link?: string }

const toParts = (rel: string): string[] => rel.split('/')

/** 扫描整棵树（相对路径一律用 `/`，与平台无关）。**不跟随符号链接**：库外的数据绝不会被搬走。 */
async function scanTree(root: string): Promise<ScanEntry[]> {
  const out: ScanEntry[] = []
  const walk = async (abs: string, rel: string): Promise<void> => {
    const entries = await readdir(abs, { withFileTypes: true })
    for (const e of entries) {
      const childAbs = join(abs, e.name)
      const childRel = rel ? `${rel}/${e.name}` : e.name
      if (e.isSymbolicLink()) {
        out.push({ rel: childRel, type: 'link', size: 0, link: await readlink(childAbs).catch(() => '') })
        continue
      }
      if (e.isDirectory()) {
        out.push({ rel: childRel, type: 'dir', size: 0 })
        await walk(childAbs, childRel)
        continue
      }
      if (e.isFile()) {
        const st = await stat(childAbs)
        out.push({ rel: childRel, type: 'file', size: st.size, mtime: st.mtime, atime: st.atime })
        continue
      }
      out.push({ rel: childRel, type: 'other', size: 0 })
    }
  }
  await walk(root, '')
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
}

const defaultCopy = (from: string, to: string): Promise<void> =>
  copyFile(from, to, fsConstants.COPYFILE_EXCL) // 目标已存在直接失败：结构上杜绝覆盖

/** 复制失败的中文原因（不带系统原始报错——那里面有绝对路径，而且用户看不懂）。 */
export function copyFailureText(code: unknown): string {
  switch (code) {
    case 'ENOSPC': return '目标磁盘空间不足，复制中断'
    case 'EACCES':
    case 'EPERM': return '没有写入目标目录的权限'
    case 'EROFS': return '目标磁盘是只读的'
    case 'ENOENT': return '复制过程中源文件消失，或目标路径所在的磁盘不可用'
    case 'EBUSY':
    case 'ETXTBSY': return '文件正被其它程序占用'
    default: return '系统错误，复制中断'
  }
}

/** 副本与源是否一致：重新扫一遍源（而不是信最初那份清单），复制期间源目录有增减也能发现。 */
async function verifyCopy(from: string, to: string): Promise<string[]> {
  const [src, dst] = await Promise.all([scanTree(from), scanTree(to)])
  const want = new Map(src.filter((e) => e.type === 'file').map((e) => [e.rel, e.size]))
  const got = new Map(dst.filter((e) => e.type === 'file').map((e) => [e.rel, e.size]))
  const problems: string[] = []
  for (const [rel, size] of want) {
    if (!got.has(rel)) problems.push(`${rel}（副本里缺少）`)
    else if (got.get(rel) !== size) problems.push(`${rel}（大小不一致）`)
  }
  for (const rel of got.keys()) if (!want.has(rel)) problems.push(`${rel}（副本里多出）`)
  return problems
}

/**
 * 把文献库换到 `to`：
 *   · migrate=false：只切换（目录不存在就创建），当前库的文件原地不动；
 *   · migrate=true：整个复制到目标旁的临时目录 → 逐文件校验 → 改名成目标 → 最后才切换配置。
 * 任何一步失败都抛 `RelocateError`：**原库一字未动、配置也没改**，临时目录尽量清掉。
 */
export async function relocateLibrary(opts: {
  from: string
  to: string
  migrate: boolean
  home?: string
  onProgress?: (p: RelocateProgress) => void
  /** 测试注错：复制第 N 个文件（从 0 数）时失败 */
  failAtCopy?: number
  /** 测试注入：复制实现 */
  copyImpl?: (from: string, to: string) => Promise<void>
}): Promise<RelocateResult> {
  const { from, to, migrate } = opts
  if (!migrate) {
    await mkdir(to, { recursive: true })
    await writeStorageConfig(to, opts.home)
    return { ok: true, from, dir: to, migrated: false, files: 0, bytes: 0, skipped: [] }
  }
  const entries = await scanTree(from)
  const totalFiles = entries.filter((e) => e.type === 'file').length
  const totalBytes = entries.reduce((n, e) => n + e.size, 0)
  const report = (phase: RelocateProgress['phase'], files: number, bytes: number, current: string) =>
    opts.onProgress?.({ phase, files, totalFiles, bytes, totalBytes, current })
  report('copy', 0, 0, '')
  await mkdir(dirname(to), { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const staging = join(dirname(to), `.${basename(to)}.dpr-copying-${stamp}`)
  await mkdir(staging) // 不带 recursive：已存在直接失败（绝不住进别人的目录里）
  const skipped: string[] = []
  let done = 0
  let bytes = 0
  let current = ''
  try {
    for (const e of entries) {
      current = e.rel
      const dest = join(staging, ...toParts(e.rel))
      if (e.type === 'dir') {
        await mkdir(dest, { recursive: true })
        continue
      }
      if (e.type === 'link') {
        // Windows 上建目录符号链接要特权：建不出来就记进 skipped，不让整次迁移失败（原库的链接原样还在）
        if (!e.link) { skipped.push(e.rel); continue }
        try { await symlink(e.link, dest, process.platform === 'win32' ? 'junction' : undefined) } catch { skipped.push(e.rel) }
        continue
      }
      if (e.type !== 'file') {
        skipped.push(e.rel)
        continue
      }
      report('copy', done, bytes, e.rel)
      if (opts.failAtCopy !== undefined && done === opts.failAtCopy) {
        throw Object.assign(new Error('injected copy failure'), { code: 'EIO' })
      }
      await mkdir(dirname(dest), { recursive: true })
      await (opts.copyImpl ?? defaultCopy)(join(from, ...toParts(e.rel)), dest)
      if (e.mtime && e.atime) await utimes(dest, e.atime, e.mtime).catch(() => {}) // 保留 mtime：/api/pdf 的 ETag 用它
      done++
      bytes += e.size
    }
    report('verify', done, bytes, '')
    const problems = await verifyCopy(from, staging)
    if (problems.length) {
      throw new RelocateError(
        'verify-failed',
        `复制后的校验没通过（${problems.slice(0, 3).join('、')}${problems.length > 3 ? ' 等' : ''}），已取消切换；原文献库没有改动`,
        done,
      )
    }
    report('switch', done, bytes, '')
    // 调用方已保证目标要么不存在、要么是空目录；不是空目录时 rmdir 会抛 → 进 catch（原库未动）
    if (existsSync(to)) await rmdir(to)
    await rename(staging, to)
  } catch (err) {
    // 临时目录是我们刚独占创建的（名字带时间戳），整个清掉；原目录自始至终没被写过
    await rm(staging, { recursive: true, force: true }).catch(() => {})
    if (err instanceof RelocateError) throw err
    const code = (err as { code?: unknown } | null)?.code
    // 文件全部复制完才失败 ⇒ 错在最后一步（目标目录删不掉 / 临时目录改名失败），不是复制本身
    const why = done === totalFiles ? '目标目录没能就位（目录改名失败，可能被其它程序占用）' : copyFailureText(code)
    throw new RelocateError('copy-failed', `复制失败（${why}）：${current}。已取消切换，原文献库没有改动`, done)
  }
  await writeStorageConfig(to, opts.home)
  report('done', done, bytes, '')
  return { ok: true, from, dir: to, migrated: true, files: done, bytes, skipped }
}

/** 文献库体量（设置面板与确认框用）：论文数 / 文件数 / 总字节。目录不可用返回 null。 */
export async function libraryStats(dir: string): Promise<{ papers: number; files: number; bytes: number } | null> {
  if (!storageAvailability(dir).ok) return null
  try {
    const files = (await scanTree(dir)).filter((e) => e.type === 'file')
    return { papers: listPapers(dir).length, files: files.length, bytes: files.reduce((n, e) => n + e.size, 0) }
  } catch {
    return null
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 伴读会话 id：按存储位置区分
// ═══════════════════════════════════════════════════════════════════════════

const LEGACY_PREFIX = 'dpr-'
const SCOPED_PREFIX = 'dps-'
const LOCATION_TOKEN_LENGTH = 12

/** 存储目录 → 短标识（稳定：同一个绝对路径永远得到同一个值）。 */
export function locationToken(dir: string): string {
  return createHash('sha256').update(foldPath(stripSep(resolve(dir)))).digest('base64url').slice(0, LOCATION_TOKEN_LENGTH)
}

/**
 * 伴读会话 id 用的「位置范围」：
 *   · 没走设置页（profile / 环境变量 / 默认），或设置页指向的正是基准位置 ⇒ null（沿用 `dpr-`，老会话原样对上）；
 *   · 设置页指向了别处 ⇒ 位置标识（会话 id 变成 `dps-<位置>-…`）。
 */
export function sessionScopeFor(loc: LibraryLocation, configured?: string): string | null {
  if (loc.source !== 'file') return null
  const base = baseLibraryDir(configured)
  if (sameDir(loc.dir, base.dir)) return null
  return locationToken(loc.dir)
}

/** 伴读会话 id 的前缀（不含 `-N` 序号）。 */
export function sessionPrefixFor(topic: string, name: string, scope: string | null): string {
  const body = Buffer.from(`${topic}/${name}`).toString('base64url')
  return scope ? `${SCOPED_PREFIX}${scope}-${body}` : `${LEGACY_PREFIX}${body}`
}

/**
 * 从伴读会话 id 反解论文（`dpr-<b64>` / `dps-<位置>-<b64>`，可带 `-N` 序号）；非伴读会话返回 null。
 *
 * **必须 lastIndexOf('/')**：topic 是**路径**（嵌套子专题 `A/B`），只有论文名保证不含 `/`。
 * 用第一个 `/` 切会把 `A/B/P` 解成 topic=`A` / name=`B/P`（PR #8 评审必修 A）。
 */
export function parsePaperSessionId(sessionId: string | undefined): { topic: string; name: string } | null {
  if (typeof sessionId !== 'string') return null
  let body: string
  if (sessionId.startsWith(SCOPED_PREFIX)) {
    const rest = sessionId.slice(SCOPED_PREFIX.length).replace(/-\d+$/, '')
    // `<位置标识固定 12 位>-<b64>`：标识里也可能有 `-`，所以按长度切，不找第一个 `-`
    if (rest.length <= LOCATION_TOKEN_LENGTH || rest[LOCATION_TOKEN_LENGTH] !== '-') return null
    body = rest.slice(LOCATION_TOKEN_LENGTH + 1)
  } else if (sessionId.startsWith(LEGACY_PREFIX)) {
    body = sessionId.slice(LEGACY_PREFIX.length).replace(/-\d+$/, '')
  } else {
    return null
  }
  if (!body) return null
  let decoded: string
  try {
    decoded = Buffer.from(body, 'base64url').toString('utf8')
  } catch {
    return null
  }
  const cut = decoded.lastIndexOf('/')
  if (cut <= 0 || cut === decoded.length - 1) return null
  return { topic: decoded.slice(0, cut), name: decoded.slice(cut + 1) }
}
