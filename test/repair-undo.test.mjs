import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  activateTranslationVersion, repairUndoHandle, listTranslationVersions, publishRepair, publishTranslationVersion, translationVariantPath, undoRepair,
} from '../dist/translation-versions.js'

import { validateSelection } from '../dist/page-selection.js'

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

test('two repairs preserve both PDFs, alignment and replay and allow one quick undo', async t => {
  const {ref,put,candidate,check,read} = fixture(t)
  const alignment = {v:1,pages:[[['source','译文']]]}
  await publishTranslationVersion(ref,{...candidate('original'),alignment,replaySource:put('cache','original'),translatedPages:[2]})
  const first = publishRepair(ref,candidate('first',0),'v1')
  await assert.rejects(publishRepair(ref,candidate('stale',0),'v1'))
  assert.equal((await first).id,'v2')
  const old = repairUndoHandle(ref,'v2')
  const second = await publishRepair(ref,{...candidate('second'),target:{versionId:'v2',revision:0}},'v2')
  assert.deepEqual(second.translatedPages,[2])
  assert.deepEqual(listTranslationVersions(ref).versions.map(v=>v.id),['v3','v2','v1'])
  check('original')
  assert.deepEqual(JSON.parse(read('alignment.json')),alignment)
  assert.equal(read('replay.sqlite'),'original')
  await assert.rejects(undoRepair(ref,'v2',old))
  await undoRepair(ref,'v3',repairUndoHandle(ref,'v3'))
  assert.equal(listTranslationVersions(ref).activeId,'v2')
  await assert.rejects(undoRepair(ref,'v2',old))
  await activateTranslationVersion(ref,'v1')
  check('original')
})

test('retry updates fill targets and undo restores original coverage', async t => {
  const {ref,candidate}=fixture(t)
  await publishTranslationVersion(ref,{...candidate('initial'),translatedPages:[2]})
  const fill = () => {
    const state=listTranslationVersions(ref)
    return validateSelection({mode:'fill',pages:[1,2],total:2,versionId:state.activeId,revision:0},state).pages
  }
  assert.deepEqual(fill(),[1])
  await publishRepair(ref,{...candidate('retry',0),translatedPages:[1,2]},'v1')
  assert.throws(fill,/没有可处理/)
  await undoRepair(ref,'v2',repairUndoHandle(ref,'v2'))
  assert.deepEqual(fill(),[1])
  await activateTranslationVersion(ref,'v2')
  await publishRepair(ref,{...candidate('local'),target:{versionId:'v2',revision:0}},'v2')
  assert.throws(fill,/没有可处理/)
})

test('partial candidates, cancellation and damaged undo do not change active ID',async t=>{
  const {ref,candidate,folder,check}=fixture(t)
  await publishTranslationVersion(ref,candidate('initial'))
  const bad=candidate('partial',0)
  bad.files.pop()
  await assert.rejects(publishRepair(ref,bad,'v1'))
  let checks=0
  await assert.rejects(publishRepair(ref,{...candidate('late',0),isCancelled:()=>++checks===2},'v1'),/取消/)
  check('initial')
  const result=await publishRepair(ref,candidate('first',0),'v1')
  writeFileSync(join(folder(),'dual.pdf'),'')
  await assert.rejects(undoRepair(ref,result.id,repairUndoHandle(ref,result.id)),/不完整/)
  assert.equal(listTranslationVersions(ref).activeId,result.id)
})

test('legacy single PDF and unknown coverage survive publication and undo',async t=>{
  const {ref,candidate,put}=fixture(t)
  put('paper-zh.pdf','legacy')
  const input=candidate('edit',0)
  input.files.pop()
  const version=await publishRepair(ref,input,'v1')
  assert.equal(version.translatedPages,undefined)
  assert.equal(version.variants.dual,false)
  await undoRepair(ref,version.id,repairUndoHandle(ref,version.id))
  assert.equal(readFileSync(translationVariantPath(ref,'zh','v1'),'utf8'),'legacy')
  assert.equal(listTranslationVersions(ref).versions.length,2)
})
