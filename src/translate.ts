// translate.ts — 中文对照 PDF 生成（纯函数，不依赖 Cordis）。
// 移植 pdfqa 的 runPdf2zh：shell 调 babeldoc（pdf2zh 2.x），版式/图/公式原地保留，
// 产出 <文献>-zh.pdf（纯中文）与 <文献>-dual.pdf（中英对照）。
// babeldoc 只支持 OpenAI 兼容端点 → 使用翻译专用端点，或由宿主路由传入临时 Harness 适配端点。
//
// 注：本文件里 TranslatePaperRef / TranslateEndpoint 是「结构最小要求」，只声明本模块真正
// 用到的字段；仓库里若已有 library.ts 的 PaperRef 与 translate-config.ts 的端点类型，
// 直接把这两行 import 换成本地类型即可（形状是兼容子集）。
import { translationActivity } from './translation-activity.ts';
import { readPlan } from './translation-plan.js';
import { TaskPool, type PoolEntry } from './translation-pool.js';
import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { existsSync, closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { collectAlignment, mergeAlignment } from './translation-alignment.js';
import { prepareSelection, verifySelection, type PageSelection } from './page-selection.js';
import { listTranslationVersions, publishTranslationVersion, translationVariantPath } from './translation-versions.js';
import { join, dirname, basename, extname, isAbsolute } from 'node:path';
import { freemem, tmpdir } from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { dshHome } from "./library.js";
import { defaultLibraryDir } from './storage-config.js';
import { ensureBabeldoc, ensureOnnxLayoutDevice } from "./babeldoc-install.js";
import { isOpenCodeEndpoint, openCodeDriverEnv, openCodeSessionId } from "./opencode.js";
import { DEFAULT_TRANSLATION_RUN_OPTIONS, type TranslationRunOptions } from "./translation-options.js";

/** 文献引用（paperRefFor 的返回形状；本模块只用到 pdfPath / name / topic）。 */
export interface TranslatePaperRef {
    topic?: string;
    name?: string;
    pdfPath: string;
    /** Zotero 引用模式：真实 PDF 的物理路径（产物仍按 pdfPath 落文献库）。 */
    pdfSource?: string;
}

/** OpenAI 兼容翻译端点（baseUrl + key + 模型名）。 */
export interface TranslateEndpoint {
    baseUrl?: string;
    apiKey?: string;
    model?: string;
}

/** 任务级版本元数据；与端点配置分离，避免把版本信息写回凭据存储。 */
export interface TranslationVersionMetadata {
    selection?: PageSelection;
    stageRepair?: (candidate: import('./translation-versions.js').PublishVersionInput) => Promise<void>;
    provider?: string | null;
    endpointId?: string | null;
    pool?: PoolEntry[];
}

/** 一条翻译进度（驱动脚本事件折算后的前端可画形态）。 */
export interface TranslateProgress {
    stage: string | null;
    label: string;
    stagePercent: number | null;
    stageCurrent: number | null;
    stageTotal: number | null;
    part: number | null;
    totalParts: number | null;
    overall: number | null;
    text: string;
    updatedAt: number;
}

/** 一篇文献的译文状态（GET /api/zh 直接展开这个对象）。 */
export interface ZhStatus {
    activeRevision?: number;
    zh: boolean;
    dual: boolean;
    busy: boolean;
    activeId: string | null;
    error?: string;
    phase?: string;
    progress?: TranslateProgress;
}

/** startTranslation / restartTranslation 的返回（started=false 时带 reason/code）。 */
export interface StartResult {
    started: boolean;
    reason?: string;
    code?: string;
    firstRun?: boolean;
}

/** babeldoc 的阶段权重（驱动脚本 stage_summary 事件带下来的）。 */
interface StageWeight {
    name: string;
    weight: number;
}

/** 进程内任务态：null=进行中（无阶段说明）；{phase,progress}=进行中；{error}=已失败。 */
interface BusyState {
    phase?: string;
    progress?: TranslateProgress;
    error?: string;
}

/** 驱动脚本写到 stdout 的 @@DPR@@ 事件（字段一律 unknown，用时再判类型）。 */
interface DriverEvent {
    state?: unknown;
    pages?: unknown;
    total?: unknown;
    kind?: unknown;
    type?: unknown;
    stage?: unknown;
    stageCurrent?: unknown;
    stageTotal?: unknown;
    stagePercent?: unknown;
    overall?: unknown;
    part?: unknown;
    totalParts?: unknown;
    stages?: unknown;
    message?: unknown;
}

export function zhPdfPath(ref: TranslatePaperRef): string {
    return ref.pdfPath.slice(0, -extname(ref.pdfPath).length) + '-zh.pdf';
}

export function dualPdfPath(ref: TranslatePaperRef): string {
    return ref.pdfPath.slice(0, -extname(ref.pdfPath).length) + '-dual.pdf';
}

/** 进程内每篇文献一个翻译任务（幂等：进行中/已生成直接返回）。 */
// key=pdfPath；null=进行中（无阶段说明）；{phase,progress}=进行中；{error}=已失败
const busy = new Map<string, BusyState | null>();

export function translationOccupied() { return tasks.size > 0; }

export function translationPool(ref: TranslatePaperRef) {
    return tasks.get(ref.pdfPath)?.pool;
}

interface TranslationTask {
    pool: TaskPool;
    cancelled: boolean;
    kill: (() => void) | null;
}

/** 每篇文献的当前任务句柄；换任务后旧回调凭对象同一性失效。 */
const tasks = new Map<string, TranslationTask>();

function setTaskBusy(ref: TranslatePaperRef, task: TranslationTask, state: BusyState | null): void {
    if (tasks.get(ref.pdfPath) !== task) return;
    busy.set(ref.pdfPath, state);
    translationActivity.update(ref.pdfPath, state?.phase, state?.progress);
}

/** 用户主动取消：立即放开重试入口，子进程退出后的旧回调不得再改状态或搬产物。 */
export function cancelTranslation(ref: TranslatePaperRef): boolean {
    const task = tasks.get(ref.pdfPath);
    if (!task || task.cancelled || !zhStatus(ref).busy) return false;
    task.cancelled = true;
    try { task.kill?.(); } catch { /* 进程已退出 */ }
    setTaskBusy(ref, task, { error: '已取消翻译' });
    return true;
}

/** 长文档只限制连续无进展时间。按分卷和阶段记录最高值，重复、回退的事件不续期。 */
const TRANSLATE_IDLE_MS = 45 * 60 * 1000;

export class TranslationIdleGuard {
    private readonly stages = new Map<string, { current: number; percent: number; ended: boolean }>();
    private last = performance.now();

    observe(event: DriverEvent): void {
        if (event.kind !== 'progress' || typeof event.stage !== 'string' || !event.stage.trim())
            return;
        const ended = event.type === 'progress_end';
        if (!ended && event.type !== 'progress_start' && event.type !== 'progress_update')
            return;
        const key = JSON.stringify([event.part ?? 1, event.stage]);
        const prev = this.stages.get(key);
        const current = typeof event.stageCurrent === 'number' && Number.isFinite(event.stageCurrent) ? event.stageCurrent : -1;
        const percent = typeof event.stagePercent === 'number' && Number.isFinite(event.stagePercent) ? event.stagePercent : -1;
        if (prev && (prev.ended || (!ended && current <= prev.current && percent <= prev.percent)))
            return;
        this.stages.set(key, {
            current: Math.max(current, prev?.current ?? -1),
            percent: Math.max(percent, prev?.percent ?? -1),
            ended,
        });
        this.last = performance.now();
    }

    expired(): boolean {
        return performance.now() - this.last >= TRANSLATE_IDLE_MS;
    }
}

/** 失败时保留的日志尾巴长度。 */
const MAX_TAIL_CHARS = 1200;

export function zhStatus(ref: TranslatePaperRef): ZhStatus {
    const state = listTranslationVersions(ref);
    const active = state.versions.find((v) => v.id === state.activeId);
    const b = busy.get(ref.pdfPath);
    return {
        zh: Boolean(active?.variants.zh),
        dual: Boolean(active?.variants.dual),
        busy: b === null || Boolean(b && !b.error),
        activeId: active?.id ?? null,
        ...(active?.revision ? { activeRevision: active.revision } : {}),
        ...(b?.error ? { error: b.error } : {}),
        ...(b && !b.error && b.phase ? { phase: b.phase } : {}),
        ...(b && !b.error && b.progress ? { progress: b.progress } : {}),
    };
}

/** 找 babeldoc 可执行文件：pdfqa venv（文献库同级 .venv-pdf2zh）→ 默认位置的同级 venv → PATH → miniconda（仅 macOS）。 */
export async function findBabeldoc(dataDir: string): Promise<string | null> {
    const isWin = process.platform === 'win32';
    const venvBin = (root: string) => isWin
        ? join(dirname(root), '.venv-pdf2zh', 'Scripts', 'babeldoc.exe')
        : join(dirname(root), '.venv-pdf2zh', 'bin', 'babeldoc');
    // 文献库同级的 venv：与 babeldoc-install.ts installBabeldoc 的安装位严格一致
    const sibling = venvBin(dataDir);
    // 文献库被「设置 → 存储目录」搬到别的磁盘后，原来装在默认位置（~/.dsh-paper-reader/.venv-pdf2zh）的
    // 翻译环境照常复用：venv 里全是绝对路径，搬不得；重装要下载几百 MB，不该因为换了存储目录就来一次。
    const legacy = venvBin(defaultLibraryDir());
    const candidates = [
        sibling,
        ...(sibling === legacy ? [] : [legacy]),
        'babeldoc',
        ...(process.platform === 'darwin' ? ['/opt/homebrew/Caskroom/miniconda/base/bin/babeldoc'] : []),
    ];
    for (const c of candidates) {
        if (isAbsolute(c)) {
            if (existsSync(c))
                return c;
            continue;
        }
        // PATH 查找（win32 用 where）
        const found = await new Promise<boolean>((res) => {
            execFile(isWin ? 'where' : 'which', [c], (err, stdout) => res(!err && stdout.trim() !== ''));
        });
        if (found)
            return c;
    }
    return null;
}

/**
 * 探测 babeldoc 支持的 CLI 参数（按 bin 缓存，进程内只跑一次 --help）。
 * 必要性：--skip-figure-text 目前只在 GGboya 的 fork（PR#616）里，PyPI 版没有；
 * 不认识的参数会让 babeldoc 启动即报错，所以可选参数必须探测后再传。
 * 探测失败返回空集合——只丢可选功能，不影响核心参数。
 */
const flagSupport = new Map<string, Promise<Set<string>>>();

function babeldocFlags(bin: string): Promise<Set<string>> {
    let p = flagSupport.get(bin);
    if (!p) {
        p = new Promise<Set<string>>((res) => {
            try {
                execFile(bin, ['--help'], { timeout: 60000 }, (err, stdout, stderr) => {
                    if (err)
                        console.warn('[dsh-paper-reader] babeldoc --help 探测失败，按最老参数集运行:', err.code ?? err.message);
                    const flags = new Set<string>();
                    for (const m of ((stdout ?? '') + '\n' + (stderr ?? '')).matchAll(/--[a-z0-9-]+/g)) {
                        flags.add(m[0].slice(2));
                    }
                    res(flags);
                });
            }
            catch (e) {
                // 某些受限环境（沙箱里跑 node）连探测进程都起不来：只丢可选参数，别拖垮整次翻译
                console.warn('[dsh-paper-reader] babeldoc --help 无法执行，按最老参数集运行:', e instanceof Error ? e.message : String(e));
                res(new Set<string>());
            }
        });
        flagSupport.set(bin, p);
    }
    return p;
}

/**
 * 启动 babeldoc 后台翻译。幂等：已生成或进行中直接返回 false 表示未新启动。
 * 完成/失败结果写进 busy map，由 zhStatus 暴露。
 * babeldoc 缺失时不再报错：后台自动走 uv 安装链路（首次约几分钟），
 * 期间 zhStatus.phase 展示安装进度，装完直接接着翻译。
 */
export interface TranslationHooks {
    /** 任务完全结束（含取消/失败）后释放临时端点等资源。 */
    onFinish?: () => void | Promise<void>;
}

export async function startTranslation(ref: TranslatePaperRef, dataDir: string, endpoint: TranslateEndpoint, hooks: TranslationHooks = {}, options: TranslationRunOptions = DEFAULT_TRANSLATION_RUN_OPTIONS, metadata: TranslationVersionMetadata = {}): Promise<StartResult> {
    const st = zhStatus(ref);
    if (st.zh || st.dual)
        return { started: false, reason: 'already-exists' };
    if (st.busy)
        return { started: false, reason: 'busy' };
    const pre = precheck(endpoint);
    if (pre)
        return pre;
    const firstRun = !(await findBabeldoc(dataDir));
    if (tasks.has(ref.pdfPath) && !tasks.get(ref.pdfPath)?.cancelled) return { started: false, reason: 'busy' };
    void runPipeline(ref, dataDir, endpoint, hooks, options, metadata);
    return { started: true, firstRun };
}

/** 端点预检：不齐全时返回与 startTranslation 同形的失败结果。 */
function precheck(endpoint: TranslateEndpoint): StartResult | null {
    if (!endpoint.baseUrl || !endpoint.apiKey || !endpoint.model) {
        // code 供前端判定「该弹配置表单了」，别让它去匹配中文文案
        return {
            started: false,
            code: 'no-endpoint',
            reason: '未配置翻译端点：在阅读器里点「中」按钮填写（OpenAI 兼容端点即可），或改 profile 的 translate 配置',
        };
    }
    return null;
}

/** 后台流水线：确保 babeldoc 可用（缺失则自动安装）→ 拉起翻译。 */
async function runPipeline(ref: TranslatePaperRef, dataDir: string, endpoint: TranslateEndpoint, hooks: TranslationHooks, options: TranslationRunOptions, metadata: TranslationVersionMetadata): Promise<void> {
    const pool = new TaskPool(dshHome(), metadata.endpointId ?? '', endpoint.model ?? '', options.qps);
    const task: TranslationTask = { cancelled: false, kill: null, pool };
    tasks.set(ref.pdfPath, task);
    translationActivity.start(dataDir, ref);
    const setPhase = (phase: string) => setTaskBusy(ref, task, { phase });
    try {
        setPhase('正在检查翻译引擎…');
        await pool.update(metadata.pool ?? []);
        if (metadata.selection?.mode === 'reflow') pool.supported = false;
        // DPR_SKIP_ENGINE_ENSURE=1：跳过「自检 + 缺失则自动安装」，只用现成的 babeldoc
        // （受限环境里起不了探测子进程时手工兜底用，正常路径永远走 ensureBabeldoc）
        const bin = process.env.DPR_SKIP_ENGINE_ENSURE === '1'
            ? await findBabeldoc(dataDir)
            : await ensureBabeldoc(dataDir, dshHome(), () => findBabeldoc(dataDir), setPhase);
        if (task.cancelled || tasks.get(ref.pdfPath) !== task) return;
        if (!bin)
            throw new Error('找不到 babeldoc 可执行文件');
        // 版面检测 GPU 运行时按需补装：用户显式选了 dml/auto 才动 venv（win32）。
        // 失败如实 phase 提示并继续——驱动侧自动回落 CPU，翻译主流程不受影响。
        // 注意给的是「与 babeldoc 同 venv 的 python」：PATH/用户自管的 babeldoc 不会被碰。
        await ensureOnnxLayoutDevice(resolveDriverPython(bin), options.layoutDevice, setPhase, dshHome());
        if (task.cancelled || tasks.get(ref.pdfPath) !== task) return;
        await launch(ref, dataDir, endpoint, bin, task, options, metadata);
    }
    catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (!task.cancelled) console.error('[dsh-paper-reader] babeldoc 自动安装失败:', msg);
        setTaskBusy(ref, task, { error: task.cancelled ? '已取消翻译' : metadata.selection ? msg : `翻译引擎安装失败：${msg}` });
    }
    finally {
        if (tasks.get(ref.pdfPath) === task) {
            tasks.delete(ref.pdfPath);
            translationActivity.finish(ref.pdfPath, task.cancelled ? 'cancelled' : busy.get(ref.pdfPath)?.error ? 'failed' : 'done');
        }
        await pool.close();
        try { await hooks.onFinish?.(); }
        catch (e) { console.warn('[dsh-paper-reader] 翻译资源清理失败:', e instanceof Error ? e.message : String(e)); }
    }
}

/**
 * 重新翻译：保留全部已有版本，新任务作为候选版本运行。
 * 只有完整产物通过校验并成功发布后，activeId 才自动指向新版本；失败/取消不影响当前版本。
 * babeldoc 的段落缓存 key 含模型名，换模型自然失效，无需 --ignore-cache。
 */
export async function restartTranslation(ref: TranslatePaperRef, dataDir: string, endpoint: TranslateEndpoint, hooks: TranslationHooks = {}, options: TranslationRunOptions = DEFAULT_TRANSLATION_RUN_OPTIONS, metadata: TranslationVersionMetadata = {}): Promise<StartResult> {
    if (zhStatus(ref).busy)
        return { started: false, reason: 'busy' };
    const pre = precheck(endpoint);
    if (pre)
        return pre;
    const firstRun = !(await findBabeldoc(dataDir));
    if (tasks.has(ref.pdfPath) && !tasks.get(ref.pdfPath)?.cancelled) return { started: false, reason: 'busy' };
    void runPipeline(ref, dataDir, endpoint, hooks, options, metadata);
    return { started: true, firstRun };
}

/** 驱动脚本：包装 babeldoc（加结构化进度事件 + 解除单次请求的输出长度限制）。 */
const DRIVER_PATH = fileURLToPath(new URL('../runtime/babeldoc-driver.py', import.meta.url));

/**
 * issue #31-1：Harness 会在子进程 NO_PROXY 里补 `[::1]`，httpx 0.28 的 URLPattern
 * 解析它直接抛 `Invalid port: ':1]'`——babeldoc 初始化即崩，模型都没调到。
 * 只摘掉独立的 `[::1]` 项（裸 `::1` 是合法的，其余条目一律保留），不动父进程环境。
 */
export function stripBracketedIpv6Loopback(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const out = { ...env };
    for (const key of ['NO_PROXY', 'no_proxy']) {
        const v = out[key];
        if (typeof v !== 'string' || !v.includes('[')) continue;
        out[key] = v.split(',').map((s) => s.trim()).filter((s) => s && s !== '[::1]').join(',');
    }
    return out;
}

/**
 * issue #31-3：babeldoc 段落翻译全败时退出码仍是 0，会把纯英文的「译文 PDF」当成功发布。
 * 发布前抽检产物的中文含量：采样首 3 页 + 中间 + 末页，数 CJK 字符（正常译文是数千级）。
 * 引擎无关、不信任退出码——比解析 babeldoc 日志稳。
 */
export async function countCjkInPdf(pdfPath: string, onPages?: (n: number) => void): Promise<number> {
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const data = new Uint8Array(await readFile(pdfPath));
    const loadingTask = getDocument({ data, disableFontFace: true, verbosity: 0 });
    const doc = await loadingTask.promise;
    try {
        onPages?.(doc.numPages);
        const probes = new Set([1, 2, 3].filter((n) => n <= doc.numPages));
        probes.add(Math.max(1, Math.ceil(doc.numPages / 2)));
        probes.add(doc.numPages);
        let cjk = 0;
        for (const i of probes) {
            try {
                const page = await doc.getPage(i);
                const tc = await page.getTextContent();
                for (const item of tc.items) {
                    const str = (item as { str?: unknown }).str;
                    if (typeof str === 'string') cjk += (str.match(/[一-鿿]/g) ?? []).length;
                }
                page.cleanup();
            } catch { /* 单页读不出：跳过继续采样 */ }
        }
        return cjk;
    } finally {
        await loadingTask.destroy().catch(() => { /* 已销毁 */ });
    }
}

/** 中文含量低于此值判定「译文实际为空」（5 页采样，正常译文数千 CJK 字符）。 */
const ZH_EMPTY_THRESHOLD = 20;

/** babeldoc 报「Scanned PDF detected」时附带的处理指引（issue #26）：
 *  扫描件没有文字层，babeldoc 拒绝翻译属预期行为；插件不自带 OCR，
 *  如实告诉用户先 OCR 再来，而不是只甩一行英文错误。 */
function scannedHint(tail: string): string {
    return /scanned pdf/i.test(tail)
        ? '。这份 PDF 是扫描件（没有文字层）：插件不自带 OCR，请先用 OCR 工具（如 pdfcraft、ocrmypdf）生成带文字层的版本后再翻译'
        : '';
}

/** babeldoc 的阶段名 → 中文（进度条上给人看）。 */
const STAGE_LABELS: Record<string, string> = {
    'Parse PDF and Create Intermediate Representation': '解析 PDF',
    DetectScannedFile: '检测扫描件',
    'Parse Page Layout': '分析版面',
    'Parse Table': '解析表格',
    'Parse Paragraphs': '解析段落',
    'Parse Formulas and Styles': '解析公式',
    AutomaticTermExtractor: '抽取术语',
    'Automatic Term Extraction': '抽取术语',
    'Translate Paragraphs': '翻译段落',
    Typesetting: '排版',
    'Add Fonts': '嵌入字体',
    'Generate drawing instructions': '生成绘图指令',
    'Subset font': '字体子集化',
    'Save PDF': '保存 PDF',
};

function stageLabel(stage: string | null): string {
    return (stage && STAGE_LABELS[stage]) || stage || '翻译';
}

/** 0..1 或 0..100 都归一成百分比。 */
function toPercent(v: unknown): number | null {
    if (typeof v !== 'number' || !Number.isFinite(v))
        return null;
    return Math.max(0, Math.min(100, v <= 1 ? v * 100 : v));
}

/**
 * 把驱动脚本的一条 progress 事件变成前端能直接画的进度对象。
 * babeldoc 的 overall_progress 只在 update 事件里有，start 阶段用阶段权重自己算。
 */
function buildProgress(event: DriverEvent, stages: StageWeight[]): TranslateProgress {
    const stage = typeof event.stage === 'string' && event.stage ? event.stage : null;
    const stagePercent = toPercent(event.stagePercent);
    let overall = toPercent(event.overall);
    if (overall === null && stage && stagePercent !== null && stages.length) {
        const weightOf = (s: Partial<StageWeight>): number => (typeof s.weight === 'number' && s.weight > 0 ? s.weight : 0);
        const totalWeight = stages.reduce((a, s) => a + weightOf(s), 0) || 1;
        const doneWeight = stages
            .filter((s) => s.name !== stage)
            .reduce((a, s) => a + weightOf(s), 0);
        const mine = stages.find((s) => s.name === stage);
        overall = ((doneWeight + weightOf(mine ?? {}) * (stagePercent / 100)) / totalWeight) * 100;
    }
    const stageCurrent = typeof event.stageCurrent === 'number' ? event.stageCurrent : null;
    const stageTotal = typeof event.stageTotal === 'number' ? event.stageTotal : null;
    const label = stageLabel(stage);
    const fraction = stageTotal && stageCurrent !== null && stageTotal > 1
        ? `（${Math.min(stageCurrent, stageTotal)}/${stageTotal}）`
        : '';
    const percentText = overall === null ? '' : ` · ${Math.round(overall)}%`;
    return {
        stage,
        label,
        stagePercent,
        stageCurrent,
        stageTotal,
        part: typeof event.part === 'number' ? event.part : null,
        totalParts: typeof event.totalParts === 'number' ? event.totalParts : null,
        overall,
        text: `${label}${fraction}${percentText}`,
        updatedAt: Date.now(),
    };
}

/** 找与 babeldoc 同 venv 的 python（驱动脚本要 import babeldoc）。 */
export function resolveDriverPython(bin: string | null): string | null {
    if (!bin || !isAbsolute(bin))
        return null;
    const candidates = process.platform === 'win32'
        ? [join(dirname(bin), 'python.exe')]
        : [join(dirname(bin), 'python'), join(dirname(bin), 'python3')];
    return candidates.find((c) => existsSync(c)) ?? null;
}

/** 真正拉起 babeldoc 子进程（bin 已就绪；新产物只进入候选目录，不覆盖当前版本）。 */
async function launch(ref: TranslatePaperRef, dataDir: string, endpoint: TranslateEndpoint, bin: string, task: TranslationTask, options: TranslationRunOptions, metadata: TranslationVersionMetadata): Promise<void> {
    // 走到这里之前 precheck 已保证三项齐全；收窄一次，后续按 string 用
    const ep = endpoint as Required<TranslateEndpoint>;
    // Zotero 附件常重名（如 fulltext.pdf）。每次调用独占输出目录，避免取到另一篇或上次失败的产物。
    const scratch = join(dataDir, '.pdf2zh-tmp');
    await mkdir(scratch, { recursive: true });
    const tmpDir = await mkdtemp(join(scratch, 'job-'));
    const source = ref.pdfSource ?? ref.pdfPath;
    const outputStem = basename(source, extname(source));
    setTaskBusy(ref, task, { phase: '翻译进行中（等待引擎进度…）' }); // 清掉安装阶段说明；无驱动事件时也如实保持不确定进度
    const stem = basename(ref.pdfPath, extname(ref.pdfPath));
    // OpenCode Go：整篇翻译是一个「会话」，同一篇论文（含之后的划词翻译）共用一个稳定 ID，
    // 经环境变量交给驱动脚本，由它加进每次 LLM 请求的 x-opencode-session。其它端点不加任何东西。
    const ocSession = isOpenCodeEndpoint(ep.baseUrl)
        ? await openCodeSessionId(`paper:${ref.topic ?? ''}/${ref.name ?? stem}`)
        : '';
    // 推理型模型（glm-5.x / k3 / deepseek-flash）默认每段都先跑隐藏推理，翻译慢好几倍还偶尔返回空。
    // 这三家的 OpenAI 兼容端点都接受 DeepSeek 风格 thinking 开关（babeldoc --openai-thinking 即发该字段）；
    // 自定义端点不加——OpenAI 官方等严格校验参数的端点会因未知字段 400。
    // 可选参数统一过一遍探测：babeldoc 对不认识的参数直接报错退出，探测不到就不传（功能降级但不炸）。
    const supported = await babeldocFlags(bin);
    const opt = (flag: string): string[] => (supported.has(flag) ? [`--${flag}`] : []);
    // 探测失败（支持集为空，比如受限环境里起不了子进程）时按现代版 babeldoc 猜：这两个参数
    // 0.6.x 都有，没有的话 babeldoc 会立刻报 unrecognized arguments，比默默用错的临时目录好排查。
    const assumeModern = supported.size === 0;
    const hasFlag = (flag: string): boolean => assumeModern || supported.has(flag);
    const thinking = options.thinking ?? 'off';
    const noThink = thinking !== 'auto' && metadata.endpointId !== 'harness' &&
        /bigmodel|kimi|moonshot|deepseek|glm-4\.[5-9]|glm-5/i.test(ep.baseUrl + ' ' + ep.model) && hasFlag('openai-thinking')
        ? ['--openai-thinking', thinking === 'on' ? 'enabled' : 'disabled']
        : [];
    // 工作目录必须自己指定：babeldoc 默认在 cwd 下建 my_temp 并反复重建 PDF，
    // cwd 只读（装上后从任意目录启动、或沙箱里）就会 code=2 Permission denied。
    const workParent = hasFlag('working-dir') ? join(tmpDir, 'work') : null;
    if (workParent)
        await mkdir(workParent, { recursive: true });
    const babelArgs = [
        '--files', source,
        '--lang-in', 'en', '--lang-out', 'zh-CN',
        '--openai', '--openai-model', ep.model,
        '--openai-base-url', ep.baseUrl, '--openai-api-key', ep.apiKey,
        ...noThink,
        '--qps', String(options.qps), '--no-watermark', '--output', tmpDir,
        ...(workParent ? ['--working-dir', workParent] : []),
        // 图/图片区域内的文字保持原文（架构图术语不翻）——目前仅 fork(PR#616)支持
        ...opt('skip-figure-text'),
        // 跳过术语表自动抽取：该阶段要额外跑十几轮 LLM（推理型模型上能拖十几分钟，比正文还慢），
        // 换来的术语一致性提升有限
        ...opt('no-auto-extract-glossary'),
    ];
    // 优先用驱动脚本（能报进度、能解长度限制）；python 找不到或脚本缺失就退回直接跑 babeldoc
    const python = resolveDriverPython(bin);
    const useDriver = Boolean(python) && existsSync(DRIVER_PATH);
    if (metadata.selection && (!useDriver || !existsSync(join(dirname(DRIVER_PATH), 'dpr_selection.py')) ||
        !(await readFile(join(dirname(DRIVER_PATH), 'dpr_volumes.py'), 'utf8')).includes('PAGE_SELECTION_V1 = True')))
        throw new Error('当前引擎不支持选页，已停止任务');
    const selectionFile = join(tmpDir, 'selection.json');
    const replay = join(tmpDir, 'replay.sqlite');
    const prepared = metadata.selection ? await prepareSelection(ref, metadata.selection, selectionFile, replay) : null;
    const offline = prepared?.selection.mode === 'reflow';
    task.pool.supported = useDriver && !offline;
    const planFile = join(tmpDir, 'plan.json');
    if (useDriver) {
        const plan = await readPlan();
        task.pool.memoryMiB = plan.memoryMiB;
        await writeFile(planFile, JSON.stringify(plan), { mode: 0o600 });
    }
    if (useDriver && supported.has('pool-max-workers')) babelArgs.push('--pool-max-workers', '64');
    const cmd = useDriver && python ? python : bin;
    const args = useDriver ? [DRIVER_PATH, ...babelArgs] : babelArgs;
    // Windows 会锁住已加载的 .pyd。每个任务独占临时目录，子进程退出后由宿主回收。
    const useLayout = useDriver && process.platform === 'win32' && process.arch === 'x64'
        && process.env.DPR_BABELDOC_ENGINE !== 'system' && basename(dirname(dirname(bin))) === '.venv-pdf2zh';
    const layoutDir = useLayout ? await mkdtemp(join(tmpdir(), 'dpr-layout-')).catch((err) => {
        console.warn('[dsh-paper-reader] 无法准备实验排版，沿用现有引擎', err);
        return '';
    }) : '';
    await new Promise<void>((resolveDone) => {
        if (task.cancelled || tasks.get(ref.pdfPath) !== task) {
            resolveDone();
            return;
        }
        const stages: StageWeight[] = [];
        let paraErrs = 0; // babeldoc 的「Error translating paragraph.」计数（issue #31-3）
        let tail = '';
        let settled = false;
        // 子进程输出写文件而不是管道：①DSH 沙箱里 node 拿不到子进程管道（spawn EPERM）
        // ②翻译跑十几分钟，留一份完整日志比留 400 字符的尾巴好排查
        const logPath = join(scratch, `${stem}.babeldoc.log`);
        let spawnError: Error | null = null;
        let logFd = -1;
        try {
            logFd = openSync(logPath, 'w');
        }
        catch (e) {
            spawnError = e instanceof Error ? e : new Error(String(e));
        }
        const workerEnv = stripBracketedIpv6Loopback(process.env);
        for (const key of ['DPR_SELECTION','DPR_PAGE_MODE','DPR_REPLAY','DPR_VOLUME_START','DPR_VOLUME_STOP','DPR_SOURCE_ID','DPR_HEARTBEAT']) delete workerEnv[key];
        const child = spawnError
            ? null
            : spawn(cmd, args, {
                env: {
                    ...workerEnv,
                    ...(useDriver ? { DPR_REPLAY: replay } : {}),
                    ...(prepared ? { DPR_SELECTION: selectionFile } : {}),
                    HF_ENDPOINT: 'https://hf-mirror.com',
                    PYTHONIOENCODING: 'utf-8',
                    DPR_PLAN_FILE: planFile,
                    DPR_THINKING: thinking,
                    DPR_REUSE_MODELS: options.reuseAcrossModels ? '1' : '0',
                    DPR_HARNESS_PRIMARY: metadata.endpointId === 'harness' ? '1' : '0',
                    DPR_CONTROL: task.pool.path,
                    DPR_PRIMARY: createHash('sha256').update(JSON.stringify([metadata.endpointId, ep.model,
                        metadata.endpointId === 'harness' ? metadata.provider : ep.baseUrl])).digest('hex'),
                    DPR_CHECKPOINTS: join(dshHome(), '.dsh-paper-reader', 'checkpoints'),
                    DPR_LAYOUT_DIR: layoutDir,
                    DPR_SPLIT_TOKENS: String(options.splitTokens),
                    DPR_MAX_OUTPUT_TOKENS: String(options.maxOutputTokens),
                    // 版面检测推理设备：cpu=维持 babeldoc 原行为；dml/cuda/auto 交给驱动脚本
                    // 换 GPU provider，运行时缺失时驱动会如实回落 CPU 并写日志。
                    DPR_ONNX_DEVICE: options.layoutDevice ?? 'cpu',
                    ...openCodeDriverEnv(ep.baseUrl, ocSession),
                },
                windowsHide: true,
                stdio: ['ignore', logFd, logFd],
            });
        task.kill = () => {
            try { child?.kill(); } catch { /* 已退出 */ }
        };
        if (logFd >= 0)
            try {
                closeSync(logFd);
            }
            catch { /* 子进程已持有自己的副本 */ }
        const idle = new TranslationIdleGuard();
        let timedOut = false;
        let unavailable = false;
        const handleLine = (line: string): void => {
            if (task.cancelled || tasks.get(ref.pdfPath) !== task) return;
            const raw = line.trim();
            if (!raw)
                return;
            if (!raw.startsWith('@@DPR@@ ')) {
                // babeldoc 自己的输出（错误/warning）：留最后一段当失败原因
                // issue #31-3：段落失败要单独计数——babeldoc 段落全败时退出码仍是 0
                if (/^Error translating paragraph/i.test(raw)) paraErrs++;
                tail = `${tail}\n${raw}`.slice(-MAX_TAIL_CHARS);
                return;
            }
            let event: DriverEvent;
            try {
                event = JSON.parse(raw.slice('@@DPR@@ '.length)) as DriverEvent;
            }
            catch {
                return;
            }
            if (event.kind === 'pool-unavailable' && !unavailable) {
                unavailable = true;
                task.kill?.();
            }
            if (event.kind === 'volumes' || event.kind === 'volume-prefetch') {
                if (event.kind === 'volumes') task.pool.volumes = event;
                task.pool.ahead = prefetchLabel(event);
                if (tasks.get(ref.pdfPath) === task) translationActivity.prefetch(ref.pdfPath, task.pool.ahead);
                return;
            }
            if (event.kind === 'pool') task.pool.stats = event;
            if (event.kind === 'layout-cache') task.pool.layout = event;
            if (event.kind === 'stages' && Array.isArray(event.stages)) {
                stages.length = 0;
                for (const s of event.stages as Array<{ name?: unknown; weight?: unknown }>)
                    if (s && typeof s.name === 'string')
                        stages.push({ name: s.name, weight: typeof s.weight === 'number' ? s.weight : 0 });
                return;
            }
            if (event.kind !== 'progress')
                return;
            if (event.type === 'error') {
                if (typeof event.message === 'string')
                    tail = `${tail}\n${event.message}`.slice(-MAX_TAIL_CHARS);
                return;
            }
            idle.observe(event);
            if (event.type === 'finish' || event.type === 'progress_end')
                return;
            const progress = buildProgress(event, stages);
            if (progress.part && progress.totalParts && progress.totalParts > 1) {
                const prefix = '第 ' + progress.part + '/' + progress.totalParts + ' 卷 · ';
                progress.label = prefix + progress.label;
                progress.text = prefix + progress.text;
            }
            setTaskBusy(ref, task, { phase: `${progress.text}…`, progress });
        };
        // 增量 tail 日志文件（按字节偏移读，用 StringDecoder 防多字节字符被切断）
        const decoder = new StringDecoder('utf8');
        let readFd = -1;
        let readPos = 0;
        let pending = '';
        try {
            readFd = openSync(logPath, 'r');
        }
        catch { /* 读不到就只靠退出码判断 */ }
        const pump = (): void => {
            if (readFd < 0)
                return;
            let size = 0;
            try {
                size = fstatSync(readFd).size;
            }
            catch {
                return;
            }
            if (size <= readPos)
                return;
            const buf = Buffer.allocUnsafe(Math.min(size - readPos, 256 * 1024));
            let n = 0;
            try {
                n = readSync(readFd, buf, 0, buf.length, readPos);
            }
            catch {
                return;
            }
            if (n <= 0)
                return;
            readPos += n;
            pending += decoder.write(buf.subarray(0, n));
            let idx: number;
            while ((idx = pending.indexOf('\n')) >= 0) {
                const line = pending.slice(0, idx);
                pending = pending.slice(idx + 1);
                handleLine(line);
            }
            if (pending.length > 64 * 1024)
                pending = pending.slice(-4096);
        };
        const pumpTimer = setInterval(() => {
            // 先读取最新进度，再判断超时，避免事件循环延迟造成误杀。
            pump();
            if (!timedOut && !task.cancelled && idle.expired()) {
                timedOut = true;
                task.kill?.();
            }
        }, 250);
        const end = (code: number | null, error: Error | null): void => {
            if (settled)
                return;
            settled = true;
            clearInterval(pumpTimer);
            pump();
            pending += decoder.end();
            if (pending.trim())
                handleLine(pending);
            if (readFd >= 0)
                try {
                    closeSync(readFd);
                }
                catch { /* 无所谓 */ }
            void (async () => {
                if (task.cancelled || tasks.get(ref.pdfPath) !== task) {
                    setTaskBusy(ref, task, { error: '已取消翻译' });
                    resolveDone();
                    return;
                }
                if (unavailable) {
                    setTaskBusy(ref, task, { error: '所有翻译端点均不可用，请检查密钥、模型和额度后重试。已保存的缓存可复用。' });
                    resolveDone();
                    return;
                }
                if (timedOut) {
                    setTaskBusy(ref, task, { error: useDriver && readFd >= 0
                        ? '翻译已中止，连续 45 分钟未收到新进度。请检查翻译服务和网络后重试。'
                        : '翻译已中止，无法读取引擎进度，运行已达 45 分钟。请检查翻译引擎和日志。' });
                    resolveDone();
                    return;
                }
                if (error || code !== 0) {
                    const detail = (tail.trim() || error?.message || '').slice(-MAX_TAIL_CHARS);
                    console.error('[dsh-paper-reader] babeldoc failed:', detail);
                    const replayMissing = offline && /ReplayError|译文资料不足|版本译文归档缺失/.test(tail);
                    setTaskBusy(ref, task, { error: replayMissing
                        ? '本页译文缓存不完整或不可用，无法离线重排。原译文已保留，可选择重译本页。'
                        : `babeldoc 执行失败: ${detail || `退出码 ${code}`}${scannedHint(tail)}` });
                    resolveDone();
                    return;
                }
                // 产物从 scratch 发布为新的不可变版本：<名>.zh-CN.mono.pdf → vN/zh.pdf，.dual.pdf → vN/dual.pdf
                try {
                    // 不用 glob：其 pattern 里反斜杠是转义符，win32 的 join 路径会踩雷；readdir + 前后缀匹配全平台稳
                    const files = await readdir(tmpDir);
                    // issue #31-3：发布前抽检中文含量——段落全败时 babeldoc 退出码 0、产物是纯英文，
                    // 绝不能当成功发布；产物留在 tmp 供排查，日志路径一并给出
                    const mono = files.find((f) => f.startsWith(outputStem) && f.endsWith('.zh-CN.mono.pdf'));
                    const dual = mono ? null : files.find((f) => f.startsWith(outputStem) && f.endsWith('.zh-CN.dual.pdf'));
                    const probe = mono ?? dual ? join(tmpDir, (mono ?? dual)!) : null;
                    let total = 0;
                    if (prepared) await verifySelection(selectionFile, paraErrs);
                    else if (probe) {
                        // -1 = 抽检自身失败(产物连解析都过不去,交给既有产物校验),绝不拦截发布
                        let cjk = -1;
                        try { cjk = await countCjkInPdf(probe, n => { total = n; }); } catch { /* 抽检失败不拦 */ }
                        if (cjk >= 0 && cjk < ZH_EMPTY_THRESHOLD) {
                            console.error(`[dsh-paper-reader] 译文中文含量异常(${cjk} CJK/采样5页,段落失败 ${paraErrs} 次): ${ref.name}`);
                            setTaskBusy(ref, task, {
                                error: `翻译实际未产出中文（采样仅 ${cjk} 个中文字符${paraErrs > 0 ? `，${paraErrs} 个段落翻译失败` : ''}）。产物未发布，完整日志：${logPath}`,
                            });
                            resolveDone();
                            return;
                        }
                    }
                    const outputs: Array<{ source: string; variant: 'zh' | 'dual' }> = [];
                    for (const f of files) {
                        if (f.startsWith(outputStem) && f.endsWith('.zh-CN.mono.pdf')) outputs.push({ source: join(tmpDir, f), variant: 'zh' });
                        if (f.startsWith(outputStem) && f.endsWith('.zh-CN.dual.pdf')) outputs.push({ source: join(tmpDir, f), variant: 'dual' });
                    }
                    if (!outputs.length) {
                        const why = tail.trim().split('\n').pop() ?? '';
                        setTaskBusy(ref, task, { error: `babeldoc 未产出译文 PDF${why ? `：${why}` : ''}${scannedHint(tail)}` });
                        resolveDone();
                        return;
                    }
                    // 先完整发布到新的不可变版本目录，再一次切换 activeId；当前版本在翻译/校验期间始终可用。
                    const alignment = await collectAlignment(workParent, outputStem);
                    const candidate: import('./translation-versions.js').PublishVersionInput = {
                        ...(prepared ? { target: prepared.selection, translatedPages: prepared.translatedPages } :
                            total && !paraErrs ? { translatedPages: Array.from({length: total}, (_, i) => i + 1) } : {}),
                        ...(existsSync(replay) ? { replaySource: replay } : {}),
                        isCancelled: () => task.cancelled || tasks.get(ref.pdfPath) !== task,
                        ...(offline ? {} : {
                            model: [ep.model, ...task.pool.models].join(' + '),
                            provider: metadata.provider ?? null,
                            endpointId: metadata.endpointId ?? null,
                        }),
                        files: outputs,
                        alignment: prepared?.base ? await mergeAlignment(ref, prepared.base, prepared.selection, alignment) : alignment,
                    };
                    if (metadata.stageRepair) {
                        await metadata.stageRepair(candidate);
                    } else {
                        const version = await publishTranslationVersion(ref, candidate);
                        if (!version.variants.zh && !version.variants.dual) throw new Error('译文版本发布失败：没有可用变体');
                    }
                    // 发布完成才回收本次工作目录，失败时保留现场和日志。
                    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
                    if (paraErrs > 0)
                        console.warn(`[dsh-paper-reader] babeldoc done（含 ${paraErrs} 个段落失败，对应段落保留原文）: ${ref.name}，日志：${logPath}`);
                    if (tasks.get(ref.pdfPath) === task) busy.delete(ref.pdfPath);
                    console.log(`[dsh-paper-reader] babeldoc done: ${ref.name}`);
                }
                catch (e) {
                    setTaskBusy(ref, task, { error: `移动译文产物失败: ${e instanceof Error ? e.message : String(e)}` });
                }
                resolveDone();
            })();
        };
        if (!child) {
            end(null, spawnError ?? new Error('无法启动翻译进程'));
            return;
        }
        child.on('error', (err) => end(null, err));
        child.on('close', (code: number | null) => end(code, null));
    }).finally(async () => {
        if (layoutDir) await rm(layoutDir, { recursive: true, force: true, maxRetries: 3 })
            .catch(err => console.warn('[dsh-paper-reader] 无法清理排版临时目录', err));
    });
}

/** 解析 PDF 变体路径（原文 / 当前或指定译文版本）。 */
export function pdfVariantPath(ref: TranslatePaperRef, variant: string | null, versionId?: string | null): string {
    if (variant === 'zh' || variant === 'dual')
        return translationVariantPath(ref, variant, versionId);
    return ref.pdfPath;
}

export function prefetchLabel(event: DriverEvent): string {
    const { part, state, pages, total } = event;
    if (event.kind !== 'volume-prefetch' || typeof part !== 'number' || typeof pages !== 'number'
        || typeof total !== 'number' || part < 2 || pages < 0 || total < 1 || pages > total) return '';
    if (state === 'ready') return '第 ' + part + ' 卷版面已就绪';
    if (state === 'waiting') return '第 ' + part + ' 卷预分析等待内存';
    if (state === 'running') return '预分析第 ' + part + ' 卷 · ' + pages + '/' + total + ' 页';
    return '';
}

export function canWarmNextPaper(progress?: TranslateProgress): boolean {
    return progress?.stage === 'Translate Paragraphs' &&
        (!progress.totalParts || progress.totalParts <= 1 || progress.part === progress.totalParts);
}

export function canPrewarm(): boolean {
    if (tasks.size !== 1 || freemem() < 1800 * 1024 ** 2) return false;
    const path = tasks.keys().next().value;
    if (!path) return false;
    const pool = tasks.get(path)?.pool;
    const rss = Number((pool?.stats as { rss?: unknown })?.rss);
    if (pool && (pool.memoryMiB < 2048 || rss + 1024 > pool.memoryMiB)) return false;
    return canWarmNextPaper(busy.get(path)?.progress);
}

/** A separate one-page-at-a-time worker has no model credentials and never publishes a PDF. */
export async function prewarmLayout(dataDir: string, source: string, options: TranslationRunOptions,
    signal: AbortSignal, report: (text: string) => void): Promise<boolean> {
    const bin = await findBabeldoc(dataDir);
    const python = resolveDriverPython(bin);
    if (!bin || !python || !existsSync(DRIVER_PATH) || signal.aborted) return false;
    const work = await mkdtemp(join(tmpdir(), 'dpr-prewarm-'));
    const bundled = process.platform === 'win32' && process.arch === 'x64'
        && basename(dirname(dirname(bin))) === '.venv-pdf2zh';
    try {
        return await new Promise<boolean>((resolve, reject) => {
            if (signal.aborted) { resolve(false); return; }
            const child = spawn(python, [DRIVER_PATH, '--dpr-prewarm', source, work], {
                windowsHide: true, stdio: 'ignore',
                env: { ...stripBracketedIpv6Loopback(process.env),
                    DPR_CHECKPOINTS: join(dshHome(), '.dsh-paper-reader', 'checkpoints'),
                    DPR_LAYOUT_DIR: bundled ? work : '', DPR_ONNX_DEVICE: options.layoutDevice,
                    OMP_NUM_THREADS: '1', PYTHONDONTWRITEBYTECODE: '1' },
            });
            let stopping = false;
            let progress = '';
            let advanced = performance.now();
            const stop = () => {
                if (stopping) return;
                stopping = true;
                void writeFile(join(work, 'stop'), '').catch(() => {});
            };
            signal.addEventListener('abort', stop, { once: true });
            const timer = setInterval(() => {
                if (freemem() < 960 * 1024 ** 2 || performance.now() - advanced > 5 * 60_000) stop();
                void readFile(join(work, 'progress'), 'utf8').then(text => {
                    if (/^\d+\/\d+$/.test(text) && progress !== text) {
                        progress = text;
                        advanced = performance.now();
                        report(text);
                    }
                }).catch(() => {});
            }, 1000);
            child.once('error', reject);
            child.once('close', code => {
                clearInterval(timer);
                signal.removeEventListener('abort', stop);
                resolve(code === 0);
            });
        });
    } finally {
        await rm(work, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    }
}
