import { repairUndoHandle } from './translation-versions.ts'
import { Repair } from './repair.ts'
// host.ts — webServer 路由：阅读器页面 + PDF 文件 + 转录数据接口 + 选中即问。
// 壳层代码：只做 HTTP ↔ 纯函数核心(library/transcribe)的转接。

import type { Context } from '@deepseek-ai/cordis'
import { createReadStream, existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { pipeline } from 'node:stream'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { addAttachment, attachmentFile, byPaperId, catalogIndex, createEntry, paperWorkspace, sessionRecord, type CatalogHooks, type Position } from './catalog.ts'
import { ID_TOPIC } from './paper-record.ts'
import type { PluginConfig } from './tools.ts'
import {
  caseVariantCollisions,
  existingEntryName,
  flatArtifactNames,
  hasTopicMarker,
  isPaperDir,
  librarySnapshot,
  TOPIC_MARKER,
  listPapers,
  paperDirAncestor,
  paperRefFor,
  resolvePaper,
  resolveUploadTopic,
  validateEntryBoundary,
  validateEntryName,
  type PaperRef,
} from './library.ts'
import {
  ManageError,
  archiveTopic,
  assertInside,
  clearTopic,
  planTopicContents,
  planTopicClear,
  deletePaper,
  deleteTopic,
  emptyTrash,
  isManageError,
  listTrash,
  movePaper,
  planPaperDelete,
  planTopicDelete,
  purgeTrashItem,
  realDataDir,
  renamePaper,
  renameTopic,
  requireEmptyTopic,
  resolveTopicDir,
  restoreTrashItem,
  validateName,
  validateTopicPath,
  type TopicClearPaperPlan,
  type TopicClearUnit,
} from './library-manage.ts'
import { readFormulaIndex, readTextBlockIndex } from './formulas.ts'
import { buildScopeContext, type AskScope } from './scope.ts'
import {
  MAX_CHUNKS,
  MAX_LATEX_CHARS,
  MAX_TEXT_CHARS,
  MAX_TOTAL_CHARS,
  SelectionTranslateError,
  assembleSource,
  formulaStatusOf,
  translateSelection,
  type TranslateChunk,
} from './translate-selection.ts'
import { MineruError, sanitizeDetail } from './mineru.ts'
import { readTranscript, transcribePaper, ScannedPdfError, ShortTextError, type SourceArg } from './transcribe.ts'
import { poolEntries } from './translation-pool.ts'
import { readPlan, savePlan } from './translation-plan.ts'
import { dshHome } from './library.ts'
import { translationActivity } from './translation-activity.ts'
import { TranslationQueue, type BatchPaper, type Ticket } from './translation-queue.ts'
import { canPrewarm, prewarmLayout, translationOccupied, translationPool, cancelTranslation, pdfVariantPath, restartTranslation, startTranslation, zhStatus } from './translate.ts'
import {
  ensurePaperPdf,
  importFromZotero,
  listCollections,
  probeZotero,
  readZoteroConfig,
  writeZoteroConfig,
  ZoteroError,
  type ZoteroImportPlanSkip,
  type ZoteroImportResult,
} from './zotero.ts'
import { alignmentPage } from './translation-alignment.ts'
import { activateTranslationVersion, deleteTranslationVersion, listTranslationVersions } from './translation-versions.ts'
import { validateSelection, type PageSelection } from './page-selection.ts'
import {
  clearTranslateConfig,
  deleteTranslateEndpoint,
  listTranslateModels,
  maskApiKey,
  readTranslateConfig,
  readTranslateEndpointStore,
  resolveTranslateEndpoint,
  saveTranslateEndpoint,
  selectTranslateEndpoint,
  testTranslateEndpoint,
  writeTranslateRunOptions,
} from './translate-config.ts'
import {
  currentHarnessModel,
  openHarnessTranslationBridge,
  type AgentDefaultModelLike,
  type HarnessLlmLike,
} from './harness-translate.ts'
import {
  clearTypesafeConfig,
  readTypesafeConfig,
  resolveTypesafeConfig,
  testTypesafeEndpoint,
  writeTypesafeConfig,
} from './typesafe-config.ts'
import {
  clearEmbedConfig,
  maskApiKey as maskEmbedApiKey,
  readEmbedConfig,
  resolveEmbedConfig,
  testEmbedEndpoint,
  writeEmbedConfig,
} from './embed-config.ts'
import {
  clearMineruConfig,
  mergeMineruBody,
  precheckMineruConfig,
  resolveMineruConfig,
  testMineruCloud,
  testMineruLocal,
  writeMineruConfig,
} from './mineru-config.ts'
// preset 已随 dsh 0.2.x 迁移到 cordis.patch.yml 声明式注册（main a675b9f）：
// host 不再安装 preset，会话创建也不默认套用任何 preset。
import {
  MigrationAborted,
  MigrationError,
  formatMigrationReport,
  lastMigrationLog,
  migrationLogDir,
  planMigration,
  rollbackMigration,
  runMigrationAsync,
} from './migrate.ts'
import { AnnotationError } from './annotation-store.ts'
import { deleteNote, isNoteError, readNotes, upsertNote } from './notes.ts'
import { deleteHighlight, isHighlightError, readHighlights, upsertHighlight } from './highlights.ts'
import {
  RelocateError,
  baseLibraryDir,
  checkStorageTarget,
  clearStorageConfig,
  ensureLibraryDir,
  libraryStats,
  relocateLibrary,
  resolveLibraryDir,
  sessionPrefixFor as scopedSessionPrefix,
  sessionScopeFor,
  type RelocateProgress,
} from './storage-config.ts'
import { isOpenCodeEndpoint, openCodeSessionId } from './opencode.ts'
import {
  clearThemeConfig,
  readThemeConfig,
  themePayload,
  validateThemePatch,
  writeThemeConfig,
} from './theme-config.ts'

type Req = import('node:http').IncomingMessage
type Res = import('node:http').ServerResponse

/** 准入 Peer 的最小视图：只用来证明「宿主已经做过准入判决」，不读取任何字段。 */
type AdmittedPeer = { readonly signal?: AbortSignal }

interface RouteSpec {
  kind: 'exact' | 'prefix'
  path: string
  /**
   * dsh 0.2.3-alpha.2 起：路由准入策略。`required`（宿主默认值）= 进入 handler **之前**
   * 必须由 `connection.authentication` 判决通过，并把准入 Peer 作为第三个参数传入；
   * 没人判决时宿主返回 503、判决失败返回 401/403，handler 根本不会跑。
   * 0.2.2-rc.x 的 WebServer 会忽略该字段（只把 route 原样存进 map），那时仍由
   * `connection.requestRejection` 自行校验——见 `ConnectionLike` 的说明。
   */
  auth?: 'anonymous' | 'required' | 'deny'
  handler: (req: Req, res: Res, peer?: AdmittedPeer) => void
}
type WebServer = { register: (spec: RouteSpec) => () => void }

/** 选中即问注入 dsh 会话用的最小服务视图（官方 SessionController 的 create/prompt/follow）。 */
import { checkedImages, type ImagePart, type ImageService } from './ask-images.ts'

interface SessionControllerLike {
  create(request: { sessionId?: string; cwd?: string; workspaceId?: string }): Promise<{ sessionId?: string }>
  prompt(
    request: {
      sessionId: string
      content: Array<{ type: 'text'; text: string } | ImagePart>
      mode: 'queue'
      requestId: string
    },
    signal?: AbortSignal,
  ): Promise<{ accepted: boolean }>
  /** 官方实时跟随：开场快照 + 持久事件流 + assistant-stream 增量帧（web 客户端同款） */
  follow(
    request: {
      address: { kind: 'session'; sessionId: string }
      maxMessages?: number
      assistantStream?: true
    },
    signal: AbortSignal,
  ): AsyncIterable<unknown>
  /** 会话列表（过滤出某文献的伴读会话用）。 */
  list(
    request: Record<string, never>,
    signal: AbortSignal,
  ): Promise<{ items: ReadonlyArray<{ sessionId: string; updatedAt: number; running: boolean; blank: boolean }> }>
}

/**
 * dsh web 的连接服务：Host/Origin 围栏 + 浏览器会话认证（token → cookie）。
 *
 * 两个世代必须同时兼容（否则插件在新宿主上整条路由报废）：
 *  - 0.2.2-rc.x：`requestRejection(req)` 同步校验，返回 401/403 或 undefined。
 *  - 0.2.3-alpha.2 起：该方法**被删除**（官方 upgrade-guide「Token Provider 与路由准入迁移」：
 *    Connection 移除 `requestRejection`，改用 `admit`；准入前移到 `webServer.register` 的
 *    `auth` 策略，默认 `required`，由 `connection.authentication` 判决）。
 *    此时 handler 通过第三个参数收到准入 Peer；拿不到 Peer 就说明没人做过判决，
 *    必须 fail-closed，绝不能把「没有校验函数」当成放行。
 */
interface ConnectionLike {
  /** 0.2.2：undefined=放行；401/403=拒绝（与宿主 /api 通道同一套校验）。0.2.3 起不存在。 */
  requestRejection?(req: Req): number | undefined
}

/** 工作区服务：专题目录注册为 dsh 工作区（幂等），让原生输入框可用（否则会话无工作区，composer 锁定）。 */
interface WorkspaceControllerLike {
  create(request: { path: string }): Promise<{ workspace: { workspaceId: string }; created: boolean }>
  rename?(request: { workspaceId: string; title: string }): Promise<unknown>
}

/** 工作区注册表（dsh-workspace）：归档集 + 归档操作。空白草稿被放弃时归档 —— 官方删除语义（日志保留、全列表隐藏）。 */
interface WorkspaceRegistryLike {
  readonly archivedSessionIds: ReadonlyArray<string>
  archiveSession(sessionId: string): Promise<unknown>
}

function json(res: Res, status: number, body: unknown) {
  const buf = Buffer.from(JSON.stringify(body), 'utf8')
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': buf.length })
  res.end(buf)
}

/**
 * 错误文案判别：带 `.code` 的 Node errno 系统错误 → 固定中文文案（不回显原始错误，
 * 避免把 dataDir/目标绝对路径带进响应体）；不带 `.code` 的是我们自己抛的中文业务 Error
 * （专题不存在/已存在同名/名字不能包含… 等）→ 保留 `e.message`，用户仍能定位问题。
 */
function readableError(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code
  if (typeof code === 'string' && code) return '系统错误，请稍后重试'
  return err instanceof Error ? err.message : String(err)
}

async function readBody(req: Req, limit = Infinity): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const c of req) {
    size += c.length
    if (size <= limit) chunks.push(c as Buffer)
  }
  if (size > limit) return null
  const raw = Buffer.concat(chunks).toString('utf8')
  if (!raw) return {}
  // 畸形 JSON / 整包 null / 非对象 → {}：路由据此给**可读 400**（原来是 JSON.parse 抛错 →
  // 外层兜底 500 internal，错误分类错误）。PR-1 的错误分类收口，rebase 时一并带入。
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  return parsed !== null && typeof parsed === 'object' ? parsed : {}
}

/** header 元数据解码：客户端 encodeURIComponent 过（HTTP header 值不允许非 Latin-1，如中文文件名）；非字符串/未编码原样返回。 */
function decodeHdr(v: unknown): unknown {
  if (typeof v !== 'string') return v
  try {
    return decodeURIComponent(v)
  } catch {
    return v
  }
}

export function registerRoutes(ctx: Context, config: PluginConfig,
  getImages: () => ImageService | undefined = () => (ctx as unknown as { attachments?: ImageService }).attachments,
  catalogHooks: CatalogHooks = {}) {
  const ws = (ctx as unknown as { webServer: WebServer }).webServer
  const connection = (ctx as unknown as { connection: ConnectionLike }).connection
  const sessionController = (ctx as unknown as { sessionController: SessionControllerLike }).sessionController
  const workspaceController = (ctx as unknown as { workspaceController: WorkspaceControllerLike }).workspaceController
  const workspaceRegistry = (ctx as unknown as { workspaceRegistry?: WorkspaceRegistryLike }).workspaceRegistry
  const agentDefaultModel = (ctx as unknown as { agentDefaultModel?: AgentDefaultModelLike }).agentDefaultModel
  const llm = (ctx as unknown as { llm?: HarnessLlmLike }).llm
  /** 生效的文献库根目录：每次现算——设置页改了存储目录立刻生效，不用重启（见 src/storage-config.ts）。 */
  const libraryId = (dir: string) => createHash('sha256').update(dir).digest('hex')
  const libDir = (): string => resolveLibraryDir(config.dataDir).dir
  // 基准位置（profile / 环境变量 / 默认）是我们自己的目录：启动时不存在就建（与改造前一致）。
  // 设置页指定的目录不代建：磁盘没接上时界面要如实显示「不可用」，而不是悄悄建出一个空库。
  ensureLibraryDir(resolveLibraryDir(config.dataDir))
  /** 搬迁进度（设置面板轮询用）：同一时刻只会有一次搬迁。 */
  let relocateState: RelocateProgress | null = null
  const queue: TranslationQueue = new TranslationQueue(translationOccupied, canPrewarm, 1500,
    join(dshHome(), '.dsh-paper-reader', 'translation-queue.json'), batchJob, () => libraryId(libDir()))
  function batchFingerprint(path: string, source: string, url?: string, provider?: string | null) {
    const st = lstatSync(path, { throwIfNoEntry: false })
    return libraryId(JSON.stringify([path, st?.ino, st?.size, st?.mtimeMs, source, url, provider]))
  }
  function batchJob(ticket: Ticket) {
    const { library, topic, name, model, id, fingerprint } = ticket
    return { ticket, library, topic, name, model,
      warm: async (signal: AbortSignal, report: (text: string) => void): Promise<boolean> => {
        const dir = libDir()
        if (libraryId(dir) !== library) return false
        const ref = locateForWrite({ topic, name })
        if (zhStatus(ref).busy || !lstatSync(ref.pdfPath, { throwIfNoEntry: false })?.isFile()) return false
        return prewarmLayout(dir, ref.pdfPath, (await readTranslateEndpointStore()).options, signal, report)
      },
      run: async (): Promise<'done' | 'failed' | 'skipped'> => {
        const dir = libDir()
        if (libraryId(dir) !== library) return 'skipped'
        const live = await resolveTranslation(config.translate, undefined, id)
        const followed = live.source === 'harness' ? harnessModel() : null
        if (live.source === 'none' || (followed?.model ?? live.endpoint.model) !== model) return 'skipped'
        const options = (await readTranslateEndpointStore()).options
        const ref = locateForWrite({ topic, name })
        if (ref.topic !== topic || ref.name !== name || dir !== libDir() || queue.closed ||
            batchFingerprint(ref.pdfPath, live.source, live.endpoint.baseUrl, followed?.providerName) !== fingerprint) return 'skipped'
        const st = zhStatus(ref)
        if (st.busy || st.zh || st.dual) return 'skipped'
        ref.pdfSource = await ensurePaperPdf(ref)
        if (dir !== libDir() || queue.closed) return 'skipped'
        const bridge = followed ? await openHarnessTranslationBridge(llm!, followed, options.thinking) : null
        try {
          let finish!: () => void
          const finished = new Promise<void>(resolve => { finish = resolve })
          const result = await startTranslation(ref, dir, bridge?.endpoint ?? live.endpoint, { onFinish: finish }, options,
            { provider: followed?.providerName ?? null, endpointId: id })
          if (!result.started) return result.reason === 'busy' || result.reason === 'already-exists' ? 'skipped' : 'failed'
          await finished
          const final = zhStatus(ref)
          return !final.error && (final.zh || final.dual) ? 'done' : 'failed'
        } finally { await bridge?.close() }
      },
    }
  }
  const harnessModel = () => {
    try { return currentHarnessModel(agentDefaultModel, llm) } catch { return null }
  }
  const resolveTranslation = async (...args: Parameters<typeof resolveTranslateEndpoint>) => {
    const resolved = await resolveTranslateEndpoint(...args)
    // 测试壳 / 非完整 web profile 没有宿主模型服务时，保持原有「未配置」提示，不假称能跟随。
    if (resolved.source === 'harness' && !harnessModel()) return { endpoint: {}, source: 'none' as const }
    return resolved
  }
  // dist/host.js → 包根/reader/index.html
  const readerHtml = new URL('../reader/index.html', import.meta.url)
  const readerVendorDir = new URL('../reader/vendor/', import.meta.url)
  // 插件版本（读包根 package.json，注入阅读器的翻译设置）
  const pluginVersion = 'v' + (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version

  const locate = (url: URL) => {
    const path = url.searchParams.get('path') ?? undefined
    const topic = url.searchParams.get('topic') ?? undefined
    const name = url.searchParams.get('name') ?? undefined
    const args: { path?: string; topic?: string; name?: string } = {}
    if (path) args.path = path
    if (topic) args.topic = topic
    if (name) args.name = name
    try {
      return resolvePaper(libDir(), args)
    } catch {
      // 原先普通 Error 会冒泡成 500 且把「PDF 不存在: /abs/path」这类绝对路径写进响应体；
      // 这里统一成 404 + 只含名称的文案（读路径也一样，语义更准且不泄露服务端路径）。
      throw notFound(args.path ? '文献不存在（path 指向的文件不可用）' : `文献不存在：${args.topic ? `${args.topic}/` : ''}${args.name ?? ''}`)
    }
  }

  /** 每篇文献的伴读会话 id（确定性，重启/刷新后可续）；n 支持同文献多会话（会话1/2/…）。
   *  形如 `dpr-<base64url(topic/name)>`；设置页把存储目录指到别处后变成 `dps-<位置>-<…>`
   *  ——会话的工作目录是创建时的绝对路径，换盘后旧会话对不上新位置，按位置区分它们才会「脱钩」
   *  而不是留下一批工作目录已失效的会话（规则与 tools.ts / 客户端共用 storage-config.ts）。 */
  const sessionScope = () => sessionScopeFor(resolveLibraryDir(config.dataDir), config.dataDir)
  const sessionPrefixes = (ref: Position, scope = sessionScope()) => {
    const old = scopedSessionPrefix(ref.topic, ref.name, scope)
    const r = sessionRecord(libDir(), ref)
    if (!r) return [old]
    const stable = scopedSessionPrefix(ID_TOPIC, r.id, scope)
    return r.legacyAt === ref.topic + '/' + ref.name ? [stable, old] : [stable]
  }
  // 每个窗口只保留一份短时快照。关闭/切篇后仍保留序号，防止迟到的请求复活旧页。
  type View = Position & { libraryId: string; session: string; page: number; total: number }
  type ViewUpdate = { view: string; seq: number } & (View | { page: null })
  const views = new Map<string, { seq: number; expires: number; current?: View }>()
  catalogHooks.readingPage = (dir, session, paper) => {
    let result: View | undefined
    for (const { expires, current } of views.values()) {
      if (!current || expires <= Date.now() || current.session !== session || current.libraryId !== libraryId(dir) ||
          current.topic !== paper.topic || current.name !== paper.name) continue
      // 同一会话在两个窗口看不同页时，不替用户猜。
      if (result && (result.page !== current.page || result.total !== current.total)) return
      result = current
    }
    return result && { page: result.page, total: result.total }
  }
  const sessionPrefixFor = (ref: Position) => sessionPrefixes(ref)[0]!

  /** 扫描某文献的全部伴读会话（不过滤）：按 dsh 会话列表过滤 id 前缀；兼容 v1 无后缀旧会话=会话1。
   *  n 的分配必须基于这份全量扫描（含归档/空白）——用过滤后的列表算 maxN 会跟
   *  磁盘上已存在（可能还被别的进程 flock 着）的会话目录撞号，create 直接失败（实测）。 */
  const scanPaperSessions = async (ref: { topic: string; name: string }) => {
    const prefixes = sessionPrefixes(ref)
    const all = await sessionController.list({}, AbortSignal.timeout(15_000))
    const out: Array<{ n: number; sessionId: string; running: boolean; blank: boolean; updatedAt: number }> = []
    for (const s of all.items) for (const prefix of prefixes) {
      if (s.sessionId === prefix) {
        out.push({ n: 1, sessionId: s.sessionId, running: s.running, blank: s.blank, updatedAt: s.updatedAt }) // 旧格式 → 会话1
        continue
      }
      if (s.sessionId.startsWith(prefix + '-')) {
        const n = +s.sessionId.slice(prefix.length + 1) || 0
        if (n > 0) out.push({ n, sessionId: s.sessionId, running: s.running, blank: s.blank, updatedAt: s.updatedAt })
      }
    }
    // 同 n 去重（旧格式与新格式并存时旧格式让位）；按 n 排序
    const byN = new Map<number, (typeof out)[number]>()
    for (const s of out) byN.set(s.n, s)
    return [...byN.values()].sort((a, b) => a.n - b.n)
  }

  /** 列表视图：过滤归档集；空白会话（从未提问）只保留最新一个——更早的空会话是被遗弃的
   *  「新建对话」，顺手真归档（官方语义：日志保留、所有列表隐藏），不只是从树上消失。 */
  const visibleSessions = (sorted: Awaited<ReturnType<typeof scanPaperSessions>>) => {
    const archived = new Set(workspaceRegistry?.archivedSessionIds ?? [])
    const visible = sorted.filter((s) => !archived.has(s.sessionId))
    const newestBlank = [...visible].reverse().find((s) => s.blank)
    // 非最新的空白会话 = 被遗弃的草稿：后台归档（幂等；最新空白是活跃草稿，留给复用/显式归档）
    for (const s of visible) {
      if (s.blank && s !== newestBlank && !s.running) {
        workspaceRegistry?.archiveSession(s.sessionId).catch(() => {})
      }
    }
    return visible.filter((s) => !s.blank || s === newestBlank)
  }

  const listPaperSessions = async (ref: { topic: string; name: string }) => visibleSessions(await scanPaperSessions(ref))

  /** 论文目录 → dsh 工作区（幂等，进程内缓存）。会话挂到工作区后原生 composer 才可用。 */
  const workspaceCache = new Map<string, string>()
  /** 删/改/清空一个专题（可能是路径）后，把**整棵子树**的工作区缓存键清掉（方案 §B2.4）。 */
  const dropWorkspaceCache = (topicPath: string) => {
    const base = join(libDir(), ...topicPath.split('/').filter(Boolean))
    const prefix = base.endsWith(sep) ? base : base + sep
    for (const k of [...workspaceCache.keys()]) {
      if (k === base || k.startsWith(prefix)) workspaceCache.delete(k)
    }
  }
  const ensureWorkspaceDir = async (dir: string, title?: string): Promise<string | undefined> => {
    const cached = workspaceCache.get(dir)
    if (cached) return cached
    try {
      const { workspace, created } = await workspaceController.create({ path: dir })
      // 只命名本次新建的工作区，保留用户之后在 DSH 里自定义的标题。
      if (created && title && workspaceController.rename) {
        const label = title.replace(/\s+/g, ' ').trim().slice(0, 100)
        try {
          await workspaceController.rename({ workspaceId: workspace.workspaceId, title: label })
        } catch {
          // 同名工作区在部分宿主上会被拒绝，追加短 ID 区分。显示名不可用不影响会话。
          try { await workspaceController.rename({ workspaceId: workspace.workspaceId, title: label + ' · ' + basename(dir).slice(0, 8) }) } catch {}
        }
      }
      workspaceCache.set(dir, workspace.workspaceId)
      return workspace.workspaceId
    } catch (err) {
      console.warn('[dsh-paper-reader] workspace 注册失败(回退 cwd 模式):', readableError(err))
      return undefined
    }
  }

  /** 创建新会话：论文伴读 preset 只注册到 dsh；论文入口不默认套用，避免替用户改变 agent。
   * 原生 composer 不经过 /api/ask，当前论文身份只能由工作区表达（issue #21）：
   * 已登记文献使用不随目录名变化的工作区。旧文献继续挂原来的目录。 */
  const createPaperSession = async (sessionId: string, ref: PaperRef) => {
    const record = sessionRecord(libDir(), ref)
    if (record) byPaperId(libDir(), record.id)
    const dir = record ? paperWorkspace(libDir(), record.id) : dirname(ref.pdfPath)
    const workspaceId = await ensureWorkspaceDir(dir, record ? record.fields.title || ref.name : undefined)
    const created = await sessionController.create(workspaceId ? { sessionId, workspaceId } : { sessionId, cwd: dir })
    if (created?.sessionId && created.sessionId !== sessionId) {
      throw new ManageError('session-conflict', 409, '伴读会话已变化，请刷新文献库再试')
    }
  }

  // DSH 0.3 的 create 不等于「打开」：对有历史的会话再调会另建一个随机 id，
  // 对空会话还可能重置已选的预设。用同一次快照选择可见会话、分配新序号。
  const selectPaperSession = async (ref: PaperRef, requested?: number, mode: 'resume' | 'new' | 'fresh' = 'resume') => {
    const prefix = sessionPrefixFor(ref)
    const all = await scanPaperSessions(ref)
    if (prefix !== sessionPrefixFor(ref)) throw new ManageError('session-conflict', 409, '存储目录已切换，请重新打开论文')
    const visible = visibleSessions(all)
    const latest = visible.at(-1)
    const target = mode === 'resume' ? (requested ? visible.find(s => s.n === requested) : latest)
      : mode === 'new' && latest?.blank && !latest.running && (latest.sessionId === prefix || latest.sessionId.startsWith(prefix + '-')) ? latest : undefined
    if (target) return { n: target.n, sessionId: target.sessionId, reused: true }
    if (mode === 'resume' && requested && all.length) {
      throw new ManageError('session-conflict', 409, '指定会话已不可用，请重新选择伴读会话')
    }
    const n = (all.at(-1)?.n ?? 0) + 1
    const sessionId = `${prefix}-${n}`
    await createPaperSession(sessionId, ref)
    return { n, sessionId }
  }

  /* ── 破坏性操作（删除/重命名）的共用出口 ──────────────────────────────────
     契约：docs/reader-ux-requirements.md §2。错误文案一律不含服务端绝对路径；
     结构性字段（trashDir/trashRel）只在必须给用户恢复线索时出现（见 O4 说明）。 */
  const manageFail = (res: Res, err: unknown): boolean => {
    if (!isManageError(err)) return false
    json(res, err.status, { error: err.message, code: err.code, ...err.extra })
    return true
  }

  /**
   * errno 错误通道 —— **复用上游 #4 的 `fsError` 语义**：EBUSY/EPERM（文件被占用）→ 409 占用文案，
   * 其余 errno → 400 + 固定中文文案（`readableError` 对带 `.code` 的错误不回显原始 message，
   * 因此绝不泄露 dataDir/绝对路径）；不带 `.code` 的业务 Error 保留可读 message。
   * 说明（t4 评审 O6 的旧裁定在此被上游必修 3 推翻）：上游要求的正是这条通道，现予恢复。
   */
  const fsError = (res2: Res, err: unknown): boolean => {
    const e = err as NodeJS.ErrnoException
    if (e?.code === 'EBUSY' || e?.code === 'EPERM') {
      json(res2, 409, { error: '文件被占用（可能正在阅读器或其他程序中打开），关闭后重试', code: 'file-busy' })
      return true
    }
    json(res2, 400, { error: readableError(err) })
    return true
  }

  /** 破坏性路由的统一失败出口：我们的 ManageError 优先（status/code/extra），否则走 errno 通道。 */
  const libFail = (res2: Res, err: unknown): boolean => {
    if (isManageError(err)) return manageFail(res2, err)
    return fsError(res2, err)
  }

  /**
   * 某文献的伴读会话统计。**查不到就标 unknown**（不再吞成「0 个会话」）：
   * R4-F3 指出 fail-open 会削弱 S7「有运行中会话就拒绝」——会话服务不可用时无法证明「没有运行中会话」，
   * 破坏性操作据 unknown 走 fail-closed（见 requireSessionClear）。读路径不受影响（只有破坏性路由用它）。
   */
  /** 对外形状固定为 `{total, running}`（既有断言 deepEqual 它）；`unknown` 只在服务端内部用。 */
  const toWire = (i: { total: number; running: number }): { total: number; running: number } => ({ total: i.total, running: i.running })

  const sessionInfo = async (ref: { topic: string; name: string }): Promise<{ total: number; running: number; detached: number; unknown: boolean }> => {
    if (typeof sessionController?.list !== 'function') return { total: 0, running: 0, detached: 0, unknown: true }
    try {
      const s = await scanPaperSessions(ref)
      const old = scopedSessionPrefix(ref.topic, ref.name, sessionScope())
      const detached = s.filter(row => row.sessionId === old || row.sessionId.startsWith(old + '-')).length
      return { total: s.length, detached, running: s.filter((x) => x.running).length, unknown: false }
    } catch {
      return { total: 0, running: 0, detached: 0, unknown: true }
    }
  }

  /**
   * 破坏性操作的会话准入（**fail-closed**）：查不到会话状态就**拒绝**，不冒险动手。
   * 取向理由：删除会把产物搬进回收站、重命名会改会话工作区下的文件名；若此时真有会话在跑，
   * 破坏的是用户当前正在用的工作目录。代价是「会话服务抖动时可能白拒一次」，用户重试即可——
   * 可恢复性远好于误删。unknown 用 503 + code=session-unknown，running 用 409 + code=session-running。
   */
  const requireSessionClear = async (ref: Position, res: Res, snapshot?: Awaited<ReturnType<typeof sessionInfo>>): Promise<boolean> => {
    const info = snapshot ?? await sessionInfo(ref)
    if (info.unknown) {
      json(res, 503, { error: '暂时无法确认该文献的伴读会话状态，为避免误删已取消本次操作；请稍后重试', code: 'session-unknown' })
      return false
    }
    if (info.running > 0) {
      json(res, 409, { error: `该文献有 ${info.running} 个正在运行的伴读会话，请先结束后再操作`, code: 'session-running', sessions: toWire(info) })
      return false
    }
    return true
  }

  /** 专题级会话准入：该专题内任一篇文献会话状态不明/在跑 → 拒绝。 */
  const requireTopicSessionsClear = async (topic: string, res: Res): Promise<boolean> => {
    for (const p of listPapers(libDir(), topic)) {
      if (!(await requireSessionClear(p, res))) return false
    }
    return true
  }

  /**
   * 契约 R5「并发互斥」的最小在途守卫（R4-F2）：
   * 同一篇文献的删除/重命名在途时，第二个请求直接 409 `busy`（而不是让两个请求交错改同一批文件：
   * 实测后果是第二个请求拿到 404/500 的中间态）。进程内 Set 足够——本插件是单进程 ws 路由。
   * 机器码取 `busy` 而非契约 §5 R5 字面的 `in-progress`：两者语义完全一致（「有操作在途」），
   * `busy` 更短且与既有 `translation-busy`/`session-running` 的短词风格一致；前端 errText 已按 `busy` 对齐。
   */
  const inflight = new Set<string>()
  // 多个标注写入可排队；从入队到落盘全程阻止受影响的改名、移动、删除和搬迁。
  const annotationWrites = new Map<string, number>()
  const withInflight = async (key: string, res: Res, fn: () => Promise<void>): Promise<void> => {
    if (zoteroImport.running && key === 'migrate\u0000library') {
      json(res, 409, { error: '请等待 Zotero 导入完成后再迁移文献库', code: 'busy' })
      return
    }
    const [kind, ...segments] = key.split('\u0000')
    const subject = segments.join('/')
    if ([...annotationWrites.keys()].some(p => kind === 'migrate' || p === subject || p.startsWith(subject + '/'))) {
      json(res, 409, { error: '正在保存标注，请稍后重试', code: 'busy' })
      return
    }
    if (inflight.has(key)) {
      json(res, 409, { error: '同一篇文献的另一个删除/重命名操作正在进行，请稍后重试', code: 'busy' })
      return
    }
    inflight.add(key)
    try {
      await fn()
    } finally {
      inflight.delete(key)
    }
  }

  /** 正在转录的文献（`topic\u0000name`）：/migrate 的 busy 门用（评审 E3）。 */
  const activeTranscribes = new Set<string>()

  /**
   * Zotero 导入的单任务状态：同一时间只允许一次导入（复制 PDF + 写溯源文件不是原子的，
   * 两个任务交错会互相看到半成品目录）。UI 用 GET /api/zotero/import 轮询。
   * 只在用户显式点「导入」后才置 running —— 本插件不在后台探测 Zotero。
   */
  type ZoteroImportState = {
    running: boolean
    phase?: 'collect' | 'copy' | 'done' | 'error' | undefined
    total?: number | undefined
    done?: number | undefined
    current?: string | undefined
    imported?: number | undefined
    skipped?: ZoteroImportPlanSkip[] | undefined
    errors?: ZoteroImportResult['errors'] | undefined
    error?: string | undefined
    code?: string | undefined
    startedAt?: number | undefined
    finishedAt?: number | undefined
  }
  let zoteroImport: ZoteroImportState = { running: false }

  /** 换到 `to` 之后会有多少个伴读会话与新位置脱钩（会话 id 按存储位置区分，见 sessionPrefixFor）。
   *  只数当前库里论文名下的会话；会话服务不可用时返回 null（不假装是 0，前端据此不报数字）。 */
  const detachedSessionCount = async (from: string, to: string): Promise<number | null> => {
    const prevScope = sessionScope()
    const nextScope = sessionScopeFor({ dir: to, source: 'file' }, config.dataDir)
    if (nextScope === prevScope) return 0
    if (typeof sessionController?.list !== 'function') return null
    try {
      const prefixes = new Set(listPapers(from).flatMap(p => sessionPrefixes(p, prevScope)))
      const all = await sessionController.list({}, AbortSignal.timeout(15_000))
      return all.items.filter((s) => {
        for (const pre of prefixes) if (s.sessionId === pre || s.sessionId.startsWith(pre + '-')) return true
        return false
      }).length
    } catch {
      return null
    }
  }

  /**
   * 该范围（或其子树）是否有写操作在途。读路径**不阻塞**（方案 §B3.2：fail-soft），
   * 只在提示里如实说「正在被修改，本次只给了 N 篇」。
   *
   * 修 G3（评审 G 次级）：inflight 的 key 是 `paper\u0000<topic>\u0000<name>` /
   * `topic\u0000<topicPath>`，旧实现拿 `scopePath`（`topic/name`，斜杠分隔）做 `k.includes(...)`
   * ⇒ paper 范围**永远匹配不上**，busy 提示是死代码。现在先把 key 解析成「被操作的路径」再做
   * 双向前缀判定：范围包含在途操作（自己的子树正在被改）或被在途操作包含（祖先专题正在被
   * 清空/改名/迁移）。`migrate` 在途同样视为「正在被修改」（它确实在动整个库的文件）。
   */
  const scopeBusy = (scopePath: string): boolean => {
    for (const k of inflight) {
      const parts = k.split('\u0000')
      let subject: string | null = null
      if (parts[0] === 'migrate') return true
      if (parts[0] === 'topic' && parts.length === 2) subject = parts[1] ?? null
      else if (parts[0] === 'paper' && parts.length === 3) subject = `${parts[1] ?? ''}/${parts[2] ?? ''}`
      if (!subject) continue
      if (subject === scopePath || subject.startsWith(scopePath + '/') || scopePath.startsWith(subject + '/')) return true
    }
    return false
  }

  const saveAnnotation = async (ref: PaperRef, res: Res, save: () => Promise<unknown>) => {
    const key = `${ref.topic}/${ref.name}`
    if (scopeBusy(key)) {
      json(res, 409, { error: '文献正在移动或删除，请稍后再保存标注', code: 'busy' })
      return
    }
    annotationWrites.set(key, (annotationWrites.get(key) ?? 0) + 1)
    try {
      json(res, 200, await save())
    } catch (err) {
      if (!(err instanceof AnnotationError)) throw err
      json(res, 409, { error: err.message, code: err.code })
    } finally {
      const remaining = (annotationWrites.get(key) ?? 1) - 1
      if (remaining) annotationWrites.set(key, remaining)
      else annotationWrites.delete(key)
    }
  }

  /** 全库在飞译文（评审 E3 的 busy 门）：迁移会搬走这些论文的产物，必须等它们完成。 */
  const translationBusyPapers = (): string[] => {
    const out: string[] = []
    for (const p of listPapers(libDir())) {
      try {
        if (zhStatus(paperRefFor(libDir(), p.topic, p.name)).busy) out.push(`${p.topic}/${p.name}`)
      } catch { /* 读不到的单篇不阻塞迁移（迁移自己会如实报 unreadable/冲突） */ }
    }
    return out
  }

  /** 清空单元树 → 逐篇清单（评审 D：占用巡检与确认清单都必须覆盖整棵子树，不能只看根层 papers）。 */
  const flattenClearPapers = (unit: TopicClearUnit): TopicClearPaperPlan[] => [
    ...unit.papers,
    ...unit.subtopics.flatMap((s) => flattenClearPapers(s)),
  ]

  /** 「文献不存在」的统一出口：404 + 不含服务端绝对路径的文案（原先普通 Error 会冒泡成 500 并带路径）。 */
  const notFound = (what: string) => new ManageError('not-found', 404, what)

  /**
   * **写路径**的文献定位（t3-O2：/api/transcribe 曾接受任意 `path` 并据此写盘）。
   * 规则与删除同级：只认 topic+name；给了 `path` 时其 **realpath 必须落在 dataDir 内**
   * （符号链接指向库外同样拒绝）。校验逻辑全部复用 library-manage 的既有实现，不另写一套。
   */
  const locateForWrite = (body: { topic?: string; name?: string; path?: string }, isUrlSearch = false): PaperRef => {
    void isUrlSearch
    if (body.path) {
      const abs = resolve(String(body.path))
      let real: string
      try {
        real = realpathSync(abs)
      } catch {
        throw notFound('文献不存在（path 指向的文件不可读）')
      }
      assertInside(realDataDir(libDir()), real) // 越界/符号链接逃逸 → 400 escape-rejected
      return resolvePaper(libDir(), { path: abs })
    }
    // exactOptionalPropertyTypes: true —— 不能把 undefined 直接挂到可选属性上
    const args: { topic?: string; name?: string } = {}
    if (body.topic !== undefined) args.topic = body.topic
    if (body.name !== undefined) args.name = body.name
    return resolvePaper(libDir(), args)
  }

  /** 破坏性路由用的文献定位：把 resolvePaper 的普通 Error 统一成 404（含符号链接 .pdf 的情况）。 */
  const resolveLibraryPaper = (topic: string, name: string): PaperRef => {
    try {
      return resolvePaper(libDir(), { topic, name })
    } catch {
      throw notFound(`文献不存在：${name}`)
    }
  }

  /**
   * 外层兜底文案脱敏：把任何**绝对路径**替换成 `<path>`。
   * 说明：这里没有采用「一律不回显 err.message」的极端做法——那会把 MinerU/转录等**可读的领域错误**
   * 一起变成不可读（既有测试明确断言这些文案要含 `MinerU` 等关键词，不许放宽）。改为：领域错误保留可读文案、
   * 但**先剥掉绝对路径**；未知内部错误则只给通用文案。两种情况都带机器可读 `code:'internal'`。
   */
  const stripAbsPaths = (msg: string): string => msg.replace(/(?:[A-Za-z]:)?(?:[\\/][^\s'"“”（）()]+)+/g, '<path>')

  /** 破坏性路由的统一前置检查：拒绝 path 参数（写路径只认 topic+name）。 */
  const rejectWritePath = (body: { path?: unknown }, res: Res): boolean => {
    if (body.path === undefined || body.path === null || body.path === '') return false
    json(res, 400, { error: '删除/重命名不接受 path 参数，请用 topic + name', code: 'escape-rejected' })
    return true
  }

  // 浏览器和 Agent 共用占用登记。所有写入在读取请求体后重新验证库，不跨存储位置执行。
  const guardCatalog = (dir: string) => {
    if (dir !== libDir() || relocateState || inflight.size || zoteroImport.running) {
      throw new ManageError('busy', 409, '文献库位置已改变或有管理操作在进行，请刷新后重试')
    }
  }
  catalogHooks.guard = guardCatalog
  catalogHooks.move = async (dir, p, target, signal) => {
    guardCatalog(dir)
    const key = 'paper\0' + p.topic + '\0' + p.name
    const pending = () => annotationWrites.has(p.topic + '/' + p.name) ||
      activeTranscribes.has(p.topic + '\0' + p.name) || zhStatus(paperRefFor(dir, p.topic, p.name)).busy
    if (pending()) throw new Error('文献正在使用，请稍后重试')
    inflight.add(key)
    try {
      const info = await sessionInfo(p)
      signal.throwIfAborted()
      if (dir !== libDir() || pending() || info.unknown || info.running || inflight.size !== 1) {
        throw new Error('无法安全移动。请在其他会话中操作并等待关联任务结束')
      }
      return movePaper(dir, p.topic, p.name, target)
    } finally { inflight.delete(key) }
  }
  catalogHooks.note = async (dir, p, save) => {
    guardCatalog(dir)
    const key = p.topic + '/' + p.name
    annotationWrites.set(key, (annotationWrites.get(key) || 0) + 1)
    try { return await save() } finally {
      const n = (annotationWrites.get(key) || 1) - 1
      if (n) annotationWrites.set(key, n)
      else annotationWrites.delete(key)
    }
  }

  const repairPage = (job:Repair,ref:PaperRef,root:string,mode:'retry'|'reflow',endpointId?:string) => {
    if (root!==libDir() || locateForWrite({topic:ref.topic,name:ref.name}).pdfPath!==ref.pdfPath)
      throw Error('文献已变化，请重新框选')
    return job.startPage(mode,async (selection,stageRepair,finish)=>{
      const options=(await readTranslateEndpointStore()).options
      const metadata={selection,stageRepair}
      if (selection.mode==='reflow') {
        return (await restartTranslation(ref,root,{model:'offline',baseUrl:'http://127.0.0.1:1/v1',apiKey:'offline'},
          {onFinish:finish},options,metadata)).started
      }
      const {endpoint,source}=await resolveTranslation(config.translate,undefined,endpointId)
      const followed=source==='harness'?harnessModel():null
      if (source==='none'||(source==='harness'&&!followed)) throw Error('翻译模型不可用，请重新选择')
      const bridge=followed?await openHarnessTranslationBridge(llm!,followed,options.thinking):null
      let started=false
      try {
        started=(await restartTranslation(ref,root,bridge?.endpoint??endpoint,{
          onFinish:async()=>{finish();await bridge?.close()},
        },options,{...metadata,provider:followed?.providerName??null,endpointId:endpointId??source})).started
        return started
      } finally { if(!started) await bridge?.close() }
    })
  }

  const dispatch = async (req: Req, res: Res, url: URL) => {
    const sub = url.pathname.slice('/paper-reader'.length) // '' | '/' | '/api/...'

    if ((sub === '' || sub === '/') && req.method === 'GET') {
      // no-cache：桌面端 webview 无法强刷（README 里浏览器 Cmd+Shift+R 的建议对桌面端
      // 无效），不带缓存头时升级插件后用户会一直看到缓存的旧阅读器页面（实测空白 bug
      // 「修了还在」正是这个）。版本号注入供用户截图反馈时一眼对版本。
      const html = (await readFile(readerHtml)).toString('utf8').replaceAll('__DPR_VERSION__', pluginVersion)
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': Buffer.byteLength(html),
        'cache-control': 'no-cache',
      })
      res.end(html)
      return
    }

    // 仅暴露阅读器模块，不把静态路由扩展到整个插件目录。
    if (['/desk.js', '/desk.css', '/evidence.js', '/preview-worker.js'].includes(sub) && req.method === 'GET') {
      const asset = await readFile(new URL('.' + sub, readerHtml))
      res.writeHead(200, {
        'content-type': sub.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8',
        'cache-control': 'no-cache',
      })
      res.end(asset)
      return
    }

    // 阅读器静态资源（本地 vendor 的 pdf.js 等；拒绝路径穿越）
    if (sub.startsWith('/vendor/') && req.method === 'GET') {
      const name = sub.slice('/vendor/'.length)
      if (!/^[\w.-]+$/.test(name)) {
        json(res, 400, { error: 'bad asset name' })
        return
      }
      const mime: Record<string, string> = { '.mjs': 'text/javascript', '.js': 'text/javascript', '.css': 'text/css', '.map': 'application/json',
        // 字体与厂商 SVG 都是本地打包资源，不请求第三方图标站。
        '.svg': 'image/svg+xml',
        // 字体（vendored KaTeX 的 woff2 就靠这条；不给对 MIME 时某些浏览器会拒绝 @font-face）
        '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf' }
      try {
        const body = await readFile(new URL(name, readerVendorDir))
        const ext = name.slice(name.lastIndexOf('.'))
        const type = mime[ext] ?? 'application/octet-stream'
        // 只有文本类才追加 charset：给 font/woff2 这类二进制资源加 `; charset=utf-8` 是错的
        // （实测 font/woff2 被浏览器按未知类型处理的风险；见 test/reader-vendor-http.test.mjs）
        const texty = type.startsWith('text/') || type === 'application/json' || type === 'image/svg+xml'
        res.writeHead(200, { 'content-type': texty ? type + '; charset=utf-8' : type, 'content-length': body.length, 'cache-control': 'no-cache' })
        res.end(body)
      } catch {
        json(res, 404, { error: 'not found' })
      }
      return
    }

    if (sub === '/api/reading/page') {
      if (req.method !== 'POST') { json(res, 405, { error: '仅支持 POST' }); return }
      const body = await readBody(req, 8192) as ViewUpdate
      if (!body || typeof body.view !== 'string' || !/^[a-zA-Z0-9-]{8,80}$/.test(body.view) ||
          !Number.isSafeInteger(body.seq) || body.seq <= 0) {
        json(res, 400, { error: '窗口标识或序号无效' }); return
      }
      const { view, seq } = body
      const now = Date.now()
      for (const [key, value] of views) if (value.expires <= now) views.delete(key)
      if (seq <= (views.get(view)?.seq ?? 0)) { json(res, 200, { ok: true }); return }
      views.delete(view)
      if (views.size >= 128) views.delete(views.keys().next().value!)
      const expires = now + 65_000
      views.set(view, { seq, expires })
      if (body.page !== null) {
        const { session, topic, name, page, total } = body
        if (body.libraryId !== libraryId(libDir()) || typeof topic !== 'string' || typeof name !== 'string' ||
            typeof session !== 'string' || !Number.isSafeInteger(page) || !Number.isSafeInteger(total) ||
            page < 1 || page > total) { json(res, 400, { error: '阅读位置无效' }); return }
        try {
          if (!sessionPrefixes({ topic, name }).includes(session.replace(/-[1-9]\d*$/, ''))) throw new Error()
        } catch { json(res, 409, { error: '当前会话与论文不匹配' }); return }
        views.set(view, { seq, expires, current: { session, libraryId: body.libraryId, topic, name, page, total } })
      }
      json(res, 200, { ok: true }); return
    }

    if (sub === '/api/catalog/attachment') {
      const dir = libDir()
      const params = Object.fromEntries(url.searchParams)
      try {
        if (params.libraryId !== libraryId(dir)) throw new ManageError('busy', 409, '文献库位置已变动，请刷新')
        if (req.method === 'GET') {
          const f = attachmentFile(dir, params.id || '', params.file || '')
          res.writeHead(200, {
            'content-type': 'application/octet-stream', 'x-content-type-options': 'nosniff',
            'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(f.name).replaceAll("'", '%27'),
          })
          pipeline(createReadStream(f.path), res, () => {})
          return
        }
        if (req.method !== 'POST') { json(res, 405, { error: '仅支持 GET 和 POST' }); return }
        guardCatalog(dir)
        const chunks: Buffer[] = []
        let bytes = 0
        for await (const chunk of req) {
          if ((bytes += chunk.length) > 128 * 1024 * 1024) { json(res, 413, { error: '单个附件上限 128 MB' }); return }
          chunks.push(chunk)
        }
        guardCatalog(dir)
        const { attachments } = addAttachment(dir, params, Number(params.revision), params.filename || '', Buffer.concat(chunks), params.primary === '1')
        json(res, 200, { ok: true, attachments })
      } catch (err) { if (!res.headersSent) libFail(res, err) }
      return
    }

    if (sub === '/api/library' && req.method === 'GET') {
      // F-C：pdfPath 必须按**该篇实际所在布局**给（新布局论文夹 / 旧布局平铺）。
      // 写死新布局会让未迁移旧库里的平铺论文 pdfPath 指向不存在的路径（直接影响用户现在正在用的库）。
      // 存储目录可用性如实带出去（storage）：设置页指向的磁盘没接上时，侧栏要显示「目录不可用」，
      // 不能让用户以为文献库空了。基准目录缺了就建（与改造前一致）；设置页指定的目录不代建。
      const loc = resolveLibraryDir(config.dataDir)
      const avail = ensureLibraryDir(loc)
      const storage = avail.ok
        ? { dir: loc.dir, source: loc.source, available: true }
        : { dir: loc.dir, source: loc.source, available: false, error: avail.error }
      const snapshot = avail.ok ? librarySnapshot(loc.dir) : { topics: [], papers: [], tree: [] }
      json(res, 200, { translationQueue: true, dataDir: loc.dir, libraryId: libraryId(loc.dir), sessionScope: sessionScope(), ...snapshot, papers: catalogIndex(snapshot.papers), storage })
      return
    }

    // 新建专题（目录）。校验与 upload / rename 的 to 侧同一套（validateName：边界 + 命名规范），
    // 保证「能创建的必然能删除/改名」（PR-1 的创建/删除对称原则；创建走 inline 正则时，
    // `.hidden`/超长/含控制字符的名字都能被创建，却是删不掉的孤儿）。
    if (sub === '/api/library/topic' && req.method === 'POST') {
      const body = (await readBody(req)) as { name?: string }
      try {
        // name 是**相对路径**（`A` / `A/B`）：逐段词法校验 + 「已存在的祖先必须是库内真目录」。
        // mkdir(recursive) 天然能一次建多级（方案 §B2.2「天然建多级」）；这里挡的是父链里**已存在**的那几段
        // ——符号链接 / 指向库外的段一律拒（不隐式穿越），不存在的段交给 mkdir 创建。
        const name = validateTopicPath(body.name, false)
        const root = realDataDir(libDir())
        const segs = name.split('/')
        const leaf = segs[segs.length - 1]!
        const parentSegs = segs.slice(0, -1)
        // C1（评审 C1）：已存在的祖先段若是**论文目录** → 409。论文目录不能再当专题父：
        // listPapers 在论文目录处停止递归，在其下新建的专题会整体从列表/树/范围提问里消失。
        const paperParent = paperDirAncestor(root, parentSegs)
        if (paperParent) {
          throw new ManageError('target-exists', 409, `父级是论文目录，不能在其下创建专题：${paperParent}`, { conflicts: [paperParent] })
        }
        // C2（评审 C2）：同层已有同名**旧平铺论文**产物 → 409。建出同名目录后「文件夹优先」规则
        // 会把旧平铺论文永久遮蔽（列表/树看不见、planPaperDelete 404、产物从 API 不可删）。
        // 只看 topic 内部（parentSegs 非空）：dataDir 根层的平铺文件不是文献，不构成遮蔽。
        if (parentSegs.length > 0) {
          const flat = flatArtifactNames(join(root, ...parentSegs), leaf)
          if (flat.length > 0) {
            throw new ManageError('target-exists', 409, `同层已有旧布局论文：${flat.join('、')}（请先迁移或改名，否则它会被同名专题遮蔽）`, { conflicts: flat })
          }
        }
        // 评审 REV1-① / t11：目标同级已有**仅大小写不同**的条目 ⇒ 409 并点名磁盘真名。
        // 不敏感盘上 mkdir 会命中既有目录别名（旧实现 return 200 = 假成功）；敏感盘上会并存
        // `CaseTopic` + `casetopic` 两个近同名专题。upload 已经拒这类（B4），此处对齐同一口径。
        const caseClash = caseVariantCollisions(join(root, ...parentSegs), leaf)
        if (caseClash.length > 0) {
          throw new ManageError('target-exists', 409, `同层已有仅大小写不同的同名对象：${caseClash.join('、')}（大小写不敏感的文件系统上会互相吞掉）`, { conflicts: caseClash })
        }
        for (let i = 1; i < segs.length; i++) {
          if (!existsSync(join(root, ...segs.slice(0, i)))) break
          resolveTopicDir(libDir(), segs.slice(0, i).join('/'))
        }
        const dir = join(root, ...segs)
        // 目标本身已是论文目录（嵌套层）→ 409：它在列表里会被当成论文，永远不是可用的专题。
        if (parentSegs.length > 0 && isPaperDir(dir)) {
          throw new ManageError('target-exists', 409, `已存在同名论文：${leaf}（不能当专题）`, { conflicts: [leaf] })
        }
        // 已存在 → 必须是真目录且不是符号链接（与 upload 同一条链路）；不存在 → 词法层已保证不越界
        if (existsSync(dir)) resolveTopicDir(libDir(), name)
        else assertInside(root, dir)
        await mkdir(dir, { recursive: true })
        const target = resolveTopicDir(root, name)
        try { await mkdir(join(target, TOPIC_MARKER), { mode: 0o700 }) } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
          if (!hasTopicMarker(target)) throw new ManageError('target-exists', 409, '专题标记位置被占用，请先检查目录')
        }
        json(res, 200, { ok: true, topic: name })
      } catch (err) {
        if (!manageFail(res, err)) throw err
      }
      return
    }

    // 上传 PDF 到专题（raw body；文件名/专题走 header，避免 multipart 解析。
    // header 值不允许非 Latin-1 字符，中文一律 encodeURIComponent 编码传输，这里解码）
    if (sub === '/api/library/upload' && req.method === 'POST') {
      const uploadDir = libDir()
      const expected = req.headers['x-dpr-library']
      const changed = () => {
        if (expected === undefined || (expected === libraryId(uploadDir) && libDir() === uploadDir)) return false
        json(res, 409, { code: 'library-changed', error: '文献库已切换，请确认目标库后重试' })
        return true
      }
      if (changed()) return
      const topic = decodeHdr(req.headers['x-dpr-topic'])
      const filename = decodeHdr(req.headers['x-dpr-name'])
      if (typeof topic !== 'string' || typeof filename !== 'string' || !topic.trim() || !filename.trim()) {
        json(res, 400, { error: '缺少 x-dpr-topic / x-dpr-name 头', code: 'bad-request' })
        return
      }
      // 词法层：topic 是**相对路径**，逐段同强度校验（../ / \ 隐藏名 控制字符 超长 空串/层级上限）
      let topicPath: string
      try {
        topicPath = validateTopicPath(topic, false)
      } catch (err) { if (!manageFail(res, err)) throw err; return }
      if (!filename.toLowerCase().endsWith('.pdf')) {
        json(res, 400, { error: '只支持 PDF 文件', code: 'bad-request' })
        return
      }
      const safeName = filename.replaceAll('/', '_').replaceAll('\\', '_')
      // 文件名走**边界类**（上游 #4 口径）：前导点 / 超长 / 非 NUL 控制字符都能上传，
      // 与删除侧对称——upload 能落盘的名字必须能被删（library-symmetry R7/R14）。
      const stem = safeName.slice(0, -4)
      const errStem = validateEntryBoundary(stem)
      if (errStem) { json(res, 400, { error: errStem, code: 'bad-name' }); return }
      // realpath 子路径层（上游 #4 的 resolveUploadTopic）：`data/<topic> → 库外` 与**悬空**符号
      // 链接都在这里被挡（悬空链接 lstat 算存在、realpath 失败 → 400 可读文案，而不是 mkdir 抛 ENOENT 的 500）。
      // 顺序：目标目录的全部校验都在**读 body 之前**——越界目标不消费请求体、不碰盘。
      let dir: string
      try {
        dir = resolveUploadTopic(uploadDir, topicPath)
      } catch (err) { json(res, 400, { error: readableError(err), code: 'escape-rejected' }); return }
      // 我们的加严：上游放行「real 落在库内」的符号链接专题，我们一律拒（评审 §B 点名表扬）。
      try {
        if (existsSync(dir)) resolveTopicDir(uploadDir, topicPath)
        else assertInside(realDataDir(uploadDir), dir)
      } catch (err) {
        if (libFail(res, err)) return
        throw err
      }
      // ── 写侧布局碰撞预检（评审 B/C1）：**在消费请求体之前**完成（既有约定：越界/碰撞目标不读 body、不碰盘）──
      // ① C1：topic 路径上任何一段（第 2 段起）已是**论文目录** ⇒ 409。论文目录不会再被递归，
      //    往里上传的新论文会从列表/树/范围提问里整体消失。
      // ② B1/B2：目标 `<topicDir>/<stem>/` 已存在（子专题目录 / 论文目录 / 同名文件）⇒ 409。
      //    把子专题变成论文目录会让其下论文整体消失；覆盖已有论文目录会吞数据。
      // ③ B2：同层已有**旧平铺论文**同名产物（`<stem>.pdf/.txt/.study.json/...`）⇒ 409。
      //    「文件夹优先」规则会永久遮蔽它们（学习进度不可见、产物从 API 不可删）。
      // ④ B3：仅大小写不同的同名目录 / 平铺文件 ⇒ 409，文案点名磁盘上的真实冲突对象。
      try {
        const root = realDataDir(uploadDir)
        const paperSeg = paperDirAncestor(root, topicPath.split('/'))
        if (paperSeg) {
          throw new ManageError('target-exists', 409, `专题路径落在论文目录里，不能上传：${paperSeg}`, { conflicts: [paperSeg] })
        }
        const targetPaperDir = join(dir, stem)
        let targetStat: ReturnType<typeof lstatSync> | null = null
        try { targetStat = lstatSync(targetPaperDir) } catch { /* 目标尚不存在 → 继续查同层产物 */ }
        if (targetStat) {
          const actual = existingEntryName(dir, stem)
          if (targetStat.isSymbolicLink()) {
            throw new ManageError('escape-rejected', 400, `路径越界：目标论文路径是符号链接，已拒绝：${actual}`)
          }
          if (targetStat.isDirectory()) {
            if (isPaperDir(targetPaperDir)) {
              throw new ManageError('target-exists', 409, `已存在同名论文目录：${actual}（上传会覆盖/合并它）`, { conflicts: [actual] })
            }
            throw new ManageError('target-exists', 409, `已存在同名子专题：${actual}（上传会把它变成论文目录，其下文献将整体消失）`, { conflicts: [actual] })
          }
          throw new ManageError('target-exists', 409, `已存在同名文件：${actual}（上传会覆盖它）`, { conflicts: [actual] })
        }
        const flat = flatArtifactNames(dir, stem)
        if (flat.length > 0) {
          throw new ManageError('target-exists', 409, `同层已有旧布局论文产物：${flat.join('、')}（新建论文文件夹会把它永久遮蔽，请先迁移）`, { conflicts: flat })
        }
        const caseVariants = caseVariantCollisions(dir, stem)
        if (caseVariants.length > 0) {
          throw new ManageError('target-exists', 409, `同层已有仅大小写不同的同名对象：${caseVariants.join('、')}（大小写不敏感的文件系统上会互相吞掉）`, { conflicts: caseVariants })
        }
      } catch (err) {
        if (libFail(res, err)) return
        throw err
      }
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c as Buffer)
      if (changed()) return
      const buf = Buffer.concat(chunks)
      if (buf.length < 100) {
        json(res, 400, { error: '文件内容为空', code: 'bad-request' })
        return
      }
      try {
        // 新布局（方案 §B1.3 #20）：先建**论文文件夹** `<topicDir>/<论文名>/`，PDF 落在里面
        guardCatalog(uploadDir)
        createEntry(uploadDir, { topic: topicPath, name: stem }, {}, buf)
      } catch (err) { libFail(res, err); return }
      json(res, 200, { ok: true, topic: topicPath, name: stem, bytes: buf.length })
      return
    }

    /* ── 路由名兼容层 ─────────────────────────────────────────────────────
       上游 v1.3.0（614b935）为文献库自建了 4 条 CRUD 路由
       `/api/library/{delete,rename}-{topic,paper}` —— **对外规范路径**（上游 UI / 文档 / 上游用例
       都走它们）。我们分支的 `/api/library/{topic,paper}/{delete,rename}` 保留为别名。
       两族共用同一批 handler，底层永远是 library-manage 的加固实现（回收站可恢复 / 精确 stem /
       realpath 三层穿越防护 / 会话·翻译·在途 409 / 删除计划）；上游那份带穿越洞的第二实现
       （rmSync(recursive) 且 topic 未校验）已整段删除 —— 任何时刻只有一份实现。
       body 键也做兼容：topic ?? name、newName ?? to。 */

    /** 非法/越界名字 → 400 可读文案（词法层复用上游 #4 的 validateEntryName；realpath 层由 primitive 兜底）。
     *  放在任何文件系统操作之前：越界输入不会碰到盘。返回 true 表示已响应。 */
    const badEntry = (res: Res, raw: unknown): boolean => {
      const err = typeof raw === 'string' ? validateEntryName(raw) : '名字不能为空'
      if (!err) return false
      json(res, 400, { error: err, code: 'bad-name' })
      return true
    }

    /** 删除 / 改名-from 用（上游 #4 的分层）：只做边界类校验（空、分隔符、`..`、NUL），不卡命名规范。 */
    const badEntryBoundary = (res: Res, raw: unknown): boolean => {
      const err = typeof raw === 'string' ? validateEntryBoundary(raw) : '名字不能为空'
      if (!err) return false
      json(res, 400, { error: err, code: 'bad-name' })
      return true
    }

    /**
     * 专题**路径**的入参门（方案 §B2.2）：topic 升级为相对路径（`A` / `A/B`）后，**全部** topic
     * 入参统一走这里——先逐段词法校验、再解析真目录，禁止保留两套并存的入参语义
     * （否则会出现「同一个 topic 在 clear-plan 能过、在 clear 过不了」的不对称）。
     */
    const badTopicPath = (res: Res, raw: unknown, boundaryOnly: boolean): string | null => {
      try {
        return validateTopicPath(raw, boundaryOnly)
      } catch (err) {
        if (!manageFail(res, err)) throw err
        return null
      }
    }

    // 删除预览（dry-run）：确认弹窗的文件清单必须来自这里，不许前端自己拼
    if (sub === '/api/library/paper/delete-plan' && req.method === 'GET') {
      const topic = url.searchParams.get('topic') ?? ''
      const name = url.searchParams.get('name') ?? ''
      if (url.searchParams.get('path')) {
        json(res, 400, { error: '不接受 path 参数，请用 topic + name', code: 'escape-rejected' })
        return
      }
      try {
        const plan = planPaperDelete(libDir(), topic, name)
        const ref = resolveLibraryPaper(plan.topic, plan.name)
        const sessions = await sessionInfo(ref)
        const zh = zhStatus(ref)
        json(res, 200, {
          topic: plan.topic,
          name: plan.name,
          files: plan.files,
          totalBytes: plan.totalBytes,
          trashRoot: plan.trashRoot,
          sessions: toWire(sessions),
          translation: { busy: zh.busy, hasZh: zh.zh, hasDual: zh.dual },
          notDeleted: plan.notDeleted,
        })
      } catch (err) {
        if (!libFail(res, err)) throw err
      }
      return
    }

    // 删除文献：产物移入 <dataDir>/.trash/（可恢复）。规范名 = 上游 /api/library/delete-paper，
    // 别名 = /api/library/paper/delete。词法门走 badEntry(topic) + badEntryBoundary(name)。
    if ((sub === '/api/library/delete-paper' || sub === '/api/library/paper/delete') && req.method === 'POST') {
      const body = (await readBody(req)) as { topic?: string; name?: string; path?: string }
      if (badEntryBoundary(res, body.name)) return
      if (rejectWritePath(body, res)) return
      const topicPath = badTopicPath(res, body.topic, true)
      if (topicPath === null) return
      await withInflight(`paper\u0000${topicPath}\u0000${String(body.name ?? '')}`, res, async () => {
        try {
          const plan = planPaperDelete(libDir(), body.topic, body.name)
          const ref = resolveLibraryPaper(plan.topic, plan.name)
          const sessions = await sessionInfo(ref)          // 全部前提先校验，再动手
          if (!(await requireSessionClear(ref, res))) return
          if (zhStatus(ref).busy) {
            throw new ManageError('translation-busy', 409, '该文献正在生成译文，请等待完成后再删除', {})
          }
          const r = deletePaper(libDir(), plan.topic, plan.name)
          const folderKept = plan.layout === 'folder' && !r.dirRemoved
          if (plan.layout === 'folder') dropWorkspaceCache(plan.dirRel)
          // `deleted` = 上游字段名（上游用例断言），`moved` = 我们的；同源同义
          json(res, 200, { ...r, folderKept, deleted: r.moved, sessions: toWire(sessions) })
        } catch (err) {
          if (!libFail(res, err)) throw err
        }
      })
      return
    }

    // 重命名文献：全部同名产物一起改名（含译文变体），`.pdf` 最后移。
    // 规范名 = /api/library/rename-paper（上游 UI 与用例），别名 = /api/library/paper/rename。
    if ((sub === '/api/library/rename-paper' || sub === '/api/library/paper/rename') && req.method === 'POST') {
      const body = (await readBody(req)) as { topic?: string; name?: string; newName?: string; to?: string; path?: string }
      const rawTo = body.newName ?? body.to
      if (badEntryBoundary(res, body.name) || badEntry(res, rawTo)) return
      if (rejectWritePath(body, res)) return
      const topicPath = badTopicPath(res, body.topic, true)
      if (topicPath === null) return
      await withInflight(`paper\u0000${topicPath}\u0000${String(body.name ?? '')}`, res, async () => {
        try {
          // 先校验名称/越界/存在（planPaperDelete 内部做全套检查）——不能先 resolvePaper：
          // 非法名会在那里抛出非 ManageError 的普通错误，被外层记成 500。
          const plan = planPaperDelete(libDir(), body.topic, body.name)
          const ref = resolveLibraryPaper(plan.topic, plan.name)
          const sessions = await sessionInfo(ref)
          if (!(await requireSessionClear(ref, res, sessions))) return
          if (zhStatus(ref).busy) {
            throw new ManageError('translation-busy', 409, '该文献正在生成译文，请等待完成后再重命名', {})
          }
          const detachedSessions = sessions.detached
          const r = renamePaper(libDir(), ref.topic, ref.name, rawTo)
          // 仅登记前按路径创建的会话会脱钩。
          json(res, 200, { ...r, name: r.to, detachedSessions })
        } catch (err) {
          if (!libFail(res, err)) throw err
        }
      })
      return
    }

    // 移动文献到另一个已存在专题：与改名同一套运行中会话 / 翻译互斥和脱钩回报。
    if ((sub === '/api/library/move-paper' || sub === '/api/library/paper/move') && req.method === 'POST') {
      const body = (await readBody(req)) as { topic?: string; name?: string; toTopic?: string; path?: string }
      if (badEntryBoundary(res, body.name)) return
      if (rejectWritePath(body, res)) return
      const topicPath = badTopicPath(res, body.topic, true)
      const toTopic = badTopicPath(res, body.toTopic, true)
      if (topicPath === null || toTopic === null) return
      await withInflight(`paper\u0000${topicPath}\u0000${String(body.name ?? '')}`, res, async () => {
        try {
          const plan = planPaperDelete(libDir(), topicPath, body.name)
          const ref = resolveLibraryPaper(plan.topic, plan.name)
          const sessions = await sessionInfo(ref)
          if (!(await requireSessionClear(ref, res, sessions))) return
          if (zhStatus(ref).busy) {
            throw new ManageError('translation-busy', 409, '该文献正在生成译文，请等待完成后再移动', {})
          }
          const detachedSessions = sessions.detached
          const r = movePaper(libDir(), plan.topic, plan.name, toTopic)
          json(res, 200, { ...r, topic: r.toTopic, name: r.name, detachedSessions })
        } catch (err) {
          if (!libFail(res, err)) throw err
        }
      })
      return
    }

    // 删除专题：仅空专题（非隐藏条目为 0），非递归语义；隐藏条目进回收站而不是销毁。
    // 规范名 = /api/library/delete-topic；上游 UI 只发 {topic}（没有确认字段），我们的 UI 发
    // {name, confirmName} 两段式确认。confirmName 语义（本文件）：
    //   · 给了就必须与专题名完全一致（confirmName === topic|name，否则 400 confirm-mismatch）；
    //   · 没给也照走全部前置——**空专题免确认**（上游契约，没有数据可毁），
    //     非空专题一律 409 topic-not-empty（我们的加固，比上游「一点递归删光」保守）。
    if ((sub === '/api/library/delete-topic' || sub === '/api/library/topic/delete') && req.method === 'POST') {
      const body = (await readBody(req)) as { name?: string; topic?: string; confirmName?: string; path?: string; contentsToken?: string }
      const rawName = typeof body.topic === 'string' && body.topic ? body.topic : body.name
      if (typeof rawName !== 'string' || rawName.length === 0) { badEntry(res, rawName); return }
      const topicPath = badTopicPath(res, rawName, true)
      if (topicPath === null) return
      // 词法门两段式（4 条路由都必须在文件系统操作之前过 badEntry，见 upstream V12 的结构性断言）：
      // ① badEntry（上游 #4 的 validateEntryName）挡**类型 / 空值**——非字符串、空串在任何模式下都非法；
      // ② 命名规范类（长度/前导点/非 NUL 控制字符）只对「创建 / 改名-to」强制；删除/改名-from
      //    走 badEntryBoundary（分层理由见其定义：历史遗留的不规范名必须能清掉，否则是删不掉的孤儿）。
      if (rejectWritePath(body, res)) return
      await withInflight(`topic\u0000${topicPath}`, res, async () => {
        try {
          const name = topicPath
          // confirmName 是**可选**栅栏：给了就必须一致（400 confirm-mismatch）；没给也照走全部前置——
          // 空专题免确认（上游 delete-topic {topic} 契约：没有数据可毁），非空专题一律
          // 409 topic-not-empty（我们的加固，比上游「一点递归删光」保守，见 docs/reader-ux-requirements.md）。
          if (body.confirmName !== undefined && body.confirmName !== name) {
            throw new ManageError('confirm-mismatch', 400, '需要 confirmName 与 name 完全一致才允许删除专题', {})
          }
          const plan = planTopicDelete(libDir(), name)     // 全部前提先校验，再动手
          requireEmptyTopic(plan)
          if (!(await requireTopicSessionsClear(plan.name, res))) return
          let busy = 0
          for (const p of listPapers(libDir(), plan.name)) {
            if (zhStatus(resolveLibraryPaper(p.topic, p.name)).busy) busy++
          }
          if (busy > 0) throw new ManageError('translation-busy', 409, '该专题有正在生成译文的文献，请等待完成后再删除', {})
          if (body.contentsToken !== undefined) {
            const current = planTopicContents(libDir(), planTopicClear(libDir(), plan.name))
            if (current.token !== body.contentsToken || current.files || current.folders) {
              throw new ManageError('confirm-mismatch', 409, '专题内容已变化，请重新核对清单')
            }
          }
          const r = deleteTopic(libDir(), plan.name)
          dropWorkspaceCache(plan.name)  // 清掉指向已删目录（含子树）的工作区缓存
          json(res, 200, { ...r, archivedSessionsNote: true })
        } catch (err) {
          if (!libFail(res, err)) throw err
        }
      })
      return
    }

    // 重命名专题：目录整体改名（历史会话不删除，但不再出现在该专题下）
    if ((sub === '/api/library/rename-topic' || sub === '/api/library/topic/rename') && req.method === 'POST') {
      const body = (await readBody(req)) as { name?: string; topic?: string; newName?: string; to?: string; path?: string }
      const rawName = typeof body.topic === 'string' && body.topic ? body.topic : body.name
      const rawTo = body.newName ?? body.to
      if (typeof rawName !== 'string' || rawName.length === 0) { badEntry(res, rawName); return }
      // from 侧同 delete-topic：先挡类型/空值，命名规范只在改名**目标**（to）上强制
      // ——这样「历史遗留的怪名专题 → 改成规范名」这条路不被自己的校验堵死。
      const topicPath = badTopicPath(res, rawName, true)
      if (topicPath === null) return
      // F4：`to` 是**路径**（`A/B`）——「移动到另一父」必须能走通。与 topic 创建/清空同一条门：
      // 逐段命名规范类校验 + 深度/段长/总长上限 + 编码变形拒绝（绝不退回单段的 validateEntryName）。
      const toPath = badTopicPath(res, rawTo, false)
      if (toPath === null) return
      if (rejectWritePath(body, res)) return
      await withInflight(`topic\u0000${topicPath}`, res, async () => {
        try {
          const name = topicPath
          const plan = planTopicDelete(libDir(), name)      // 复用同一个「存在且合法」校验
          if (!(await requireTopicSessionsClear(plan.name, res))) return
          let busy = 0
          let detached = 0
          for (const p of listPapers(libDir(), plan.name)) {
            const ref = resolveLibraryPaper(p.topic, p.name)
            const s = await sessionInfo(ref)
            if (s.unknown) {
              json(res, 503, { error: '暂时无法确认该专题的伴读会话状态，为避免误删已取消本次操作；请稍后重试', code: 'session-unknown' })
              return
            }
            detached += s.detached
            if (zhStatus(ref).busy) busy++
          }
          if (busy > 0) throw new ManageError('translation-busy', 409, '该专题有正在生成译文的文献，请等待完成后再重命名', {})
          const r = renameTopic(libDir(), plan.name, toPath)
          dropWorkspaceCache(plan.name)
          // 响应补 `topic`（上游 UI/文档读法）——我们的 RenameResult 用 from/to
          json(res, 200, { ...r, topic: r.to, detachedSessions: detached })
        } catch (err) {
          if (!libFail(res, err)) throw err
        }
      })
      return
    }

    // 清空预览（dry-run，只读）：非空专题删除的**中间态**清单（上游评论第 10 条）。
    // 形状与 /api/library/paper/delete-plan 对齐（files/totalBytes/notDeleted），逐篇额外给
    // sessions/translation，让 UI 在用户点确认**之前**就能提示「第 7 篇正在翻译」。
    if (sub === '/api/library/topic/clear-plan' && req.method === 'GET') {
      const rawTopic = url.searchParams.get('topic') ?? ''
      if (url.searchParams.get('path')) {
        json(res, 400, { error: '不接受 path 参数，请用 topic', code: 'escape-rejected' })
        return
      }
      // topic 类路由统一入参门（与 delete/rename/clear 同一条）：逐段词法 + 编码变形 + 深度/长度上限
      const topic = badTopicPath(res, rawTopic, true)
      if (topic === null) return
      try {
        const plan = planTopicClear(libDir(), topic)
        // D（评审 D2）：确认框必须逐篇列出**整棵子树**的论文。旧实现只遍历根层 `plan.papers`
        // ⇒ 子专题里的论文不在「将删除什么」清单里，而 `papersCount` 却包含子树（两个数字自相矛盾，
        // 用户在确认框里根本看不到要删的子专题论文）。
        const contents = planTopicContents(libDir(), plan)
        const extras = contents.files || contents.folders ? contents : null
        const allPapers = flattenClearPapers(plan)
        const papers = []
        for (const p of allPapers) {
          const ref = resolveLibraryPaper(p.topic, p.name)
          const sessions = await sessionInfo(ref)
          const zh = zhStatus(ref)
          papers.push({
            name: p.name,
            topic: p.topic,
            files: p.files,
            totalBytes: p.totalBytes,
            sessions: toWire(sessions),
            translation: { busy: zh.busy, hasZh: zh.zh, hasDual: zh.dual },
          })
        }
        json(res, 200, {
          topic: plan.topic,
          papers,
          // 与清单严格一致（清单已含子树；两者相等，任一处漂移都会让确认框说谎）
          papersCount: allPapers.length,
          contentsToken: contents.token,
          extras,
          archive: allPapers.length ? null : extras, // 兼容旧版的无论文目录确认框
          filesCount: plan.filesCount,
          totalBytes: plan.totalBytes,
          hidden: plan.hidden,
          subtopics: plan.subtopics.map((s) => ({ topic: s.topic, papersCount: s.papersCount, filesCount: s.filesCount, totalBytes: s.totalBytes })),
          subtopicsCount: plan.subtopics.length,
          trashRoot: plan.trashRoot,
          notDeleted: plan.notDeleted,
          clearEndpoint: '/api/library/topic/clear',
        })
      } catch (err) {
        if (!libFail(res, err)) throw err
      }
      return
    }

    // 批量清空专题（一次确认、逐篇进回收站、失败即整体回滚）：`confirmName === topic` 是**必需**的
    // （手输专题名确认保留在清空这一步，不放松）。
    // 前置：全部校验完（存在性 / 非空 / 逐篇会话 / 逐篇翻译）才动一个字节；
    // 执行：withInflight（同一专题并发只放一个）+ library-manage.clearTopic（非递归 rmdir）。
    if (sub === '/api/library/topic/clear' && req.method === 'POST') {
      const body = (await readBody(req)) as { topic?: string; name?: string; confirmName?: string; path?: string; archiveToken?: string; contentsToken?: string; includeExtras?: boolean }
      const rawTopic = typeof body.topic === 'string' && body.topic ? body.topic : body.name
      if (typeof rawTopic !== 'string' || rawTopic.length === 0) { badEntry(res, rawTopic); return }
      const topicPath = badTopicPath(res, rawTopic, true)
      if (topicPath === null) return
      if (rejectWritePath(body, res)) return
      if (typeof body.confirmName !== 'string' || body.confirmName.trim() !== topicPath) {
        json(res, 400, { error: '需要 confirmName 与专题名完全一致才允许清空', code: 'confirm-mismatch' })
        return
      }
      await withInflight(`topic\u0000${topicPath}`, res, async () => {
        try {
          // 指定了目录清单时，文件有变化（包括新增论文）就拒绝，绝不降级成逐篇清空。
          if ((body.includeExtras !== undefined && (typeof body.includeExtras !== 'boolean' || !body.contentsToken))
            || (body.archiveToken !== undefined && body.contentsToken !== undefined)) {
            throw new ManageError('bad-request', 400, '请重新查看删除清单')
          }
          if (body.archiveToken !== undefined) {
            const r = archiveTopic(libDir(), topicPath, body.archiveToken)
            dropWorkspaceCache(topicPath)
            json(res, 200, r)
            return
          }
          const plan = planTopicClear(libDir(), topicPath)   // 存在性 404 / 越界 400 / 符号链接专题 400
          if (plan.papersCount === 0 && body.contentsToken === undefined) {
            requireEmptyTopic(planTopicDelete(libDir(), topicPath))
            throw new ManageError('bad-request', 400, '专题已为空，请用删除专题', { clearEndpoint: '/api/library/delete-topic' })
          }
          let detached = 0
          const busyTrans: string[] = []
          // D（评审 D1）：clearTopic 删的是**整棵子树**，占用巡检也必须遍历整棵子树。
          // 旧实现只遍历根层 `plan.papers` ⇒ 子专题里有活跃会话/生成中译文的论文照删不误。
          for (const p of flattenClearPapers(plan)) {
            // 逐篇用**它自己的**专题路径定位（子树清空时根 topic 不再是每篇的父级）
            const ref = resolveLibraryPaper(p.topic, p.name)
            const label = p.topic === plan.topic ? p.name : `${p.topic}/${p.name}`
            if (!(await requireSessionClear(ref, res))) return   // unknown→503 / running→409（同一套 code）
            detached += (await sessionInfo(ref)).total
            if (zhStatus(ref).busy) busyTrans.push(label)
          }
          if (busyTrans.length > 0) {
            throw new ManageError('translation-busy', 409, `以下文献正在生成译文，请等待完成后再清空：${busyTrans.join('、')}`, { papers: busyTrans })
          }
          const confirmation = body.contentsToken === undefined ? undefined
            : { token: body.contentsToken, includeExtras: body.includeExtras === true }
          const r = clearTopic(libDir(), plan.topic, undefined, confirmation)
          dropWorkspaceCache(plan.topic)     // 清掉指向已清空目录（含子树）的工作区缓存
          json(res, 200, { ...r, detachedSessions: detached, archivedSessionsNote: true })
        } catch (err) {
          if (!libFail(res, err)) throw err
        }
      })
      return
    }

    /* ── 回收站：列表 / 恢复 / 彻底删除 / 清空 ─────────────────────────────
       删除只是把文献移进 data/.trash/；这里是界面上看得到、点得动的入口。
       实现全部在 library-manage（listTrash / restoreTrashItem / purgeTrashItem / emptyTrash）：
       条目只认 id（`<包名>` 或 `<包名>/<子目录名>`），原专题与论文名一律以清单 + 磁盘现状为准。
       恢复回来的论文目录与删除前同路径 ⇒ 会话 id（内嵌 topic/name）重新对上，
       历史伴读会话随之回到它名下（会话本体删除时本来就没动）。 */
    if (sub === '/api/library/trash' && req.method === 'GET') {
      try {
        json(res, 200, listTrash(libDir()))
      } catch (err) {
        if (!libFail(res, err)) throw err
      }
      return
    }

    if (sub === '/api/library/trash/restore' && req.method === 'POST') {
      const body = (await readBody(req)) as { id?: unknown }
      try {
        const r = restoreTrashItem(libDir(), body.id)
        // 目录是新建的 ⇒ 指向旧目录的工作区缓存作废，下次建会话时重新注册
        dropWorkspaceCache(r.topic)
        let sessions = { total: 0, running: 0 }
        if (r.kind === 'paper' && r.name !== null) {
          // 与侧栏树同一份口径（GET /api/sessions）：归档的、被顶替的空白会话不算——
          // 提示里说的「N 个历史对话重新挂回」必须和用户接着在树上看到的数量一致。
          const visible = await listPaperSessions({ topic: r.topic, name: r.name })
          sessions = { total: visible.length, running: visible.filter((s) => s.running).length }
        }
        json(res, 200, { ...r, sessions })
      } catch (err) {
        if (!libFail(res, err)) throw err
      }
      return
    }

    // 彻底删除不可恢复：必须由用户在回收站里显式确认（前端走 ConfirmDelete）
    if (sub === '/api/library/trash/purge' && req.method === 'POST') {
      const body = (await readBody(req)) as { id?: unknown }
      try {
        json(res, 200, purgeTrashItem(libDir(), body.id))
      } catch (err) {
        if (!libFail(res, err)) throw err
      }
      return
    }

    // 清空回收站同样不可恢复：confirm=empty-trash 是**必需**的（与迁移的 confirm 栅栏同一口径）
    if (sub === '/api/library/trash/empty' && req.method === 'POST') {
      const body = (await readBody(req)) as { confirm?: unknown }
      if (body.confirm !== 'empty-trash') {
        json(res, 400, { error: '需要 confirm=empty-trash 才允许清空回收站（不可恢复）', code: 'confirm-mismatch' })
        return
      }
      try {
        json(res, 200, emptyTrash(libDir()))
      } catch (err) {
        if (!libFail(res, err)) throw err
      }
      return
    }

    /* ── 存储目录：设置面板的读写口 + 整库搬迁 ──────────────────────────────────
       文献库默认在 ~/.dsh-paper-reader/data（Windows 上落在系统盘 C:）。论文、转录缓存、译文、笔记
       都存进去，C 盘容易被吃满——这里让用户把它指到别的磁盘。规则与实现在 src/storage-config.ts：
         · GET     回显生效位置 / 来源 / 可用性 / 体量。路径本身就是用户要看的东西，不脱敏；
         · DELETE  清掉设置页的覆盖，回落到 profile 的 dataDir / 环境变量 / 默认（不移动、不删除任何文件）；
         · POST check    只校验 + 出预览：确认框里的数字（多少篇、多大、多少会话会脱钩）全部来自这里；
         · POST relocate 执行切换：confirm=relocate-library 是**必需**的栅栏（与布局迁移同一口径）；
         · GET  status   搬迁进度：大库复制要几分钟，设置面板轮询它显示进度。
       任何一条路径都**不会删除原目录的文件**；中途失败时原库与配置一字未动。 */
    const storagePayload = async () => {
      const loc = resolveLibraryDir(config.dataDir)
      const base = baseLibraryDir(config.dataDir)
      const avail = ensureLibraryDir(loc)
      return {
        dir: loc.dir,
        source: loc.source,
        baseDir: base.dir,
        available: avail.ok,
        ...(avail.ok ? {} : { error: avail.error }),
        stats: await libraryStats(loc.dir),
        relocating: relocateState !== null,
      }
    }
    if (sub === '/api/storage' && req.method === 'GET') {
      json(res, 200, await storagePayload())
      return
    }
    if (sub === '/api/storage' && req.method === 'DELETE') {
      if (zoteroImport.running || inflight.has('migrate\u0000library')) {
        json(res, 409, { error: '导入或迁移期间不能切换文献库', code: 'busy' })
        return
      }
      await clearStorageConfig()
      workspaceCache.clear() // 目录换了：工作区缓存里的键全是旧位置的绝对路径
      json(res, 200, { ok: true, ...(await storagePayload()) })
      return
    }
    if (sub === '/api/storage/check' && req.method === 'POST') {
      const body = (await readBody(req)) as { dir?: unknown; migrate?: unknown }
      const migrate = body.migrate === true
      const from = libDir()
      const verdict = checkStorageTarget(body.dir, { from, migrate })
      if (!verdict.ok) {
        json(res, 400, { error: verdict.error, code: verdict.code })
        return
      }
      json(res, 200, {
        ok: true, dir: verdict.target.dir, state: verdict.target.state, migrate, from,
        stats: await libraryStats(from),
        detachedSessions: await detachedSessionCount(from, verdict.target.dir),
      })
      return
    }
    if (sub === '/api/storage/relocate' && req.method === 'POST') {
      const body = (await readBody(req)) as { dir?: unknown; migrate?: unknown; confirm?: unknown }
      if (body.confirm !== 'relocate-library') {
        json(res, 400, { error: '需要 confirm=relocate-library 才允许切换存储目录（请先 POST /api/storage/check 核对预览）', code: 'confirm-mismatch' })
        return
      }
      const migrate = body.migrate === true
      const from = libDir()
      // 执行前重新校验一遍：预览之后盘上的情况可能变了
      const verdict = checkStorageTarget(body.dir, { from, migrate })
      if (!verdict.ok) {
        json(res, 400, { error: verdict.error, code: verdict.code })
        return
      }
      await withInflight('migrate\u0000library', res, async () => {
        try {
          // 与布局迁移同口径的 busy 门：复制期间不允许有删除/改名/转录/译文在飞
          // （withInflight 已经把本次的键放进去，所以是「除自己之外还有在途操作」）
          if (inflight.size > 1) {
            throw new ManageError('busy', 409, '有删除/重命名/迁移操作正在进行，请稍后再切换存储目录', {})
          }
          if (migrate) {
            const transcribing = [...activeTranscribes].map((k) => k.split('\u0000').join('/'))
            const translating = translationBusyPapers()
            const busy = [...transcribing, ...translating]
            if (busy.length > 0) {
              throw new ManageError('busy', 409, `有文献正在转录/生成译文，请等待完成后再迁移：${busy.slice(0, 3).join('、')}${busy.length > 3 ? ' 等' : ''}`, { papers: busy })
            }
          }
          const detached = await detachedSessionCount(from, verdict.target.dir)
          relocateState = { phase: 'copy', files: 0, totalFiles: 0, bytes: 0, totalBytes: 0, current: '' }
          let r
          try {
            r = await relocateLibrary({ from, to: verdict.target.dir, migrate, onProgress: (p) => { relocateState = p } })
          } finally {
            relocateState = null
          }
          workspaceCache.clear() // 目录换了：会话按新目录重新注册工作区
          json(res, 200, { ...r, detachedSessions: detached })
        } catch (err) {
          if (err instanceof RelocateError) {
            json(res, 500, { error: err.message, code: err.code })
            return
          }
          if (!libFail(res, err)) throw err
        }
      })
      return
    }
    if (sub === '/api/storage/status' && req.method === 'GET') {
      json(res, 200, relocateState ? { busy: true, ...relocateState } : { busy: false })
      return
    }

    /* ── 布局迁移（旧平铺 → 按论文分文件夹）：方案 §B1.2 的只读预检 + 显式执行 + 回滚 ──
       铁律：默认**只读**；执行必须带 confirm=migrate-library（UI/CLI 先让人核对干跑报告）；
       回滚日志必须在我们的 migration-logs 目录内（不认任意路径，防被当成任意文件读写口）。 */
    if (sub === '/api/library/migrate-plan' && req.method === 'GET') {
      try {
        const plan = planMigration(libDir())
        json(res, 200, { ok: true, plan, report: formatMigrationReport(plan) })
      } catch (err) {
        if (!libFail(res, err)) throw err
      }
      return
    }

    if (sub === '/api/library/migrate' && req.method === 'POST') {
      const body = (await readBody(req)) as { confirm?: string }
      if (body.confirm !== 'migrate-library') {
        json(res, 400, { error: '需要 confirm=migrate-library 才允许执行迁移（请先 GET /api/library/migrate-plan 人工核对报告）', code: 'confirm-mismatch' })
        return
      }
      await withInflight('migrate\u0000library', res, async () => {
        try {
          // E3（评审 E）：迁移会搬动全库文件，与 delete/rename 同口径——对**在飞转录/译文**加 busy 门。
          // 旧实现直接开跑：正在转录的临时产物会被当成论文产物复制/删除，正在翻译的论文也可能被搬走。
          const transcribing = [...activeTranscribes].map((k) => k.split('\u0000').join('/'))
          const translating = translationBusyPapers()
          const busy = [...transcribing, ...translating]
          if (busy.length > 0) {
            throw new ManageError('busy', 409, `有文献正在转录/生成译文，请等待完成后再执行迁移：${busy.slice(0, 3).join('、')}${busy.length > 3 ? ' 等' : ''}`, { papers: busy })
          }
          // E3：用异步执行体（每复制/删除一个文件让出事件循环），大库迁移期间 PDF 流 / SSE / 读接口仍可响应。
          const r = await runMigrationAsync(libDir())
          json(res, 200, r)
        } catch (err) {
          if (err instanceof MigrationAborted) {
            json(res, 409, { ...err.detail, error: err.message, code: err.code })
            return
          }
          if (err instanceof MigrationError) {
            json(res, 409, { error: err.message, code: err.code })
            return
          }
          if (!libFail(res, err)) throw err
        }
      })
      return
    }

    if (sub === '/api/library/migrate-rollback' && req.method === 'POST') {
      const body = (await readBody(req)) as { confirm?: string; logPath?: string }
      if (body.confirm !== 'rollback-library') {
        json(res, 400, { error: '需要 confirm=rollback-library 才允许回滚', code: 'confirm-mismatch' })
        return
      }
      const logDir = migrationLogDir()
      const logPath = body.logPath?.trim() || lastMigrationLog()
      if (!logPath) {
        json(res, 400, { error: '没有可用的迁移日志（请在 body 里给 logPath）', code: 'bad-request' })
        return
      }
      // G（评审 G 次级）：旧判断用裸 `startsWith`（没有路径分隔符）——`<logDir>-evil/x.jsonl` 会被
      // `<logDir>` 前缀误判通过（`/a/bc` 冒充 `/a/b` 的子路径）。用 relative 判定：必须在目录**内部**。
      const relLog = relative(resolve(logDir), resolve(logPath))
      if (!relLog || relLog === '..' || relLog.startsWith('..' + sep) || isAbsolute(relLog)) {
        json(res, 400, { error: 'logPath 必须是迁移日志目录内的文件', code: 'escape-rejected' })
        return
      }
      await withInflight('migrate\u0000library', res, async () => {
        try {
          const r = rollbackMigration(libDir(), logPath)
          json(res, 200, r)
        } catch (err) {
          // E1：坏行/不可读日志是 MigrationError（带 migrate-log-* 机器码）。必须**如实**回答，
          // 不能落到 fsError 的「系统错误，请稍后重试」把行号/原因吞掉（那又成了「假成功」的变体）。
          if (err instanceof MigrationError) {
            json(res, 409, { error: err.message, code: err.code })
            return
          }
          if (!libFail(res, err)) throw err
        }
      })
      return
    }

    // 公式索引：MinerU content_list 的 equation 块（LaTeX + bbox），供阅读器画热区/列表面板
    if (sub === '/api/formulas' && req.method === 'GET') {
      const ref = locate(url) // 只读路径，沿用 path/topic/name 三种定位
      json(res, 200, await readFormulaIndex(ref))
      return
    }
    
    /* ── 笔记（每篇一个 <论文>.notes.json，与 .txt/.study.json 同目录）──────────────
   读只读、写要过写路径边界；笔记是用户数据，格式错误只回 400 + 可读中文文案。
   笔记文件不存在 → 返回空列表（而不是 404）：新论文天然没有笔记，阅读器不必特判。 */
    if (sub === '/api/notes' && req.method === 'GET') {
      // 笔记只认 topic + name（与写路由同一口径）：不接受 path 直指任意文件，
      // 否则用户数据可以被一个 URL 参数带到库外。其余读路由的 404 语义保持不变。
      const u = new URL(url)
      u.searchParams.delete('path')
      const ref = locate(u)
      let warning: string | undefined
      const file = await readNotes(ref.pdfPath, message => { warning = message })
      json(res, 200, { ...file, warning })
      return
    }
    if (sub === '/api/notes' && req.method === 'POST') {
      const rawBody = await readBody(req)
      if (!(typeof rawBody === 'object' && rawBody !== null)) {
        json(res, 400, { error: '非法请求体', code: 'bad-request' })
        return
      }
      const body = rawBody as {
        topic?: string
        name?: string
        action?: string
        id?: string
        note?: unknown
        expectedUpdated?: unknown
        path?: unknown
      }
      try {
        if (typeof body.topic !== 'string' || !body.topic || typeof body.name !== 'string' || !body.name) {
          json(res, 400, { error: '缺少 topic / name', code: 'bad-request' })
          return
        }
        // 写路径只认 topic + name：显式拒绝 path（与删除/重命名路由同一形态）
        if (rejectWritePath(body, res)) return
        const ref = locateForWrite({ topic: body.topic, name: body.name })
        await saveAnnotation(ref, res, () => body.action === 'delete'
          ? deleteNote(ref.pdfPath, body.id, body.expectedUpdated)
          : upsertNote(ref.pdfPath, body.note, body.expectedUpdated))
      } catch (err) {
        if (isNoteError(err)) {
          json(res, 400, { error: err.message, code: err.code })
          return
        }
        if (!manageFail(res, err)) throw err
      }
      return
    }


    /* ── 高亮（每篇一个 <论文>.highlights.json，与笔记同一套口径）──────────────────
       划词铺色 + 可选批注；与笔记**分文件**存（理由见 src/highlights.ts）。
       读只读、写要过写路径边界；高亮是用户数据，格式错误只回 400 + 可读中文文案。
       文件不存在 → 空列表（新论文天然没有高亮，阅读器不必特判）。 */
    if (sub === '/api/highlights' && req.method === 'GET') {
      // 与笔记同口径：只认 topic + name，不接受 path 直指任意文件
      const u = new URL(url)
      u.searchParams.delete('path')
      const ref = locate(u)
      let warning: string | undefined
      const file = await readHighlights(ref.pdfPath, message => { warning = message })
      json(res, 200, { ...file, warning })
      return
    }
    if (sub === '/api/highlights' && req.method === 'POST') {
      const rawBody = await readBody(req)
      if (!(typeof rawBody === 'object' && rawBody !== null)) {
        json(res, 400, { error: '非法请求体', code: 'bad-request' })
        return
      }
      const body = rawBody as {
        topic?: string
        name?: string
        action?: string
        id?: string
        highlight?: unknown
        expectedUpdated?: unknown
        path?: unknown
      }
      try {
        if (typeof body.topic !== 'string' || !body.topic || typeof body.name !== 'string' || !body.name) {
          json(res, 400, { error: '缺少 topic / name', code: 'bad-request' })
          return
        }
        if (rejectWritePath(body, res)) return
        const ref = locateForWrite({ topic: body.topic, name: body.name })
        await saveAnnotation(ref, res, () => body.action === 'delete'
          ? deleteHighlight(ref.pdfPath, body.id, body.expectedUpdated)
          : upsertHighlight(ref.pdfPath, body.highlight, body.expectedUpdated))
      } catch (err) {
        if (isHighlightError(err)) {
          json(res, 400, { error: err.message, code: err.code })
          return
        }
        if (!manageFail(res, err)) throw err
      }
      return
    }

    /* ── 划词翻译（公式保留，契约 docs/selection-translate-requirements.md §3.9）─────
       客户端只送「按页 + 按 display 归属切好的 chunk」；行内公式的还原（选区文本 ↔ MinerU
       text 块对齐）在服务端做，所以请求体里**没有任何矩形/bbox/pageSize**。
       本接口只读（不写盘）⇒ 定位沿用 /api/formulas 的读路径语义，不做写路径边界。
       API key 只存在于本进程：请求体只有 model（客户端从 /api/zh 拿到的 apiKeyHint 仅用于展示），
       响应体与错误文案一律不带 key。 */
    if (sub === '/api/translate-selection' && req.method === 'POST') {
      const body = (await readBody(req)) as { topic?: unknown; name?: unknown; path?: unknown; chunks?: unknown }
      const bad = (msg: string, code = 'bad-request') => json(res, 400, { error: msg, code })

      if (!Array.isArray(body.chunks)) return bad('chunks 必须是数组')
      if (body.chunks.length < 1 || body.chunks.length > MAX_CHUNKS) {
        return bad(`chunks 数量必须在 1~${MAX_CHUNKS} 之间（收到 ${body.chunks.length}）`, 'too-large')
      }
      const chunks: TranslateChunk[] = []
      let total = 0
      for (const raw of body.chunks) {
        if (typeof raw !== 'object' || raw === null) return bad('chunks 的每一项必须是对象')
        const c = raw as { page?: unknown; kind?: unknown; text?: unknown; latex?: unknown }
        const page = c.page
        if (typeof page !== 'number' || !Number.isInteger(page) || page < 1) return bad('chunk.page 必须是 ≥1 的整数')
        const text = typeof c.text === 'string' ? c.text : ''
        const latex = typeof c.latex === 'string' ? c.latex : ''
        if (c.kind === 'formula') {
          if (!latex) return bad('formula chunk 的 latex 不能为空')
          if (latex.length > MAX_LATEX_CHARS) return bad(`latex 超过 ${MAX_LATEX_CHARS} 字符`, 'too-large')
          total += latex.length
          chunks.push({ page, kind: 'formula', latex })
          continue
        }
        if (c.kind !== 'text') return bad("chunk.kind 必须为 'text' 或 'formula'")
        if (text.length > MAX_TEXT_CHARS) return bad(`text 超过 ${MAX_TEXT_CHARS} 字符`, 'too-large')
        total += text.length
        chunks.push({ page, kind: 'text', text })
      }
      if (total === 0) return bad('选区为空')
      if (total > MAX_TOTAL_CHARS) return bad(`选区总长超过 ${MAX_TOTAL_CHARS} 字符`, 'too-large')

      let ref: PaperRef
      try {
        const args: { path?: string; topic?: string; name?: string } = {}
        if (typeof body.path === 'string' && body.path) args.path = body.path
        else {
          if (typeof body.topic !== 'string' || typeof body.name !== 'string' || !body.topic || !body.name) {
            return bad('必须提供 topic + name（或 path）')
          }
          args.topic = body.topic
          args.name = body.name
        }
        ref = resolvePaper(libDir(), args)
      } catch {
        throw notFound('文献不存在（划词翻译需要先能定位到该文献）')
      }

      const { endpoint, source } = await resolveTranslation(config.translate)
      if (source === 'none') {
        json(res, 503, { error: '未配置翻译端点：在阅读器里点 ⚙ 填写（OpenAI 兼容端点即可）', code: 'no-endpoint' })
        return
      }
      const index = await readTextBlockIndex(ref)
      const asm = assembleSource(chunks, index)
      // OpenCode Go：同一篇论文的划词翻译共用一个稳定会话 ID（与整篇译文同一 scope）
      const ocSession = isOpenCodeEndpoint(endpoint.baseUrl)
        ? await openCodeSessionId(`paper:${ref.topic}/${ref.name}`)
        : ''
      try {
        let r
        const thinking = (await readTranslateEndpointStore()).options.thinking ?? 'off'
        if (source === 'harness') {
          const selected = harnessModel()
          if (!selected) throw new SelectionTranslateError('no-endpoint', 503, 'Harness 当前模型不可用，请先在 Harness 模型设置中选择模型')
          // 划词翻译只跟随本次请求开始时的选择；临时端口与 token 在请求结束立即销毁。
          const bridge = await openHarnessTranslationBridge(llm!, selected, thinking)
          try { r = await translateSelection(bridge.endpoint, asm.source, { thinking, harnessProvider: selected.provider }) }
          finally { await bridge.close() }
        } else {
          r = await translateSelection(endpoint, asm.source, ocSession ? { thinking, openCodeSessionId: ocSession } : { thinking })
        }
        json(res, 200, {
          translation: r.translation,
          model: r.model,
          cached: r.cached,
          formulaTotal: r.formulaTotal,
          formulaKept: r.formulaKept,
          formulaLost: r.formulaLost,
          formulaApplied: asm.applied,
          formulaSkipped: asm.skipped,
          formulaStatus: formulaStatusOf(asm),
          hasBlockIndex: asm.hasBlockIndex,
          ms: r.ms,
        })
      } catch (err) {
        if (!(err instanceof SelectionTranslateError)) throw err
        json(res, err.status, {
          error: err.message,
          code: err.code,
          ...(err.upstreamStatus !== null ? { upstreamStatus: err.upstreamStatus } : {}),
        })
      }
      return
    }

    // 新建伴读会话（会话N+1）。最新可见会话还是空白草稿时直接复用它——
    // 连点「新建」不再堆积空会话（毫无意义的点击什么都不存）。
    // n 用全量扫描分配（含归档/空白），绝不与磁盘上已有目录撞号。
    if (sub === '/api/sessions/new' && req.method === 'POST') {
      const body = (await readBody(req)) as { topic?: string; name?: string }
      const ref = resolvePaper(libDir(), body)
      json(res, 200, { ok: true, ...await selectPaperSession(ref, undefined, 'new') })
      return
    }

    // 归档空白草稿（切换会话时客户端后台调用）：只接受该文献的空白会话，内容会话绝不归档
    if (sub === '/api/sessions/archive' && req.method === 'POST') {
      const body = (await readBody(req)) as { sessionId?: string; topic?: string; name?: string }
      const sessionId = body.sessionId ?? ''
      const ref = resolvePaper(libDir(), body)
      if (!sessionPrefixes(ref).some(pre => sessionId === pre || sessionId.startsWith(pre + '-'))) {
        json(res, 400, { error: '会话不属于该文献' })
        return
      }
      if (!workspaceRegistry) {
        json(res, 503, { error: 'workspaceRegistry 服务不可用' })
        return
      }
      const sessions = await listPaperSessions(ref)
      const target = sessions.find((s) => s.sessionId === sessionId)
      if (!target || !target.blank || target.running) {
        json(res, 409, { error: '只允许归档无内容的空白会话' })
        return
      }
      await workspaceRegistry.archiveSession(sessionId)
      json(res, 200, { ok: true })
      return
    }

    if (sub === '/api/paper' && req.method === 'GET') {
      const sourceId = libraryId(libDir())
      const ref = locate(url)
      const t = await readTranscript(ref)
      // 引用模式：PDF 在 Zotero 里，按需解析（惰性模式第一次会顺手复制进库）
      const physical = await ensurePaperPdf(ref)
      const st = await stat(physical)
      json(res, 200, {
        topic: ref.topic,
        name: ref.name,
        libraryId: sourceId,
        pdfPath: physical,
        pdfBytes: st.size,
        hasTranscript: t !== null,
        chars: t?.text.length ?? 0,
        hasPageIndex: (t?.pages?.length ?? 0) > 0,
        pageCount: t?.pageCount || null,
      })
      return
    }

    if (sub === '/api/pdf' && req.method === 'GET') {
      const ref = locate(url)
      const variant = url.searchParams.get('variant')
      const requestedVersion = url.searchParams.get('version')
      let pdfPath: string
      try {
        // 原文走引用解析（Zotero 里的真实文件 / 惰性落地）；译文变体永远在文献库里
        pdfPath = variant ? pdfVariantPath(ref, variant, requestedVersion) : await ensurePaperPdf(ref)
      } catch (err) {
        if (!variant) throw err
        json(res, 404, { error: err instanceof Error ? err.message : String(err), code: 'version-not-found' })
        return
      }
      const versions = variant ? listTranslationVersions(ref) : null
      const versionTag = variant ? requestedVersion || versions?.activeId || 'none' : 'orig'
      const revision = versions?.versions.find(v => v.id === versionTag)?.revision
      const st = await stat(pdfPath) // 变体不存在时 404/500 由外层兜底
      // ETag = 版本指针 + 文件 mtime+size：切换版本时即使大小/时间相同也不会误用旧缓存。
      const etag = `"${versionTag}${revision ? `-r${revision}` : ''}-${Math.trunc(st.mtimeMs).toString(16)}-${st.size.toString(16)}"`
      const cacheHeaders: Record<string, string> = {
        etag,
        'last-modified': st.mtime.toUTCString(),
        'cache-control': 'private, max-age=0, must-revalidate',
      }
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, cacheHeaders)
        res.end()
        return
      }
      // download=1 → 附件下载（导出译文/原文）；文件名即磁盘名 <名>.pdf / -zh.pdf / -dual.pdf
      const headers: Record<string, string | number> = {
        'content-type': 'application/pdf',
        'content-length': st.size,
        ...cacheHeaders,
      }
      if (url.searchParams.get('download') === '1') {
        // 归档文件内部统一叫 zh.pdf/dual.pdf；导出仍使用用户熟悉的 <论文>-zh.pdf 命名。
        const name = variant ? `${ref.name}-${variant}.pdf` : basename(ref.pdfPath)
        headers['content-disposition'] =
          `attachment; filename="paper.pdf"; filename*=UTF-8''${encodeURIComponent(name)}`
      }
      res.writeHead(200, headers)
      // pipeline：读流出错（stat 之后文件被删/不可读）时销毁响应，而不是抛出未捕获的 error 事件。
      pipeline(createReadStream(pdfPath), res, () => {})
      return
    }

    // ── Zotero 文献目录（只读本地 API）─────────────────────────────────
    // 只在用户显式操作时发请求（打开设置卡片不探测）：本插件默认不碰 Zotero。
    // 导入方式配置：reference（默认，只引用不复制）/ lazy（首次打开复制）/ copy（导入即复制）
    if (sub === '/api/zotero/config' && req.method === 'GET') {
      json(res, 200, await readZoteroConfig())
      return
    }
    if (sub === '/api/zotero/config' && req.method === 'POST') {
      try {
        const body = (await readBody(req)) as { importMode?: unknown }
        const cfg = await writeZoteroConfig(body)
        json(res, 200, { ok: true, config: cfg })
      } catch (err) {
        json(res, 400, { error: err instanceof Error ? err.message : String(err) })
      }
      return
    }
    if (sub === '/api/zotero/status' && req.method === 'GET') {
      json(res, 200, await probeZotero())
      return
    }
    if (sub === '/api/zotero/collections' && req.method === 'GET') {
      try {
        const status = await probeZotero()
        if (!status.available) {
          // 403 = 本地 API 开关没开（可操作提示在 error 里）；其余 = Zotero 没开/异常
          json(res, status.code === 'local-api-disabled' ? 403 : 503, status)
          return
        }
        json(res, 200, { version: status.version, collections: await listCollections() })
      } catch (err) {
        const code = err instanceof ZoteroError ? err.code : 'http-error'
        json(res, err instanceof ZoteroError && err.status === 403 ? 403 : 502, {
          error: err instanceof Error ? err.message : String(err),
          code,
        })
      }
      return
    }
    if (sub === '/api/zotero/import' && req.method === 'GET') {
      json(res, 200, zoteroImport)
      return
    }
    if (sub === '/api/zotero/import' && req.method === 'POST') {
      const body = (await readBody(req)) as { collections?: unknown; includeUnfiled?: unknown; includeDetails?: unknown } | null
      // 读取请求体会让出执行权，必须在它之后检查并立即占用任务槽。
      if (zoteroImport.running) {
        json(res, 409, { error: '已有 Zotero 导入任务在进行中', code: 'busy' })
        return
      }
      if (!body || !Array.isArray(body.collections) || body.collections.some((k) => typeof k !== 'string' || !k.trim()) ||
          (!body.collections.length && body.includeUnfiled !== true)) {
        json(res, 400, { error: '请至少选择一个 Zotero 集合或勾选未分类条目', code: 'bad-request' })
        return
      }
      const collections = body.collections as string[]
      const includeUnfiled = body.includeUnfiled === true
      if (inflight.has('migrate\u0000library')) {
        json(res, 409, { error: '请等待文献库迁移完成后再导入', code: 'busy' })
        return
      }
      const location = resolveLibraryDir(config.dataDir)
      const available = ensureLibraryDir(location)
      if (!available.ok) {
        json(res, 409, { error: available.error, code: 'storage-unavailable' })
        return
      }
      const root = location.dir
      // 判重与 upload 同口径：同名论文目录 / 同层旧平铺 PDF 都算「已存在」。
      const existsPaper = (topicPath: string, paperName: string): boolean => {
        const topicDir = join(root, ...topicPath.split('/').filter(Boolean))
        return existsSync(join(topicDir, paperName)) || existsSync(join(topicDir, `${paperName}.pdf`))
      }
      const initial: ZoteroImportState = { running: true, phase: 'collect', total: 0, done: 0, startedAt: Date.now() }
      zoteroImport = initial
      void (async () => {
        try {
          const cfg = await readZoteroConfig()
          const result = await importFromZotero({
            rootDir: root,
            // 导入方式来自设置（默认 reference：只引用 Zotero 文件，不复制）
            mode: cfg.importMode,
            collections,
            includeUnfiled,
            includeDetails: body.includeDetails === true,
            existsPaper,
            onProgress: (p) => {
              zoteroImport = {
                ...zoteroImport,
                phase: p.phase,
                total: p.total,
                done: p.done,
                ...(p.current ? { current: p.current } : {}),
              }
            },
          })
          zoteroImport = {
            running: false,
            phase: 'done',
            total: result.imported.length + result.skipped.length + result.errors.length,
            done: result.imported.length + result.skipped.length + result.errors.length,
            imported: result.imported.length,
            skipped: result.skipped,
            errors: result.errors,
            finishedAt: Date.now(),
          }
        } catch (err) {
          zoteroImport = {
            running: false,
            phase: 'error',
            code: err instanceof ZoteroError ? err.code : 'http-error',
            error: err instanceof Error ? err.message : String(err),
            imported: 0,
            skipped: [],
            errors: [],
            finishedAt: Date.now(),
          }
        }
      })()
      json(res, 200, { started: true, job: initial })
      return
    }

    // 中文版状态：zh=纯中文 dual=中英对照 busy=翻译中。
    // 顺带返回生效端点的脱敏信息，让 UI 能回答「正在用哪个模型/key 翻」——key 只给掩码。
    if (sub === '/api/zh' && req.method === 'GET') {
      const { endpoint, source } = await resolveTranslation(config.translate)
      const followed = source === 'harness' ? harnessModel() : null
      json(res, 200, {
        ...zhStatus(locate(url)),
        supportsPool: true,
        model: followed?.model ?? endpoint.model ?? null,
        provider: followed?.providerName ?? null,
        apiKeyHint: source === 'harness' ? '由 Harness 管理' : endpoint.apiKey ? maskApiKey(endpoint.apiKey) : null,
        endpointSource: source,
      })
      return
    }

    if (sub === '/api/zh/alignment' && req.method === 'GET') {
      const ref = locate(url)
      const version = url.searchParams.get('version') || ''
      const pairs = await alignmentPage(ref, version, Number(url.searchParams.get('page')), Number(url.searchParams.get('total')))
      json(res, 200, { pairs })
      return
    }

    if (sub === '/api/zh/repair/pdf' && req.method === 'GET') {
      // Only expose the current candidate of this paper. Never accept a client file path.
      try {
        const q = url.searchParams
        const job = Repair.get(q.get('id') || '',libDir(),locate(url))
        const path = job.candidate(q.get('draft') || '',q.get('variant') || 'zh')
        const size = (await stat(path)).size
        const headers = {'content-type':'application/pdf','cache-control':'private, no-store',
          'accept-ranges':'bytes','x-content-type-options':'nosniff'}
        const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/)
        const start = range ? Number(range[1]) : 0
        const end = range?.[2] ? Math.min(size-1,Number(range[2])) : size-1
        if (start>end || start>=size) {
          res.writeHead(416,{'content-range':'bytes */'+size})
          res.end()
          return
        }
        res.writeHead(range ? 206 : 200,{...headers,'content-length':end-start+1,
          ...(range ? {'content-range':`bytes ${start}-${end}/${size}`} : {})})
        pipeline(createReadStream(path,{start,end}),res,()=>{})
      } catch { json(res,409,{error:'预览已过期，请重新框选'}) }
      return
    }

    if (sub === '/api/zh/repair' && req.method === 'POST') {
      const body = await readBody(req, 65536) as {
        topic:string; name:string; action:string; id:string; draft:string; next:string; page:number; box:number[]
        version:string; undoId:string; text:string; factor:number; mode:string; confirm:string; endpointId?:string; others?:number[]; start:number
      }
      try {
        const root = libDir()
        if (body.action === 'close') {
          await Repair.release(body.id,root,body)
          json(res,200,{ok:true})
          return
        }
        const ref = locateForWrite({topic:body.topic,name:body.name})
        if (body.action === 'open') {
          ref.pdfSource = await ensurePaperPdf(ref)
          json(res,200,await Repair.open(root,ref,body))
          return
        }
        if (body.action === 'undo-info') {
          json(res,200,{undoId:repairUndoHandle(ref,body.version)})
          return
        }
        if (body.action === 'undo') {
          json(res,200,await Repair.undo(ref,body.version,body.undoId))
          return
        }
        const job = Repair.get(body.id,root,ref)
        if (body.action === 'status') json(res,200,job.status())
        else if (body.action === 'preview') json(res,200,job.preview(body.draft))
        else if (body.action === 'select') json(res,200,job.select(body.draft,body.next))
        else if (body.action === 'scan') json(res,200,await job.scan(body.start))
        else if (body.action === 'code') json(res,200,await job.restoreCode(body.draft))
        else if (body.action === 'formula') json(res,200,await job.restoreFormula(body.draft))
        else if (body.action === 'edit') json(res,200,await job.edit(body.text,body.factor,'本地调整',body.others))
        else if (body.action === 'apply' && body.confirm==='publish-preview') json(res,200,await job.apply(body.draft))
        else if (body.action === 'page' && (body.mode==='reflow' || (body.mode==='retry' && body.confirm==='send-one-page'))) {
          ref.pdfSource = await ensurePaperPdf(ref)
          json(res,200,await repairPage(job,ref,root,body.mode,body.endpointId))
        } else json(res,400,{error:'需要确认操作'})
      } catch(err) { json(res,409,{error:readableError(err)}) }
      return
    }

    if (sub === '/api/zh/versions' && req.method === 'GET') {
      const ref = locate(url)
      json(res, 200, { ...listTranslationVersions(ref), busy: zhStatus(ref).busy, pageSelection: true })
      return
    }

    if (sub === '/api/zh/versions/activate' && req.method === 'POST') {
      const body = (await readBody(req)) as { topic?: string; name?: string; path?: string; id?: string }
      const ref = locateForWrite(body)
      try {
        const state = await activateTranslationVersion(ref, String(body.id ?? ''))
        json(res, 200, { ok: true, ...state })
      } catch (err) {
        json(res, 409, { error: err instanceof Error ? err.message : String(err), code: 'version-activate-failed' })
      }
      return
    }

    if (sub === '/api/zh/versions/delete' && req.method === 'POST') {
      const body = (await readBody(req)) as { topic?: string; name?: string; path?: string; id?: string }
      const ref = locateForWrite(body)
      try {
        const state = await deleteTranslationVersion(ref, String(body.id ?? ''))
        json(res, 200, { ok: true, ...state })
      } catch (err) {
        json(res, 409, { error: err instanceof Error ? err.message : String(err), code: 'version-delete-failed' })
      }
      return
    }

    // Queue lifetime follows the host. Do not launch paid requests on browser refresh or app restart.
    if (sub === '/api/zh/queue' && req.method === 'POST') {
      const input = await readBody(req) as { action?: string; libraryId?: string; papers?: BatchPaper[]; endpointId?: string; model?: string }
      const dir = libDir()
      const library = libraryId(dir)
      if (input.libraryId !== library) {
        json(res, 409, { error: '文献库已切换，请刷新后重试' })
        return
      }
      if (input.action === 'summary') {
        json(res, 200, translationActivity.summary(dir, queue.list(library)))
        return
      }
      const papers = input.papers ?? []
      if (!Array.isArray(papers) || papers.length > 1000 ||
          papers.some(p => typeof p?.topic !== 'string' || typeof p.name !== 'string' || !p.name)) {
        json(res, 400, { error: '请一次选择不超过 1000 篇文献' })
        return
      }
      let added = 0
      let available: BatchPaper[] | undefined
      if (input.action === 'list' || input.action === 'add') {
        const catalog = catalogIndex(librarySnapshot(dir).papers)
        const key = (p: BatchPaper) => JSON.stringify([p.topic, p.name])
        const choices = new Map(catalog.filter(p => {
          if (p.entryOnly || p.catalogError) return false
          const st = zhStatus(p)
          return !st.busy && !st.zh && !st.dual
        }).map(p => [key(p), p]))
        available = [...choices.values()].map(({ topic, name }) => ({ topic, name }))
        if (input.action === 'add') {
          const id = input.endpointId
          if (!id || typeof id !== 'string') { json(res, 400, { error: '请选择翻译模型' }); return }
          const { endpoint, source } = await resolveTranslation(config.translate, undefined, id)
          const followed = source === 'harness' ? harnessModel() : null
          const model = followed?.model ?? endpoint.model
          if (source === 'none' || !model || model !== input.model) {
            json(res, 409, { error: '模型不可用或已变更，请重新打开批量翻译' })
            return
          }
          const jobs = papers.flatMap(p => {
            const paper = choices.get(key(p))
            if (!paper) return []
            const { topic, name, pdfPath } = paper
            const fingerprint = batchFingerprint(pdfPath, source, endpoint.baseUrl, followed?.providerName)
            return [batchJob({ library, topic, name, model, id, fingerprint })]
          })
          added = queue.add(jobs)
        }
      } else if (input.action === 'pause' || input.action === 'resume') queue.pause(input.action === 'pause', library)
      else if (input.action === 'reorder') {
        if (!queue.reorder(library, papers)) { json(res, 409, { error: '队列已变化，请刷新后再排序' }); return }
      }
      else if (input.action === 'clear') queue.remove(library)
      else if (input.action === 'remove' && papers[0]) queue.remove(library, papers[0])
      else if (input.action !== 'status') { json(res, 400, { error: '未知的队列操作' }); return }
      const state = queue.list(library)
      const running = state.rows.find(r => r.state === 'running')
      let phase: string | undefined
      if (running) {
        try { phase = zhStatus(locateForWrite(running)).phase } catch { /* moved */ }
      }
      const active = translationActivity.summary(dir, state).running.map(row => {
        try {
          const pool = translationPool(locateForWrite(row))
          if (!pool) return row
          const stats = pool.stats as { lanes?: { model?: string; disabled?: boolean; active?: number }[] } | null
          const lanes = stats?.lanes?.map(l => ({ model: l.model || pool.model, disabled: !!l.disabled, active: l.active }))
          return { ...row, model: pool.model, lanes }
        } catch { return row }
      })
      json(res, 200, { ...state, phase, active, available, added })
      return
    }


    // 启动后台翻译（幂等；force=true 为新建候选版本，成功后自动切换，绝不先删当前版本）。
    if (sub === '/api/zh/generate' && req.method === 'POST') {
      const body = (await readBody(req, 1024 * 1024)) as { topic?: string; name?: string; path?: string; force?: boolean; endpointId?: string; pool?: unknown; selection?: unknown }
      let ref: PaperRef
      try {
        // 同样写盘（<文献>-zh.pdf 落在 PDF 旁边）→ 与 transcribe 同一套 path 边界约束
        ref = locateForWrite(body)
      } catch (err) {
        if (manageFail(res, err)) return
        throw err
      }
      let selection: PageSelection | undefined
      if (body.selection !== undefined) {
        try { selection = validateSelection(body.selection, listTranslationVersions(ref)) }
        catch (err) {
          json(res, 400, { started: false, error: (err as Error).message, reason: (err as Error).message })
          return
        }
      }
      // Offline reflow must not create a provider bridge, load credentials into the worker or accept extra lanes.
      if (selection?.mode === 'reflow') {
        ref.pdfSource = await ensurePaperPdf(ref)
        const offline = { model: 'offline', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'offline' }
        const result = await restartTranslation(ref, libDir(), offline, {}, (await readTranslateEndpointStore()).options, { selection })
        json(res, result.started ? 200 : 409, result)
        return
      }
      const { endpoint, source } = await resolveTranslation(config.translate, undefined, body.endpointId)
      if (body.endpointId && source === 'none') {
        json(res, 400, { error: '所选翻译端点不存在或配置不完整，请重新选择', code: 'endpoint-not-found' })
        return
      }
      if (body.endpointId && source !== 'none') await selectTranslateEndpoint(body.endpointId)
      const followed = source === 'harness' ? harnessModel() : null
      if (source === 'harness' && !followed) {
        json(res, 503, { error: 'Harness 当前模型不可用，请先在 Harness 模型设置中选择模型', code: 'no-endpoint' })
        return
      }
      const storeForPool = await readTranslateEndpointStore()
      const primary = body.endpointId ?? (source === 'file' ? storeForPool.activeId ?? source : source)
      let entries
      try { entries = poolEntries(body.pool ?? [], primary, storeForPool.endpoints) }
      catch { json(res, 400, { error: '请检查附加模型及并发配置' }); return }
      const bridge = followed ? await openHarnessTranslationBridge(llm!, followed, storeForPool.options.thinking) : null
      const hooks = bridge ? { onFinish: bridge.close } : {}
      const runOptions = storeForPool.options
      try {
        // 引用模式：babeldoc 的输入是 Zotero 里的真实 PDF（产物仍写文献库）。
        // 惰性模式在这里完成首次复制 —— 用户点「翻译」也算首次真正使用。
        ref.pdfSource = await ensurePaperPdf(ref)
        // 整篇 PDF 在任务开始时固定 provider/model；运行期间换 Harness 模型不会把任务切成两套模型。
        const versionMeta = {
          provider: followed?.providerName ?? (source === 'harness' ? 'Harness' : null),
          endpointId: primary, pool: entries, ...(selection ? { selection } : {}),
        }
        const endpointForRun = bridge?.endpoint ?? endpoint
        const r = body.force || selection?.versionId
          ? await restartTranslation(ref, libDir(), endpointForRun, hooks, runOptions, versionMeta)
          : await startTranslation(ref, libDir(), endpointForRun, hooks, runOptions, versionMeta)
        if (!r.started) await bridge?.close()
        json(res, r.started ? 200 : 409, r)
      } catch (err) {
        await bridge?.close()
        throw err
      }
      return
    }

    if (sub === '/api/zh/pool' && req.method === 'POST') {
      const body = (await readBody(req)) as { topic?: string; name?: string; path?: string; job?: string; revision?: string; entries?: unknown }
      try {
        const ref = locateForWrite(body)
        const pool = translationPool(ref)
        if (!pool) { json(res, 409, { error: '此文献没有正在翻译的任务' }); return }
        if (body.entries !== undefined) {
          if (body.job !== pool.id || typeof body.revision !== 'string') { json(res, 409, { error: '任务已变更，请重新打开模型池' }); return }
          const store = await readTranslateEndpointStore()
          await pool.update(poolEntries(body.entries, pool.primary, store.endpoints), body.revision)
        }
        json(res, 200, pool.view())
      } catch (err) {
        if (manageFail(res, err)) return
        json(res, 400, { error: '端点不可用、参数无效或任务已变化，请重新打开模型池' })
      }
      return
    }

    // 取消在途翻译：立即允许重新生成；旧进程回调由任务序号隔离，不得覆盖后续任务。
    if (sub === '/api/zh/cancel' && req.method === 'POST') {
      const body = (await readBody(req)) as { topic?: string; name?: string; path?: string }
      let ref: PaperRef
      try {
        ref = locateForWrite(body)
      } catch (err) {
        if (manageFail(res, err)) return
        throw err
      }
      const cancelled = cancelTranslation(ref)
      json(res, cancelled ? 200 : 409, { cancelled, ...(cancelled ? {} : { error: '当前没有可取消的翻译任务' }) })
      return
    }

    // ── 翻译端点配置（阅读器浮层的读写口）─────────────────────────────
    // GET 只回显掩码 key：明文永不离开服务端
    if (sub === '/api/translate/plan' && (req.method === 'GET' || req.method === 'POST')) {
      try {
        json(res, 200, req.method === 'POST' ? await savePlan(await readBody(req, 1024 * 1024)) : await readPlan())
      } catch { json(res, 400, { error: '请检查每卷页数、内存预算和限速设置' }) }
      return
    }

    if (sub === '/api/translate/config' && req.method === 'GET') {
      const { endpoint, source } = await resolveTranslation(config.translate)
      const store = await readTranslateEndpointStore()
      const followed = harnessModel()
      const endpoints = store.endpoints.map((e) => ({
        id: e.id,
        label: e.label ?? '',
        provider: e.provider ?? '',
        providerName: '',
        baseUrl: e.baseUrl ?? '',
        model: e.model ?? '',
        hasApiKey: Boolean(e.apiKey),
        apiKeyHint: e.apiKey ? maskApiKey(e.apiKey) : '',
        complete: Boolean(e.baseUrl && e.apiKey && e.model),
        source: 'file',
      }))
      if (config.translate?.baseUrl && config.translate.apiKey && config.translate.model) {
        endpoints.push({
          id: 'profile', label: 'profile 默认配置', provider: 'custom', providerName: '', baseUrl: config.translate.baseUrl, model: config.translate.model,
          hasApiKey: true, apiKeyHint: maskApiKey(config.translate.apiKey), complete: true, source: 'profile',
        })
      }
      if (followed) {
        endpoints.unshift({
          id: 'harness', label: '跟随 Harness', provider: 'harness', baseUrl: '', model: followed.model,
          providerName: followed.providerName, hasApiKey: true, apiKeyHint: '由 Harness 管理', complete: true, source: 'harness',
        })
      }
      json(res, 200, {
        baseUrl: endpoint.baseUrl ?? '',
        model: followed && source === 'harness' ? followed.model : endpoint.model ?? '',
        hasApiKey: source === 'harness' ? true : Boolean(endpoint.apiKey),
        apiKeyHint: source === 'harness' ? '由 Harness 管理' : endpoint.apiKey ? maskApiKey(endpoint.apiKey) : '',
        source,
        mode: source === 'harness' || store.activeId === 'harness' ? 'follow' : 'custom',
        options: store.options,
        harness: followed,
        activeId: source === 'harness' ? 'harness' : source === 'none' ? null : source === 'profile' ? 'profile' : store.activeId,
        endpoints,
      })
      return
    }

    // 整篇 PDF 的运行参数：上下文拆段、输出预算与 QPS；不含端点或凭据。
    if (sub === '/api/translate/config/options' && req.method === 'POST') {
      const body = await readBody(req)
      try {
        const options = await writeTranslateRunOptions(body)
        json(res, 200, { ok: true, options })
      } catch (err) {
        json(res, 400, { error: err instanceof Error ? err.message : String(err) })
      }
      return
    }

    // 只切换翻译来源，不删除专用端点，也绝不调用 Harness 的 saveSelection。
    if (sub === '/api/translate/config/selection' && req.method === 'POST') {
      const body = (await readBody(req)) as { id?: string }
      const id = body.id?.trim() ?? ''
      if (!id) {
        json(res, 400, { error: '请选择翻译模型来源' })
        return
      }
      try { await selectTranslateEndpoint(id) }
      catch {
        json(res, 400, { error: '所选翻译端点不存在，请重新选择', code: 'endpoint-not-found' })
        return
      }
      json(res, 200, { ok: true, id })
      return
    }

    // 填 Key 后自动发现模型：只读 /models，Key 可沿用正在编辑的已保存端点。
    if (sub === '/api/translate/models' && req.method === 'POST') {
      const body = (await readBody(req)) as { id?: string; baseUrl?: string; apiKey?: string }
      const store = await readTranslateEndpointStore()
      const editing = body.id ? store.endpoints.find((e) => e.id === body.id) : undefined
      const result = await listTranslateModels({
        baseUrl: body.baseUrl?.trim() || editing?.baseUrl || '',
        apiKey: body.apiKey?.trim() || editing?.apiKey || '',
      })
      if (!result.ok) {
        json(res, 400, { error: `获取模型失败：${result.detail ?? '未知原因'}`, code: 'models-unavailable' })
        return
      }
      json(res, 200, { ok: true, models: result.models })
      return
    }

    // POST：校验 → 预检 → 通了才落盘。key 填错在这里就拦下，
    // 不让它拖到 babeldoc 跑几分钟后才异步失败。
    if (sub === '/api/translate/config' && req.method === 'POST') {
      const body = (await readBody(req)) as { id?: string; label?: string; provider?: string; baseUrl?: string; apiKey?: string; model?: string }
      const baseUrl = body.baseUrl?.trim() ?? ''
      const model = body.model?.trim() ?? ''
      // key 留空 = 沿用正在编辑的那个端点，而不是误用当前活跃端点的 key。
      const store = await readTranslateEndpointStore()
      const editing = body.id
        ? store.endpoints.find((e) => e.id === body.id)
        : store.endpoints.find((e) => e.id === store.activeId)
      const prev = await readTranslateConfig()
      const existing = editing ?? (!body.id ? prev : null)
      const unchanged = existing?.baseUrl?.trim().replace(/\/+$/, '') === baseUrl.replace(/\/+$/, '')
      const apiKey = body.apiKey?.trim() || (unchanged ? existing?.apiKey : '') || ''
      if (!/^https?:\/\//i.test(baseUrl)) {
        json(res, 400, { error: '端点 URL 需要以 http:// 或 https:// 开头' })
        return
      }
      if (!model) {
        json(res, 400, { error: '模型名不能为空（如 deepseek-chat）' })
        return
      }
      if (!apiKey) {
        json(res, 400, { error: 'API Key 不能为空' })
        return
      }
      const test = await testTranslateEndpoint({ baseUrl, apiKey, model })
      if (!test.ok) {
        json(res, 400, { error: `连接测试失败：${test.detail ?? '未知原因'}` })
        return
      }
      const saved = await saveTranslateEndpoint(
        { baseUrl, apiKey, model },
        { ...(body.id ? { id: body.id } : {}), ...(body.label ? { label: body.label } : {}), ...(body.provider ? { provider: body.provider } : {}) },
      )
      json(res, 200, { ok: true, id: saved.id })
      return
    }

    // DELETE：带 id 只删一个；不带 id 清空文件配置（旧客户端语义），回落到 profile。
    if (sub === '/api/translate/config' && req.method === 'DELETE') {
      const id = url.searchParams.get('id')
      if (id) await deleteTranslateEndpoint(id)
      else await clearTranslateConfig()
      json(res, 200, { ok: true })
      return
    }

    // ── Jev/TypeSafe 端点配置（设置面板的读写口）─────────────────────────
    // 与翻译配置同一套约定：GET 只回显掩码 key；POST 预检通过才落盘；DELETE 回落
    if (sub === '/api/typesafe/config' && req.method === 'GET') {
      const { cfg, source } = await resolveTypesafeConfig(config.typesafe)
      json(res, 200, {
        baseUrl: cfg.baseUrl ?? '',
        model: cfg.model ?? '',
        hasApiKey: Boolean(cfg.apiKey),
        apiKeyHint: cfg.apiKey ? maskApiKey(cfg.apiKey) : '',
        source,
      })
      return
    }

    // POST：baseUrl/model 可空（SDK 有默认值）；key 留空 = 沿用已存的那把。
    // 校验 → 预检 → 通了才落盘：重排失败会静默降级，key 填错很难察觉，这里先拦。
    if (sub === '/api/typesafe/config' && req.method === 'POST') {
      const body = (await readBody(req)) as { baseUrl?: string; apiKey?: string; model?: string }
      const baseUrl = body.baseUrl?.trim() ?? ''
      const model = body.model?.trim() ?? ''
      const prev = await readTypesafeConfig()
      const apiKey = body.apiKey?.trim() || prev?.apiKey || ''
      if (baseUrl && !/^https?:\/\//i.test(baseUrl)) {
        json(res, 400, { error: '端点 URL 需要以 http:// 或 https:// 开头（留空用官方默认）' })
        return
      }
      if (!apiKey) {
        json(res, 400, { error: 'API Key 不能为空' })
        return
      }
      const test = await testTypesafeEndpoint({ apiKey, ...(baseUrl ? { baseUrl } : {}), ...(model ? { model } : {}) })
      if (!test.ok) {
        json(res, 400, { error: `连接测试失败：${test.detail ?? '未知原因'}` })
        return
      }
      await writeTypesafeConfig({ apiKey, ...(baseUrl ? { baseUrl } : {}), ...(model ? { model } : {}) })
      json(res, 200, { ok: true })
      return
    }

    // DELETE：清掉文件，回落到 profile 的 typesafe / 环境变量
    if (sub === '/api/typesafe/config' && req.method === 'DELETE') {
      await clearTypesafeConfig()
      json(res, 200, { ok: true })
      return
    }

    /* ── 阅读器深色模式配置（方案 §A2.3）：设置面板卡片与阅读器 ⚙ 浮层**共用同一个后端配置** ──
       无密钥 ⇒ GET 直接回生效值 + 实测曲线（前端据此算 CSS 变量）；POST 严格校验后落盘；
       DELETE 回落默认（follow）。 */
    if (sub === '/api/theme/config' && req.method === 'GET') {
      const cfg = await readThemeConfig()
      json(res, 200, { ...themePayload(cfg), source: 'file' })
      return
    }

    if (sub === '/api/theme/config' && req.method === 'POST') {
      const body = (await readBody(req)) as Record<string, unknown>
      let next
      try {
        const prev = await readThemeConfig()
        next = validateThemePatch({ ...prev, ...(body as Record<string, unknown>) })
      } catch (err) {
        json(res, 400, { error: err instanceof Error ? err.message : '配置非法', code: 'bad-request' })
        return
      }
      await writeThemeConfig(next)
      json(res, 200, { ok: true, ...themePayload(next) })
      return
    }

    if (sub === '/api/theme/config' && req.method === 'DELETE') {
      await clearThemeConfig()
      json(res, 200, { ok: true, ...themePayload(await readThemeConfig()) })
      return
    }

    // ── 嵌入模型端点配置（设置面板第三张端点卡片）─────────────────────────
    // 与 translate/typesafe 完全同一套约定：GET 只回掩码 key；POST 预检通过才落盘；DELETE 回落。
    if (sub === '/api/embed/config' && req.method === 'GET') {
      const { cfg, source, enabled } = await resolveEmbedConfig(config.embed)
      json(res, 200, {
        baseUrl: cfg.baseUrl ?? '',
        model: cfg.model ?? '',
        hasApiKey: Boolean(cfg.apiKey),
        apiKeyHint: cfg.apiKey ? maskEmbedApiKey(cfg.apiKey) : '',
        // 未显式配置时回 null（前端显示默认值占位）；生效值可能是 profile 来的，一并回显
        batchSize: cfg.batchSize ?? null,
        enabled,
        source,
      })
      return
    }

    // POST：baseUrl/model/key 三项齐全是启用条件；key 留空 = 沿用已存的那把；batchSize 可选。
    // 校验 → 预检（按生效批大小真打一发 /embeddings）→ 通了才落盘：嵌入失败是静默降级，填错很难察觉。
    if (sub === '/api/embed/config' && req.method === 'POST') {
      const body = (await readBody(req)) as { baseUrl?: string; apiKey?: string; model?: string; batchSize?: number | string }
      const baseUrl = body.baseUrl?.trim() ?? ''
      const model = body.model?.trim() ?? ''
      const prev = await readEmbedConfig()
      const apiKey = body.apiKey?.trim() || prev?.apiKey || ''
      if (baseUrl && !/^https?:\/\//i.test(baseUrl)) {
        json(res, 400, { error: '端点 URL 需要以 http:// 或 https:// 开头' })
        return
      }
      if (!model) {
        json(res, 400, { error: '嵌入模型名不能为空' })
        return
      }
      if (!apiKey) {
        json(res, 400, { error: 'API Key 不能为空' })
        return
      }
      // 批大小：留空 = 不落这项（回落 profile / 默认 10）；填了必须是 1–2048 的整数
      let batchSize: number | undefined
      const rawBatch = body.batchSize
      if (rawBatch !== undefined && rawBatch !== null && String(rawBatch).trim() !== '') {
        const n = Number(rawBatch)
        if (!Number.isInteger(n) || n < 1 || n > 2048) {
          json(res, 400, { error: '批大小需为 1–2048 的整数（端点限制更小时调低，如百炼部分模型为 10/20）' })
          return
        }
        batchSize = n
      }
      const test = await testEmbedEndpoint({ baseUrl, apiKey, model, ...(batchSize !== undefined ? { batchSize } : {}) })
      if (!test.ok) {
        json(res, 400, { error: `连接测试失败：${test.detail ?? '未知原因'}` })
        return
      }
      // 面板没纳管的字段（timeoutMs/candidateSize）沿用已落盘的值，不被保存动作意外抹掉
      await writeEmbedConfig({
        baseUrl,
        apiKey,
        model,
        ...(batchSize !== undefined ? { batchSize } : {}),
        ...(prev?.timeoutMs !== undefined ? { timeoutMs: prev.timeoutMs } : {}),
        ...(prev?.candidateSize !== undefined ? { candidateSize: prev.candidateSize } : {}),
      })
      json(res, 200, { ok: true })
      return
    }

    // DELETE：清掉文件，回落到 profile 的 embed / 环境变量
    if (sub === '/api/embed/config' && req.method === 'DELETE') {
      await clearEmbedConfig()
      json(res, 200, { ok: true })
      return
    }

    // ── MinerU 解析后端配置（设置面板第三张卡片的读写口）────────────────────
    // 与 translate/typesafe 同一套约定：GET 只回显掩码 key；POST 预检通过才落盘；DELETE 回落。
    const MINERU_SOURCES = new Set(['auto', 'pdfjs', 'mineru-local', 'mineru-cloud'])

    if (sub === '/api/mineru/config' && req.method === 'GET') {
      const { config: cfg, source } = await resolveMineruConfig(config.mineru)
      json(res, 200, {
        mode: cfg.mode,
        source,
        local: {
          baseUrl: cfg.local.baseUrl,
          backend: cfg.local.backend,
          effort: cfg.local.effort,
          parseMethod: cfg.local.parseMethod,
          langList: cfg.local.langList,
          hasApiKey: Boolean(cfg.local.apiKey),
          apiKeyHint: cfg.local.apiKey ? maskApiKey(cfg.local.apiKey) : '',
        },
        cloud: {
          baseUrl: cfg.cloud.baseUrl,
          modelVersion: cfg.cloud.modelVersion,
          hasApiKey: Boolean(cfg.cloud.apiKey),
          apiKeyHint: cfg.cloud.apiKey ? maskApiKey(cfg.cloud.apiKey) : '',
        },
      })
      return
    }

    // POST：校验 → 预检 → 通了才落盘。key 留空沿用已存值（明文不回传，前端无法预填）。
    if (sub === '/api/mineru/config' && req.method === 'POST') {
      const body = (await readBody(req)) as { mode?: string; local?: Record<string, unknown>; cloud?: Record<string, unknown> }
      if (body.mode !== undefined && body.mode !== 'off' && body.mode !== 'local' && body.mode !== 'cloud') {
        json(res, 400, { error: 'mode 只能是 off/local/cloud' })
        return
      }
      const prev = await resolveMineruConfig(config.mineru)
      const next = mergeMineruBody(prev.config, body)
      const test = await precheckMineruConfig(next)
      if (!test.ok) {
        json(res, 400, { error: test.detail ?? '连接测试失败' })
        return
      }
      await writeMineruConfig(next)
      json(res, 200, { ok: true, api: test.api })
      return
    }

    // DELETE：清掉文件，回落到 profile 的 mineru / 环境变量
    if (sub === '/api/mineru/config' && req.method === 'DELETE') {
      await clearMineruConfig()
      json(res, 200, { ok: true })
      return
    }

    // 连通性预检（不落盘）：设置面板「测试连接」按钮用；HTTP 恒 200，便于 UI 展示。
    if (sub === '/api/mineru/test' && req.method === 'POST') {
      const body = (await readBody(req)) as { mode?: string; local?: Record<string, unknown>; cloud?: Record<string, unknown> }
      const prev = await resolveMineruConfig(config.mineru)
      const next = mergeMineruBody(prev.config, body)
      const test = await precheckMineruConfig(next)
      if (test.ok) json(res, 200, { reachable: true, mode: next.mode, api: test.api })
      else json(res, 200, { reachable: false, mode: next.mode, error: test.detail ?? '连接测试失败' })
      return
    }

    // 健康探针：GET /api/mineru/health（可选 ?mode=local|cloud，默认按生效 mode）
    if (sub === '/api/mineru/health' && req.method === 'GET') {
      const modeParam = url.searchParams.get('mode')
      const mode = modeParam === 'local' || modeParam === 'cloud' ? modeParam : (await resolveMineruConfig(config.mineru)).config.mode
      if (mode === 'off') {
        json(res, 200, { reachable: false, mode: 'off', error: 'MinerU 未启用（mode=off）' })
        return
      }
      if (mode === 'local') {
        const { config: cfg } = await resolveMineruConfig(config.mineru)
        const t = await testMineruLocal(cfg.local.baseUrl, 5000, cfg.local.apiKey)
        if (!t.ok) {
          json(res, 200, { reachable: false, mode: 'local', error: t.detail ?? '不可达' })
          return
        }
        const h = t.health ?? {}
        json(res, 200, {
          reachable: true,
          mode: 'local',
          api: t.api,
          status: h['status'] ?? 'healthy',
          version: t.version ?? '',
          protocolVersion: h['protocol_version'] ?? null,
          queuedTasks: h['queued_tasks'] ?? 0,
          processingTasks: h['processing_tasks'] ?? 0,
        })
        return
      }
      const { config: cfg } = await resolveMineruConfig(config.mineru)
      const t = await testMineruCloud(cfg.cloud.baseUrl, cfg.cloud.apiKey)
      if (t.ok) json(res, 200, { reachable: true, mode: 'cloud' })
      else json(res, 200, { reachable: false, mode: 'cloud', error: t.detail ?? '不可达' })
      return
    }

    if (sub === '/api/transcribe' && req.method === 'POST') {
      const body = (await readBody(req)) as { topic?: string; name?: string; path?: string; force?: boolean; source?: string }
      let ref: PaperRef
      try {
        // t3-O2：这条路由会**写盘**（<文献>.txt 等落在 PDF 旁边），所以 path 必须受与删除同级的边界约束
        ref = locateForWrite(body)
      } catch (err) {
        if (manageFail(res, err)) return
        throw err
      }
      const mineru = await resolveMineruConfig(config.mineru)
      const source: SourceArg = MINERU_SOURCES.has(body.source ?? 'auto') ? (body.source as SourceArg) : 'auto'
      // E3：登记在飞转录 —— /migrate 会据此 409（与 delete/rename 的 busy 门同口径），
      // 否则迁移可能复制/清理正在写的 `.tmp-*` 或半成品缓存。
      const transcribeKey = `${ref.topic}\u0000${ref.name}`
      activeTranscribes.add(transcribeKey)
      let t
      try {
        // 引用模式：转录读 Zotero 里的 PDF；产物仍写文献库（ref.pdfPath 派生）
        ref.pdfSource = await ensurePaperPdf(ref)
        t = await transcribePaper(ref, { force: body.force === true, source, mineru })
      } finally {
        activeTranscribes.delete(transcribeKey)
      }
      json(res, 200, { chars: t.chars, pageCount: t.pageCount, hasPageIndex: t.pages.length > 0, source: t.source, producer: t.producer, backend: t.backend })
      return
    }

    // 文献的伴读会话列表（多会话：会话1/会话2/…）
    if (sub === '/api/sessions' && req.method === 'GET') {
      const ref = locate(url)
      const sessions = await listPaperSessions(ref)
      json(res, 200, { sessions, latest: sessions.length ? sessions[sessions.length - 1]!.n : 1 })
      return
    }

    // 实时会话流（SSE）：桥接官方 sessionController.follow —— 阅读器右侧就是真正的 dsh 会话
    if (sub === '/api/session/follow' && req.method === 'GET') {
      const ref = locate(url)
      const nParam = +(url.searchParams.get('n') ?? 0) || 0
      const { n, sessionId } = await selectPaperSession(ref, nParam)
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      res.write(': connected\n\n')
      res.write(`event: meta\ndata: ${JSON.stringify({ n, sessionId })}\n\n`)
      const ac = new AbortController()
      res.on('close', () => ac.abort())
      try {
        const frames = sessionController.follow(
          { address: { kind: 'session', sessionId }, maxMessages: 200, assistantStream: true },
          ac.signal,
        )
        for await (const frame of frames) {
          if (ac.signal.aborted) break
          res.write(`data: ${JSON.stringify(frame)}\n\n`)
        }
      } catch (err) {
        if (!ac.signal.aborted) {
          res.write(`event: error\ndata: ${JSON.stringify({ error: String(err instanceof Error ? err.message : err) })}\n\n`)
        }
      }
      if (!res.writableEnded) res.end()
      return
    }

    if (sub === '/api/ask/image-limits' && req.method === 'GET') {
      const service = getImages()
      if (!service?.imageLimits || !service.validateImage || !sessionController?.prompt) {
        json(res, 422, { error: '当前宿主不支持图片，请使用文字提问' })
      } else json(res, 200, service.imageLimits)
      return
    }

    if (sub === '/api/ask' && req.method === 'POST') {
      const service = getImages()
      const bytes = service?.imageLimits?.maxMessageImageBytes ?? 0
      const body = (await readBody(req, 1024 * 1024 + Math.ceil(bytes / 3) * 4)) as {
        repairId?: string; reviewDraft?:string
        images?: unknown
        topic?: string; name?: string; path?: string
        question: string; selectedText?: string; page?: number | null
        kind?: 'text' | 'equation' // 引用类型（equation = MinerU LaTeX 公式引用）
        equationIndex?: number      // 页内公式序号（仅 equation 时有意义）
        n?: number // 会话序号（会话1/会话2/…）；缺省进最新
        fresh?: boolean // true=强制新建一个会话（新建对话）
        // 提问范围（方案 §B3）：缺省 = 当前论文（与改造前**逐字一致**）
        scope?: { kind?: string; topic?: string; name?: string }
      }
      if (!body || typeof body.question !== 'string' || !body.question.trim()) {
        json(res, 400, { error: 'question 不能为空' })
        return
      }
      let images: ImagePart[] = []
      if (body.images !== undefined) {
        if (!service?.imageLimits || !service.validateImage) {
          json(res, 422, { error: '当前宿主不支持图片，请使用文字提问' })
          return
        }
        try { images = await checkedImages(service, body.images) } catch {
          json(res, 400, { error: '图片无效或超过限制，请缩小选区或重新截图' })
          return
        }
      }
      const sc = sessionController
      if (!sc) {
        json(res, 503, { error: '当前 profile 没有 sessionController 服务，无法注入会话（headless?）' })
        return
      }
      const ref = resolvePaper(libDir(), body)
      // ── 范围（方案 §B3.1）：缺省/无效一律按「当前论文」；给了非法结构则显式 400 ──
      let scope: AskScope | null = null
      if (body.scope !== undefined && body.scope !== null) {
        const raw = body.scope
        if (typeof raw !== 'object') { json(res, 400, { error: 'scope 必须是对象', code: 'bad-request' }); return }
        if (raw.kind === 'paper') {
          const args: { topic?: string; name?: string } = {}
          if (raw.topic !== undefined) args.topic = raw.topic
          if (raw.name !== undefined) args.name = raw.name
          if (body.topic === undefined && args.topic === undefined && args.name === undefined) {
            json(res, 400, { error: 'scope.kind=paper 需要 topic/name（或省略 scope 用当前论文）', code: 'bad-request' })
            return
          }
          scope = { kind: 'paper', ...args }
        } else if (raw.kind === 'topic') {
          try {
            scope = { kind: 'topic', topic: validateTopicPath(raw.topic, false) }
          } catch (err) {
            if (!manageFail(res, err)) throw err
            return
          }
        } else {
          json(res, 400, { error: "scope.kind 只能是 'paper' 或 'topic'", code: 'bad-request' })
          return
        }
      }
      const hasQuote = typeof body.selectedText === 'string' && body.selectedText.trim() !== ''
      // 公式引用（kind='equation'）：引用内容来自 MinerU 的 LaTeX，不是文本层乱码（契约 §1.3）；
      // 非公式路径的文案必须与改造前逐字一致（回归项 A11）。
      const isEquation = body.kind === 'equation'
      const where = hasQuote && body.page ? `（选中于第 ${body.page} 页）` : ''
      const lines = [
        `[论文伴读] 文献：${ref.topic}/${ref.name}（同目录下，search_paper 可直接检索；在结论旁保留检索返回的引文标记）`,
      ]
      if (hasQuote) {
        lines.push(
          isEquation
            ? `用户在阅读器里引用了${body.page ? `第 ${body.page} 页的` : ''}一个公式（LaTeX 源，来自 MinerU 版面解析）：`
            : `用户在阅读器里选中了一段文字${where}：`,
          `"""${body.selectedText!.trim()}"""`,
        )
      }
      // 范围块：**追加**（不传 scope 时这段完全不存在 ⇒ 既有文案逐字不变，回归项 C2）
      let scopeInfo: Record<string, unknown> | null = null
      if (scope) {
        try {
          const ctx = buildScopeContext(libDir(), ref, scope, body.question)
          lines.push(ctx.block)
          if (scopeBusy(ctx.scopePath)) {
            lines.push(`（提示：该范围内的目录正在被修改，本次只给了 ${ctx.papers.length - ctx.omitted} 篇）`)
          }
          scopeInfo = {
            kind: scope.kind,
            path: ctx.scopePath,
            papers: ctx.papers.length - ctx.omitted,
            omitted: ctx.omitted,
            truncated: ctx.truncated,
            chars: ctx.totalChars,
            coverage: ctx.papers.map((p) => ({ path: p.path, coverage: p.coverage })),
          }
        } catch (err) {
          if (isManageError(err)) { libFail(res, err); return }
          // 读路径 fail-soft：范围装配失败不阻断提问，降级成「只说范围、不给内容」并如实标注
          lines.push(`【提问范围】${scope.kind === 'topic' ? scope.topic : '当前论文'}（范围内容装配失败，已在无范围内容的情况下提问）`)
          scopeInfo = { kind: scope.kind, path: scope.kind === 'topic' ? scope.topic : `${ref.topic}/${ref.name}`, degraded: true }
        }
      }
      if (images.length) lines.push('请结合所附论文截图' + (body.page ? '（第 ' + body.page + ' 页）' : '') + '回答。')
      lines.push(`用户的问题：${body.question}`)
      const prompt = lines.join('\n')
      const { n, sessionId } = await selectPaperSession(ref, body.n, body.fresh ? 'fresh' : 'resume')
      try {
        let review = ''
        if (body.repairId) {
          const dir=libDir()
          const job=Repair.get(body.repairId,dir,ref)
          review=body.reviewDraft ? job.followup(sessionId,body.reviewDraft,body.question) : job.bind(sessionId,async mode=>{
            if(mode==='retry') throw Error('整页重译需要读者确认')
            ref.pdfSource=await ensurePaperPdf(ref)
            await repairPage(job,ref,dir,mode)
          },images.length>0,body.question)
        }
        const result = await sc.prompt({
          sessionId, mode: 'queue',
          content: [{ type: 'text', text: review ? body.question+'\n'+review : prompt }, ...images],
          requestId: randomUUID(),
        }, AbortSignal.timeout(30_000))
        if ((images.length || body.repairId) && result?.accepted !== true) throw new Error('not accepted')
      } catch (err) {
        if (body.repairId) {
          try { if(!body.reviewDraft) Repair.get(body.repairId,libDir(),ref).unbind(sessionId) } catch { /* expired */ }
          json(res,502,{error:'校对未确认送达，请检查伴读会话，或改用纯文字模式'})
          return
        }
        if (!images.length) throw err
        json(res, 502, { error: '未确认图片送达，请检查会话后重试' })
        return
      }
      json(res, 200, { ok: true, sessionId, n, ...(scopeInfo ? { scope: scopeInfo } : {}) })
      return
    }

    json(res, 404, { error: 'not found: ' + url.pathname })
  }

  ctx.effect(() => {
    const dispose = ws.register({
      kind: 'prefix',
      path: '/paper-reader',
      // 显式声明准入要求：0.2.3 起宿主据此在**进入 handler 之前**完成认证（默认值也是它，
      // 写出来是为了钉住契约）；0.2.2 的 register 只是把 route 存进 map，该字段无副作用。
      auth: 'required',
      handler: (req, res, peer) => {
        // 认证+Host 围栏（与宿主 /api 通道同一套校验）：插件路由不在宿主 index
        // 鉴权路径上，必须自己校验。本路由暴露 PDF 读取和会话注入，不能裸奔。
        //
        // 这里**绝不能抛**：dsh-host-webserver 会把 handler 抛出的异常兜底成空 body 的
        // 400（0.2.2-rc.5 第 481 行 / 0.2.3-alpha.2 第 525 行都是 `res.writeHead(400);
        // res.end()`），前端 `r.json()` 解析失败后只能显示「HTTP 400」，真实原因全丢。
        // 历史上 `connection.requestRejection` 在 0.2.3 被删除，正是一次 TypeError 把
        // 整条 /paper-reader/* 变成「上传失败: HTTP 400」。
        const legacyCheck = typeof connection?.requestRejection === 'function'
        const rejection = legacyCheck ? connection!.requestRejection!(req) : undefined
        if (rejection !== undefined) {
          json(res, rejection, { error: rejection === 401 ? 'unauthorized' : 'forbidden' })
          return
        }
        // 新宿主：有准入 Peer = 网关已判决通过；没有 = 没人判决过（旧测试壳 / 未挂
        // authentication provider），fail-closed 并给出可读原因，而不是静默放行。
        if (!legacyCheck && peer === undefined) {
          json(res, 503, {
            error: '宿主未完成路由准入：dsh 0.2.3+ 需要 authentication provider，旧版本需要 connection.requestRejection',
            code: 'unauthenticated',
          })
          return
        }
        const url = new URL(req.url ?? '/', 'http://x')
        dispatch(req, res, url).catch((err) => {
          if (res.headersSent) { res.end(); return }
          if (err instanceof ZoteroError) {
            const status = err.code === 'file-missing' ? 404
              : err.code === 'local-api-disabled' ? 403 : err.code === 'not-running' ? 503 : 502
            json(res, status, { error: stripAbsPaths(err.message), code: err.code })
            return
          }
          // ① 域内可识别错误（ManageError）：用它的状态码/机器码/结构化字段
          if (isManageError(err)) {
            json(res, err.status, { error: err.message, code: err.code, ...err.extra })
            return
          }
          // ② MinerU / 转录的**领域错误**：保留可读文案（既有测试明确断言这些文案含 `MinerU` 等关键词，
          //    不许为了让文案变得「绝对安全」而把它们一起打哑），但先剥掉任何绝对路径。
          // ③ 其余未知内部错误：不回显 err.message（原生 fs 错误常带绝对路径），只给通用文案。
          //    两种情况都带 machine-readable code:'internal'。
          const known = err instanceof MineruError || err instanceof ShortTextError || err instanceof ScannedPdfError
          const raw = err instanceof Error ? err.message : String(err)
          // R7-F2：兜底文案承诺「详见服务端日志」，这里必须真的落一条日志。双重脱敏：
          // stripAbsPaths 剥绝对路径、sanitizeDetail 剥凭据（Bearer / sk-* / ?token=），绝不把路径或密钥写进日志。
          console.error('[dsh-paper-reader] route error:', sanitizeDetail(stripAbsPaths(raw)))
          json(res, 500, { error: known ? stripAbsPaths(raw) : '内部错误（详见服务端日志）', code: 'internal' })
        })
      },
    })
    console.log('[dsh-paper-reader] routes registered under /paper-reader')
    return () => { queue.close(); return dispose() }
  })
}
