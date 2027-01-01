import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
export type Ticket = BatchPaper & { library: string; model: string; id: string; fingerprint: string }
export type BatchPaper = { topic: string; name: string }
type Result = 'done' | 'skipped' | 'failed'
type Warm = (signal: AbortSignal, report: (text: string) => void) => Promise<boolean>
type Job = BatchPaper & { ticket?: Ticket; warm?: Warm; library: string; model: string; run: () => Promise<Result> }
type Entry = Omit<Job, 'run' | 'warm'> & { finishedAt?: number; state: Result | 'waiting' | 'running' }
const same = (a: BatchPaper, b: BatchPaper) => a.topic === b.topic && a.name === b.name

/** Owned by the host, independent of reader/sidebar lifetime. Never replay paid work after restart. */
export class TranslationQueue {
  private waiting: Job[] = []
  private current: Job | undefined
  private recent: Entry[] = []
  private timer: ReturnType<typeof setTimeout> | undefined
  private disposed = false
  private paused = new Set<string>()
  private journalError = false
  private warmer: { job: Job; controller: AbortController; progress: string } | undefined
  private ready = new WeakSet<Job>()
  private attempted = new WeakSet<Job>()
  constructor(private occupied: () => boolean, private canWarm = () => false, private delay = 1500,
    private journal?: string, restore?: (ticket: Ticket) => Job,
    private activeLibrary: () => string = () => this.waiting[0]?.library ?? '') {
    if (!journal || !restore) return
    try {
      const history = JSON.parse(readFileSync(journal + '.history', 'utf8'))
      if (Array.isArray(history)) for (const item of history.slice(0, 1000)) {
        if (!['topic','name','library','model'].every(k => typeof item?.[k] === 'string') ||
            !['failed','done','skipped'].includes(item.state) || !Number.isFinite(item.finishedAt)) continue
        const { topic, name, library, model, state, finishedAt } = item
        this.recent.push({ topic, name, library, model, state, finishedAt })
      }
    } catch { /* Optional history must not interfere with queue recovery. */ }
    try {
      const items = JSON.parse(readFileSync(journal, 'utf8'))
      if (!Array.isArray(items) || items.length > 1001) throw Error()
      for (const t of items) {
        if (!['topic','name','library','model','id','fingerprint'].every(k => typeof t?.[k] === 'string')) throw Error()
      }
      this.waiting = items.map(restore)
      for (const job of this.waiting) this.paused.add(job.library)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.journalError = true
        console.warn('无法恢复翻译队列，请检查队列文件')
      }
    }
  }
  private persist() {
    if (!this.journal || this.disposed) return
    const items = [this.current, ...this.waiting].flatMap(j => j?.ticket ? [j.ticket] : [])
    const tmp = this.journal + '.' + randomUUID()
    try {
      mkdirSync(dirname(this.journal), { recursive: true, mode: 0o700 })
      writeFileSync(tmp, JSON.stringify(items), { flag: 'wx', mode: 0o600 })
      renameSync(tmp, this.journal)
    } catch {
      this.journalError = true
      console.warn('翻译队列保存失败，已暂停')
    }
  }

  private saveHistory() {
    if (!this.journal || this.disposed) return
    const file = this.journal + '.history'
    const tmp = file + '.' + randomUUID()
    try {
      writeFileSync(tmp, JSON.stringify(this.recent), { flag: 'wx', mode: 0o600 })
      renameSync(tmp, file)
    } catch { console.warn('翻译历史保存失败') }
  }

  // Reject stale snapshots and preserve other libraries' positions.
  reorder(library: string, order: BatchPaper[]) {
    const key = (p: BatchPaper) => JSON.stringify([p.topic, p.name])
    const jobs = new Map(this.waiting.filter(j => j.library === library).map(j => [key(j), j]))
    if (this.disposed || jobs.size !== order.length || new Set(order.map(key)).size !== order.length ||
        order.some(p => !jobs.has(key(p)))) return false
    const sorted = order.map(p => jobs.get(key(p))!)
    let index = 0
    this.waiting = this.waiting.map(j => j.library === library ? sorted[index++]! : j)
    if (this.warmer && this.warmer.job.library === library && this.warmer.job !== sorted[0]) this.warmer.controller.abort()
    this.persist()
    return true
  }

  private warm(job: Job) {
    if (!job.warm || this.warmer || this.attempted.has(job) || !this.canWarm()) return
    const worker = { job, controller: new AbortController(), progress: '' }
    this.warmer = worker
    this.attempted.add(job)
    void job.warm(worker.controller.signal, text => { worker.progress = text })
      .then(ok => { if (ok) this.ready.add(job) })
      .catch(() => { /* normal translation recomputes any missing pages */ })
      .finally(() => {
        if (worker.controller.signal.aborted) this.attempted.delete(job)
        this.warmer = undefined
        this.schedule()
      })
  }

  list(library: string) {
    const view = (job: Job, state: 'waiting' | 'running') => ({
      topic: job.topic, name: job.name, model: job.model,
      state: this.warmer?.job === job ? 'warming' : state === 'waiting' && this.ready.has(job) ? 'ready' : state,
      progress: this.warmer?.job === job ? this.warmer.progress : '',
    })
    const rows = this.waiting.filter(j => j.library === library).map(j => view(j, 'waiting'))
    if (this.current?.library === library) rows.unshift(view(this.current, 'running'))
    return { paused: this.journalError || this.paused.has(library), rows, recent: this.recent.filter(j => j.library === library) }
  }

  add(jobs: Job[]) {
    let added = 0
    for (const job of jobs) {
      if (this.disposed || this.waiting.length >= 1000) break
      const duplicate = (item: Job) => item.library === job.library && same(item, job)
      if (this.waiting.some(duplicate) || (this.current && duplicate(this.current))) continue
      this.recent = this.recent.filter(e => e.library !== job.library || !same(job, e))
      this.waiting.push(job)
      added++
    }
    this.schedule()
    if (added) { this.persist(); this.saveHistory() }
    return added
  }

  pause(value: boolean, library: string) {
    if (value) {
      this.paused.add(library)
      if (this.warmer?.job.library === library) this.warmer.controller.abort()
    } else {
      this.paused.delete(library)
      if (this.journalError) {
        this.journalError = false
        this.persist()
      }
    }
    this.schedule()
  }
  remove(library: string, paper?: BatchPaper) {
    this.waiting = this.waiting.filter(j => j.library !== library || (paper && !same(j, paper)))
    this.persist()
    if (this.warmer && !this.waiting.includes(this.warmer.job)) this.warmer.controller.abort()
  }
  get closed() { return this.disposed }
  close() {
    this.disposed = true
    this.warmer?.controller.abort()
    this.waiting = []
    clearTimeout(this.timer)
  }
  private schedule(ms = 0) {
    if (this.timer || this.disposed || this.journalError || !this.waiting.some(j => !this.paused.has(j.library))) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.next()
    }, ms)
    this.timer.unref()
  }
  private async next() {
    if (this.journalError || this.disposed) return
    // The active storage directory can change while this timer is pending.
    const active = this.activeLibrary()
    const index = this.waiting.findIndex(j => j.library === active)
    if (index < 0 || this.paused.has(active)) {
      this.schedule(this.delay)
      return
    }
    const job = this.waiting[index]!

    if (this.current || this.occupied() || this.warmer) {
      this.warm(job)
      this.schedule(this.delay)
      return
    }
    this.waiting.splice(index, 1)
    this.current = job
    this.schedule(this.delay)
    const { topic, name, library, model } = job
    let state: Result = 'failed'
    try { state = await job.run() } catch { /* never expose provider details in the library */ }
    this.recent.unshift({ topic, name, library, model, state, finishedAt: Date.now() })
    this.recent.length = Math.min(1000, this.recent.length)
    this.current = undefined
    this.persist()
    this.saveHistory()
    this.schedule()
  }
}
