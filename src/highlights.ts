// highlights.ts — 文献级高亮：每篇论文一个 `<论文>.highlights.json`，与 `<论文>.notes.json` 同目录。
//
// 高亮 = 给原文的一段区间铺一层颜色（可选一句批注）。存储跟着文献走（换浏览器/换机器不丢，
// 改名/删除论文时随文献一起搬家），理由与 notes.ts 相同。
//
// 为什么与笔记**分文件**存（而不是往 notes.json 里塞一条 kind='highlight'）：
//   · 旧版本插件读 notes.json 时会把「没有正文」的条目当坏数据丢掉——高亮混进去，一降级就全没了；
//   · notes.ts 的校验（正文必填）不用松动，既有笔记的语义一字不变。
//
// 这个文件只做「读 / 写 / 校验 / 原子落盘」；HTTP 转接在 host.ts。
// 锚点约定与笔记完全一致：`anchor = {page, start, end, doc?}` 是「该页文本层拼接串」里的字符区间，
// 由阅读器在划词时算出来，这里只当不透明数据校验范围（复用 notes.ts 的 normalizeAnchor）。

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { normalizeAnchor, type NoteAnchor } from './notes.ts';

/** 四种高亮色。阅读器 `reader/index.html` 的调色板与 `.hl-band[data-color]` 样式按同一份顺序画。 */
export const HIGHLIGHT_COLORS = ['yellow', 'green', 'blue', 'pink'] as const;
export type HighlightColor = (typeof HIGHLIGHT_COLORS)[number];

export interface PaperHighlight {
    id: string;
    quote: string;
    /** 高亮必须有锚点：没有可定位的原文位置就不是高亮 */
    anchor: NoteAnchor;
    color: HighlightColor;
    /** 批注（可空） */
    body: string;
    created: string;
    updated: string;
}

export interface HighlightsFile {
    v: 1;
    updated: string | null;
    highlights: PaperHighlight[];
}

/** 单条批注上限（批注是短话，不是笔记；超出截断而不是报错）。 */
export const MAX_HIGHLIGHT_BODY = 4000;
/** 单篇上限：防御性封顶，避免一条脏数据把文件写成几 MB。 */
export const MAX_HIGHLIGHTS_PER_PAPER = 2000;
const MAX_QUOTE = 1200;

/** `<论文>.pdf` → `<论文>.highlights.json` */
export function highlightsPathFor(pdfPath: string): string {
    return pdfPath.slice(0, -4) + '.highlights.json';
}

export class HighlightError extends Error {
    readonly code: string;
    constructor(message: string, code = 'bad-highlight') {
        super(message);
        this.name = 'HighlightError';
        this.code = code;
    }
}

export function isHighlightError(err: unknown): err is HighlightError {
    return err instanceof HighlightError;
}

function emptyFile(): HighlightsFile {
    return { v: 1, updated: null, highlights: [] };
}

function isColor(v: unknown): v is HighlightColor {
    return (HIGHLIGHT_COLORS as readonly string[]).includes(v as string);
}

/** 只保留形状正确的条目（坏数据不连累整份文件）：没有合法锚点 / 颜色的条目丢弃。 */
function normalizeHighlight(raw: unknown): PaperHighlight | null {
    if (!raw || typeof raw !== 'object') return null;
    const o = raw as Record<string, unknown>;
    if (typeof o.id !== 'string' || !o.id || o.id.length > 80) return null;
    if (!isColor(o.color)) return null;
    const anchor = normalizeAnchor(o.anchor);
    if (!anchor) return null;
    const now = new Date().toISOString();
    const created = typeof o.created === 'string' && o.created ? o.created : now;
    return {
        id: o.id,
        quote: typeof o.quote === 'string' ? o.quote.slice(0, MAX_QUOTE) : '',
        anchor,
        color: o.color,
        body: typeof o.body === 'string' ? o.body.slice(0, MAX_HIGHLIGHT_BODY) : '',
        created,
        updated: typeof o.updated === 'string' && o.updated ? o.updated : created,
    };
}

/** 读：文件不存在 → 空文件；坏 JSON → 空文件（高亮坏了也别让阅读器打不开论文）。 */
export async function readHighlights(pdfPath: string): Promise<HighlightsFile> {
    const path = highlightsPathFor(pdfPath);
    let raw: string;
    try {
        raw = await readFile(path, 'utf8');
    } catch {
        return emptyFile();
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return emptyFile();
    }
    const o = (parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>;
    const list = Array.isArray(o.highlights) ? o.highlights : [];
    const highlights: PaperHighlight[] = [];
    for (const item of list) {
        const h = normalizeHighlight(item);
        if (h) highlights.push(h);
    }
    return {
        v: 1,
        updated: typeof o.updated === 'string' ? o.updated : null,
        highlights: highlights.slice(0, MAX_HIGHLIGHTS_PER_PAPER),
    };
}

/** 写：先写同目录临时文件再 rename（半截文件永远不会被读到）。
 *  临时名必须是 `${path}.tmp-<pid>-<hex>`：library-manage.ts 的 TMP_RE 只认这种形态，
 *  中断残留才会被 listArtifacts / 删除 / 改名当作这篇文献的临时产物一并处理。 */
export async function writeHighlights(pdfPath: string, file: HighlightsFile): Promise<void> {
    const path = highlightsPathFor(pdfPath);
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
    await writeFile(tmp, JSON.stringify(file, null, 2) + '\n', 'utf8');
    await rename(tmp, path);
}

/** 校验「用户提交的一条高亮」：id 可空（新建由服务端发）；锚点与颜色必填，批注可空。 */
export function validateHighlightInput(raw: unknown): PaperHighlight {
    if (!raw || typeof raw !== 'object') throw new HighlightError('高亮内容不合法');
    const o = raw as Record<string, unknown>;
    const anchor = normalizeAnchor(o.anchor);
    if (!anchor) throw new HighlightError('高亮缺少可定位的原文位置', 'no-anchor');
    if (!isColor(o.color)) throw new HighlightError('高亮颜色不合法', 'bad-color');
    const now = new Date().toISOString();
    return {
        id: typeof o.id === 'string' && o.id.trim() ? o.id.trim().slice(0, 80) : `h-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`,
        quote: typeof o.quote === 'string' ? o.quote.slice(0, MAX_QUOTE) : '',
        anchor,
        color: o.color,
        body: typeof o.body === 'string' ? o.body.trim().slice(0, MAX_HIGHLIGHT_BODY) : '',
        created: typeof o.created === 'string' && o.created ? o.created : now,
        updated: typeof o.updated === 'string' && o.updated ? o.updated : now,
    };
}

/** 新建或更新一条（按 id 判重）；返回整份文件，客户端整体替换即可。
 *  已知限制与 notes.ts 相同：整文件 read-modify-write、无跨进程锁（单用户插件，接受）。 */
export async function upsertHighlight(pdfPath: string, input: unknown): Promise<HighlightsFile> {
    const incoming = validateHighlightInput(input);
    const file = await readHighlights(pdfPath);
    const i = file.highlights.findIndex((h) => h.id === incoming.id);
    if (i >= 0) {
        // 已经存在的高亮：created 保持第一次的时间，updated 用这次的时间
        const old = file.highlights[i] as PaperHighlight;
        file.highlights[i] = { ...incoming, created: old.created, updated: new Date().toISOString() };
    } else {
        if (file.highlights.length >= MAX_HIGHLIGHTS_PER_PAPER) {
            throw new HighlightError(`高亮太多了（上限 ${MAX_HIGHLIGHTS_PER_PAPER} 条）`, 'too-many-highlights');
        }
        file.highlights.push(incoming);
    }
    file.updated = new Date().toISOString();
    await writeHighlights(pdfPath, file);
    return file;
}

/** 删除一条；找不到就当作已删除（幂等）。 */
export async function deleteHighlight(pdfPath: string, id: unknown): Promise<HighlightsFile> {
    const key = typeof id === 'string' ? id.trim() : '';
    if (!key) throw new HighlightError('缺少要删除的高亮 id');
    const file = await readHighlights(pdfPath);
    const before = file.highlights.length;
    file.highlights = file.highlights.filter((h) => h.id !== key);
    if (file.highlights.length === before) return file;
    file.updated = new Date().toISOString();
    await writeHighlights(pdfPath, file);
    return file;
}
