// 将 V1 structured_content.json 转成阅读器的逐页块列表。只用原始 page_idx，不按数组下标推测页号。
import type { MineruBlock } from './mineru.ts'

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

// V1 坐标是矫正后页面的 0–1 比例。OCR 给出逆变换时先把四角映回原页，再转为阅读器千分坐标。
function sourceBox(box: unknown, matrix: unknown): number[] | undefined {
  if (!Array.isArray(box) || box.length !== 4 || !box.every(v => Number.isFinite(v) && v >= 0 && v <= 1)) return
  const [x0, y0, x1, y1] = box
  if (x0 >= x1 || y0 >= y1) return
  let left = x0, top = y0, right = x1, bottom = y1
  if (matrix !== undefined) {
    if (!Array.isArray(matrix) || matrix.length !== 3 ||
        !matrix.every(row => Array.isArray(row) && row.length === 3 && row.every(Number.isFinite))) return
    const [[a, b, c], [d, e, f], [g, h, i]] = matrix
    left = top = 1
    right = bottom = 0
    for (const x of [x0, x1]) for (const y of [y0, y1]) {
      const z = g * x + h * y + i
      if (!Number.isFinite(z) || z <= 1e-6) return
      const u = (a * x + b * y + c) / z, v = (d * x + e * y + f) / z
      if (!Number.isFinite(u) || !Number.isFinite(v)) return
      left = Math.min(left, u)
      top = Math.min(top, v)
      right = Math.max(right, u)
      bottom = Math.max(bottom, v)
    }
    left = Math.max(0, left)
    top = Math.max(0, top)
    right = Math.min(1, right)
    bottom = Math.min(1, bottom)
  }
  if (left < right && top < bottom) return [left, top, right, bottom].map(v => v * 1000)
}

function annotations(items: unknown): string[] {
  return Array.isArray(items) ? items.flatMap(item =>
    record(item) && typeof item.content === 'string' ? [item.content] : []) : []
}

export function structuredContent(doc: unknown): { blocks: MineruBlock[]; pageCount: number } {
  if (!record(doc) || !Array.isArray(doc.pages)) throw new Error('缺少 pages')
  const transforms = record(doc.extensions) ? doc.extensions.mineru_source_transforms : undefined
  const blocks: MineruBlock[] = []
  let pageCount = 0
  for (const page of doc.pages) {
    if (!record(page) || typeof page.page_idx !== 'number' || !Number.isSafeInteger(page.page_idx) ||
        page.page_idx < pageCount || !Array.isArray(page.blocks)) throw new Error('页码或分块无效')
    const index = page.page_idx
    pageCount = index + 1
    const matrix = record(transforms) ? transforms[index] : transforms
    for (const item of page.blocks) {
      if (!record(item) || typeof item.type !== 'string') throw new Error('分块无效')
      const { type, content } = item
      const bbox = sourceBox(item.bbox, matrix)
      const block: MineruBlock = { page_idx: index, type, ...(bbox ? { bbox } : {}) }
      const text = typeof content === 'string' ? content : ''
      const captions = annotations(item.captions), footnotes = annotations(item.footnotes)
      if (type === 'table') {
        block.table_caption = captions
        block.table_body = text
        block.table_footnote = footnotes
      } else if (type === 'image' || type === 'chart') {
        block.image_caption = captions
        block.image_footnote = footnotes
      } else if (type === 'equation') {
        if (!text.trim()) continue // Flash 可能只返回图片，不创建空公式热区。
        block.text = text.trim().startsWith('$$') ? text : `$$\n${text}\n$$`
        block.text_format = 'latex'
      } else {
        block.text = [...captions, text, ...footnotes].filter(Boolean).join('\n')
      }
      blocks.push(block)
    }
  }
  return { blocks, pageCount }
}
