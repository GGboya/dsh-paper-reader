import { basename } from 'node:path'
import type { TranslateProgress } from './translate.ts'
import type { BatchPaper, TranslationQueue } from './translation-queue.ts'

type Snapshot = ReturnType<TranslationQueue['list']>
type Job = BatchPaper & { dir: string; ahead?: string; phase?: string; progress?: TranslateProgress }
type Outcome = BatchPaper & { dir: string; failed: boolean; at: number }
const identity = (p: BatchPaper) => JSON.stringify([p.topic, p.name])

/** One entry per running PDF. Only public display fields cross the host boundary. */
export class TranslationActivity {
  private active = new Map<string, Job>()
  private outcomes = new Map<string, Outcome>()

  start(dir: string, paper: Partial<BatchPaper> & { pdfPath: string }) {
    const { pdfPath, topic = '', name = basename(paper.pdfPath) } = paper
    this.outcomes.delete(pdfPath)
    this.active.set(pdfPath, { dir, topic, name })
  }

  update(path: string, phase?: string, progress?: TranslateProgress) {
    const job = this.active.get(path)
    if (job) Object.assign(job, { phase, progress })
  }

  prefetch(path: string, text: string) {
    const job = this.active.get(path)
    if (job) job.ahead = text
  }

  finish(path: string, status: 'done' | 'cancelled' | 'failed', at = Date.now()) {
    const job = this.active.get(path)
    this.active.delete(path)
    if (!job || status === 'cancelled') return
    const { dir, topic, name } = job
    this.outcomes.set(path, { dir, topic, name, failed: status === 'failed', at })
    if (this.outcomes.size > 100) this.outcomes.delete(this.outcomes.keys().next().value!)
  }

  summary(dir: string, queue: Snapshot, now = Date.now()) {
    const running = new Map<string, BatchPaper & { phase?: string | undefined; overall?: number | null | undefined }>()
    const pending = new Set<string>()
    const failed = new Map<string, BatchPaper>()
    let waiting = 0, warming = 0, completedUntil = 0
    for (const job of this.active.values()) {
      if (job.dir !== dir) continue
      const { topic, name, phase, progress } = job
      running.set(identity(job), { topic, name, phase: progress?.label || phase, overall: progress?.overall, ...(job.ahead && { ahead: job.ahead }) })
    }
    for (const row of queue.rows) {
      const id = identity(row)
      if (running.has(id) || pending.has(id)) continue
      if (row.state === 'running') running.set(id, { topic: row.topic, name: row.name })
      else {
        pending.add(id)
        if (row.state === 'warming') warming++
        else waiting++
      }
    }
    const addFailure = (p: BatchPaper) => {
      const id = identity(p)
      if (!pending.has(id) && !running.has(id)) failed.set(id, { topic: p.topic, name: p.name })
    }
    for (const entry of queue.recent) {
      if (entry.state === 'failed' && entry.finishedAt && now - entry.finishedAt < 300000) addFailure(entry)
    }
    for (const [path, outcome] of this.outcomes) {
      if (now - outcome.at >= 300000) { this.outcomes.delete(path); continue }
      if (outcome.dir !== dir) continue
      if (outcome.failed) addFailure(outcome)
      else {
        failed.delete(identity(outcome))
        completedUntil = Math.max(completedUntil, outcome.at + 8000)
      }
    }
    return { running: [...running.values()], waiting, warming, paused: queue.paused && pending.size > 0,
      failed: [...failed.values()], completedMs: Math.max(0, completedUntil - now) }
  }
}

export const translationActivity = new TranslationActivity()
