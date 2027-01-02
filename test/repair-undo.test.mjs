import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  listTranslationVersions, publishRepair, publishTranslationVersion, translationVariantPath, undoRepair,
} from '../dist/translation-versions.js'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dpr-undo-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  function put(name, content) {
    const path = join(dir, name)
    writeFileSync(path, content)
    return path
  }
  const ref = { pdfPath: put('paper.pdf', '%PDF-source') }
  const candidate = (tag, revision) => ({
    ...(revision === undefined ? {} : { target: { versionId: 'v1', revision } }),
    files: ['zh', 'dual'].map(variant => ({ variant, source: put(tag + variant, '%PDF-' + tag + variant) })),
  })
  const folder = () => dirname(translationVariantPath(ref, 'zh', 'v1'))
  const read = name => readFileSync(join(folder(), name), 'utf8')
  function check(tag) {
    for (const variant of ['zh', 'dual']) assert.equal(read(variant + '.pdf'), '%PDF-' + tag + variant)
  }
  return { ref, put, candidate, folder, read, check }
}

test('repair and undo keep version identity, coverage, archive and active selection', async t => {
  const { ref, put, candidate, read, check } = fixture(t)
  const alignment = { v: 1, pages: [[['source', '译文']]] }
  const original = await publishTranslationVersion(ref, {
    ...candidate('original'), translatedPages: [1, 3], model: 'old', alignment, replaySource: put('cache', 'original'),
  })
  const other = await publishTranslationVersion(ref, candidate('other'))
  const repaired = await publishRepair(ref, {
    ...candidate('edited', 0), translatedPages: [2], alignment: null, model: 'new',
  }, 'v1')
  assert.deepEqual(repaired, { ...original, revision: 1, bytes: repaired.bytes })
  assert.deepEqual(listTranslationVersions(ref), { activeId: 'v2', versions: [other, repaired] })
  check('edited')
  assert.equal(read('replay.sqlite'), 'original')
  assert.throws(() => read('alignment.json'), { code: 'ENOENT' })
  const restored = await undoRepair(ref, 'v1')
  assert.deepEqual(restored, { ...original, revision: 2 })
  assert.deepEqual(listTranslationVersions(ref), { activeId: 'v2', versions: [other, restored] })
  check('original')
  assert.deepEqual(JSON.parse(read('alignment.json')), alignment)
  assert.equal(read('replay.sqlite'), 'original')
  await assert.rejects(undoRepair(ref, 'v1'))
  await assert.rejects(publishRepair(ref, candidate('stale', 0), 'v1'))
})

test('concurrent stale writes lose and only the latest successful repair can be undone', async t => {
  const { ref, put, candidate, check, read } = fixture(t)
  await publishTranslationVersion(ref, candidate('initial'))
  const first = publishRepair(ref, { ...candidate('first', 0), replaySource: put('cache', 'one') }, 'v1')
  await assert.rejects(publishRepair(ref, candidate('stale', 0), 'v1'))
  await first
  const second = publishRepair(ref, { ...candidate('second', 1), replaySource: put('cache2', 'two') }, 'v1')
  await assert.rejects(undoRepair(ref, 'v1'))
  await second
  check('second')
  assert.equal(read('replay.sqlite'), 'two')
  await undoRepair(ref, 'v1')
  check('first')
  assert.equal(read('replay.sqlite'), 'one')
  await assert.rejects(undoRepair(ref, 'v1'))
})

test('partial candidates, late cancellation and damaged undo leave the current revision intact', async t => {
  const { ref, candidate, folder, check } = fixture(t)
  await publishTranslationVersion(ref, candidate('initial'))
  const repaired = await publishRepair(ref, candidate('first', 0), 'v1')
  const bad = candidate('partial', 1)
  bad.files.pop()
  await assert.rejects(publishRepair(ref, bad, 'v1'))
  let checks = 0
  await assert.rejects(publishRepair(ref, { ...candidate('cancel', 1), isCancelled: () => ++checks === 3 }, 'v1'), /取消/)
  writeFileSync(join(folder(), 'undo', 'dual.pdf'), '')
  await assert.rejects(undoRepair(ref, 'v1'), /不完整/)
  assert.deepEqual(listTranslationVersions(ref).versions, [repaired])
  check('first')
})

test('legacy single PDF stays single and unknown coverage remains unknown', async t => {
  const { ref, candidate, put, read } = fixture(t)
  put('paper-zh.pdf', 'legacy')
  const input = candidate('edit', 0)
  input.files.pop()
  const version = await publishRepair(ref, input, 'v1')
  assert.equal(version.translatedPages, undefined)
  assert.equal(version.variants.dual, false)
  assert.equal(read('zh.pdf'), '%PDF-editzh')
  await undoRepair(ref, 'v1')
  assert.equal(read('zh.pdf'), 'legacy')
  assert.equal(listTranslationVersions(ref).versions.length, 1)
})
