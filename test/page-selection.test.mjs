import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { validateSelection, prepareSelection, verifySelection } from '../dist/page-selection.js'
import { publishTranslationVersion, translationVariantPath, listTranslationVersions } from '../dist/translation-versions.js'
import { alignmentPage, mergeAlignment } from '../dist/translation-alignment.js'

test('PDF 页码解析与混合范围：80–120，已译 21，补译 20', () => {
  const html = readFileSync(new URL('../reader/index.html', import.meta.url), 'utf8')
  const parse = runInNewContext(html.slice(html.indexOf('function parseJobPages'), html.indexOf('function jobCoverage')) + '; parseJobPages')
  for (const bad of ['', '0', '2141', '2-1', '-1', '1,,2', '2.5']) assert.throws(() => parse(bad,2140))
  const pages = [...parse('80-110，100–120, 95',2140)]
  const state = {versions:[{id:'v2', translatedPages:[...parse('1-100',2140)]}]}
  const job = {pages,total:2140,versionId:'v2',revision:0,mode:'retry'}
  assert.throws(() => validateSelection(job,state), /补译/)
  assert.equal(validateSelection({...job,includeUntranslated:true},state).pages.length,41)
  assert.equal(validateSelection({...job,mode:'fill'},state).pages.length,20)
  assert.equal(validateSelection({...job,mode:'reflow'},state).pages.length,21)
  for (const invalid of [[],[1.1],[true],[0],[2141]]) assert.throws(() => validateSelection({...job,pages:invalid},state))
})

test('局部发布保留版本、对齐、归档和其他版本，拒绝过期、未完成与取消的任务', async t => {
  const dir = mkdtempSync(join(tmpdir(),'dpr-pages-'))
  t.after(() => rmSync(dir,{recursive:true,force:true}))
  const ref = {pdfPath:join(dir,'source.pdf')}
  const files = ['zh','dual'].map(variant => ({variant,source:join(dir,variant+'.pdf')}))
  const write = value => files.forEach(f => writeFileSync(f.source,value))
  const replaySource = join(dir,'old.sqlite')
  writeFileSync(replaySource,'old')
  write('first')
  const row = [['text one','第一段落']]
  await publishTranslationVersion(ref,{files,replaySource,translatedPages:[1],alignment:{v:1,pages:[row,[]]}})
  write('first')
  await publishTranslationVersion(ref,{files})
  const input = {mode:'fill',total:2,pages:[1,2],versionId:'v1',revision:0}
  const file = join(dir,'job.json'), copy = join(dir,'copy.sqlite')
  const {selection,translatedPages,base} = await prepareSelection(ref,input,file,copy)
  assert.deepEqual(selection.pages,[2])
  assert.equal(readFileSync(copy,'utf8'),'old')
  await assert.rejects(verifySelection(file,0))
  writeFileSync(file+'.done','ok')
  await assert.rejects(verifySelection(file,1))
  await verifySelection(file,0)
  const newRow = [['text two','第二段落']]
  const alignment = await mergeAlignment(ref,base,selection,{v:1,pages:[[],newRow]})
  const publish = {files,target:selection,translatedPages,alignment}
  write('second')
  await assert.rejects(publishTranslationVersion(ref,{...publish,isCancelled:()=>true}))
  assert.equal(readFileSync(translationVariantPath(ref,'zh','v1'),'utf8'),'first')
  const v = await publishTranslationVersion(ref,publish)
  assert.equal(v.id,'v1')
  assert.equal(v.revision,1)
  assert.deepEqual(v.translatedPages,[1,2])
  await assert.rejects(publishTranslationVersion(ref,publish),/已更新/)
  assert.equal(listTranslationVersions(ref).activeId,'v2')
  assert.equal(listTranslationVersions(ref).versions.length,2)
  assert.deepEqual(await alignmentPage(ref,'v1',1,2),row)
  assert.deepEqual(await alignmentPage(ref,'v1',2,2),newRow)
  assert.equal(readFileSync(translationVariantPath(ref,'dual','v1'),'utf8'),'second')
  assert.equal(readFileSync(translationVariantPath(ref,'dual','v2'),'utf8'),'first')
})
