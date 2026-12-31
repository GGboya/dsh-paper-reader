import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

type Choice = { id: string; qps: number; limit: number }
export type PoolEntry = Choice & { model: string; baseUrl: string }
type Saved = { id: string; model?: string; baseUrl?: string; apiKey?: string }

export function poolEntries(input: unknown, primary: string, saved: Saved[]): PoolEntry[] {
  if (!Array.isArray(input) || input.length > 5) throw new Error('最多选择 5 个附加端点')
  const seen = new Set([primary])
  return input.map(item => {
    const { id, qps, limit } = item ?? {}
    const endpoint = saved.find(e => e.id === id)
    if (!endpoint?.apiKey || !endpoint.model || !endpoint.baseUrl || seen.has(id))
      throw new Error('请选择已配置的其他翻译端点')
    const url = new URL(endpoint.baseUrl)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
      throw new Error('请使用不含凭据或查询参数的模型地址')
    if (![qps, limit].every(v => Number.isInteger(v) && v >= 1 && v <= 32))
      throw new Error('QPS 和并发数应为 1 到 32 的整数')
    seen.add(id)
    return { id, qps, limit, model: endpoint.model, baseUrl: endpoint.baseUrl }
  })
}

// No API keys in the job file. The driver resolves the pinned ID, URL and model
// against the same private translate.json as the host.
export class TaskPool {
  readonly id = randomUUID()
  readonly path: string
  private directory: string
  private revision = ''
  private entries: PoolEntry[] = []
  private writing = false
  private closed = false
  readonly models = new Set<string>()
  volumes: unknown = null
  ahead = ''
  memoryMiB = 4096
  stats: unknown = null
  layout: unknown = null
  supported = true

  constructor(home: string, readonly primary: string, readonly model: string, readonly qps: number) {
    this.directory = join(home, '.dsh-paper-reader', 'pool')
    this.path = join(this.directory, this.id + '.json')
  }

  view() {
    return { job: this.id, primary: this.primary, model: this.model, qps: this.qps,
      revision: this.revision, supported: this.supported, stats: this.stats, ahead: this.ahead, volumes: this.volumes, layout: this.layout,
      entries: this.entries.map(({ id, qps, limit }) => ({ id, qps, limit })) }
  }

  async update(entries: PoolEntry[], revision = '') {
    if (this.closed || this.writing || revision !== this.revision || !this.supported)
      throw new Error('翻译状态已改变，请重新打开模型池')
    this.writing = true
    const next = randomUUID()
    const temp = this.path + '.tmp'
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 })
      await writeFile(temp, JSON.stringify({ revision: next, entries }), { mode: 0o600, flag: 'wx' })
      await rename(temp, this.path)
      if (this.closed) {
        await rm(this.path, { force: true })
        throw new Error('翻译已结束')
      }
      this.entries = entries
      this.revision = next
      for (const entry of entries) this.models.add(entry.model)
    } finally {
      await rm(temp, { force: true }).catch(() => {})
      this.writing = false
    }
  }

  async close() {
    this.closed = true
    await rm(this.path, { force: true }).catch(() => {})
  }
}
