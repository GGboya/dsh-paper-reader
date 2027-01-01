import { test } from 'node:test'
import assert from 'node:assert/strict'
import { TranslationActivity } from '../dist/translation-activity.js'

const paper = { topic: 'Manual', name: 'RM0440', pdfPath: '/private/library/test.pdf' }
const idle = { rows: [], recent: [], paused: false }

test('activity isolates libraries, deduplicates batch jobs and exposes only display data', () => {
  const a = new TranslationActivity()
  a.start('a',paper)
  a.update(paper.pdfPath,'long description',{label:'第 30/43 卷 · 翻译段落',overall:69})
  a.start('b',{...paper,pdfPath:'other'})
  const snap = a.summary('a',{...idle, rows:[{...paper,state:'running'},
    {name:'second',topic:'',state:'warming'}, {name:'third',topic:'',state:'ready'}]})
  assert.deepEqual(snap.running,[{topic:'Manual',name:'RM0440',phase:'第 30/43 卷 · 翻译段落',overall:69}])
  assert.equal(snap.waiting,1)
  assert.equal(snap.warming,1)
  assert.equal(a.summary('b',idle).running[0].overall,undefined)
  assert.equal(a.summary('c',idle).running.length,0)
  assert.equal(JSON.stringify(snap).includes('/private'),false)
})

test('paused queue, retry, cancellation, failures and brief success indication', () => {
  const a = new TranslationActivity()
  const q = {rows:[{...paper,state:'waiting'}],paused:true,recent:[]}
  assert.equal(a.summary('a',q).paused,true)
  a.start('a',paper)
  assert.equal(a.summary('a',q).waiting,0)
  a.finish(paper.pdfPath,'failed',1000)
  assert.equal(a.summary('a',idle,1001).failed.length,1)
  a.start('a',paper)
  assert.equal(a.summary('a',idle,1002).failed.length,0)
  a.finish(paper.pdfPath,'cancelled',1003)
  assert.equal(a.summary('a',idle,1004).completedMs,0)
  a.start('a',paper)
  a.finish(paper.pdfPath,'done',2000)
  assert.equal(a.summary('a',idle,2001).completedMs,7999)
  assert.equal(a.summary('a',idle,10001).completedMs,0)
})

import { prefetchLabel, canWarmNextPaper } from '../dist/translate.js'

test('prefetch follows volume boundaries and cannot replace translation progress', () => {
  const stage = 'Translate Paragraphs'
  assert.equal(canWarmNextPaper({stage,part:1,totalParts:43}),false)
  assert.equal(canWarmNextPaper({stage,part:43,totalParts:43}),true)
  assert.equal(canWarmNextPaper({stage}),true)
  assert.equal(canWarmNextPaper({stage:'Parse Page Layout'}),false)
  const job = new TranslationActivity()
  job.start('a', paper)
  job.update(paper.pdfPath,'', {label:'第 30/43 卷 · 翻译段落',overall:69})
  const next = {kind:'volume-prefetch',part:31,state:'running',pages:25,total:50}
  job.prefetch(paper.pdfPath,prefetchLabel(next))
  const row = job.summary('a',idle).running[0]
  assert.equal(row.ahead,'预分析第 31 卷 · 25/50 页')
  assert.equal(row.overall,69)
  assert.equal(row.phase,'第 30/43 卷 · 翻译段落')
  assert.match(prefetchLabel({...next,state:'waiting'}),/等待内存/)
  assert.match(prefetchLabel({...next,state:'ready',pages:50}),/已就绪/)
  for (const event of [{kind:'volumes'}, {...next,state:'stopped'}, {...next,pages:100}]) {
    job.prefetch(paper.pdfPath,prefetchLabel(event))
    assert.equal(job.summary('a',idle).running[0].ahead,undefined)
  }
})
