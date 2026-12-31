import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { poolEntries, TaskPool } from '../dist/translation-pool.js'

const saved = [{ id: 'alt', model: 'b', baseUrl: 'https://example.invalid/v1', apiKey: 'secret-key' }]
const choice = { id: 'alt', qps: 3, limit: 4 }
test('翻译池只采纳现存配置，拒绝重复、主端点和异常限额', () => {
  for (const bad of [[choice, choice], [{ ...choice, id: 'missing' }], [{ ...choice, limit: 0 }],
    [{ ...choice, qps: 33 }], [{ ...choice, limit: 1.1 }], {}]) {
    assert.throws(() => poolEntries(bad, 'main', saved))
  }
  assert.throws(() => poolEntries([choice], 'alt', saved))
  const [entry] = poolEntries([{ ...choice, baseUrl: 'https://ignored.invalid', apiKey: 'bad' }], 'main', saved)
  assert.deepEqual(entry, { ...choice, model: 'b', baseUrl: saved[0].baseUrl })
})
test('翻译池隔离任务、原子更新、拒绝旧版本，控制文件与回显不含密钥', async t => {
  const home = await mkdtemp(join(tmpdir(), 'dpr-pool-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const a = new TaskPool(home, 'main', 'A', 1)
  const b = new TaskPool(home, 'main', 'A', 1)
  await Promise.all([a.update([]), b.update([])])
  const rev = a.view().revision
  await a.update(poolEntries([choice], 'main', saved), rev)
  assert.deepEqual(b.view().entries, [])
  assert.deepEqual(a.view().entries, [choice])
  assert.ok(!(await readFile(a.path, 'utf8')).includes('secret-key'))
  assert.ok(!JSON.stringify(a.view()).includes('secret-key'))
  await assert.rejects(a.update([], rev))
  await a.update([], a.view().revision)
  assert.deepEqual(a.view().entries, [])
  await a.close()
  await assert.rejects(stat(a.path))
  await assert.rejects(a.update([], a.view().revision))
  await b.close()
})
