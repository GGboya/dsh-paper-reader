// library-manage.ts — 文献库的破坏性操作（删除 / 重命名）与配套的安全校验。
//
// 契约：docs/reader-ux-requirements.md §2。要点：
//   · 写路径**只接受** topic + name（不接受 path），逐条做路径穿越防护；
//   · 删除 = 精确 stem 匹配的产物清单，**移入 `<dataDir>/.trash/`**（可恢复），
//     移动失败绝不回退 unlink，`.pdf` 最后移（失败时文献仍在库里可见可用）；
//   · 回收站可列出 / 恢复 / 彻底删除（见文末「回收站」一节）：恢复 = 整个论文目录一次
//     rename 回原专题，原位置被占就 409、一个字节不动；只有用户显式「彻底删除」才真 unlink；
//   · 删除专题只允许空目录，非递归语义（rmdir），隐藏条目进回收站而不是销毁；
//   · 重命名先校验全部前提再动手，中途失败 best-effort 回滚。
//
// 本模块不依赖 Cordis，可直接被测试 import（dist/library-manage.js）。

import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, rmdirSync, writeFileSync, existsSync, type Dirent } from 'node:fs'
// 共享的**边界原语**（上游 #4 的路径穿越修复，逐字保留在 library.ts）：
// validateEntryName / validateEntryBoundary / realDataDir / assertInside。
// 注意口径（评审 F-F）：组合层**两套并存**——生产写路径用本模块的 resolveTopicDirChecked
// （在其上更严），#4 的 resolveSafeTopic 组合层只被 library.ts 的适配器（上游测试用）调用。
// 本模块**消费**它，不再自己重复一套词法/realpath 校验；我们的加严叠在其上（见下）。
import {
  TOPIC_MARKER,
  MAX_TOPIC_DEPTH,
  MAX_TOPIC_PATH,
  MAX_TOPIC_SEG,
  caseVariantCollisions,
  encodedEscapeError,
  assertInside as assertInsideShared,
  existingEntryName,
  flatArtifactNames,
  hasTopicMarker,
  hasZoteroReference,
  isPaperDir,
  isPaperPDF,
  listPapers,
  normalizeTopicPath,
  paperDir,
  paperDirAncestor,
  realDataDir as realDataDirShared,
  validateEntryBoundary as validateBoundaryShared,
  validateEntryName,
} from './library.ts'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { isEntryOnly, UUID } from './paper-record.ts'
import { translationStoreEntryName } from './translation-versions.ts'
import { createHash, randomBytes } from 'node:crypto'

// ── 错误 ─────────────────────────────────────────────────────────────────────

export type ManageCode =
  | 'bad-name'
  | 'bad-request'
  | 'not-found'
  | 'escape-rejected'
  | 'target-exists'
  | 'confirm-mismatch'
  | 'topic-not-empty'
  | 'session-running'
  | 'session-conflict'
  | 'translation-busy'
  | 'trash-move-failed'
  | 'rename-partial'
  // 上游评审必修 3：Windows 的 EBUSY/EPERM（文件被阅读器/杀软/索引/同步盘占用）是高频道，
  // 必须给「文件被占用，关闭后重试」的 409（上游 fsError 的语义），而不是笼统的 500。
  | 'file-busy'
  // 契约 §5 R5 的并发互斥机器码字面为 `in-progress`；实现统一用更简洁的 `busy`（语义一致），
  // 已在 host.ts 的 withInflight 注释与前端 errText 对齐。见 src/host.ts。
  | 'busy'
  // 回收站：条目不能一键恢复（缺清单 / 缺 PDF / 原专题位置不合法或建不出来）——409，什么都不动。
  | 'restore-blocked'
  // 回收站恢复中途失败且部分文件没能放回：如实点名（极少数，只有旧版平铺条目逐个搬时才可能）。
  | 'restore-partial'
  // 回收站彻底删除未完成（文件被占用等）：如实报出没删掉的条目。
  | 'trash-purge-failed'

/** HTTP 状态与机器可读 code 双携带；`extra` 会并入响应体（前端只认 code，不匹配中文）。 */
export class ManageError extends Error {
  readonly code: ManageCode
  readonly status: number
  readonly extra: Record<string, unknown>
  constructor(code: ManageCode, status: number, message: string, extra: Record<string, unknown> = {}) {
    super(message)
    this.name = 'ManageError'
    this.code = code
    this.status = status
    this.extra = extra
  }
}

export function isManageError(e: unknown): e is ManageError {
  return e instanceof ManageError
}

// ── 名称校验 ────────────────────────────────────────────────────────────────

/** 回收站目录名（保留名；`listTopics` 因隐藏而跳过它，因此不会显示成专题）。 */
export const TRASH_DIR = '.trash'

/**
 * 命名规范类校验（创建 / 改名-to 用）——**复用上游 #4 的 `validateEntryName`**，
 * 只把 `string | null` 的形状映射成我们的 `ManageError('bad-name', 400, 文案)`；
 * 文案沿用 #4 原句（上游用例按正则断言：/名字过长/、/名字不能包含控制字符/…）。
 * 语义与 #4 完全一致：trim 后使用（`'  T  '` 落到 `T`）、长度 ≤ 120、拒绝全部 C0 控制字符
 * 与 DEL、拒绝前导点、拒绝 `/ \ ..`。
 */
export function validateName(raw: unknown, label: 'topic' | 'paper'): string {
  const what = label === 'topic' ? '专题名' : '文献名'
  if (typeof raw !== 'string') throw new ManageError('bad-name', 400, `${what}不能为空`)
  const err = validateEntryName(raw)
  if (err) throw new ManageError('bad-name', 400, err)
  return raw.trim()
}

/**
 * 边界类校验（删除 / 改名-from / 已存在条目用）——**复用上游 #4 的 `validateEntryBoundary`**
 * （空、`/ \`、`..`、NUL），并叠上我们的两条加严：`.trash` 是保留名、`basename` 必须一致。
 *
 * 与 `validateName`（命名规范类：长度、前导点、非 NUL 控制字符）的分工是 PR-1 的分层原则：
 * 命名规范只在**创建/改名**时强制（那是用户在新起一个名字）；删除/改名-from 作用于
 * **已存在**的条目，若也按命名规范卡，「创建时宽松、事后规范收紧」或历史遗留的名字
 * （前导点、超长、`\x01`）就会变成删不掉的孤儿。反之，upload 能落盘的名字都必须能删。
 *
 * 原样返回 raw（**不 trim**），与创建侧的 trim 语义分开：按字面名匹配磁盘条目。
 */
export function validateEntryBoundary(raw: unknown, label: 'topic' | 'paper'): string {
  const what = label === 'topic' ? '专题名' : '文献名'
  if (typeof raw !== 'string' || raw.length === 0) throw new ManageError('bad-name', 400, `${what}不能为空`)
  const err = validateBoundaryShared(raw)
  if (err) throw new ManageError('bad-name', 400, err)
  if (basename(raw) !== raw) throw new ManageError('bad-name', 400, `${what}非法`)
  // `.` / `..` 不是任何条目的名字（上游边界类只挡 `..`，`basename` 归一后是 `.` 的形态也一并挡掉；
  // 这是我们的加严——realpath 层随后还会拒 target === root，两道都在）。
  if (basename(raw) === '.' || basename(raw) === '..') throw new ManageError('bad-name', 400, `${what}非法`)
  // 回收站是插件自己的保留目录（listTopics 因隐藏而跳过它，用户也创建不了）：
  // 不允许把它当专题删掉/改名，否则回收站里的可恢复文件会被误销毁。
  if (raw === TRASH_DIR) throw new ManageError('bad-name', 400, `${what}是保留名，不能操作`)
  return raw
}

/** 文献名不得以 pdf2zh 变体后缀结尾（否则 isPaperPDF 视其为非文献 → 从库里消失）。 */
export function validateNewPaperName(raw: unknown, current: string): string {
  const name = validateName(raw, 'paper')
  if (name === current) throw new ManageError('bad-request', 400, '新名称与原名称相同')
  if (/-(en|zh|dual)$/.test(name)) {
    throw new ManageError('bad-name', 400, '新名称不能以 -en/-zh/-dual 结尾（会被当作 pdf2zh 变体而从文献库隐藏）')
  }
  return name
}

// ── 路径解析与穿越防护 ───────────────────────────────────────────────────────

/**
 * target 必须落在 root 内（严格子路径），否则视为越界。
 * **复用上游 #4 的 `assertInside`**（带 sep 边界的严格前缀比较），并在其上叠我们的一条加严：
 * 上游允许 `target === root`（`target !== root && !startsWith`），我们**拒绝**——对
 * deleteTopic/rename 这类破坏性操作，把「库根目录本身」当专题名操作必须挡掉
 * （既有用例钉住：reader-ux-verification 的 VB5 ⑤）。
 */
export function assertInside(root: string, target: string): void {
  try {
    assertInsideShared(root, target)                     // 上游 #4 的严格子路径包含
  } catch {
    // 上游抛的是不带 .code 的普通 Error → 统一映射成带机器码的 ManageError（host 的错误通道认 code）
    throw new ManageError('escape-rejected', 400, '路径越界，已拒绝')
  }
  if (target === root) throw new ManageError('escape-rejected', 400, '路径越界，已拒绝')
}

/** 文献库根目录的真实路径（必须存在）——复用 #4 的 realpath 规范化，错误映射成我们的 404。 */
export function realDataDir(dataDir: string): string {
  try {
    return realDataDirShared(dataDir)
  } catch {
    throw new ManageError('not-found', 404, '文献库目录不存在')
  }
}

/**
 * 专题**路径**校验（方案 §B2.2 冻结）：topic 从「单段名」升级为「相对路径」（`A` / `A/B` / `A/B/C`）。
 * 规则：非空、≤ MAX_TOPIC_PATH(200)、段数 ≤ MAX_TOPIC_DEPTH(16)、**逐段**复用既有校验
 * （命名规范类 / 边界类）、每段 ≤ MAX_TOPIC_SEG(100)，返回规范化后的 `A/B` 形式。
 * **红线**：绝不改成「放宽 validateName 里那条 `/` 正则」——切段逐段校验是放开 `/` 的唯一安全方式。
 */
export function validateTopicPath(raw: unknown, boundaryOnly = false): string {
  const what = '专题名'
  if (typeof raw !== 'string') throw new ManageError('bad-name', 400, `${what}不能为空`)
  const trimmed = raw.trim()
  if (!trimmed) throw new ManageError('bad-name', 400, '名字不能为空')
  // F4 负向：编码变形（`%2E%2E%2F`）解码后才是分隔符/上跳 ⇒ 一律拒（合法含 `%` 的名字不受影响）
  const enc = encodedEscapeError(trimmed)
  if (enc) throw new ManageError('bad-name', 400, enc)
  // 长度上限（MAX_TOPIC_PATH / MAX_TOPIC_SEG）是**创建侧**的命名规范，不是安全边界。
  // boundaryOnly（删除 / 改名-from / 清空）作用于**已存在**的条目：上一版允许 120 字专题名，
  // 若这里也卡新增的 100/200 上限，那些 legacy 长名专题就从 API 删不掉也改不了名（评审 F），
  // 违反「legacy 怪名字必须保持可删/可改名」的自定不变量。安全边界（分隔符 / `..` / NUL / 隐藏
  // 保留名）仍然全程生效；创建侧上限不变。
  if (!boundaryOnly && trimmed.length > MAX_TOPIC_PATH) throw new ManageError('bad-name', 400, `名字过长（专题路径最多 ${MAX_TOPIC_PATH} 个字符）`)
  const segs = trimmed.split('/')
  if (segs.length > MAX_TOPIC_DEPTH) throw new ManageError('bad-name', 400, `路径越界：专题层级过深（最多 ${MAX_TOPIC_DEPTH} 层）`)
  for (const seg of segs) {
    // ⚠️ 必须用**本模块**的逐段校验器：它们在共享原语之上叠了加严（`.trash` 是保留名、
    // `basename(raw)===raw`、`.`/`..` 形态）。用 library.ts 的裸原语会让 `.trash` 变成可改名/可删的
    // 「专题」——那条是回收站，改名/删除它会毁掉用户的可恢复数据（VB4/P3 实测）。
    if (boundaryOnly) validateEntryBoundary(seg, 'topic')
    else validateName(seg, 'topic')
    if (!boundaryOnly && seg.trim().length > MAX_TOPIC_SEG) throw new ManageError('bad-name', 400, `名字过长（每层最多 ${MAX_TOPIC_SEG} 个字符）`)
  }
  return segs.map((s) => s.trim()).join('/')
}

/** 解析专题目录的公共实现：`boundaryOnly` 选择词法校验的强度（见 validateEntryBoundary）。 */
function resolveTopicDirChecked(dataDir: string, topic: unknown, boundaryOnly: boolean): string {
  const name = validateTopicPath(topic, boundaryOnly)
  const root = realDataDir(dataDir)
  const dir = join(root, ...name.split('/'))
  let st
  try {
    st = lstatSync(dir)
  } catch {
    throw new ManageError('not-found', 404, `专题不存在：${name}`)
  }
  if (st.isSymbolicLink()) throw new ManageError('escape-rejected', 400, `路径越界：专题目录是符号链接，已拒绝：${name}`)
  if (!st.isDirectory()) throw new ManageError('not-found', 404, `专题不存在：${name}`)
  // 父链任一段是符号链接 ⇒ realpath 会解析出不同的路径 ⇒ 这里被拒（realpath + 符号链接 + assertInside 三层保留）
  const real = realpathSync(dir)
  if (real !== dir) throw new ManageError('escape-rejected', 400, `路径越界：专题目录真实路径异常，已拒绝：${name}`)
  assertInside(root, real)
  return real
}

/**
 * 解析**论文目录** `<topicDir>/<论文名>/`（方案 §B1.1 新布局）：论文名走命名/边界校验，
 * 目录必须存在、必须是真的目录（符号链接拒），且 realpath 落在库内。
 */
export function resolvePaperDirChecked(dataDir: string, topic: unknown, name: unknown, boundaryOnly: boolean): string {
  const topicPath = validateTopicPath(topic, boundaryOnly)
  const paperName = boundaryOnly ? validateEntryBoundary(name, 'paper') : validateName(name, 'paper')
  const topicDir = resolveTopicDirChecked(dataDir, topicPath, boundaryOnly)
  const dir = join(topicDir, paperName)
  let st: ReturnType<typeof lstatSync> | null = null
  try {
    st = lstatSync(dir)
  } catch {
    st = null
  }
  if (st) {
    if (st.isSymbolicLink()) throw new ManageError('escape-rejected', 400, `路径越界：论文目录是符号链接，已拒绝：${paperName}`)
    if (!st.isDirectory()) throw new ManageError('not-found', 404, `文献不存在：${paperName}.pdf`)
    const real = realpathSync(dir)
    if (real !== dir) throw new ManageError('escape-rejected', 400, `路径越界：论文目录真实路径异常，已拒绝：${paperName}`)
    assertInside(realDataDir(dataDir), real)
    return real
  }
  // 旧布局（未迁移）：平铺的 `<名>.pdf` 就在专题目录里 ⇒ 该篇的「产物目录」= 专题目录本身。
  // 确定性优先级：论文文件夹存在时永远走上面那条（文件夹赢），这里只在没有文件夹时生效。
  let pst: ReturnType<typeof lstatSync> | null = null
  try {
    pst = lstatSync(join(topicDir, paperName + '.pdf'))
  } catch {
    pst = null
  }
  if (pst && pst.isFile()) return topicDir
  throw new ManageError('not-found', 404, `文献不存在：${paperName}.pdf`)
}

/** 该篇是不是「旧布局（未迁移）」——决定删除要不要收口论文文件夹。 */
export function isLegacyPaper(topicDir: string, paperName: string): boolean {
  return !existsSync(join(topicDir, paperName)) && existsSync(join(topicDir, paperName + '.pdf'))
}

/** 写入路径用的论文目录解析（论文目录必须已由上传/迁移建好）。 */
export function resolvePaperDir(dataDir: string, topic: unknown, name: unknown): string {
  return resolvePaperDirChecked(dataDir, topic, name, false)
}

/** 删除路径用的论文目录解析（历史遗留的不规范论文名也必须能删）。 */
export function resolveExistingPaperDir(dataDir: string, topic: unknown, name: unknown): string {
  return resolvePaperDirChecked(dataDir, topic, name, true)
}

/** 某论文目录在回收站里的相对路径（保留原始相对路径，避免跨论文同名 sidecar 撞名）。 */
function trashRelFor(topicDir: string, paperDirAbs: string): string {
  const rel = relative(topicDir, paperDirAbs)
  return rel && !rel.startsWith('..') ? rel : basename(paperDirAbs)
}

/** 解析专题目录（写入路径用）：必须存在、必须是真目录（不是符号链接）、必须落在 dataDir 内。 */
export function resolveTopicDir(dataDir: string, topic: unknown): string {
  return resolveTopicDirChecked(dataDir, topic, false)
}

/** 解析**已存在**的专题目录（删除 / 改名-from 用）：只做边界类校验，历史遗留的
 *  不规范名（前导点、超长、控制字符）同样能操作，避免「删不掉的孤儿」。 */
export function resolveExistingTopicDir(dataDir: string, topic: unknown): string {
  return resolveTopicDirChecked(dataDir, topic, true)
}

// ── 产物清单（精确 stem 匹配） ────────────────────────────────────────────────

// `.study.json` = 论文伴读的学习档案（阅读计划 / 检验成绩，src/study.ts 写在文献旁边；preset 的
// study_update 工具会真的写它）。上游 v1.3.0 的 PAPER_SIDECARS 覆盖了它、release note 也写明
// 「转录 / 译文 / 学习档案连带搬家」；整合时上游实现被我们的加固版整段替换，该后缀随之丢失
// （t4 评审 F1）。少它的后果：① 改名后档案仍挂旧名 → readStudy 找不到，用户以为进度全丢；
// ② 删除时不进回收站、moved/skipped 都不报告；③ 残留条目既不是文献也不是专题，任何 API 都
// 清不掉，永久阻塞删专题（409 topic-not-empty）。本次归位：改名连带、删除移入回收站。
//
// `.notes.json` = 阅读器划词笔记（src/notes.ts）。不登记时同样的三种后果会再演一次：
// 改名后笔记留在旧名下（阅读器读不到）、删除不回收、残留的 `P.notes.json` 让删专题 409
// 而界面里已无可删文献。放在这里与 `.study.json` 同组，改名/删除自然连带。
// `.highlights.json` = 阅读器划词高亮（src/highlights.ts），同理。
export const PAPER_STEM_SUFFIXES = ['.pdf', '.txt', '.pages.json', '.transcript.json', '.mineru.md', '.mineru.json', '.embeddings.json', '.study.json', '.notes.json', '.highlights.json', '.zotero.json', '.paper.json'] as const
export const PDF2ZH_VARIANT_SUFFIXES = ['-en', '-zh', '-dual'] as const
/** atomicTempPath(): `${path}.tmp-${pid}-${uuid.slice(0,8)}`（src/transcribe.ts）。 */
const TMP_RE = /\.tmp-\d+-[0-9a-f]{8}$/

export type ArtifactKind = 'pdf' | 'cache' | 'mineru' | 'embed' | 'study' | 'note' | 'highlight' | 'variant' | 'tmp'

export interface ManagedFile {
  /** 文件名（不含目录） */
  name: string
  kind: ArtifactKind
  bytes: number
  /** 是否为符号链接（是则只移动链接本身） */
  symlink: boolean
}

/**
 * 精确匹配：`<paperName><已知后缀>` 或 `<paperName>-en|-zh|-dual.pdf` 或上述 + `.tmp-…`。
 * 刻意**不用** startsWith —— 删 `Attention` 绝不能连带删 `Attention Is All You Need.pdf`。
 */
export function matchArtifactName(paperName: string, entry: string): boolean {
  let base = entry
  const m = TMP_RE.exec(entry)
  if (m) base = entry.slice(0, m.index)
  const prefix = paperName + '.attachment-'
  if (base.startsWith(prefix) && UUID.test(base.slice(prefix.length))) return true
  for (const s of PAPER_STEM_SUFFIXES) if (base === paperName + s) return true
  for (const v of PDF2ZH_VARIANT_SUFFIXES) if (base === paperName + v + '.pdf') return true
  return false
}

function kindOf(paperName: string, entry: string): ArtifactKind {
  const isTmp = TMP_RE.test(entry)
  let base = entry
  if (isTmp) base = entry.slice(0, TMP_RE.exec(entry)!.index)
  if (base === paperName + '.pdf') return isTmp ? 'tmp' : 'pdf'
  for (const v of PDF2ZH_VARIANT_SUFFIXES) if (base === paperName + v + '.pdf') return isTmp ? 'tmp' : 'variant'
  if (base === paperName + '.mineru.json' || base === paperName + '.mineru.md') return isTmp ? 'tmp' : 'mineru'
  if (base === paperName + '.embeddings.json') return isTmp ? 'tmp' : 'embed'
  if (base === paperName + '.study.json') return isTmp ? 'tmp' : 'study'
  if (base === paperName + '.notes.json') return isTmp ? 'tmp' : 'note'
  if (base === paperName + '.highlights.json') return isTmp ? 'tmp' : 'highlight'
  return isTmp ? 'tmp' : 'cache'
}

/** 枚举某文献在专题目录里的产物（只看文件；目录一律忽略）。 */
export function listArtifacts(topicDir: string, paperName: string): ManagedFile[] {
  const out: ManagedFile[] = []
  for (const e of readdirSync(topicDir, { withFileTypes: true })) {
    if (e.isDirectory()) continue
    if (!matchArtifactName(paperName, e.name)) continue
    const p = join(topicDir, e.name)
    let st
    try {
      st = lstatSync(p)
    } catch {
      continue
    }
    if (st.isDirectory()) continue
    out.push({ name: e.name, kind: kindOf(paperName, e.name), bytes: st.size, symlink: st.isSymbolicLink() })
  }
  // 阅读序稳定输出：先变体/缓存，`.pdf` 最后（删除与重命名都靠这个顺序；study/note 也要排在 .pdf 前）
  const order: ArtifactKind[] = ['variant', 'mineru', 'embed', 'study', 'note', 'highlight', 'cache', 'tmp', 'pdf']
  return out.sort((a, b) => (order.indexOf(a.kind) - order.indexOf(b.kind)) || a.name.localeCompare(b.name))
}

/** 把译文版本目录纳入论文产物：目录整体 rename，绝不递归跟随符号链接。 */
function withTranslationStore(topicDir: string, paperName: string, files: ManagedFile[]): ManagedFile[] {
  const ref = { pdfPath: join(topicDir, `${paperName}.pdf`) }
  const name = translationStoreEntryName(ref)
  if (files.some((f) => f.name === name)) return files
  const path = join(topicDir, name)
  try {
    const st = lstatSync(path)
    if (!st.isDirectory() && !st.isSymbolicLink()) return files
    const order: ArtifactKind[] = ['variant', 'mineru', 'embed', 'study', 'note', 'highlight', 'cache', 'tmp', 'pdf']
    const artifact: ManagedFile = { name, kind: 'variant', bytes: st.size, symlink: st.isSymbolicLink() }
    return [...files, artifact]
      .sort((a, b) => (order.indexOf(a.kind) - order.indexOf(b.kind)) || a.name.localeCompare(b.name))
  } catch { return files }
}

/** 校验每个目标文件都不越界（符号链接只校验链接自身所在目录）。 */
export function assertArtifactsContained(dataDir: string, topicDir: string, files: ManagedFile[]): void {
  const root = realDataDir(dataDir)
  const realTopic = realpathSync(topicDir)
  if (realTopic !== resolve(topicDir)) throw new ManageError('escape-rejected', 400, '专题目录真实路径异常，已拒绝')
  assertInside(root, realTopic)
  for (const f of files) {
    const p = join(topicDir, f.name)
    if (basename(p) !== f.name || dirname(p) !== topicDir) {
      throw new ManageError('escape-rejected', 400, `文件名非法：${f.name}`)
    }
    if (!f.symlink) {
      // 普通文件：再确认一次真实路径仍在库内（防守硬链接/替换竞态）
      let real: string
      try {
        real = realpathSync(p)
      } catch {
        continue
      }
      assertInside(root, real)
    }
    // 符号链接：只移动链接本身，绝不对 readlink 目标动手 —— 不跟随即安全
  }
}

// ── 回收站 ──────────────────────────────────────────────────────────────────

export interface TrashResult {
  /** 相对 dataDir 的回收站目录（UI 展示用，不含机器上的绝对路径） */
  trashRel: string
  /**
   * 回收站的**绝对路径** —— 冻结契约（docs/reader-ux-requirements.md §2）里的 trashDir 字段。
   * S15 口径（「响应不泄露服务端路径」）的边界在这里：**错误响应**一律不含绝对路径
   * （文案脱敏，见 host 的 stripAbsPaths），而这个**成功响应**里的字段是刻意保留的
   * 「恢复线索」——用户/脚本据此直接去回收站把文件移回来（t4 评审 O4）。
   */
  trashDir: string
  moved: string[]
}

function trashStamp(): string {
  const d = new Date()
  const p = (n: number, w = 2) => String(n).padStart(w, '0')
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`
}

/**
 * 准备一个回收站目录。**失败也要有机器可读 code**（t3-F1 / R4-F1）：
 * 以前 mkdir 的原生错误会冒泡到 host 的外层兜底 → 500 无 code，且 `EACCES: … '/abs/path'`
 * 直接把 dataDir 的绝对路径写进响应体（违反本模块自述的 S15）。这里统一转成 ManageError，
 * 文案只描述现象，绝对路径只出现在 `trashRel`（相对 dataDir，UI 展示用）。
 */
export function newTrashBundle(dataDir: string): { abs: string; rel: string } {
  const root = realDataDir(dataDir)
  const rel = join('.trash', `${trashStamp()}-${randomBytes(3).toString('hex')}`)
  const abs = join(root, rel)
  try {
    mkdirSync(abs, { recursive: true, mode: 0o700 })
  } catch (err) {
    throw new ManageError('trash-move-failed', 500, '无法准备回收站目录，已取消删除（未删除任何文件；请检查文献库目录是否可写）', {
      trashRel: rel,
      cause: (err as NodeJS.ErrnoException).code ?? 'unknown',
    })
  }
  return { abs, rel }
}

/** 可注入的 rename 实现（仅测试用）：EBUSY/EPERM 在 Linux 上造不出来，注入是跨平台可验证的唯一办法。 */
export type RenameImpl = (from: string, to: string) => void

/**
 * 移入回收站失败时的**结构化真相**（字段都会进**错误**响应体，绝不静默）：
 * `moved` 是「回滚后**仍留在回收站**」的文件；回滚成功的文件已回到原处，因此不计入 moved 而计入
 * `rolledBack`；`remaining` 是「回滚后不在回收站」的文件（从未移动 + 已回滚）。`rollbackFailed`
 * 非空时文案必须降级成「部分文件未能回滚，请到回收站手动恢复」——把散落状态如实说清楚，不粉饰。
 *
 * **不变量（F-G）**：错误响应体只带**相对**的 `trashRel`（+ 文件名），**绝不带绝对路径**；
 * 绝对 `trashDir` 只出现在 200 成功响应里（O4 裁定：成功响应里那是刻意的恢复线索，错误响应一律脱敏）。
 */
export interface MoveFailure {
  /** 命中 EBUSY/EPERM 的文件名（其它 errno 时缺省） */
  [key: string]: unknown
  busy?: string
  moved: string[]
  remaining: string[]
  rolledBack: string[]
  rollbackFailed: string[]
  trashRel: string
  cause: string
}

/**
 * 把一批文件移入回收站。失败时**不**回退 unlink，而是：
 *   ① 先做**反向回滚**——把本次已 rename 进回收站的文件 rename 回原位（rename，不是 unlink；
 *      契约禁的是「删失败就退回真删」，回滚不违反它），让「失败 = 库没变」成为默认结果；
 *   ② 再按 errno 分类：EBUSY/EPERM（Windows 文件占用）→ 409 `file-busy` 可执行文案；
 *      其它 errno → 500 `trash-move-failed`。两种情况都带 `MoveFailure` 全量字段。
 * 回滚本身也可能失败（例如目标同时被占用）：此时**不静默**——失败的文件仍在回收站里（可恢复），
 * 如实列进 `rollbackFailed` 并给**相对**的 `trashRel`，文案降级为「未能回滚，请到回收站手动恢复」。
 */
export function moveToTrash(
  bundle: { abs: string; rel: string },
  topicDir: string,
  files: ManagedFile[],
  renameImpl: RenameImpl = renameSync,
): TrashResult {
  const moved: string[] = []
  for (const f of files) {
    const from = join(topicDir, f.name)
    try {
      renameImpl(from, join(bundle.abs, f.name))
      moved.push(f.name)
    } catch (err) {
      const cause = (err as NodeJS.ErrnoException).code ?? 'unknown'
      const busy = cause === 'EBUSY' || cause === 'EPERM'
      // ① 反向回滚（best-effort，最近移动的先回；rename 回去，绝不 unlink）
      const rolledBack: string[] = []
      const rollbackFailed: string[] = []
      for (const name of [...moved].reverse()) {
        try {
          renameImpl(join(bundle.abs, name), join(topicDir, name))
          rolledBack.push(name)
        } catch {
          rollbackFailed.push(name)
        }
      }
      // R-3：回滚干净时把本次创建的回收站目录 best-effort 清掉（与 clearTopic 的做法对齐），
      // 不给用户留一个空的「回收站记录」；清不掉（非空/权限等）也不影响错误上报。
      if (rollbackFailed.length === 0) {
        try { rmdirSync(bundle.abs) } catch { /* 非空或权限问题：留着无害 */ }
      }
      const inTrash = files.filter((x) => rollbackFailed.includes(x.name)).map((x) => x.name)
      const remaining = files.filter((x) => !inTrash.includes(x.name)).map((x) => x.name)
      const failure: MoveFailure = {
        ...(busy ? { busy: f.name } : {}),
        moved: inTrash,
        remaining,
        rolledBack,
        rollbackFailed,
        // F-G：只给相对路径——错误响应永不带服务端绝对路径
        trashRel: bundle.rel,
        cause,
      }
      const tail = rollbackFailed.length === 0
        ? '本次操作已全部撤销，文献库未改变'
        : `但 ${rollbackFailed.length} 个文件未能回滚（仍在回收站，可手动恢复）：${rollbackFailed.join('、')}`
      if (busy) {
        throw new ManageError('file-busy', 409,
          `文件被占用（可能正在阅读器或其他程序中打开），关闭后重试；${tail}`, failure)
      }
      throw new ManageError('trash-move-failed', 500, `移入回收站失败；${tail}`, failure)
    }
  }
  return { trashRel: bundle.rel, trashDir: bundle.abs, moved }
}

// ── 删除文献 ────────────────────────────────────────────────────────────────

export interface PaperDeletePlan {
  topic: string
  name: string
  /** 论文目录相对 dataDir 的路径（`专题路径/论文名`）——迁移/回收站线索 */
  dirRel: string
  /** `folder` = 新布局（论文文件夹）；`legacy` = 旧布局（产物平铺在专题目录里，未迁移） */
  layout: 'folder' | 'legacy'
  files: ManagedFile[]
  totalBytes: number
  /** 回收站根（相对 dataDir）——UI 只需要这个 */
  trashRoot: string
  notDeleted: string[]
}

export function planPaperDelete(dataDir: string, topic: unknown, name: unknown): PaperDeletePlan {
  // 词法层统一走**边界类**（PR-1 的既定分层，t4 评审 [2] 的裁定）：删除/rename-from 只挡
  // 空/分隔符/`..`/NUL/保留名 `.trash`，**不**挡命名规范（前导点、超长、控制字符）。
  // 理由（实测为真）：listPapers 不过滤隐藏文件 → 手工放进库的 `.hidden.pdf` 会出现在列表里
  // 却删不掉；pdfqa 旧库与手工整理都会产生这类条目。命名规范只在**创建 / 改名-to** 时强制
  // （validateName / validateNewPaperName），即「能创建的必然能删除」。
  // realpath 层由 resolveExistingTopicDir / assertArtifactsContained 兜底（与词法层无关）。
  const paperName = validateEntryBoundary(name, 'paper')
  const topicName = validateTopicPath(topic, true)
  const topicDirAbs = resolveExistingTopicDir(dataDir, topicName)
  // 布局判定（确定性优先级：论文文件夹存在 ⇒ folder；否则只有平铺 `<名>.pdf` ⇒ legacy）
  const layout: 'folder' | 'legacy' = isLegacyPaper(topicDirAbs, paperName) ? 'legacy' : 'folder'
  const paperDirAbs = resolveExistingPaperDir(dataDir, topicName, paperName)
  const files = withTranslationStore(paperDirAbs, paperName, listArtifacts(paperDirAbs, paperName))
  assertArtifactsContained(dataDir, paperDirAbs, files)
  // 新布局也可能只有 Zotero 引用侧车；管理文献时无需读取 Zotero 的原始 PDF。
  if (!files.some((f) => f.kind === 'pdf' && !f.symlink) &&
      !(layout === 'folder' && (hasZoteroReference(paperDirAbs, paperName) || isEntryOnly(paperDirAbs, paperName)))) {
    throw new ManageError('not-found', 404, `文献不存在：${paperName}.pdf`)
  }
  return {
    topic: topicName,
    name: paperName,
    dirRel: layout === 'legacy' ? topicName : `${topicName}/${paperName}`,
    layout,
    files,
    totalBytes: files.reduce((n, f) => n + f.bytes, 0),
    trashRoot: '.trash',
    notDeleted: [
      // 明确「会话历史不删、学习档案文件会随文献进回收站」——原文案只说「会话历史不删」，
      // 用户会以为学习进度（<文献>.study.json）也留着；实际它是派生产物，和 .txt/译文一样被移走（可恢复）。
      '伴读会话历史（保存在 dsh 会话库里，不随文献删除；学习档案文件 <文献>.study.json 随文献移入回收站，可在回收站恢复）',
      '共享翻译环境（.venv-pdf2zh）与翻译草稿目录（.pdf2zh-tmp）',
      '专题目录本身（如需删除专题请另行操作）',
    ],
  }
}

export interface PaperDeleteResult {
  ok: true
  topic: string
  name: string
  moved: string[]
  skipped: ManagedFile[]
  trashDir: string
  trashRel: string
  /** 论文目录是否已被（非递归）rmdir 掉；false = 目录里还有我们不认识的条目，已如实保留 */
  dirRemoved: boolean
}

export function deletePaper(dataDir: string, topic: unknown, name: unknown, renameImpl?: RenameImpl): PaperDeleteResult {
  const plan = planPaperDelete(dataDir, topic, name)
  const paperDirAbs = resolveExistingPaperDir(dataDir, plan.topic, plan.name)
  const bundle = newTrashBundle(dataDir)
  // 隐藏条目（.DS_Store 等）也一并进回收站，否则论文目录 rmdir 不掉、会挡住「删专题」。
  // 顺序：隐藏条目在前、产物在后 ⇒ `.pdf` 仍然是**最后**被移走的（既有不变量）。
  // 隐藏条目收口只对**新布局的论文文件夹**做（旧布局的专题目录里藏着别人的文件，不能顺手动）
  // 去重：论文名以 `.` 开头时，`.hidden.pdf` 既匹配产物清单、又匹配「隐藏条目」谓词，
  // 重复 rename 的第二次必然是 ENOENT（实测把一次正常删除变成 500 回滚）。产物清单一律优先。
  const artifactNames = new Set(plan.files.map((f) => f.name))
  const hidden = plan.layout === 'folder'
    ? managedEntries(paperDirAbs, (n) => n.startsWith('.') && !artifactNames.has(n))
    : []
  // F3：回收站里保留**论文名层级**（`<bundle>/<论文名>/<文件>`），与 clearTopic 的
  // `<bundle>/<论文标签>/<文件>` 口径一致 —— 用户/脚本按「原相对路径」就能找到并恢复。
  const sub = { abs: join(bundle.abs, plan.name), rel: join(bundle.rel, plan.name) }
  mkdirSync(sub.abs, { recursive: true, mode: 0o700 })
  let res
  try {
    res = moveToTrash(sub, paperDirAbs, [...hidden, ...plan.files], renameImpl)
  } catch (err) {
    // 干净回滚时把空的回收站记录收掉（与改造前口径一致：失败的删除不留空 bundle）
    try { rmSync(join(sub.abs, 'manifest.json'), { force: true }); rmdirSync(sub.abs) } catch { /* 非空/权限：留着无害 */ }
    try { rmdirSync(bundle.abs) } catch { /* 还有别的东西：留着无害 */ }
    throw err
  }
  // 论文目录整体收口：非递归 rmdir（绝无 rm -rf）。目录里若还有我们不认识的条目，
  // 就如实保留（`dirRemoved:false`），绝不为了「删干净」去递归删除。
  let dirRemoved = false
  if (plan.layout === 'folder') {
    try {
      rmdirSync(paperDirAbs)
      dirRemoved = true
    } catch { /* 目录仍非空（用户自放内容）→ 保留，如实回报 */ }
  }
  const manifest = {
    v: 1,
    kind: 'paper',
    topic: plan.topic,
    name: plan.name,
    /** 原论文目录（相对 dataDir）——回收站恢复时的原始位置线索 */
    relativeDir: plan.dirRel,
    /** 本条目在回收站内的子目录（恢复时把这里的文件搬回 relativeDir） */
    trashSubdir: plan.name,
    deletedAt: new Date().toISOString(),
    files: plan.files.map((f) => ({ name: f.name, kind: f.kind, bytes: f.bytes, symlink: f.symlink })),
  }
  writeManifest(sub.abs, manifest)     // 论文层级：就近的恢复线索
  writeManifest(bundle.abs, manifest)  // bundle 根：既有调用方/断言读它
  return {
    ok: true,
    topic: plan.topic,
    name: plan.name,
    moved: res.moved,
    skipped: plan.files.filter((f) => !res.moved.includes(f.name)),
    // 响应里的回收站线索是**bundle 根**（manifest.json 与论文名子目录所在处），
    // 不是论文名子目录本身 —— 用户按它进回收站能一眼看到「哪篇、有哪些文件」。
    trashDir: bundle.abs,
    trashRel: bundle.rel,
    dirRemoved,
  }
}

/** 枚举目录里满足谓词的条目（文件/符号链接；目录跳过），供隐藏条目收口用。 */
function managedEntries(dir: string, accept: (name: string) => boolean): ManagedFile[] {
  const out: ManagedFile[] = []
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    if (!accept(e.name)) continue
    let bytes = 0
    let symlink = false
    // 目录**也要**收口：隐藏目录（.git/.DS_Store 所在目录）不收走就 rmdir 不掉专题，
    // 而 rmdir 非递归的不变量不允许我们递归删除它。rename 对目录同样成立。
    try {
      const st = lstatSync(join(dir, e.name))
      bytes = st.size
      symlink = st.isSymbolicLink()
    } catch { /* 竞态：已消失 */ }
    out.push({ name: e.name, kind: 'tmp', bytes, symlink })
  }
  return out
}

function writeManifest(bundleAbs: string, manifest: Record<string, unknown>): void {
  try {
    writeFileSync(join(bundleAbs, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
  } catch {
    // manifest 只是给人看的恢复线索；写不了不影响删除结果
  }
}

// ── 删除专题 ────────────────────────────────────────────────────────────────

export interface TopicDeletePlan {
  name: string
  /** 非隐藏条目（>0 ⇒ 拒绝删除） */
  entries: string[]
  /** 本层的论文（新布局的论文目录名；旧布局未迁移的平铺 `<名>.pdf` 也算，仅用于报告） */
  papers: string[]
  /** 本层的**子专题**目录名（非论文目录的子目录） */
  subtopics: string[]
  /** 隐藏条目（.DS_Store 等）：不阻塞删除，但也不销毁 → 一并进回收站 */
  hidden: string[]
}

function removeTopicMarker(dir: string): boolean {
  if (!hasTopicMarker(dir)) return false
  rmdirSync(join(dir, TOPIC_MARKER))
  return true
}

export function planTopicDelete(dataDir: string, name: unknown): TopicDeletePlan {
  // 删除专题同样只做边界类校验（逐段）：隐藏名专题（历史遗留）必须能删，否则是删不掉的孤儿。
  const topic = validateTopicPath(name, true)
  const topicDir = resolveExistingTopicDir(dataDir, topic)
  const all = readdirSync(topicDir, { withFileTypes: true })
  const visible = all.filter((e) => !e.name.startsWith('.'))
  const dirs = visible.filter((e) => e.isDirectory())
  const papers = [
    ...dirs.filter((e) => isPaperDir(join(topicDir, e.name))).map((e) => e.name),
    // 旧布局（未迁移）的平铺 `<名>.pdf`：仍然算「本层有一篇文献」，但不双读（运行期不认它的产物）
    ...visible.filter((e) => e.isFile() && isPaperPDF(e.name)).map((e) => e.name.slice(0, -4)),
  ]
  return {
    name: topic,
    entries: visible.map((e) => e.name),
    papers,
    subtopics: dirs.filter((e) => !isPaperDir(join(topicDir, e.name))).map((e) => e.name),
    hidden: all.filter((e) => e.name.startsWith('.') && !(e.name === TOPIC_MARKER && hasTopicMarker(topicDir))).map((e) => e.name),
  }
}

export interface TopicDeleteResult {
  ok: true
  name: string
  movedHidden: string[]
  trashDir: string | null
  trashRel: string | null
}

export function requireEmptyTopic(plan: TopicDeletePlan): void {
  if (plan.entries.length > 0) {
    const other = plan.entries.length - plan.papers.length - plan.subtopics.length
    throw new ManageError('topic-not-empty', 409, `本层有 ${plan.papers.length} 篇文献、${plan.subtopics.length} 个子目录、${other} 个其他条目，请重新查看删除清单`, {
      entries: plan.entries,
      papers: plan.papers,
      subtopics: plan.subtopics,
      clearEndpoint: '/api/library/topic/clear',
      clearPlanEndpoint: '/api/library/topic/clear-plan',
    })
  }
}

export function deleteTopic(dataDir: string, name: unknown, renameImpl?: RenameImpl): TopicDeleteResult {
  const plan = planTopicDelete(dataDir, name)
  requireEmptyTopic(plan)
  const topicDir = resolveExistingTopicDir(dataDir, plan.name)
  let movedHidden: string[] = []
  let trashDir: string | null = null
  let trashRel: string | null = null
  if (plan.hidden.length > 0) {
    // 隐藏条目（.DS_Store 等）不阻塞删除，但也绝不静默销毁 → 进回收站后再 rmdir
    const files: ManagedFile[] = plan.hidden.map((h) => {
      let bytes = 0
      let symlink = false
      try {
        const st = lstatSync(join(topicDir, h))
        bytes = st.size
        symlink = st.isSymbolicLink()
      } catch { /* 竞态：已消失 */ }
      return { name: h, kind: 'tmp', bytes, symlink }
    })
    const bundle = newTrashBundle(dataDir)
    const res = moveToTrash(bundle, topicDir, files, renameImpl)
    movedHidden = res.moved
    trashDir = res.trashDir
    trashRel = res.trashRel
    writeManifest(bundle.abs, { v: 1, kind: 'topic-hidden', topic: plan.name, deletedAt: new Date().toISOString(), files })
  }
  const marked = removeTopicMarker(topicDir)
  try {
    rmdirSync(topicDir) // 非递归：非空即失败，绝不 rm -rf
  } catch (err) {
    if (marked) { try { mkdirSync(join(topicDir, TOPIC_MARKER)) } catch { /* 保留原错误 */ } }
    const code = (err as NodeJS.ErrnoException).code
    // 只有「目录非空」才是 topic-not-empty；EACCES/EBUSY 等 errno 如实上交，
    // 由 host 的错误通道给固定文案（上游 R1 ②：errno 不回显绝对路径、不谎报原因）。
    if (typeof code === 'string' && code !== 'ENOTEMPTY' && code !== 'EEXIST') throw err
    throw new ManageError('topic-not-empty', 409, '专题目录仍非空，未删除', {
      entries: readdirSync(topicDir),
      movedHidden,
      // F-G：错误响应不带绝对路径（绝对 trashDir 只留给 200 成功响应）
      trashRel,
      cause: (err as NodeJS.ErrnoException).code ?? 'unknown',
    })
  }
  return { ok: true, name: plan.name, movedHidden, trashDir, trashRel }
}

// ── 批量清空专题（上游评论第 10 条：非空专题删除的中间态）─────────────────────
// 产品决策（上游已定）：30 篇论文的专题 = 30 次删除确认太重。清空 = **一次确认**，逐篇走
// **同一套**回收站语义（精确 stem、`.pdf` 最后移、绝不 unlink）、仍受会话/翻译前置 409 约束。
// 手输专题名确认保留在清空这一步（不放松确认强度）。

export interface TopicClearPaperPlan {
  name: string
  /** 该论文所在专题单元的路径（相对 dataDir）——子树清空时逐篇定位用 */
  topic: string
  /** `legacy` = 旧布局（产物平铺在专题目录里，未迁移）：源目录是专题目录本身、没有论文文件夹要收口 */
  legacy?: boolean
  /** 论文目录相对**所在专题单元**的路径（叶子专题里就是论文名）——回收站内保留原始相对路径用 */
  rel: string
  files: ManagedFile[]
  totalBytes: number
}

/**
 * 一个「清空单元」= 一棵子树里的一个专题目录（方案 §B2.2：把每个子专题当成独立清空单元）。
 * 叶子专题的单元里 `subtopics` 为空、`papers` 就是本层的文献 ⇒ 与既有返回体形状一致。
 */
export interface TopicClearUnit {
  /** 相对 dataDir 的专题路径（`A/B`） */
  topic: string
  /** 相对**本次清空的根专题**的路径（根 = ''）——回收站条目标签用 */
  rel: string
  /** 本层（不含子专题）的文献清单 */
  papers: TopicClearPaperPlan[]
  /** 本棵子树（含自己）的篇数/文件数/字节数 */
  papersCount: number
  filesCount: number
  totalBytes: number
  /** 本层隐藏条目（.DS_Store 等）：不阻塞清空，但也不销毁 → 一并进回收站 */
  hidden: string[]
  /** 本层的子专题单元 */
  subtopics: TopicClearUnit[]
}

export interface TopicClearPlan extends TopicClearUnit {
  trashRoot: string
  notDeleted: string[]
}

// 文件明细只在删除预览和提交时扫描，不增加侧栏刷新时的逐文件 stat。
// 旧客户端的 archiveToken 只允许无论文目录，绝不借这条路径绕过逐篇占用检查。
export function planTopicArchive(dataDir: string, name: unknown) {
  const topic = validateTopicPath(name, true)
  const folder = resolveExistingTopicDir(dataDir, topic)
  if (!readdirSync(folder).some(n => !n.startsWith('.'))) return null
  validateTopicPath(topic)
  return inspectTopic(dataDir, topic).preview
}

function inspectTopic(dataDir: string, topic: string, plan?: TopicClearPlan) {
  const folder = resolveExistingTopicDir(dataDir, topic)
  const changed = () => new ManageError('topic-not-empty', 409, '发现文献，请重新查看删除清单')
  if (paperDirAncestor(realDataDir(dataDir), topic.split('/'))) throw changed()
  const managed = new Set<string>()
  const paperDirs = new Set<string>()
  const topicDirs = new Set<string>()
  const units = new Set<string>()
  const at = (dir: string, name: string) => dir ? dir + '/' + name : name
  function index(unit: TopicClearUnit) {
    units.add(unit.rel)
    if (unit.papersCount) topicDirs.add(unit.rel)
    for (const p of unit.papers) {
      const dir = p.legacy ? unit.rel : at(unit.rel, p.rel)
      if (!p.legacy) paperDirs.add(dir)
      for (const f of p.files) managed.add(at(dir, f.name))
    }
    unit.subtopics.forEach(index)
  }
  if (plan) index(plan)
  const hash = createHash('sha256').update(JSON.stringify([topic, plan?.papersCount ?? 0]))
  const entries: string[] = []
  const retained = new Set<string>()
  let files = 0, folders = 0, totalBytes = 0, allFiles = 0
  function visit(path: string, rel: string, artifact = false): boolean {
    const st = lstatSync(path, { bigint: true })
    if (!st.isFile() && !st.isDirectory()) {
      throw new ManageError('escape-rejected', 400, `目录内含链接或特殊文件，请先在文献库中检查：${rel}`)
    }
    hash.update(JSON.stringify([rel, artifact, st.isDirectory(), String(st.dev), String(st.ino), String(st.size), String(st.mtimeNs), String(st.ctimeNs)]))
    if (st.isFile()) {
      allFiles++
      if (artifact) return false
      if (!plan && isPaperPDF(rel)) throw changed()
      files++
      totalBytes += Number(st.size)
      if (entries.length < 200) entries.push(rel)
      return true
    }
    if (!plan && rel && isPaperDir(path)) throw changed()
    const children = readdirSync(path).sort()
    if (rel && basename(path) === TOPIC_MARKER && !children.length) return false
    // 论文文件夹和译文版本目录不计入额外文件。普通目录保留层级，文件数单独统计。
    const extraDir = !!rel && !artifact && !paperDirs.has(rel) && !topicDirs.has(rel)
      && !(children.includes(TOPIC_MARKER) && hasTopicMarker(path))
    // 旧库真正的空专题可以删除。论文内的其它目录（即使为空）也应保留。
    let keep = extraDir && !units.has(rel)
    for (const name of children) {
      const child = at(rel, name)
      if (visit(join(path, name), child, artifact || managed.has(child))) keep = true
    }
    if (extraDir && keep) {
      folders++
      if (entries.length < 200) entries.push(rel + '/')
    }
    if (keep) retained.add(rel)
    return keep
  }
  visit(folder, '')
  const keptPaperDirs = [...paperDirs].filter(rel => retained.has(rel)).length
  return { preview: { files, folders, totalBytes, entries, keptPaperDirs, token: hash.digest('hex') }, retained, allFiles }
}

export function planTopicContents(dataDir: string, plan: TopicClearPlan) {
  return inspectTopic(dataDir, plan.topic, plan).preview
}

export function archiveTopic(dataDir: string, topic: string, token: unknown, renameImpl: RenameImpl = renameSync) {
  const plan = planTopicArchive(dataDir, topic)
  if (!plan || token !== plan.token) {
    throw new ManageError('confirm-mismatch', 409, '目录内容已变化，请重新核对清单')
  }
  return moveTopicFolder(dataDir, topic, plan.files, renameImpl)
}

function moveTopicFolder(dataDir: string, topic: string, movedFiles: number, renameImpl: RenameImpl) {
  validateTopicPath(topic) // 回收后必须能按原路径重建
  const folder = resolveExistingTopicDir(dataDir, topic)
  trashRootChecked(dataDir)
  const bundle = newTrashBundle(dataDir)
  try {
    // 清单放在目录外，不占用用户自己的 manifest.json。写不成就不移动。
    const manifest = { v: 1, kind: 'topic-folder', topic, deletedAt: new Date().toISOString() }
    writeFileSync(join(bundle.abs, 'manifest.json'), JSON.stringify(manifest), { mode: 0o600, flag: 'wx' })
    renameImpl(folder, join(bundle.abs, 'contents'))
  } catch (err) {
    pruneBundle(dirname(bundle.abs), bundle.abs)
    throw moveError(err, '文件夹仍在原位')
  }
  return { ok: true as const, topic, movedFiles, trashRel: bundle.rel, trashDir: bundle.abs }
}

/** 递归规划一个清空单元（只读，不写盘）。论文目录**不递归**（结构不变量）。 */
function planClearUnit(dataDir: string, topicPath: string, rel: string): TopicClearUnit {
  const topicDir = resolveExistingTopicDir(dataDir, topicPath)
  const all = readdirSync(topicDir, { withFileTypes: true })
  const visible = all.filter((e) => !e.name.startsWith('.'))
  const papers: TopicClearPaperPlan[] = []
  const subtopics: TopicClearUnit[] = []
  for (const e of visible) {
    if (!e.isDirectory()) continue
    const childAbs = join(topicDir, e.name)
    if (isPaperDir(childAbs)) {
      const files = withTranslationStore(childAbs, e.name, listArtifacts(childAbs, e.name))
      assertArtifactsContained(dataDir, childAbs, files)
      papers.push({ name: e.name, topic: topicPath, rel: e.name, files, totalBytes: files.reduce((n, f) => n + f.bytes, 0) })
    } else {
      subtopics.push(planClearUnit(dataDir, `${topicPath}/${e.name}`, rel ? `${rel}/${e.name}` : e.name))
    }
  }
  // 旧布局（未迁移）的平铺论文：同一层的 `<名>.pdf`（同名文件夹存在时文件夹赢）
  for (const e of visible) {
    if (!e.isFile() || !isPaperPDF(e.name)) continue
    const stem = e.name.slice(0, -4)
    if (existsSync(join(topicDir, stem))) continue
    const files = withTranslationStore(topicDir, stem, listArtifacts(topicDir, stem))
    assertArtifactsContained(dataDir, topicDir, files)
    if (!files.some((f) => f.kind === 'pdf' && !f.symlink)) continue
    papers.push({ name: stem, topic: topicPath, rel: stem, legacy: true, files, totalBytes: files.reduce((n, f) => n + f.bytes, 0) })
  }
  const childPapers = subtopics.reduce((n, s) => n + s.papersCount, 0)
  const childFiles = subtopics.reduce((n, s) => n + s.filesCount, 0)
  const childBytes = subtopics.reduce((n, s) => n + s.totalBytes, 0)
  return {
    topic: topicPath,
    rel,
    papers,
    papersCount: papers.length + childPapers,
    filesCount: papers.reduce((n, p) => n + p.files.length, 0) + childFiles,
    totalBytes: papers.reduce((n, p) => n + p.totalBytes, 0) + childBytes,
    hidden: all.filter((e) => e.name.startsWith('.') && !(e.name === TOPIC_MARKER && hasTopicMarker(topicDir))).map((e) => e.name),
    subtopics,
  }
}

/** 清空预览（dry-run，只读）：逐篇列出将移入回收站的产物（含整棵子树）；不写盘。 */
export function planTopicClear(dataDir: string, topic: unknown): TopicClearPlan {
  const topicName = validateTopicPath(topic, true)
  const unit = planClearUnit(dataDir, topicName, '')
  return {
    ...unit,
    trashRoot: TRASH_DIR,
    notDeleted: [
      '伴读会话历史（保存在 dsh 会话库里，不随文献清空；学习档案文件 <文献>.study.json 属派生产物，随文献移入回收站，可在回收站恢复）',
      '共享翻译环境（.venv-pdf2zh）与翻译草稿目录（.pdf2zh-tmp）',
      '库外文件（清空只作用于该专题目录内）',
    ],
  }
}

export interface TopicClearResult {
  ok: true
  topic: string
  /** 实际清空的篇数 */
  cleared: number
  /** 实际移入回收站的文件数 */
  movedFiles: number
  /** 一并移入回收站的隐藏条目 */
  movedHidden: string[]
  trashDir: string
  trashRel: string
  /** 本次连带清掉的**子专题**数（叶子专题为 0） */
  subtopicsCleared: number
  keptFiles?: number
  archivedFolder?: boolean
}

/**
 * 清空专题（含整棵子树）：**后序遍历**，每个专题单元一个独立 `.trash` bundle，每篇论文一个子目录
 * `<bundle>/<论文名>/<文件>`（避免同名产物跨篇撞名），每篇一份 manifest + 单元根一份清单；
 * 单元内全部移完后把隐藏条目移入 bundle 根，最后对每个单元**非递归** `rmdir`（绝无 rm -rf）。
 *
 * 原子性口径（**不是文件系统事务，是「失败即回滚」**）：
 *   ① 任何时候都不会 unlink 用户数据（只有我们自己的 manifest 会被清掉）；
 *   ② 任一步失败 → 先把**本次请求已移动的全部文件**（含已完成篇）rename 回原位（best-effort）；
 *   ③ 回滚失败的文件如实列进 `rollbackFailed`，且**一定**在回收站里（给 trashDir/trashRel 供手动恢复）。
 *
 * 标签口径（与叶子专题时代**逐字兼容**）：一篇论文的标签 = 它相对**本次清空根专题**的路径
 * （叶子专题里就是论文名），文件标签 = `<论文标签>/<文件名>`（叶子专题里就是 `P/P.pdf`）。
 */
export function clearTopic(
  dataDir: string, topic: unknown, renameImpl: RenameImpl = renameSync,
  confirmation?: { token: unknown; includeExtras: boolean },
): TopicClearResult {
  const plan = planTopicClear(dataDir, topic)
  // 占用查询会让出事件循环。提交时重新生成整份清单，确认后才允许触碰文件。
  const contents = confirmation && inspectTopic(dataDir, plan.topic, plan)
  if (contents && confirmation?.token !== contents.preview.token) {
    throw new ManageError('confirm-mismatch', 409, '目录内容已变化，请重新核对清单')
  }
  if (!contents && plan.papersCount === 0) {
    throw new ManageError('bad-request', 400, '专题已为空，请用删除专题', { clearEndpoint: '/api/library/delete-topic' })
  }
  /** 后序遍历（子专题先于父专题）——自底向上清，父目录最后才可能空出来。 */
  const postOrder = (unit: TopicClearUnit): TopicClearUnit[] => [
    ...unit.subtopics.flatMap(postOrder),
    unit,
  ]
  const units = postOrder(plan)
  if (contents && confirmation?.includeExtras) {
    if (!contents.preview.files && !contents.preview.folders) throw new ManageError('bad-request', 400, '没有其他文件需要回收')
    const result = moveTopicFolder(dataDir, plan.topic, contents.allFiles, renameImpl)
    return { ...result, cleared: plan.papersCount, movedHidden: [], subtopicsCleared: units.length - 1, archivedFolder: true }
  }
  if (plan.papersCount) trashRootChecked(dataDir)
  const removedMarkers: string[] = []
  const planOrder = units.flatMap((u) => u.papers.map((p) => (u.rel ? `${u.rel}/${p.rel}` : p.rel)))
  const stamp = new Date().toISOString()
  /** 已移动的文件（扁平记账，回滚按倒序搬回原位）。 */
  const moved: Array<{ fromAbs: string; toAbs: string; label: string; paperLabel: string; bundleAbs: string; bundleRel: string }> = []
  /** 已完成的论文标签（失败前）——审计字段 `clearedBeforeRollback`。 */
  const donePapers: string[] = []
  const doneBundles: Array<{ abs: string; rel: string; subs: string[] }> = []
  const movedHiddenAll: string[] = []
  let failedPaper = ''
  let currentBundle: { abs: string; rel: string } = { abs: '', rel: '' }
  try {
    for (const unit of units) {
      const topicDir = resolveExistingTopicDir(dataDir, unit.topic)
      if (removeTopicMarker(topicDir)) removedMarkers.push(topicDir)
      // 仅含用户文件的目录没有论文可移，不生成空回收记录。
      if (contents && !unit.papers.length) {
        if (!contents.retained.has(unit.rel)) rmdirSync(topicDir)
        continue
      }
      const bundle = newTrashBundle(dataDir)
      currentBundle = bundle
      const rec = { abs: bundle.abs, rel: bundle.rel, subs: [] as string[] }
      doneBundles.push(rec)
      for (const p of unit.papers) {
        const label = unit.rel ? `${unit.rel}/${p.rel}` : p.rel
        failedPaper = label
        // 旧布局：产物就平铺在专题目录里，源目录 = 专题目录；新布局：源目录 = 论文文件夹
        const paperDirAbs = p.legacy ? topicDir : join(topicDir, p.rel)
        const subAbs = join(bundle.abs, p.rel)
        mkdirSync(subAbs, { recursive: true, mode: 0o700 })
        rec.subs.push(subAbs)
        // 旧调用沿用隐藏项随论文回收的契约。新预览只移动精确匹配的产物（含 .translations）。
        // 旧布局是**专题目录**，里面的隐藏条目不属于这一篇 —— 不顺手动（否则会搬走别人的东西）。
        const artifactNames = new Set(p.files.map((f) => f.name))
        const files = [...(contents || p.legacy ? [] : managedEntries(paperDirAbs, (n) => n.startsWith('.') && !artifactNames.has(n))), ...p.files]
        const res = moveToTrash({ abs: subAbs, rel: join(bundle.rel, p.rel) }, paperDirAbs, files, renameImpl)
        for (const name of res.moved) {
          moved.push({
            fromAbs: join(subAbs, name), toAbs: join(paperDirAbs, name),
            label: `${label}/${name}`, paperLabel: label, bundleAbs: bundle.abs, bundleRel: bundle.rel,
          })
        }
        donePapers.push(label)
        if (!p.legacy && !contents?.retained.has(label)) { try { rmdirSync(paperDirAbs) } catch { /* 还有我们不认识的条目 → 保留，最终 rmdir 会如实报 topic-not-empty */ } }
        writeManifest(subAbs, {
          v: 1, kind: 'paper', topic: unit.topic, name: p.name, relativeDir: `${unit.topic}/${p.name}`,
          deletedAt: stamp,
          files: p.files.map((f) => ({ name: f.name, kind: f.kind, bytes: f.bytes, symlink: f.symlink })),
        })
      }
      // 隐藏条目：全部文献移完后进**单元**的 bundle 根（隐藏名以 `.` 开头，不会与篇名子目录撞名）
      if (!contents && unit.hidden.length > 0) {
        failedPaper = unit.rel ? `${unit.rel}/.hidden` : '.hidden'
        const managedHidden = new Set(unit.papers.flatMap((p) => p.files.map((f) => f.name)))
        const files: ManagedFile[] = managedEntries(topicDir, (n) => n.startsWith('.') && !managedHidden.has(n))
        const res = moveToTrash(bundle, topicDir, files, renameImpl)
        for (const name of res.moved) {
          moved.push({
            fromAbs: join(bundle.abs, name), toAbs: join(topicDir, name),
            label: `${unit.rel ? unit.rel + '/' : ''}${name}`, paperLabel: unit.rel || '.hidden',
            bundleAbs: bundle.abs, bundleRel: bundle.rel,
          })
        }
        movedHiddenAll.push(...res.moved)
      }
      writeManifest(bundle.abs, {
        v: 1, kind: unit.rel ? 'subtree-clear' : 'topic-clear', topic: unit.topic, deletedAt: stamp,
        papers: unit.papers.map((p) => ({ name: p.name, rel: p.rel, files: p.files.map((f) => f.name) })),
        subtopics: unit.subtopics.map((s) => s.topic),
        hidden: contents ? [] : unit.hidden,
      })
      failedPaper = ''
      if (contents?.retained.has(unit.rel)) continue
      // 后序 ⇒ 子专题此刻已被清空并 rmdir，本层也该空了
      try {
        rmdirSync(topicDir) // 非递归：非空即失败，绝不 rm -rf
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (typeof code === 'string' && code !== 'ENOTEMPTY' && code !== 'EEXIST') throw err
        throw new ManageError('topic-not-empty', 409, '专题目录仍非空，未删除', {
          entries: readdirSync(topicDir), cause: code, topic: unit.topic,
        })
      }
    }
    const rootBundle = doneBundles.at(-1)
    return {
      ok: true, topic: plan.topic, cleared: donePapers.length,
      ...(contents && { keptFiles: contents.preview.files }),
      movedFiles: moved.length,
      movedHidden: movedHiddenAll, trashDir: rootBundle?.abs ?? '', trashRel: rootBundle?.rel ?? '',
      subtopicsCleared: units.length - 1,
    }
  } catch (err) {
    // ── 失败即回滚：把本次请求**已移动的全部文件**rename 回原位（含已完成篇）──
    const base = isManageError(err) ? err.extra : {}
    const rolledBack: string[] = []
    const rollbackFailed: string[] = []
    for (const m of [...moved].reverse()) {
      try {
        // ⚠️ 清空时每篇论文的文件夹会被（非递归）rmdir 收口 —— 回滚要把**父目录先建回来**，
        // 否则 rename 目标不存在（ENOENT），文件只能留在回收站里、库里看起来「白了」（实测：D6 抓到）。
        mkdirSync(dirname(m.toAbs), { recursive: true, mode: 0o700 })
        renameImpl(m.fromAbs, m.toAbs)
        rolledBack.push(m.label)
      } catch {
        rollbackFailed.push(m.label)
      }
    }
    for (const dir of removedMarkers) {
      try { mkdirSync(join(dir, TOPIC_MARKER), { recursive: true, mode: 0o700 }) } catch { /* 不遮蔽文件回滚结果 */ }
    }
    // 回滚干净 → 把本次创建的回收站子目录/根目录（此时只剩我们自己的 manifest）清掉，
    // 不给用户留一个空的「回收站记录」；清不掉也不影响结果（best-effort，不覆盖上面的错误）。
    if (rollbackFailed.length === 0) {
      for (const b of doneBundles) {
        for (const sub of b.subs) {
          try { rmSync(join(sub, 'manifest.json'), { force: true }); rmdirSync(sub) } catch { /* 留着无害 */ }
        }
        try { rmSync(join(b.abs, 'manifest.json'), { force: true }); rmdirSync(b.abs) } catch { /* 留着无害 */ }
      }
      // R2-3（顺手，第一轮 F-E，基线同）：把**空的** `.trash` 根也收掉 —— 否则一次失败的清空会在库里
      // 留下一个空回收站目录。**非空一律不动**（那是用户可恢复的数据），rmdir 非递归天然保证这一点。
      try {
        rmdirSync(join(realDataDir(dataDir), TRASH_DIR))
      } catch { /* 非空 / 不存在 / 权限：留着无害 */ }
    }
    const failedPaperRolledBack = (Array.isArray(base.rolledBack) ? (base.rolledBack as string[]) : [])
      .map((n) => `${failedPaper || '?'}/${n}`)
    const failedPaperFailed = (Array.isArray(base.rollbackFailed) ? (base.rollbackFailed as string[]) : [])
      .map((n) => `${failedPaper || '?'}/${n}`)
    const allRollbackFailed = [...failedPaperFailed, ...rollbackFailed]
    const totalProcessed = donePapers.length + (failedPaper ? 1 : 0)
    const totalRolledBack = failedPaperRolledBack.length + rolledBack.length
    const tail = allRollbackFailed.length === 0
      ? `已处理 ${totalProcessed} 篇：本次已移动的文件已全部回滚，专题内容未改变`
      : `已处理 ${totalProcessed} 篇：${totalRolledBack} 个文件已回滚，但 ${allRollbackFailed.length} 个文件未能回滚（仍在回收站，可手动恢复）：${allRollbackFailed.join('、')}`
    // F-C：**有文件没回滚时绝不保留内层那句「…已全部撤销，文献库未改变」**——它只对失败的那一篇成立，
    // 拼到整体回滚结果上就自相矛盾。内层只保留「；」之前的可执行前缀（如「文件被占用…关闭后重试」），
    // 回滚结论一律由外层的 tail 单方面给出。
    const innerRaw = isManageError(err) ? err.message : '清空中断'
    const inner = allRollbackFailed.length === 0 ? innerRaw : (innerRaw.split('；')[0] || innerRaw)
    const message = `${inner}｜${tail}`
    // F-H：字段名要说清语义——`unprocessedPapers` 只列「这次压根没轮到」的篇；
    // 「用户数据还在回收站」的篇另给 `papersWithFilesInTrash`（回滚失败时唯一能自救的清单）。
    const unprocessedPapers = planOrder.filter((n) => !donePapers.includes(n) && n !== failedPaper)
    const papersWithFilesInTrash = [...new Set(allRollbackFailed.map((n) => n.split('/').slice(0, -1).join('/')))]
    throw new ManageError(
      isManageError(err) ? err.code : 'trash-move-failed',
      isManageError(err) ? err.status : 500,
      message,
      {
        ...base,
        // `cleared` = 本次**真正清空**（最终仍留在回收站）的篇数：失败即回滚 ⇒ 恒为 0
        cleared: 0,
        clearedBeforeRollback: donePapers,
        failedPaper: failedPaper || null,
        rolledBack: [...failedPaperRolledBack, ...rolledBack],
        rollbackFailed: allRollbackFailed,
        moved: allRollbackFailed,
        unprocessedPapers,
        papersWithFilesInTrash,
        // F-G：错误响应只给相对路径（绝对 trashDir 只留在 200 成功响应）
        trashRel: currentBundle.rel,
      },
    )
  }
}

// ── 回收站：列表 / 恢复 / 彻底删除 ──────────────────────────────────────────
//
// 回收站的每个直接子目录是一个「包」（bundle），由三处写入、外加旧版插件，形状不同：
//   · deletePaper ：`<包>/<论文名>/<文件>`，包根与论文名子目录各有一份清单（kind:'paper'，带 trashSubdir）；
//   · clearTopic  ：每个专题单元一个包，每篇论文一个子目录（各带清单）；专题目录里的隐藏条目
//                   （.DS_Store 等）平放在包根，包根清单 kind:'topic-clear' | 'subtree-clear'；
//   · deleteTopic ：只有隐藏条目平放在包根，清单 kind:'topic-hidden'；
//   · 旧版插件    ：论文的文件直接平放在包根，清单 kind:'paper'、没有 trashSubdir。
// 对外统一成「条目」：一篇论文一条（kind:'paper'）；包里不属于任何论文的其余内容合并成一条
// （kind:'other'——能认出原专题的可以恢复回去，没有清单的只能彻底删除）。
//
// 条目 id = `<包名>` 或 `<包名>/<子目录名>`，**只当定位符**：恢复 / 彻底删除一律重新读盘判定，
// 原专题、论文名以清单 + 磁盘现状为准，不信客户端传来的任何名字。
//
// 不变量：
//   · 只动 `.trash` 直接子目录里经 lstat 确认是**真目录**的包；符号链接只移 / 只删链接本身，绝不跟随；
//   · 恢复 = 整个论文目录一次 rename（与库同文件系统，原子）；原位置已被占用 ⇒ 409，一个字节不动；
//   · 恢复出来的必须是 listPapers 认得的论文目录（`<论文名>.pdf` 在里面），否则 409 restore-blocked；
//   · 日常只有我们自己写的 manifest.json 会被 unlink；真删用户文件只发生在用户显式「彻底删除」时，
//     且只作用于回收站内。

/** 不能一键恢复的原因（机器码；文案由服务端给，前端按 code 分支）。 */
export type TrashBlock = 'no-manifest' | 'incomplete' | 'bad-topic' | 'bad-name'

export interface TrashPaperItem {
  kind: 'paper'
  id: string
  /** 原专题路径（相对 dataDir） */
  topic: string
  name: string
  /** 恢复后的位置（相对 dataDir）：`<专题>/<论文名>` */
  target: string
  deletedAt: string | null
  files: number
  totalBytes: number
  /** 非空 = 不能一键恢复的原因；null = 可以恢复 */
  blocked: TrashBlock | null
}

export interface TrashOtherItem {
  kind: 'other'
  topicFolder?: boolean
  id: string
  /** 清单里记下的原专题；没有清单时为 null（无法一键恢复） */
  topic: string | null
  deletedAt: string | null
  files: number
  totalBytes: number
  blocked: TrashBlock | null
}

export type TrashItem = TrashPaperItem | TrashOtherItem

/** 列表里**只有相对信息**（条目 id、专题路径、论文名、数量、体量），绝不带服务端绝对路径。 */
export interface TrashListing {
  items: TrashItem[]
  count: number
  totalBytes: number
}

export interface TrashRestoreResult {
  ok: true
  id: string
  kind: 'paper' | 'other'
  topic: string
  /** 论文条目 = 论文名；其它条目 = null */
  name: string | null
  /** 论文条目恢复后的目录（相对 dataDir）；其它条目 = null */
  dirRel: string | null
  /** 原专题目录已经不在、本次恢复把它重建了 */
  topicRecreated: boolean
}

export interface TrashEmptyResult {
  ok: true
  /** 删掉的包数 */
  purged: number
  /** 没能删掉的包（只给包名与 errno，不给绝对路径） */
  failed: Array<{ id: string; cause: string }>
}

/** 条目的内部形态：比对外多出「要搬 / 要删的绝对路径」。 */
interface TrashEntry {
  item: TrashItem
  /** 包名（`.trash` 下的直接子目录名） */
  bundle: string
  /** 论文子目录的绝对路径；null = 论文文件平放在包根（旧版布局）或其它条目 */
  sub: string | null
  /** 这个条目占用的路径（恢复 / 彻底删除的作用对象；不含我们自己的清单文件） */
  sources: string[]
  /** 我们写在论文子目录里的那份清单（整目录恢复前要先摘掉） */
  ownManifest: string | null
}

interface TrashManifest {
  kind: string
  topic: string | null
  name: string | null
  deletedAt: string | null
  trashSubdir: string | null
  papers: Array<{ rel?: unknown; name?: unknown }> | null
}

function readManifest(file: string): TrashManifest | null {
  let raw: unknown
  try {
    if (!lstatSync(file).isFile()) return null
    const text = readFileSync(file, 'utf8')
    raw = text.length > 1_000_000 ? null : JSON.parse(text)
  } catch {
    return null // 没有 / 读不了 / 不是 JSON：一律当「没有清单」
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  if (typeof o.kind !== 'string') return null
  const str = (k: string): string | null => (typeof o[k] === 'string' && o[k] ? (o[k] as string) : null)
  return {
    kind: o.kind,
    topic: str('topic'),
    name: str('name'),
    deletedAt: str('deletedAt'),
    trashSubdir: str('trashSubdir'),
    papers: Array.isArray(o.papers)
      ? (o.papers.filter((p) => p && typeof p === 'object') as Array<{ rel?: unknown; name?: unknown }>)
      : null,
  }
}

const errnoCode = (err: unknown): string => (err as NodeJS.ErrnoException | null)?.code ?? 'unknown'

function isRegularFile(file: string): boolean {
  try { return lstatSync(file).isFile() } catch { return false }
}

/**
 * 一个路径的体量：递归求和，符号链接只按 lstat 计一个条目、**绝不跟随**（防成环与读到库外）。
 * `skipTop` 只对第一层生效（用来排除我们自己写的清单）。返回 [条目数, 字节数]。
 */
function measurePath(abs: string, skipTop?: (name: string) => boolean): [number, number] {
  let files = 0
  let bytes = 0
  const walk = (p: string, top: boolean) => {
    let st: ReturnType<typeof lstatSync>
    try { st = lstatSync(p) } catch { return }
    if (!st.isDirectory() || st.isSymbolicLink()) { files++; bytes += st.size; return }
    let entries: Dirent[]
    try { entries = readdirSync(p, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (top && skipTop?.(e.name)) continue
      walk(join(p, e.name), false)
    }
  }
  walk(abs, true)
  return [files, bytes]
}

/**
 * 原专题还能不能作为恢复目标：
 *   · 专题目录还在 ⇒ 必须是库内的真目录（符号链接 / 真实路径异常 / 越界都不行），且路径上不夹论文目录；
 *   · 专题目录已不在 ⇒ 恢复时要重建，所以再按**创建侧**的命名规范过一遍——建得出来的才是列表里看得见的专题；
 *     已存在的祖先段同样必须是库内真目录。
 * 返回 null = 可以；否则是原因码。
 */
function topicBlock(dataDir: string, topic: string): TrashBlock | null {
  let path: string
  try { path = validateTopicPath(topic, true) } catch { return 'bad-topic' }
  const root = realDataDir(dataDir)
  const segs = path.split('/')
  // 祖先里夹着论文目录 ⇒ 论文放进去会从列表 / 树里消失（listPapers 在论文目录处停止递归）
  if (paperDirAncestor(root, segs)) return 'bad-topic'
  const dir = join(root, ...segs)
  let st: ReturnType<typeof lstatSync> | null = null
  try { st = lstatSync(dir) } catch { st = null }
  if (st) {
    if (st.isSymbolicLink() || !st.isDirectory()) return 'bad-topic'
    try {
      if (realpathSync(dir) !== dir) return 'bad-topic'
      assertInside(root, dir)
    } catch { return 'bad-topic' }
    return null
  }
  try { validateTopicPath(path, false) } catch { return 'bad-topic' }
  for (let i = 1; i < segs.length; i++) {
    const partial = segs.slice(0, i).join('/')
    if (!existsSync(join(root, ...segs.slice(0, i)))) break
    if (topicBlock(dataDir, partial) !== null) return 'bad-topic'
  }
  return null
}

function paperBlock(dataDir: string, topic: string, name: string, dir: string, allowReference: boolean): TrashBlock | null {
  try { validateEntryBoundary(name, 'paper') } catch { return 'bad-name' }
  if (topicBlock(dataDir, topic) !== null) return 'bad-topic'
  return isRegularFile(join(dir, name + '.pdf')) || (allowReference && (hasZoteroReference(dir, name) || isEntryOnly(dir, name))) ? null : 'incomplete'
}

/** 读一个包，拆成条目。包读不了（竞态 / 权限）⇒ 当空包。 */
function scanBundle(dataDir: string, trashRoot: string, bundle: string): TrashEntry[] {
  const bundleAbs = join(trashRoot, bundle)
  const rootManifest = readManifest(join(bundleAbs, 'manifest.json'))
  let entries: Dirent[]
  try { entries = readdirSync(bundleAbs, { withFileTypes: true }) } catch { return [] }
  if (rootManifest?.kind === 'topic-folder') {
    // contents/ 下全是用户内容，不能把里面的 manifest.json 解读成插件的论文清单。
    const { topic, deletedAt } = rootManifest
    const sources = entries.filter(e => e.name !== 'manifest.json').map(e => join(bundleAbs, e.name))
    const intact = sources.length === 1 && entries.some(e => e.name === 'contents' && e.isDirectory())
    const [files, totalBytes] = intact ? measurePath(sources[0]!) : [0, 0]
    return [{
      item: { kind: 'other', topicFolder: true, id: bundle, topic, deletedAt, files, totalBytes,
        blocked: topic && intact ? topicBlock(dataDir, topic) : 'no-manifest' },
      bundle, sub: null, sources, ownManifest: null,
    }]
  }
  // ① 认出论文子目录：自己的清单 / 包根清单的 trashSubdir / 清空清单的 papers[].rel
  const claimed = new Set<string>()
  const papers: Array<{ dir: string; topic: string; name: string; deletedAt: string | null }> = []
  for (const e of entries) {
    // Dirent.isDirectory() 对符号链接为 false ⇒ 链接目录不会被当成论文目录（进「其它」条目，只动链接本身）
    if (!e.isDirectory()) continue
    const sub = readManifest(join(bundleAbs, e.name, 'manifest.json'))
    if (sub?.kind === 'paper' && sub.topic && sub.name) {
      papers.push({ dir: e.name, topic: sub.topic, name: sub.name, deletedAt: sub.deletedAt })
    } else if (rootManifest?.kind === 'paper' && rootManifest.topic && rootManifest.name
      && (rootManifest.trashSubdir === e.name || rootManifest.name === e.name)) {
      papers.push({ dir: e.name, topic: rootManifest.topic, name: rootManifest.name, deletedAt: rootManifest.deletedAt })
    } else if (rootManifest && (rootManifest.kind === 'topic-clear' || rootManifest.kind === 'subtree-clear')
      && rootManifest.topic && rootManifest.papers) {
      const p = rootManifest.papers.find((x) => x && x.rel === e.name)
      if (!p || typeof p.name !== 'string' || !p.name) continue
      papers.push({ dir: e.name, topic: rootManifest.topic, name: p.name, deletedAt: rootManifest.deletedAt })
    } else {
      continue
    }
    claimed.add(e.name)
  }
  const out: TrashEntry[] = []
  for (const p of papers) {
    const subAbs = join(bundleAbs, p.dir)
    const ownManifest = join(subAbs, 'manifest.json')
    const hasOwn = isRegularFile(ownManifest)
    const [files, totalBytes] = measurePath(subAbs, (n) => hasOwn && n === 'manifest.json')
    out.push({
      item: {
        kind: 'paper', id: `${bundle}/${p.dir}`, topic: p.topic, name: p.name, target: `${p.topic}/${p.name}`,
        deletedAt: p.deletedAt, files, totalBytes, blocked: paperBlock(dataDir, p.topic, p.name, subAbs, true),
      },
      bundle, sub: subAbs, sources: [subAbs], ownManifest: hasOwn ? ownManifest : null,
    })
  }
  // ② 其余：不属于任何论文的东西（包根清单是我们自己的簿记文件，不算内容）
  const loose = entries.filter((e) => !claimed.has(e.name) && !(e.isFile() && e.name === 'manifest.json'))
  if (loose.length === 0) return out
  const sources = loose.map((e) => join(bundleAbs, e.name))
  let files = 0
  let totalBytes = 0
  for (const s of sources) {
    const [f, b] = measurePath(s)
    files += f
    totalBytes += b
  }
  if (papers.length === 0 && rootManifest?.kind === 'paper' && rootManifest.topic && rootManifest.name) {
    // 旧版布局：论文的文件直接平放在包根（没有论文名子目录）
    const { topic, name, deletedAt } = rootManifest
    out.push({
      item: {
        kind: 'paper', id: bundle, topic, name, target: `${topic}/${name}`, deletedAt, files, totalBytes,
        blocked: paperBlock(dataDir, topic, name, bundleAbs, false),
      },
      bundle, sub: null, sources, ownManifest: null,
    })
    return out
  }
  const topic = rootManifest?.topic ?? null
  out.push({
    item: {
      kind: 'other', id: bundle, topic, deletedAt: rootManifest?.deletedAt ?? null, files, totalBytes,
      blocked: topic === null ? 'no-manifest' : topicBlock(dataDir, topic),
    },
    bundle, sub: null, sources, ownManifest: null,
  })
  return out
}

/** 包里只剩我们自己的清单（或已空）⇒ 收掉；回收站根随之空了也一并收掉。全部 best-effort，失败不影响结果。 */
function pruneBundle(trashRoot: string, bundleAbs: string): void {
  try {
    const left = readdirSync(bundleAbs)
    if (left.length === 0) {
      rmdirSync(bundleAbs)
    } else if (left.length === 1 && left[0] === 'manifest.json' && isRegularFile(join(bundleAbs, 'manifest.json'))) {
      rmSync(join(bundleAbs, 'manifest.json'), { force: true })
      rmdirSync(bundleAbs)
    } else {
      return
    }
    try { rmdirSync(trashRoot) } catch { /* 非空：回收站里还有别的条目 */ }
  } catch { /* 还有别的东西 / 权限 / 占用：留着无害 */ }
}

/** 回收站根：不存在 ⇒ null；不是库内的真目录（符号链接 / 被换成文件）⇒ 拒绝，绝不把库外内容当回收站。 */
function trashRootChecked(dataDir: string): string | null {
  const trashRoot = join(realDataDir(dataDir), TRASH_DIR)
  let st: ReturnType<typeof lstatSync> | null = null
  try { st = lstatSync(trashRoot) } catch { st = null }
  if (!st) return null
  if (st.isSymbolicLink() || !st.isDirectory()) throw new ManageError('escape-rejected', 400, '回收站目录异常，已拒绝操作')
  try {
    if (realpathSync(trashRoot) !== trashRoot) throw new ManageError('escape-rejected', 400, '回收站目录异常，已拒绝操作')
  } catch (err) {
    throw isManageError(err) ? err : new ManageError('escape-rejected', 400, '回收站目录异常，已拒绝操作')
  }
  return trashRoot
}

/** 回收站条目 id = `<包名>` 或 `<包名>/<子目录名>`：每段都必须是单个目录名（非空、不是 `.`/`..`、不含分隔符与 NUL）。 */
function parseTrashId(raw: unknown): { bundle: string; sub: string | null } {
  const bad = () => new ManageError('bad-request', 400, '回收站条目 id 非法')
  if (typeof raw !== 'string' || !raw || raw.length > 600) throw bad()
  const parts = raw.split('/')
  if (parts.length > 2) throw bad()
  // 论文名里其它字符原样允许——能删进回收站的就要能从回收站操作
  for (const p of parts) if (!p || p === '.' || p === '..' || p.length > 255 || /[\u0000\\]/.test(p)) throw bad()
  return { bundle: parts[0]!, sub: parts.length === 2 ? parts[1]! : null }
}

/** `abs` 必须是 `parentReal` 里的直接真目录（不是符号链接、真实路径与字面一致）。 */
function assertBundleDir(parentReal: string, abs: string, label: string): void {
  let st: ReturnType<typeof lstatSync> | null = null
  try { st = lstatSync(abs) } catch { st = null }
  if (!st) throw new ManageError('not-found', 404, `回收站条目不存在：${label}`)
  if (st.isSymbolicLink() || !st.isDirectory()) throw new ManageError('escape-rejected', 400, '回收站条目不是普通目录，已拒绝操作')
  let real: string
  try { real = realpathSync(abs) } catch { throw new ManageError('not-found', 404, `回收站条目不存在：${label}`) }
  if (real !== abs) throw new ManageError('escape-rejected', 400, '回收站条目真实路径异常，已拒绝操作')
  assertInside(parentReal, abs)
}

/** 按 id 重新读盘定位条目：id 非法 400、不存在 404、不是库内真目录 400；返回的条目与列表同源同判定。 */
function resolveTrashEntry(dataDir: string, id: unknown): TrashEntry {
  const { bundle, sub } = parseTrashId(id)
  const trashRoot = trashRootChecked(dataDir)
  if (!trashRoot) throw new ManageError('not-found', 404, '回收站条目不存在（可能已被恢复或删除）')
  assertBundleDir(trashRoot, join(trashRoot, bundle), bundle)
  if (sub) assertBundleDir(trashRoot, join(trashRoot, bundle, sub), `${bundle}/${sub}`)
  const entry = scanBundle(dataDir, trashRoot, bundle).find((x) => x.item.id === id)
  if (!entry) throw new ManageError('not-found', 404, '回收站条目不存在（可能已被恢复或删除）')
  return entry
}

function blockedError(item: TrashItem): ManageError {
  const reason: TrashBlock = item.blocked ?? 'no-manifest'
  const what = item.kind === 'paper' ? `「${item.name}」` : '该条目'
  const message = reason === 'no-manifest' ? '该条目没有清单，无法确定原来的位置，不能一键恢复（可以彻底删除，或到回收站目录手动处理）'
    : reason === 'incomplete' ? `回收站里的${what}缺少 PDF 或有效的 Zotero 引用，恢复后不会被识别为文献`
    : reason === 'bad-name' ? `${what}的名字不合法，不能一键恢复`
    : `原专题「${item.topic ?? ''}」的位置不合法或已删除且无法重建，不能一键恢复`
  return new ManageError('restore-blocked', 409, message, { id: item.id, reason })
}

/** 占用类 errno ⇒ 409 file-busy（可执行文案）；其它原样上抛，由 host 的 errno 通道给固定文案（不回显路径）。 */
function moveError(err: unknown, tail: string): unknown {
  const code = errnoCode(err)
  if (code === 'EBUSY' || code === 'EPERM') {
    return new ManageError('file-busy', 409, `文件被占用（可能正在阅读器或其他程序中打开），关闭后重试；${tail}`, { cause: code })
  }
  return err
}

/**
 * 把一批条目逐个 rename 进**已存在**的 `destDir`；任一失败 ⇒ 倒序搬回原处再抛。
 * 回滚也失败的留在目标里，如实点名（restore-partial）——绝不静默、绝不谎报「未生效」。
 */
function moveEach(sources: string[], destDir: string, renameImpl: RenameImpl, tail: string): void {
  const moved: Array<{ from: string; to: string }> = []
  try {
    for (const src of sources) {
      const to = join(destDir, basename(src))
      renameImpl(src, to)
      moved.push({ from: src, to })
    }
  } catch (err) {
    const rollbackFailed: string[] = []
    for (const m of [...moved].reverse()) {
      try { renameImpl(m.to, m.from) } catch { rollbackFailed.push(basename(m.to)) }
    }
    if (rollbackFailed.length > 0) {
      throw new ManageError('restore-partial', 500,
        `恢复未完成：${rollbackFailed.length} 个文件未能放回回收站，留在恢复目标里：${rollbackFailed.join('、')}`,
        { rollbackFailed, cause: errnoCode(err) })
    }
    throw moveError(err, tail)
  }
}

/** 回收站清单：只含相对信息，按删除时间倒序（时间不明的排最后；同一时刻论文在前）。没有回收站 = 空清单。 */
export function listTrash(dataDir: string): TrashListing {
  const trashRoot = trashRootChecked(dataDir)
  const items: TrashItem[] = []
  if (trashRoot) {
    for (const e of readdirSync(trashRoot, { withFileTypes: true })) {
      // 只认真目录（符号链接 / 散落文件不列；清空回收站时一并清掉）
      if (!e.isDirectory()) continue
      const abs = join(trashRoot, e.name)
      const found = scanBundle(dataDir, trashRoot, e.name)
      // 只剩我们自己的清单 / 已空的包：顺手收掉，不给用户留看不见的「空记录」
      if (found.length === 0) pruneBundle(trashRoot, abs)
      for (const x of found) items.push(x.item)
    }
  }
  const at = (x: TrashItem) => (x.deletedAt && !Number.isNaN(Date.parse(x.deletedAt)) ? Date.parse(x.deletedAt) : -Infinity)
  // 同一时刻进来的（一次清空专题）论文在前、「其它」条目在后：用户要找回的是论文，不是 .DS_Store
  const rank = (x: TrashItem) => (x.kind === 'paper' ? 0 : 1)
  items.sort((a, b) => at(b) - at(a) || rank(a) - rank(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return { items, count: items.length, totalBytes: items.reduce((n, x) => n + x.totalBytes, 0) }
}

/**
 * 恢复一个条目：
 *   · 论文 = 整个论文目录一次 rename 回 `<专题>/<论文名>/`（旧平铺布局删掉的那篇也收进论文文件夹——新写入一律落文件夹）；
 *   · 其它文件 = 各回原专题目录、原文件名。
 * 全部前提先校验再动手：条目可恢复、原专题位置合法、目标没有被占（同名目录 / 同名文件 / 旧平铺产物 /
 * 仅大小写不同的变体，与 movePaper 同口径）。任一不满足 ⇒ 409，一个字节都不动。
 */
export function restoreTrashItem(dataDir: string, id: unknown, renameImpl: RenameImpl = renameSync): TrashRestoreResult {
  const entry = resolveTrashEntry(dataDir, id)
  const { item, sub, sources } = entry
  if (item.blocked || (item.kind === 'other' && item.topic === null)) throw blockedError(item)
  const topicPath = validateTopicPath(item.topic, true)
  const root = realDataDir(dataDir)
  const trashRoot = join(root, TRASH_DIR)
  const bundleAbs = join(trashRoot, entry.bundle)
  const topicAbs = join(root, ...topicPath.split('/'))
  let topicSt: ReturnType<typeof lstatSync> | null = null
  try { topicSt = lstatSync(topicAbs) } catch { topicSt = null }
  const topicRecreated = topicSt === null
  const wholeTopic = item.kind === 'other' && item.topicFolder
  // ── 全部前提先校验（走到这里为止还没改动任何东西）──
  let targetDir: string | null = null // 论文条目：恢复后的论文目录
  if (wholeTopic) {
    if (topicSt) throw new ManageError('target-exists', 409, '原文件夹路径已被占用，请先移开同名目录')
  } else if (item.kind === 'paper') {
    const name = validateEntryBoundary(item.name, 'paper')
    targetDir = join(topicAbs, name)
    let occupied = false
    if (topicSt) { try { lstatSync(targetDir); occupied = true } catch { /* 不存在才可恢复 */ } }
    const clashes = [...new Set([
      ...(occupied ? [name] : []),
      ...(topicSt ? flatArtifactNames(topicAbs, name) : []),
      ...(topicSt ? caseVariantCollisions(topicAbs, name) : []),
    ])]
    if (clashes.length > 0) {
      throw new ManageError('target-exists', 409,
        `原专题已存在同名文献：${clashes.join('、')}，无法恢复；请先给现有文献改名或删除它`, { conflicts: clashes })
    }
    assertInside(root, targetDir)
  } else {
    // 其它文件：各回原文件名；原专题里已经有同名条目就不覆盖
    const names = sources.map((s) => basename(s))
    const conflicts = topicSt ? names.filter((n) => existsSync(join(topicAbs, n))) : []
    if (conflicts.length > 0) {
      throw new ManageError('target-exists', 409, `原专题已存在同名条目：${conflicts.join('、')}，无法恢复`, { conflicts })
    }
  }
  // ── 动手 ──
  try {
    if (topicRecreated) mkdirSync(wholeTopic ? dirname(topicAbs) : topicAbs, { recursive: true, mode: 0o700 })
    if (wholeTopic) {
      try { renameImpl(sources[0]!, topicAbs) } catch (err) { throw moveError(err, '本次恢复未生效，文件夹仍在回收站') }
    } else if (item.kind === 'paper' && targetDir) {
      if (sub) {
        // 旧平铺删除时版本目录叫 .<论文>.translations；恢复统一收进新布局的 .translations。
        const legacyStore = join(sub, `.${item.name}.translations`)
        if (existsSync(legacyStore)) renameImpl(legacyStore, join(sub, '.translations'))
        // 整个论文目录一次 rename（原子）；先摘掉我们写在里面的清单
        if (entry.ownManifest) { try { rmSync(entry.ownManifest, { force: true }) } catch { /* 摘不掉也不影响恢复 */ } }
        try { renameImpl(sub, targetDir) } catch (err) { throw moveError(err, '本次恢复未生效，文件仍在回收站') }
      } else {
        // 旧版布局：文件平放在包根 ⇒ 新建论文目录逐个搬进去；失败即回滚并收掉空目录
        mkdirSync(targetDir, { mode: 0o700 })
        try { moveEach(sources, targetDir, renameImpl, '本次恢复未生效，文件仍在回收站') } catch (err) {
          try { rmdirSync(targetDir) } catch { /* 回滚失败时里面有文件：保留现场 */ }
          throw err
        }
      }
    } else {
      moveEach(sources, topicAbs, renameImpl, '本次恢复未生效，文件仍在回收站')
    }
  } catch (err) {
    // 没搬成 ⇒ 这次重建的专题目录若仍为空就收掉，库回到原样
    if (topicRecreated && !wholeTopic) { try { rmdirSync(topicAbs) } catch { /* 非空：保留现场 */ } }
    throw err
  }
  pruneBundle(trashRoot, bundleAbs)
  return {
    ok: true, id: item.id, kind: item.kind, topic: topicPath,
    name: item.kind === 'paper' ? item.name : null,
    dirRel: item.kind === 'paper' ? `${topicPath}/${item.name}` : null,
    topicRecreated,
  }
}

/**
 * 彻底删除一个条目（用户在回收站里显式选择的操作，不可恢复）：
 * 只删这个条目占用的路径；符号链接只删链接本身，绝不跟随到库外。
 * 有条目没删掉 ⇒ 如实报出（占用类给 409 file-busy），不谎报成功。
 */
export function purgeTrashItem(dataDir: string, id: unknown): { ok: true; id: string } {
  const entry = resolveTrashEntry(dataDir, id)
  const trashRoot = join(realDataDir(dataDir), TRASH_DIR)
  const failed: string[] = []
  let cause: string | undefined
  for (const src of entry.sources) {
    try { rmSync(src, { recursive: true, force: true }) } catch (err) { failed.push(basename(src)); cause = errnoCode(err) }
  }
  pruneBundle(trashRoot, join(trashRoot, entry.bundle))
  if (failed.length > 0) {
    const busy = cause === 'EBUSY' || cause === 'EPERM'
    throw new ManageError(busy ? 'file-busy' : 'trash-purge-failed', busy ? 409 : 500,
      `彻底删除未完成：${failed.length} 个条目没能删除（${busy ? '文件可能正被占用，关闭后重试' : '没有权限或文件系统错误'}）：${failed.join('、')}`,
      { failed, cause })
  }
  return { ok: true, id: entry.item.id }
}

/**
 * 清空回收站：删掉 `.trash` 下的全部直接子条目（论文包、清单、散落文件都在内），
 * 全部成功后把空的回收站根也收掉。单个包删不掉不挡其余的——如实列进 `failed`（只给包名与 errno）。
 * 符号链接只删链接本身：链接指向的库外内容一个字节不动。
 */
export function emptyTrash(dataDir: string): TrashEmptyResult {
  const trashRoot = trashRootChecked(dataDir)
  if (!trashRoot) return { ok: true, purged: 0, failed: [] }
  const failed: Array<{ id: string; cause: string }> = []
  let purged = 0
  for (const e of readdirSync(trashRoot, { withFileTypes: true })) {
    try { rmSync(join(trashRoot, e.name), { recursive: true, force: true }); purged++ } catch (err) { failed.push({ id: e.name, cause: errnoCode(err) }) }
  }
  if (failed.length === 0) { try { rmdirSync(trashRoot) } catch { /* 非空 / 占用：留着无害 */ } }
  return { ok: true, purged, failed }
}

// ── 重命名 ──────────────────────────────────────────────────────────────────

export interface RenameResult {
  ok: true
  moved: string[]
  from: string
  to: string
}

/**
 * 产物改名：**纯前缀拼接**，不能用 `String.replace(paperName, newName)`——
 * `newName` 里的 `$&` / `` $` `` / `$'` / `$1` 会被当成**替换模式**展开（t3-F2）：
 * 实测 10 个产物会得到各不相同的 stem、产生无法再按名删除的孤儿文件，且响应里的 `to`
 * 与磁盘不符。`listArtifacts` 保证 `f.name` 一定以 `paperName` 开头（精确 stem 匹配）。
 */
export function renamedName(fileName: string, paperName: string, newName: string): string {
  if (fileName === `.${paperName}.translations`) return `.${newName}.translations`
  return fileName.startsWith(paperName) ? newName + fileName.slice(paperName.length) : fileName
}

/** `fs.Stats` 里本判定真正需要的两个字段（纯函数入参，便于单测；不依赖真实 inode）。 */
export interface FileIdentity {
  readonly dev: number
  readonly ino: number
}

/**
 * renamePaper 逐文件冲突预检的「同一文件」判定（**纯函数**；评审 REV1-③ / C4 平台守卫）。
 *
 * 只有以下条件**全部**成立才放行（当成「同一次改名映射回自身」，不是冲突）：
 *   · `sameEntry`：调用方确认两个**路径**指向同一个目录项（`realpath` 相同；大小写-only 改名在
 *     大小写不敏感盘上才可能成立）；
 *   · 两侧 `ino !== 0` 且 `dev !== 0`；
 *   · 两侧 `(dev, ino)` 完全相同。
 *
 * **exFAT/FAT/部分 SMB 网络盘上 `stat().ino` 恒为 0**：若只比 inode，任何已存在的目标文件都会被判
 * 「同一文件」⇒ 冲突预检被绕过 ⇒ `renameSync` 静默覆盖（维护者 C4 必修换块盘就复活）。
 * 任一侧 ino（或 dev）为 0 一律返回 false ⇒ 走冲突 409。语义方向刻意保守：宁可误报冲突让用户
 * 手动处理，绝不误放行覆盖。
 */
export function sameFileForRename(src: FileIdentity, dst: FileIdentity, sameEntry = true): boolean {
  if (!sameEntry) return false
  if (src.ino === 0 || dst.ino === 0) return false
  if (src.dev === 0 || dst.dev === 0) return false
  return src.ino === dst.ino && src.dev === dst.dev
}

/**
 * 两个路径是否指向**同一个目录项**（大小写-only 改名在大小写不敏感盘上的放行判据）。
 * 不能用 `realpathSync(a) === realpathSync(b)`：macOS 的 realpath 保留**请求拼写**（不归一成
 * 磁盘真名），`…/OldName` 与 `…/oldname` 字符串恒不等 ⇒ case-only 改名在 macOS 被误判冲突
 * （PR#8 集成时 macOS 实测）。
 * 也不能只比 `(dev, ino)`：**hardlink 的两个目录项就是同一个 inode**，会把 C4 要拦的
 * 「同 inode 不同目录项」放行成覆盖。同一目录项的判据是：同一父目录内、fold 匹配到
 * **同一个磁盘真名**（existingEntryName）；exFAT/SMB 上 ino 恒 0 的一贯保守口径由
 * sameFileForRename 承担（文件场景），这里只判目录项同一性。
 */
export function samePathEntity(a: string, b: string): boolean {
  const pa = dirname(a)
  const pb = dirname(b)
  if (pa !== pb) return false // 不同父目录：不可能是同一目录项的两个拼写
  try {
    return existingEntryName(pa, basename(a)) === existingEntryName(pb, basename(b))
  } catch {
    return false // 父目录不可读 → 保守按冲突（与原 realpath 失败分支同语义）
  }
}

/**
 * 重命名文献（新布局）：**先整体 rename 论文目录** `<old>/` → `<new>/`，再在目录内把
 * `<old><后缀>` 逐个改名为 `<new><后缀>`（方案 §B1.3 #13）。
 * 两步之间不原子 ⇒ 中途失败按逆序回滚（内部文件名 → 目录名），并如实报 `rename-partial`/`file-busy`。
 */
export function renamePaper(dataDir: string, topic: unknown, name: unknown, newNameRaw: unknown, renameImpl: RenameImpl = renameSync): RenameResult {
  // rename-from（topic/name）只做边界类校验；改名**目标**名仍走命名规范类（validateNewPaperName）。
  const topicName = validateTopicPath(topic, true)
  const paperName = validateEntryBoundary(name, 'paper')
  const topicDir = resolveExistingTopicDir(dataDir, topicName)
  const newName = validateNewPaperName(newNameRaw, paperName)
  // 旧布局（未迁移）：产物平铺在专题目录里 ⇒ 逐个文件改名（原来的实现，行为逐字保留）
  if (isLegacyPaper(topicDir, paperName)) return renameLegacyPaper(dataDir, topicDir, paperName, newName, renameImpl)
  const paperDirAbs = resolveExistingPaperDir(dataDir, topicName, paperName)
  const files = withTranslationStore(paperDirAbs, paperName, listArtifacts(paperDirAbs, paperName))
  assertArtifactsContained(dataDir, paperDirAbs, files)
  if (!isPaperDir(paperDirAbs)) throw new ManageError('not-found', 404, `文献不存在：${paperName}.pdf`)

  const targetDir = join(topicDir, newName)
  if (existsSync(targetDir)) {
    // 大小写-only 改名（同一目录）放行
    // macOS realpath 保留请求拼写、字符串比较恒不等（case-only 改名在 macOS 曾被误拦）；
    // 「同一目录项」由 samePathEntity 判（同父目录 + fold 同一磁盘真名）
    const same = samePathEntity(targetDir, paperDirAbs)
    if (!same) throw new ManageError('target-exists', 409, `已存在同名文献：${newName}`, { conflicts: [newName] })
  }

  // C4（评审 C4）：**逐文件冲突预检**必须在任何 rename 之前完成 —— 论文目录内若已有目标名文件
  // （上次中断的残留 / 用户手放的同名文件），两段式改名的第二步会用 renameSync **静默覆盖**它
  // （无 409、无回收站记录）。
  // 唯一例外是「同一次改名映射回自身」（大小写-only 改名在大小写不敏感盘上）：必须**路径相同**
  // 且 inode 有效才放行（见 sameFileForRename）。exFAT/FAT/部分网络盘 ino 恒 0 时一律按冲突处理，
  // 绝不让平台差异绕过预检。
  const innerClash: string[] = []
  for (const f of files) {
    const toName = renamedName(f.name, paperName, newName)
    if (toName === f.name) continue
    const srcAbs = join(paperDirAbs, f.name)
    const dstAbs = join(paperDirAbs, toName)
    let targetStat: ReturnType<typeof lstatSync> | null = null
    try { targetStat = lstatSync(dstAbs) } catch { /* 目标不存在 → 无冲突 */ }
    if (!targetStat) continue
    let sameFile = false
    try {
      const srcStat = lstatSync(srcAbs)
      const sameEntry = samePathEntity(srcAbs, dstAbs)
      sameFile = sameFileForRename(srcStat, targetStat, sameEntry)
    } catch { /* 源不可读 → 按冲突处理 */ }
    if (!sameFile) innerClash.push(toName)
  }
  if (innerClash.length > 0) {
    throw new ManageError('target-exists', 409, `目标目录内已存在同名文件：${innerClash.slice(0, 3).join('、')}${innerClash.length > 3 ? ' …' : ''}（改名会覆盖它，已拒绝）`, { conflicts: innerClash })
  }

  // ① 目录整体改名（同一文件系统内的元数据操作）
  if (targetDir !== paperDirAbs) {
    try {
      renameImpl(paperDirAbs, targetDir)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'EBUSY' || code === 'EPERM') {
        throw new ManageError('file-busy', 409, `文件被占用（可能正在阅读器或其他程序中打开），关闭后重试；${'本次改名未生效'}`, {
          busy: newName, cause: code,
        })
      }
      if (typeof code === 'string' && code) throw err
      throw new ManageError('rename-partial', 500, '重命名文献失败（目录改名未生效）', {})
    }
  }

  // ② 目录内文件名同步改名（产物名带论文名）
  const renamed: Array<{ from: string; to: string }> = []
  const rollbackInner = () => {
    const rolledBack: string[] = []
    const rollbackFailed: string[] = []
    for (const m of [...renamed].reverse()) {
      try { renameImpl(m.to, m.from); rolledBack.push(basename(m.from)) } catch { rollbackFailed.push(basename(m.from)) }
    }
    return { rolledBack, rollbackFailed }
  }
  for (const f of files) {
    const from = join(targetDir, f.name)
    const to = join(targetDir, renamedName(f.name, paperName, newName))
    if (from === to) continue
    try {
      renameImpl(from, to)
      renamed.push({ from, to })
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      const { rolledBack, rollbackFailed } = rollbackInner()
      // 目录名也搬回去（内部文件名已回滚 ⇒ 目录是完整的）
      let dirRestored = true
      if (rolledBack.length > 0 || rollbackFailed.length === 0) {
        try { if (targetDir !== paperDirAbs) renameImpl(targetDir, paperDirAbs) } catch { dirRestored = false }
      }
      const tail = rollbackFailed.length === 0
        ? (dirRestored ? '本次改名已全部撤销，文献库未改变' : '内部文件已撤销，但目录名未能还原，请手动检查')
        : `但 ${rollbackFailed.length} 个文件未能回滚（仍在改名后的名字上，请手动检查）：${rollbackFailed.join('、')}`
      if (code === 'EBUSY' || code === 'EPERM') {
        throw new ManageError('file-busy', 409, `文件被占用（可能正在阅读器或其他程序中打开），关闭后重试；${tail}`, {
          busy: basename(from), moved: [], remaining: files.map((f2) => f2.name), rolledBack, rollbackFailed, cause: code,
        })
      }
      throw new ManageError('rename-partial', 500, `重命名中途失败；${tail}`, {
        moved: [], remaining: files.map((f2) => f2.name), rolledBack, rollbackFailed, cause: code ?? 'unknown',
      })
    }
  }
  return { ok: true, moved: renamed.map((m) => basename(m.to)), from: paperName, to: newName }
}

/**
 * 旧布局的产物改名：逐个文件 rename（**纯前缀拼接**，防 `$&` 展开），中途失败 best-effort 回滚。
 * 新布局走「先整体 rename 论文文件夹、再改文件夹内文件名」的两段式；这段只为未迁移的库保留。
 */
function renameLegacyPaper(dataDir: string, topicDir: string, paperName: string, newName: string, renameImpl: RenameImpl): RenameResult {
  const files = withTranslationStore(topicDir, paperName, listArtifacts(topicDir, paperName))
  assertArtifactsContained(dataDir, topicDir, files)
  if (!files.some((f) => f.kind === 'pdf')) throw new ManageError('not-found', 404, `文献不存在：${paperName}.pdf`)
  // C3（评审 C3）：逐文件预检只查「目标文件」，漏掉了「目标名已是一个**目录**」——
  // 平铺改名撞上子专题名后，`<新名>.pdf` 会被「文件夹优先」规则永久遮蔽（列表/树/删除全看不见）。
  // 必须在任何 rename 之前拒绝（target-exists 409）。
  let targetDirStat: ReturnType<typeof lstatSync> | null = null
  try { targetDirStat = lstatSync(join(topicDir, newName)) } catch { /* 不存在 → 无冲突 */ }
  if (targetDirStat?.isDirectory()) {
    throw new ManageError('target-exists', 409, `已存在同名目录：${newName}（平铺改名会被它遮蔽）`, { conflicts: [newName] })
  }
  const clash: string[] = []
  for (const f of files) {
    const target = join(topicDir, renamedName(f.name, paperName, newName))
    if (!existsSync(target)) continue
    let same = false
    try {
      same = samePathEntity(target, join(topicDir, f.name))
    } catch { /* 目标不可读 → 视为冲突 */ }
    if (!same) clash.push(basename(target))
  }
  if (clash.length > 0) {
    throw new ManageError('target-exists', 409, `已存在同名文件：${clash.slice(0, 3).join(', ')}${clash.length > 3 ? ' …' : ''}`, { conflicts: clash })
  }
  const moved: Array<{ from: string; to: string }> = []
  for (const f of files) {
    const from = join(topicDir, f.name)
    const to = join(topicDir, renamedName(f.name, paperName, newName))
    if (from === to) continue
    try {
      renameImpl(from, to)
      moved.push({ from, to })
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      const busy = code === 'EBUSY' || code === 'EPERM'
      const rolledBack: string[] = []
      const rollbackFailed: string[] = []
      for (const m of moved.reverse()) {
        try { renameImpl(m.to, m.from); rolledBack.push(basename(m.from)) } catch { rollbackFailed.push(basename(m.from)) }
      }
      const remaining = files.filter((f2) => !rollbackFailed.includes(f2.name)).map((f2) => f2.name)
      const tail = rollbackFailed.length === 0
        ? '本次改名已全部撤销，文献库未改变'
        : `但 ${rollbackFailed.length} 个文件未能回滚（仍在改名后的名字上，请手动检查）：${rollbackFailed.join('、')}`
      if (busy) {
        throw new ManageError('file-busy', 409, `文件被占用（可能正在阅读器或其他程序中打开），关闭后重试；${tail}`, {
          busy: basename(from), moved: [], remaining, rolledBack, rollbackFailed, cause: code,
        })
      }
      if (typeof code === 'string' && code && rollbackFailed.length === 0) throw err
      throw new ManageError('rename-partial', 500, `重命名中途失败；${tail}`, {
        moved: [], remaining, rolledBack, rollbackFailed, cause: code ?? 'unknown',
      })
    }
  }
  return { ok: true, moved: moved.map((m) => basename(m.to)), from: paperName, to: newName }
}

export interface MovePaperResult {
  ok: true
  moved: string[]
  from: string
  to: string
  fromTopic: string
  toTopic: string
  name: string
}

/**
 * 移动论文到另一个已存在专题。新布局整目录移动；旧平铺布局顺手收纳为论文文件夹。
 * 目标名不变，因此目标专题下的同名论文目录、平铺 PDF 与大小写变体都必须在动手前拒绝。
 */
export function movePaper(dataDir: string, topic: unknown, name: unknown, toTopicRaw: unknown, renameImpl: RenameImpl = renameSync): MovePaperResult {
  const plan = planPaperDelete(dataDir, topic, name)
  const toTopic = validateTopicPath(toTopicRaw, true)
  if (toTopic === plan.topic) throw new ManageError('bad-request', 400, '论文已经在目标专题中')
  const root = realDataDir(dataDir)
  const targetTopicDir = resolveExistingTopicDir(dataDir, toTopic)
  const paperParent = paperDirAncestor(root, toTopic.split('/'))
  if (paperParent) throw new ManageError('target-exists', 409, `目标专题是论文目录，不能移入：${paperParent}`, { conflicts: [paperParent] })
  const sourceDir = resolveExistingPaperDir(dataDir, plan.topic, plan.name)
  const targetDir = join(targetTopicDir, plan.name)
  let targetExists = false
  try { lstatSync(targetDir); targetExists = true } catch { /* 不存在才可移入 */ }
  const clashes = [...new Set([
    ...(targetExists ? [plan.name] : []),
    ...flatArtifactNames(targetTopicDir, plan.name),
    ...caseVariantCollisions(targetTopicDir, plan.name),
  ])]
  if (clashes.length > 0) {
    throw new ManageError('target-exists', 409, `目标专题已存在同名文献：${clashes.join('、')}`, { conflicts: clashes })
  }
  assertInside(root, targetDir)
  let targetCreated = false
  const fail = (err: unknown, rollback: () => { rolledBack: string[]; rollbackFailed: string[] } = () => ({ rolledBack: [], rollbackFailed: [] })): never => {
    const code = (err as NodeJS.ErrnoException).code
    const { rolledBack, rollbackFailed } = rollback()
    if (plan.layout === 'legacy' && targetCreated) { try { rmdirSync(targetDir) } catch { /* 非空则保留现场 */ } }
    const tail = rollbackFailed.length === 0
      ? '本次移动已全部撤销，文献库未改变'
      : `但 ${rollbackFailed.length} 个文件未能移回原处，请手动检查：${rollbackFailed.join('、')}`
    if (code === 'EBUSY' || code === 'EPERM') {
      throw new ManageError('file-busy', 409, `文件被占用（可能正在阅读器或其他程序中打开），关闭后重试；${tail}`, {
        busy: plan.name, moved: [], rolledBack, rollbackFailed, cause: code,
      })
    }
    if (typeof code === 'string' && code && rollbackFailed.length === 0) throw err
    throw new ManageError('rename-partial', 500, `移动文献中途失败；${tail}`, {
      moved: [], rolledBack, rollbackFailed, cause: code ?? 'unknown',
    })
  }
  if (plan.layout === 'folder') {
    try { renameImpl(sourceDir, targetDir) } catch (err) { fail(err) }
  } else {
    try { mkdirSync(targetDir); targetCreated = true } catch (err) { fail(err) }
    const moved: Array<{ from: string; to: string }> = []
    try {
      for (const f of plan.files) {
        const from = join(sourceDir, f.name)
        // 旧平铺的 .<论文>.translations 收进新论文文件夹后统一改名为 .translations。
        const targetName = f.name === `.${plan.name}.translations` ? '.translations' : f.name
        const to = join(targetDir, targetName)
        renameImpl(from, to)
        moved.push({ from, to })
      }
    } catch (err) {
      fail(err, () => {
        const rolledBack: string[] = []
        const rollbackFailed: string[] = []
        for (const m of [...moved].reverse()) {
          try { renameImpl(m.to, m.from); rolledBack.push(basename(m.from)) } catch { rollbackFailed.push(basename(m.from)) }
        }
        return { rolledBack, rollbackFailed }
      })
    }
  }
  return { ok: true, moved: plan.files.map((f) => f.name), from: plan.name, to: plan.name, fromTopic: plan.topic, toTopic, name: plan.name }
}

/**
 * 重命名/移动专题（新布局）：`to` 是**相对 dataDir 的路径**（`A/B`）⇒ 天然支持「移动到另一父」。
 * 附带两条新不变量（方案 §B2.5）：
 *   · 移动到**自己的子树**里 → 409 `bad-request`（否则目录会消失成孤儿）；
 *   · `to` 的父目录必须已存在且是库内目录（不隐式创建父级）。
 */
export function renameTopic(dataDir: string, name: unknown, newNameRaw: unknown, renameImpl: RenameImpl = renameSync): RenameResult {
  // from 侧是已存在目录 → 边界类（历史遗留名也能改名）；to 侧是新路径 → 逐段命名规范类。
  const topic = validateTopicPath(name, true)
  const newTopic = validateTopicPath(newNameRaw, false)
  if (newTopic === topic) throw new ManageError('bad-request', 400, '新名称与原名称相同')
  const dir = resolveExistingTopicDir(dataDir, topic)
  const root = realDataDir(dataDir)
  const newSegs = newTopic.split('/')
  const parentRel = newSegs.slice(0, -1).join('/')
  const parentAbs = parentRel ? resolveTopicDir(dataDir, parentRel) : root   // 父目录必须存在（404 文案复用）
  // 评审 REV1-① / t11：目标父级下已有**仅大小写不同**的同级对象 ⇒ 409 并点名磁盘真名。
  // 不敏感盘上那是同一个目录别名（旧实现 return 200 ⇒ 假成功）；敏感盘上会并存两个近同名专题
  // （upload 已经拒这类，此处对齐口径，避免「upload 拒绝、create/rename 放行」的分裂）。
  //
  // R5-01（t12 评审）：**同父级改名时，源目录自身会出现在这个清单里**（它就是要被改名的那个目录项）
  // ——那不是碰撞，必须排除，否则合法的 self case-only 改名（`Alpha/CaseTopic → Alpha/casetopic`）
  // 会被误拒（基线是 200，等于把已知平台限制扩大到 ext4）。只豁免「与源条目指向同一目录项」的那一条，
  // 且**仅当目标父级 == 源目录父级**；跨父级移动时目标父级下的真实变体照旧 409。
  const sourceParentRel = topic.includes('/') ? topic.slice(0, topic.lastIndexOf('/')) : ''
  const sameParent = parentRel === sourceParentRel
  const selfName = basename(dir)
  const caseClash = sameParent
    ? caseVariantCollisions(parentAbs, newSegs[newSegs.length - 1]!).filter((entry) => {
        if (entry === selfName) return false            // 同一目录项（磁盘真名与源 basename 一致）
        try {
          // 防御大小写/别名形态：realpath 指向源目录 ⇒ 也是它自己，不是碰撞。
          return realpathSync(join(parentAbs, entry)) !== realpathSync(dir)
        } catch {
          return true                                    // 解析不了 ⇒ 保守保留（宁可误报冲突）
        }
      })
    : caseVariantCollisions(parentAbs, newSegs[newSegs.length - 1]!)
  if (caseClash.length > 0) {
    throw new ManageError('target-exists', 409, `已存在仅大小写不同的同名专题：${caseClash.join('、')}（大小写不敏感的文件系统上会互相吞掉）`, { conflicts: caseClash })
  }
  // C1（评审 C1 的第三处同门）：目标路径的**已存在祖先**若是论文目录 ⇒ 409。
  // `resolveTopicDir` 只保证「目录存在」，论文目录也是目录；把子专题树搬进去后，
  // listPapers/listTopicTree 在论文目录处停止递归 ⇒ 整棵子树从 API 消失（且 clearTopic 永远 409）。
  const paperParent = paperDirAncestor(root, newSegs.slice(0, -1))
  if (paperParent) {
    throw new ManageError('target-exists', 409, `目标父级是论文目录，不能把专题移进去：${paperParent}`, { conflicts: [paperParent] })
  }
  const target = join(root, ...newSegs)
  if (existsSync(target)) throw new ManageError('target-exists', 409, `已存在同名专题：${newTopic}`)
  assertInside(root, target)
  // 移动到自己子树里：目标路径落在源目录之内 ⇒ 拒绝（409；不是 400 的命名问题）
  const selfPrefix = dir.endsWith(sep) ? dir : dir + sep
  if (target.startsWith(selfPrefix)) {
    throw new ManageError('bad-request', 409, '不能把专题移动到它自己的子专题下', { from: topic, to: newTopic })
  }
  try {
    renameImpl(dir, target)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    // Windows 文件占用（EBUSY/EPERM）→ 409 file-busy 可执行文案（上游必修 3）。
    if (code === 'EBUSY' || code === 'EPERM') {
      throw new ManageError('file-busy', 409, '文件被占用（可能正在阅读器或其他程序中打开），关闭后重试；本次改名未生效', {
        busy: newTopic, cause: code,
      })
    }
    // 其它 errno（ENAMETOOLONG/EACCES…）带上原始 .code 上交：host 的错误通道给固定中文文案 400，
    // 绝不把绝对路径回显给客户端。非 errno 才归为 rename-partial。
    if (typeof code === 'string' && code) throw err
    throw new ManageError('rename-partial', 500, '重命名专题失败', {})
  }
  return { ok: true, moved: [], from: topic, to: newTopic }
}
