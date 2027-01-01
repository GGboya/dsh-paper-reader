import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { TranslationQueue } from '../dist/translation-queue.js'

async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) return
    await delay(10)
  }
  assert.fail('queue did not reach expected state')
}
const job = (name, run, warm) => ({ topic: 'manual', name, library: 'l', model: 'm', run, warm })

test('A 翻译期间只预分析 B，B 不提前发模型请求，A 失败不阻塞 B', async t => {
  let translating = false
  const queue = new TranslationQueue(() => false, () => translating, 5)
  t.after(() => queue.close())
  const steps = []
  const a = Promise.withResolvers()
  const b = Promise.withResolvers()
  const jobs = [job('A', async () => { steps.push('A'); return a.promise }),
    job('B', async () => { steps.push('B'); return 'done' }, async () => { steps.push('warmB'); return b.promise }),
    job('C', async () => { steps.push('C'); return 'done' }, async () => { steps.push('warmC'); return true })]
  assert.equal(queue.add(jobs), 3)
  assert.equal(queue.add(jobs), 0)
  await until(() => steps.length)
  await delay(25)
  assert.deepEqual(steps, ['A'])
  translating = true
  await until(() => steps.length === 2)
  assert.equal(queue.list('l').rows[1].state, 'warming')
  b.resolve(true)
  await until(() => queue.list('l').rows[1].state === 'ready')
  assert.deepEqual(steps, ['A', 'warmB'])
  translating = false
  a.reject(new Error('test'))
  await until(() => queue.list('l').recent.length === 3)
  assert.deepEqual(steps, ['A', 'warmB', 'B', 'C'])
  assert.deepEqual(queue.list('l').recent.map(p => p.state), ['done','done','failed'])
})

test('移除和暂停不会中止正在翻译的文档，清空只影响所在文献库', async t => {
  let occupied = true, aborted = false, calls = 0
  const queue = new TranslationQueue(() => occupied, () => true, 5)
  t.after(() => queue.close())
  const run = async () => { calls++; return 'done' }
  const warm = signal => new Promise(resolve => signal.addEventListener('abort', () => { aborted = true; resolve(false) }))
  queue.add([job('A', run, warm), job('B', run), { ...job('C',run), library: 'other' }])
  await until(() => queue.list('l').rows[0].state === 'warming')
  queue.remove('l', { topic: 'manual', name: 'A' })
  assert.ok(aborted)
  queue.pause(true,'l')
  occupied = false
  await delay(20)
  assert.equal(calls, 0)
  queue.pause(true,'other')
  queue.remove('l')
  assert.equal(queue.list('other').rows.length, 1)
  queue.pause(false,'other')
  await until(() => calls === 1)
  assert.equal(queue.list('l').rows.length, 0)
})

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { validatePlan } from '../dist/translation-plan.js'

test('persist interrupted and waiting jobs, require manual resume and persist removals', async t => {
  const dir = mkdtempSync(join(tmpdir(),'dpr-queue-'))
  t.after(() => rmSync(dir,{recursive:true,force:true}))
  const path = join(dir,'queue.json')
  const calls = []
  const restore = ticket => ({ ...job(ticket.name,async () => { calls.push(ticket.name); return 'done' }), ticket })
  const make = () => new TranslationQueue(() => false, () => false, 10, path, restore)
  const first = make()
  const jobs = ['a','b','c'].map(name => restore({name,topic:'manual',id:'m1',library:'l',model:'m',fingerprint:'pdf'}))
  jobs[0].run = () => new Promise(() => {})
  first.add(jobs)
  await until(() => first.list('l').rows[0].state === 'running')
  first.remove('l',jobs[2])
  first.close()
  const second = make()
  assert.equal(second.list('l').paused,true)
  assert.deepEqual(second.list('l').rows.map(x=>x.name),['a','b'])
  await delay(25)
  assert.deepEqual(calls,[])
  second.pause(false,'l')
  await until(() => second.list('l').rows.length === 0)
  assert.deepEqual(calls,['a','b'])
  assert.equal(readFileSync(path,'utf8'),'[]')
  second.close()
})

test('plan validates budgets and ignores retired fields', () => {
  assert.equal(validatePlan({}).pages,50)
  for (const value of [{pages:0},{memoryMiB:20},{rpm:-2},{tpm:1.5}])
    assert.throws(() => validatePlan(value))
  assert.deepEqual(validatePlan({terms:{ADC:'转换器'}, rates:{m:[1,2]}}),{pages:50,memoryMiB:4096,rpm:0,tpm:0})
})

test('reorder rejects stale and duplicate names, isolates libraries and persists order and history', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dpr-order-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'queue.json')
  const called = []
  const restore = ticket => ({ ...job(ticket.name, async () => {
    called.push(ticket.name)
    return ticket.name === 'B' ? 'failed' : 'done'
  }), library: ticket.library, ticket })
  let active = 'l'
  const make = () => new TranslationQueue(() => false, () => false, 5, path, restore, () => active)
  const q = make()
  q.pause(true,'l')
  const [a,b,c] = ['A','B','C'].map(name => restore({name,topic:'manual',id:'id',model:'m',
    library:name === 'C' ? 'other' : 'l',fingerprint:'private'}))
  q.add([a,c,b])
  for (const bad of [[a,a],[b],[a,c]]) assert.equal(q.reorder('l',bad),false)
  assert.equal(q.reorder('l',[b,a]), true)
  q.close()
  const next = make()
  assert.equal(next.list('l').paused,true)
  active = 'other'
  assert.equal(next.list('other').paused,true)
  next.pause(false,'other')
  await until(() => next.list('other').recent.length === 1)
  active = 'l'
  assert.equal(next.list('l').paused,true)
  assert.deepEqual(next.list('l').rows.map(j => j.name),['B','A'])
  next.pause(false,'l')
  await until(() => next.list('l').recent.length === 2)
  next.close()
  assert.deepEqual(called,['C','B','A'])
  const last = make()
  assert.deepEqual(last.list('l').recent.map(x => x.state),['done','failed'])
  assert.equal(readFileSync(path+'.history','utf8').includes('private'),false)
  last.close()
})

test('switching libraries before dispatch isolates waiting jobs, warming and pause', async t => {
  let active = 'l', busy = true
  const calls = []
  const q = new TranslationQueue(() => busy, () => true, 5, undefined, undefined, () => active)
  t.after(() => q.close())
  const make = name => job(name, async () => { calls.push(name); return 'done' },
    async () => { calls.push('warm'+name); return true })
  q.pause(true,'l')
  q.add([make('A'),make('B')])
  active = 'other'
  assert.equal(q.list(active).paused,false)
  q.pause(false,active)
  q.add([{...make('C'),library:active}])
  await until(() => calls.length > 0)
  busy = false
  await until(() => q.list(active).recent.length === 1)
  active = 'l'
  assert.deepEqual(calls,['warmC','C'])
  assert.equal(q.list(active).paused,true)
  assert.deepEqual(q.list(active).rows.map(j => j.name),['A','B'])
  q.pause(false,active)
  await until(() => calls.length === 4)
  assert.deepEqual(calls,['warmC','C','A','B'])
})
