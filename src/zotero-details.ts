// 详细导入显式开启。Zotero 标注的坐标系与阅读器文本偏移不同，保留原始数据，绝不猜锚点。
import { randomUUID } from 'node:crypto'
import { constants, copyFileSync, lstatSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { validZoteroPdf } from './library.ts'
import { MAX_NOTE_BODY, MAX_NOTES_PER_PAPER, validateNoteInput } from './notes.ts'
import { attachmentName, type PaperRecord } from './paper-record.ts'

type Child = { key?: string; data?: { itemType?: string; note?: string; contentType?: string; filename?: string } }
function plainText(html: string) {
  const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
  return html.replace(/<br\s*\/?>|<\/(?:p|div|li|h[1-6])>/gi, '\n').replace(/<[^>]*>/g, '')
    .replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#x[\da-f]+);/gi, (s, k: string) => {
      const n = Number(k.slice(1).replace(/^x/i, '0x'))
      return entities[k] ?? (Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : s)
    }).trim()
}

export async function collectDetails(parent: unknown[], primary: string | undefined,
  children: (key: string) => Promise<unknown[]>, resolve: (key: string) => Promise<string>) {
  const rows = parent as Child[]
  const extra: Array<{ file: string; name: string }> = []
  const archive = rows.filter(c => c?.data?.itemType === 'note')
  for (const c of rows) {
    if (!c?.key || c.key === primary || c.data?.contentType !== 'application/pdf') continue
    const name = c.data.filename || c.key + '.pdf'
    if (/-(?:zh|en|dual)\.pdf$/i.test(name)) continue
    const file = await resolve(c.key)
    if (!validZoteroPdf(file)) throw new Error('附加 PDF 不可用：' + name)
    extra.push({ file, name: name.replace(/[\\/\x00-\x1f]/g, '_').slice(0, 250) })
  }
  if (primary) {
    for (const c of await children(primary) as Child[]) {
      if (c?.data?.itemType === 'annotation' || c?.data?.itemType === 'note') archive.push(c)
    }
  }

  // 所有异步请求均在创建文件夹之前完成，避免回滚导入时影响其他写入。
  return (dir: string, stem: string, record: PaperRecord) => {
    for (const { file, name } of extra) {
      if (!validZoteroPdf(file)) throw new Error('附加 PDF 已变化：' + name)
      const id = randomUUID()
      const target = join(dir, attachmentName(stem, id))
      copyFileSync(file, target, constants.COPYFILE_EXCL)
      record.attachments.push({ id, name, bytes: lstatSync(target).size })
    }
    if (!archive.length) return
    const id = randomUUID()
    const json = JSON.stringify(archive, null, 2)
    writeFileSync(join(dir, attachmentName(stem, id)), json, { flag: 'wx', mode: 0o600 })
    record.attachments.push({ id, name: 'Zotero.json', bytes: Buffer.byteLength(json) })
    const notes = []
    for (const c of archive) {
      // 只有独立的文字笔记进入 .notes.json，高亮与批注始终和模型可授权读取的笔记隔离。
      if (c.data?.itemType !== 'note' || typeof c.data.note !== 'string') continue
      const body = plainText(c.data.note)
      for (let i = 0; i < body.length; i += MAX_NOTE_BODY) {
        if (notes.length >= MAX_NOTES_PER_PAPER) throw new Error('笔记数量超过单篇上限')
        const part = body.slice(i, i + MAX_NOTE_BODY).trim()
        if (part) notes.push(validateNoteInput({ body: part }))
      }
    }
    if (notes.length) writeFileSync(join(dir, stem + '.notes.json'),
      JSON.stringify({ v: 1, notes, updated: new Date().toISOString() }), { flag: 'wx', mode: 0o600 })
  }
}
