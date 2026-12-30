import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const ctx = vm.createContext({window: {__ModuleLoader__: {load() {}}}, console, atob})
vm.runInContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), ctx)

test('切库后停止发送，未尝试的文件也列入重试清单', async () => {
  const calls = []
  const files = ['first', 'duplicate', 'changed', 'last'].map(name => ({name}))
  const result = await ctx.dprUploadBatch(files, async file => {
    calls.push(file.name)
    if (file.name === 'duplicate') throw new Error('duplicate')
    if (file.name === 'changed') throw Object.assign(new Error('retry'), {code: 'library-changed'})
    return file
  }, () => {})
  assert.deepEqual(calls, ['first', 'duplicate', 'changed'])
  assert.deepEqual([...result.uploaded], ['first'])
  assert.deepEqual(Array.from(result.failures, f => [f.name, f.reason]),
    [['duplicate', 'duplicate'], ['changed', 'retry'], ['last', 'retry']])
})

test('自动排序按自然数、阅读时间和实际比例，不改变手动顺序', () => {
  const items = ['AN10', 'AN1', 'AN2'].map(name => ({topic: 'T', name}))
  const progress = {'T/AN2': {p: 5, n: 10, u: 2}, 'T/AN10': {p: 2, n: 3, u: 1}}
  const sorted = mode => [...items].sort(ctx.dprPaperComparator(mode, progress)).map(p => p.name)
  assert.deepEqual(sorted('nameAsc'), ['AN1', 'AN2', 'AN10'])
  assert.deepEqual(sorted('nameDesc'), ['AN10', 'AN2', 'AN1'])
  assert.deepEqual(sorted('recent'), ['AN2', 'AN10', 'AN1'])
  assert.deepEqual(sorted('progressDesc'), ['AN10', 'AN2', 'AN1'])
  const all = items.map(p => p.name)
  assert.deepEqual([...ctx.dprReorderPapers(all, ['AN10','AN2'], 'AN2', 'AN10', false)], ['AN2','AN1','AN10'])
  assert.deepEqual(all, ['AN10','AN1','AN2'])
})
