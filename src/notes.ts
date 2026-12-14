// notes.ts — 文献级笔记：每篇论文一个 `<论文>.notes.json`，与 `<论文>.txt` / `.study.json` 同目录。
//
// 为什么放在论文旁边而不是浏览器 localStorage：笔记是用户的积累，必须跟文献走（换浏览器/换机器不丢），
// 而且和 `.study.json` 一样待在专题目录里，删除/改名论文时天然跟着一起搬。
//
// 这个文件只做「读 / 写 / 校验 / 原子落盘」；HTTP 转接在 host.ts（路由与错误码都在那边）。
// 锚点约定：`anchor = {page, start, end}` 是「该页文本层拼接串」里的字符区间，由阅读器在划词时算出来；
// 阅读器重渲染/缩放后按同一偏移重建 Range，所以这里只当不透明数据校验范围，不解释其语义。

import {
    checkRevision, loadAnnotations, nextRevision, protectOriginal, serializeAnnotation, writeAnnotations, type ReportProblem,
} from './annotation-store.ts';
import { randomUUID } from 'node:crypto';

export interface NoteAnchor {
    page: number;
    start: number;
    end: number;
    /** 锚点划在哪一份文档的文本层上：原文 'orig'（默认，缺省即它）/ 纯中文版 'zh'（分屏的中文列也是它）/
     *  中英对照版 'dual'。同一页在三份文档里文字各不相同，偏移只在自己那一份里成立。 */
    doc?: 'orig' | 'zh' | 'dual';
}

export interface PaperNote {
    id: string;
    quote: string;
    anchor?: NoteAnchor;
    body: string;
    created: string;
    updated: string;
}

export interface NotesFile {
    v: 1;
    updated: string | null;
    notes: PaperNote[];
}

/** 单条正文上限：与阅读器 `NOTE_BODY_MAX` 对齐（超出截断而不是报错，用户不会因为写太长丢内容）。 */
export const MAX_NOTE_BODY = 20000;
/** 单篇上限：防御性封顶，避免一条脏数据把文件写成几 MB。 */
export const MAX_NOTES_PER_PAPER = 2000;
const MAX_QUOTE = 1200;
const MAX_PAGE = 100000;

/** `<dataDir>/<topic>/<name>.pdf` → `<dataDir>/<topic>/<name>.notes.json` */
export function notesPathFor(pdfPath: string): string {
    return pdfPath.slice(0, -4) + '.notes.json';
}

export class NoteError extends Error {
    readonly code: string;
    constructor(message: string, code = 'bad-note') {
        super(message);
        this.name = 'NoteError';
        this.code = code;
    }
}

export function isNoteError(err: unknown): err is NoteError {
    return err instanceof NoteError;
}

function clampInt(v: unknown, lo: number, hi: number): number | null {
    const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
    if (!Number.isFinite(n)) return null;
    const i = Math.trunc(n);
    return i < lo || i > hi ? null : i;
}

/** 锚点校验（笔记与高亮共用同一份：`{page, start, end, doc?}`，只当不透明区间校验范围）。 */
export function normalizeAnchor(raw: unknown): NoteAnchor | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const o = raw as Record<string, unknown>;
    const page = clampInt(o.page, 1, MAX_PAGE);
    const start = clampInt(o.start, 0, 10_000_000);
    const end = clampInt(o.end, 0, 10_000_000);
    if (page === null || start === null || end === null || end <= start) return undefined;
    const anchor: NoteAnchor = { page, start, end };
    if (o.doc === 'zh' || o.doc === 'orig' || o.doc === 'dual') anchor.doc = o.doc;
    return anchor;
}

/** 只保留形状正确的条目（坏数据不连累整份文件） */
function normalizeNote(raw: unknown, fallbackTime: string): PaperNote | null {
    if (!raw || typeof raw !== 'object') return null;
    const o = raw as Record<string, unknown>;
    if (typeof o.id !== 'string' || !o.id || o.id.length > 80) return null;
    const body = typeof o.body === 'string' ? o.body : '';
    if (!body.trim()) return null;
    const quote = typeof o.quote === 'string' ? o.quote.slice(0, MAX_QUOTE) : '';
    const created = typeof o.created === 'string' && o.created ? o.created : fallbackTime;
    const updated = typeof o.updated === 'string' && o.updated ? o.updated : created;
    const out: PaperNote = { id: o.id, quote, body: body.slice(0, MAX_NOTE_BODY), created, updated };
    const anchor = normalizeAnchor(o.anchor);
    if (anchor) out.anchor = anchor;
    return out;
}

export async function readNotes(pdfPath: string, report?: ReportProblem): Promise<NotesFile> {
    const { updated, items } = await loadAnnotations(
        notesPathFor(pdfPath), 'notes', normalizeNote, MAX_NOTES_PER_PAPER, report,
    );
    return { v: 1, updated, notes: items };
}

export async function writeNotes(pdfPath: string, file: NotesFile): Promise<void> {
    await writeAnnotations(notesPathFor(pdfPath), file);
}

/** 校验「用户提交的一条笔记」：id 可空（新建由服务端发），正文必填。 */
export function validateNoteInput(raw: unknown): PaperNote {
    if (!raw || typeof raw !== 'object') throw new NoteError('笔记内容不合法');
    const o = raw as Record<string, unknown>;
    const body = typeof o.body === 'string' ? o.body.trim() : '';
    if (!body) throw new NoteError('笔记内容不能为空');
    const now = new Date().toISOString();
    const id = typeof o.id === 'string' && o.id.trim() ? o.id.trim().slice(0, 80) : `n-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
    const quote = typeof o.quote === 'string' ? o.quote.slice(0, MAX_QUOTE) : '';
    const created = typeof o.created === 'string' && o.created ? o.created : now;
    const updated = typeof o.updated === 'string' && o.updated ? o.updated : now;
    const out: PaperNote = { id, quote, body: body.slice(0, MAX_NOTE_BODY), created, updated };
    const anchor = normalizeAnchor(o.anchor);
    if (anchor) out.anchor = anchor;
    return out;
}

export async function upsertNote(pdfPath: string, input: unknown, expectedUpdated?: unknown): Promise<NotesFile> {
    const incoming = validateNoteInput(input);
    return serializeAnnotation(notesPathFor(pdfPath), async () => {
        const file = await readNotes(pdfPath, protectOriginal);
        const i = file.notes.findIndex((n) => n.id === incoming.id);
        checkRevision(expectedUpdated, file.notes[i]);
        if (i >= 0) {
            const old = file.notes[i] as PaperNote;
            // 已经存在的笔记：created 保持第一次的时间，updated 用这次的时间
            const next: PaperNote = {
                id: old.id,
                quote: incoming.quote,
                body: incoming.body,
                created: old.created,
                updated: nextRevision(old.updated),
            };
            const anchor = incoming.anchor;
            if (anchor) next.anchor = anchor;
            file.notes[i] = next;
        } else {
            if (file.notes.length >= MAX_NOTES_PER_PAPER) throw new NoteError(`笔记太多了（上限 ${MAX_NOTES_PER_PAPER} 条）`, 'too-many-notes');
            file.notes.push(incoming);
        }
        file.updated = nextRevision(file.updated);
        await writeNotes(pdfPath, file);
        return file;
    });
}

export async function deleteNote(pdfPath: string, id: unknown, expectedUpdated?: unknown): Promise<NotesFile> {
    const key = typeof id === 'string' ? id.trim() : '';
    if (!key) throw new NoteError('缺少要删除的笔记 id');
    return serializeAnnotation(notesPathFor(pdfPath), async () => {
        const file = await readNotes(pdfPath, protectOriginal);
        checkRevision(expectedUpdated, file.notes.find(item => item.id === key));
        const before = file.notes.length;
        file.notes = file.notes.filter((n) => n.id !== key);
        if (file.notes.length === before) return file;
        file.updated = nextRevision(file.updated);
        await writeNotes(pdfPath, file);
        return file;
    });
}
