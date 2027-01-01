import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runInNewContext } from 'node:vm'
import { citationInstructions, citationContext, citationUnits, overviewUnits, checkCitations, chunkQuote, evidenceQuote, pageChunks } from '../dist/citations.js'
import { formatHits, overviewChunks, searchChunks } from '../dist/search.js'

// 历史聊天中的已存格式。新工具不再发出网址。
const citationLink = (base, page, q) => '[第 ' + page + ' 页](' +
  (base + '&page=' + page + (q ? '&q=' + encodeURIComponent(q) : '')).replaceAll('(', '%28').replaceAll(')', '%29') + ')'

const sandbox = {}
runInNewContext(readFileSync(new URL('../reader/evidence.js', import.meta.url), 'utf8'), sandbox)
const { exact, translated } = sandbox.dprEvidence
const line = (str, y = .3, x = .1) => ({ str, x, y, w: .32 })
const quote = 'The computation takes 1283 seconds, an increase of 44%.'
const name = 'Result (B)'
const encoded = Buffer.from('A/B/' + name).toString('base64url')
const id = 'dpr-' + encoded + '-1'

test('普通论文会话追加引用说明，其他对话无新增内容，提示词不包含篇名', () => {
  for (const context of [{ agent: { id } }, { session: { id: 'dps-123456789012-' + encoded } }]) {
    const guide = citationInstructions(context)
    assert.match(guide, /search_paper/)
    assert.match(guide, /check_paper_citations/)
    assert.match(guide, /:overview/)
    assert.match(guide, /:current/)
    assert.match(guide, /最多 10 处/)
    assert.match(guide, /普通问答不调用/)
    assert.doesNotMatch(guide, /一个事实一个出处|答复前用 check_paper_citations/)
    assert.match(guide, /〔引文 N.M〕/)
    assert.match(guide, /直接支持/)
    assert.match(guide, /除非用户明确问页码/)
    assert.doesNotMatch(guide, /&page=|&q=|https?:/)
    assert.ok(!guide.includes(name))
  }
  assert.equal(citationInstructions({}), '')
  assert.equal(citationInstructions({ agent: { id: 'general' } }), '')
  assert.equal(citationInstructions({ agent: { id }, session: { id: 'unrelated' } }), '')
})

test('整篇概览覆盖方法、对比数据和限制，保持原编号、页码和顺序，不拿参考文献充数', () => {
  const lines = ['封面', '摘 要\n概述。', '背景', '本文提出一个方法。', '其他材料。',
    '实验结果相比基线提升 15%。', '局限包括因数据偏差导致的失败。', '结论\n总结。',
    '参考文献\nResults compared to others improve 90%.', 'We propose a method.']
  const text = lines.join('\n\n')
  const spans = lines.map((line, i) => ({ page: i + 3, start: text.indexOf(line), end: text.indexOf(line) + line.length }))
  const { chunks, pages } = pageChunks(text, spans)
  const hits = overviewChunks(chunks, pages, 5)
  assert.deepEqual(hits.map(h => h.chunk.index), [2, 4, 6, 7, 8])
  for (const { chunk, page } of hits) {
    assert.equal(chunk, chunks[chunk.index - 1])
    assert.equal(page, chunk.index + 2)
  }
  assert.deepEqual(overviewChunks(chunks, pages, 1).map(h => h.chunk.index), [2])
  assert.ok(overviewChunks(chunks, null, 8).every(h => h.page === null && h.chunk.index < 9))
  assert.deepEqual(overviewChunks([], null, 6), [])
  assert.deepEqual(overviewChunks(chunks.slice(0, 2), pages, 6).map(h => h.chunk.index), [1, 2])
})

test('检索片段不跨页，跳过空页，全局序号、UTF-16 边界及偏移保持一致', () => {
  const a = 'a'.repeat(1499) + '𝑥 is the variable.'
  const b = 'The next page has evidence.'
  const t = a + '\n\n' + b
  const spans = [{ page: 2, start: 0, end: a.length }, { page: 5, start: a.length + 2, end: t.length }]
  const { chunks, pages } = pageChunks(t, spans)
  assert.deepEqual(chunks.map(c => c.index), [1, 2, 3])
  for (const c of chunks) {
    assert.ok(c.text.isWellFormed())
    assert.equal(t.slice(c.start, c.end), c.text)
  }
  assert.equal(searchChunks(chunks, pages, 'evidence', 1)[0].page, 5)
  for (const bad of [null, [], spans.slice(1), [spans[0], spans[0]], [{ ...spans[0], end: t.length + 1 }],
    [{ page: 1, start: 0, end: 1500 }, { page: 2, start: 1500, end: t.length }]]) {
    const fallback = pageChunks(t, bad)
    assert.equal(fallback.pages, null)
    assert.equal(searchChunks(fallback.chunks, null, 'evidence')[0].page, null)
  }
})

test('原句保留数字、大小写与标点，不匹配错误数值', () => {
  assert.equal(evidenceQuote('Prior text. ' + quote + ' Last.', '1283 seconds'), quote)
  assert.equal(evidenceQuote(quote, 'unrelated'), '')
  assert.equal(evidenceQuote('It took 11283 seconds.', '1283 seconds'), '')
  assert.equal(evidenceQuote('It took a few seconds.', '1283 seconds'), '')
  assert.equal(evidenceQuote('It uses 144% more memory.', '44%'), '')
  assert.equal(evidenceQuote('耗时 45 秒。耗时下降了 3.8%。', '3.8%'), '耗时下降了 3.8%。')
})

test('按页补齐分块边缘的完整句子，不能借用邻页、相邻分块的无关结果或章节标题', () => {
  const prefix = 'Word. '.repeat(246)
  const text = prefix + quote + ' Next result was 72%.'
  const page = { page: 1, start: 0, end: text.length }
  const { chunks } = pageChunks(text, [page])
  assert.equal(chunks.length, 2)
  assert.equal(chunkQuote(text, chunks[0], page, 'computation'), quote)
  assert.equal(chunkQuote(text, chunks[1], page, '44%'), quote)
  assert.equal(chunkQuote(text, chunks[0], page, '72%'), '')
  assert.equal(chunkQuote(text, chunks[0], { ...page, end: 1500 }, '44%'), '')
  assert.equal(evidenceQuote('3.1\nSome Results\n' + quote, '44%'), quote)
  const { complete, hitText } = sandbox.dprEvidence
  const rows = [line('Earlier text. The computation takes '), line('1283 seconds, an increase of 44%. Next.', .32)]
  for (const q of [quote.slice(0, 28), quote.slice(11)]) {
    assert.equal(hitText(complete(rows, exact(rows, q), q)), quote)
  }
})

test('图表检索定位标题，保留编号、图区和表区，不把正文提及当成图题', () => {
  const title = 'Figure 3: Sorting under three conditions'
  const text = '200\n400\n600\n' + title + '\nFigure 3 (a) shows the normal run.'
  assert.equal(evidenceQuote(text, 'Figure 3'), title)
  assert.equal(evidenceQuote('Table 5: Measurements\nOther data.', 'Table 5'), 'Table 5: Measurements')
  const source = exact([line(title)], title)
  const target = [line('图 3：三种条件下的排序'), line('图3（a）展示了正常运行。', .32)]
  assert.equal(translated(target, source, title).first.row, target[0])
  for (const wrong of ['表 3：实验', '图 30：结果', '如图 3 所示。', '图 3（a）展示了正常运行。']) {
    assert.equal(translated([line(wrong)], source, title), null)
  }
  assert.equal(translated([...target, target[0]], source, title), null)
  assert.equal(translated([line(target[0].str, .31, .6)], source, title), null)
  const panel = 'Figure 3 (b) shows a second run.'
  const result = translated([line('图3（a）为正常运行。图3（b）展示第二次运行。')], exact([line(panel)], panel), panel)
  assert.equal(sandbox.dprEvidence.hitText(result), '图3（b）展示第二次运行。')
  assert.equal(translated([line('图3（a）为正常运行。')], exact([line(panel)], panel), panel), null)
  assert.equal(evidenceQuote(text, 'Figure 3 1283'), '')
})

test('真实工具输出不带本地网址，无需访问网页即可从 dsh 元数据和本轮检索定位', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dpr-cite-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  process.env.DSH_HOME = join(root, 'home')
  delete process.env.TYPESAFE_API_KEY
  delete process.env.DSH_EMBED_API_KEY
  const { apply } = await import('../dist/index.js')
  const dir = join(root, 'A', 'B', name)
  mkdirSync(dir, { recursive: true })
  const stem = join(dir, name)
  const prior = 'seconds '.repeat(65)
  const text = prior + '\n\n' + quote
  writeFileSync(stem + '.pdf', '')
  writeFileSync(stem + '.txt', text)
  const tools = {}
  let section
  apply({
    tools: { register(tool) { tools[tool.name] = tool } },
    inject(keys, fn) {
      if (keys.includes('systemPrompt')) fn({ systemPrompt: { section(def) { section = def } } })
    },
  }, { dataDir: root })
  assert.match(section.text({ session: { id } }), /search_paper/)
  const args = { query: '1283 seconds', k: 1 }
  const search = () => tools.search_paper.execute(args, { agent: { id } })
  const check = () => tools.check_paper_citations.execute({ evidence: [
    { ref: '2.1', phrase: 'an increase of 44%' },
    { ref: '2.1', phrase: 'an increase of 4%' },
  ] }, { agent: { id } })
  const overview = () => tools.search_paper.execute({ query: ':overview' }, { agent: { id } })
  assert.doesNotMatch(tools.search_paper.description, /答复前用 check_paper_citations/)
  assert.match(tools.check_paper_citations.description, /仅当用户明确要求/)
  assert.ok((await overview()).hits.every(h => h.page === null && !h.citation))
  assert.equal((await search()).hits[0].citation, undefined)
  await assert.rejects(check(), /页码/)
  writeFileSync(stem + '.pages.json', JSON.stringify({ pages: [
    { page: 3, start: 0, end: prior.length }, { page: 4, start: prior.length + 2, end: text.length },
  ] }))
  const result = await search()
  const verified = await check()
  assert.ok(verified.includes('〔引文 2.1〕 ' + quote))
  assert.equal(verified.match(/〔引文/g).length, 1)
  assert.doesNotMatch(verified, /increase of 4%|https?:|readerUrl/)
  const hit = result.hits[0]
  const summary = await overview()
  assert.deepEqual(summary.hits.map(h => h.chunk), [1, 2])
  assert.equal(summary.embedding.used, false)
  assert.equal(summary.reranked, false)
  const notes = tools.search_paper.output.render({ query: ':overview' }, summary)
  assert.match(notes[0].text, /整篇概览/)
  assert.match(notes[0].text, /作者的论证/)
  assert.match(notes[0].text, /专名和数字/)
  assert.match(notes[0].text, /区间两端/)
  assert.ok(notes[0].text.includes('〔引文 2.1〕 ' + quote))
  const fragments = []
  assert.equal(tools.search_paper.output.presentationMeta({}, summary).dprSearch.overview, true)
  assert.deepEqual([...chat.dprSearchPages(notes, { topic: 'A/B', name }, fragments, true, true)], [3, 4])
  assert.equal(fragments[1].units[0], quote)
  const comparison = 'Under this constraint, the method remains competitive with the baseline.'
  const withRisk = { ...summary, hits: [{ ...hit, text: comparison }] }
  const advice = tools.search_paper.output.render({}, withRisk)
  assert.match(advice[0].text, /2\.1 保留.*比较对象/)
  assert.match(advice[0].text, /2\.1 说明具体限制/)
  const previewFragments = []
  assert.deepEqual([...chat.dprSearchPages(advice, { topic: 'A/B', name }, previewFragments, true, true)], [4])
  assert.deepEqual([...previewFragments[0].units], [comparison])
  assert.doesNotMatch(tools.search_paper.output.render({}, { ...withRisk, query: 'baseline' })[0].text, /说明具体限制/)
  assert.equal(hit.page, 4)
  assert.equal(hit.text, quote)
  assert.equal(hit.quote, quote)
  assert.equal(hit.citation, '〔引文 2〕')
  const content = tools.search_paper.output.render(args, result)
  assert.doesNotMatch(content[0].text, /整篇概览/)
  assert.ok(content[0].text.includes('〔引文 2.1〕 ' + quote))
  assert.doesNotMatch(JSON.stringify({ result, content }), /https?:|readerUrl|阅读器链接基址|&page=/)
  for (const name of ['search_paper', 'study_progress', 'transcribe_pdf']) {
    assert.ok(!('readerUrl' in tools[name].output.schema.properties))
  }
  const meta = tools.search_paper.output.presentationMeta(args,
    { ...result, hits: [hit, hit, { ...hit, page: null }] })
  assert.deepEqual(meta, { dprSearch: { paper: 'A/B/' + name, pages: [4], refs: [[2, 4], [2, 4]] } })
  const evidence = new Map(), refs = new Map()
  const native = { kind: 'tool-result', isError: false, name: 'search_paper', seq: 10, meta, content }
  const paper = { topic: 'A/B', name }
  assert.deepEqual([...chat.dprTurnPages([{ root: native }], 5, 15, paper, evidence, refs)], [4])
  assert.equal(refs.get(2), 4)
  assert.equal(evidence.get(4)[0].chunk, 2)
  assert.equal(chat.dprSearchPages([{ type: 'text', text: content[0].text.replace('引文 2', '引文 9') }], paper, [], true), null)
  assert.equal(refs.get('2.1').q, quote)
  assert.equal(evidence.get(4)[0].body, quote)
  assert.equal(chat.dprTurnPages([{ root: { ...native, meta: undefined } }], 5, 15, paper), null)
})

const clientScript = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const chat = { window: { __ModuleLoader__: { load() {} } }, URL }
runInNewContext(clientScript, chat)

test('核对证据时，实验胜负不能代替具体缺陷，结论不能代替实验条件，失败的条目不发可引用编号', () => {
  const text = 'The method wins on both tasks. Reasoning alone can cause hallucinations. ' +
    'The training method has potential. We use a frozen model with five examples.'
  const { chunks, pages } = pageChunks(text, [{ page: 3, start: 0, end: text.length }])
  const check = (ref, phrase) => checkCitations(text, chunks, pages, [{ ref, phrase }])
  for (const [ref, phrase] of [['1.1','can cause hallucinations'], ['1.3','a frozen model'], ['1.2','alone'],
    ['1.1','wins on both tasks. Reasoning'], ['2.1','five examples'], ['1.01','wins on both tasks'],
    ['1.4','frozen model with six examples']]) {
    assert.doesNotMatch(check(ref, phrase), /〔引文/)
  }
  assert.match(check('1.2','can cause  hallucinations'), /〔引文 1\.2〕 Reasoning alone can cause hallucinations\./)
  assert.match(check('1.4','frozen model with five examples'), /〔引文 1\.4〕 We use a frozen model with five examples\./)
  assert.throws(() => checkCitations(text, chunks, pages, []), /1.*64/)
  assert.throws(() => checkCitations(text, chunks, pages, Array(65).fill({ref:'1.2', phrase:'can cause hallucinations'})), /1.*64/)
})

test('复核保留正负号、小数、百分号和区间，长回答可一次核对 64 条', () => {
  const text = 'We lost − 12% of trials. We won 112% of trials. We won 0.12% of trials. We scored 12–15 points.'
  const { chunks, pages } = pageChunks(text, [{ page: 3, start: 0, end: text.length }])
  const check = evidence => checkCitations(text, chunks, pages, evidence)
  for (const [ref, phrase] of [['1.1','12% of trials'], ['1.2','12% of trials'], ['1.2','We won 112'],
    ['1.3','12% of trials'], ['1.4','We scored 12'], ['1.4','15 points']]) {
    assert.doesNotMatch(check([{ ref, phrase }]), /〔引文/)
  }
  assert.equal(check(Array(64).fill({ ref: '1.4', phrase: '12–15 points' })).match(/〔引文 1.4〕/g).length, 64)
})

test('列表里方法名称和消融条件一起高亮，示例动作不带出下一题', () => {
  const a = 'First we compare the following methods. (a) Standard prompting, which removes all reasoning.'
  const b = '(b) Reasoning only, which removes all actions and observations.'
  const c = '(c) Acting only, which removes all reasoning.'
  const units = citationUnits([a, b, c].join(' '))
  assert.ok(units.includes(b) && units.includes(c))
  assert.deepEqual(citationUnits('Action 3 Finish[London]\nQuestion Where is Paris?'), ['Action 3 Finish[London]', 'Question Where is Paris?'])
})

test('复核区分表格数值和实验条件，提醒补全分行的枚举，不擅自引入下一行', () => {
  const first = 'The operations are (1) search, which returns a list of related items, ' + 'including all their names and identifiers, '.repeat(5)
  const second = '(2) look up a match in the list of items that was returned by the first operation.'
  const text = 'Method 29.4 56.3\n' + first + second
  const { chunks, pages } = pageChunks(text, [{ page: 1, start: 0, end: text.length }])
  const result = checkCitations(text, chunks, pages, [
    { ref: '1.1', phrase: 'Method 29.4 56.3' }, { ref: '1.2', phrase: 'returns a list' },
  ])
  assert.match(result, /1\.1 是数据行.*触发条件/)
  assert.match(result, /1\.2 后还有列举项/)
  assert.doesNotMatch(result, /1\.3|look up a match/)
  assert.deepEqual(citationUnits('We evaluate on\nquestion answering and translation.'), ['We evaluate on question answering and translation.'])
  assert.equal(citationUnits('Action 2: Finish[True]\nObservation: Episode finished\nBaseline\nClaim: Other example.')[0],
    'Action 2: Finish[True] Observation: Episode finished')
})

test('同一图注不能当作图内步骤的出处。提醒补检且不把相邻的操作步骤拼进去', () => {
  for (const text of ['Figure 1: Comparison of four methods. Search for a location.', '图 3：比较四种方法。查询某个地点。']) {
    const { chunks, pages } = pageChunks(text, [{ page: 2, start: 0, end: text.length }])
    const phrase = text.startsWith('图') ? '比较四种方法' : 'Comparison of four methods'
    const result = checkCitations(text, chunks, pages, [{ ref: '1.1', phrase }])
    assert.match(result, /1\.1 只能跳到图注或表题.*补检/)
    assert.ok(result.includes(phrase))
    assert.doesNotMatch(result, /Search for|查询某个地点/)
  }
})

test('提醒计划不等于执行、程度与范围不能夸大。提醒按编号去重，不泄漏未核对的邻句', () => {
  const text = 'I need to search for the route. Action 1 Search[route]. This may be difficult. The range is 15 to 80 days.'
  const { chunks, pages } = pageChunks(text, [{ page: 1, start: 0, end: text.length }])
  const result = checkCitations(text, chunks, pages, [
    { ref: '1.1', phrase: 'I need to search' }, { ref: '1.1', phrase: 'the route' },
    { ref: '1.3', phrase: 'may be difficult' }, { ref: '1.4', phrase: '15 to 80 days' },
    { ref: '1.2', phrase: 'I need to search' },
  ])
  assert.match(result, /^1\.1 可能是在表达意图/m)
  assert.match(result, /1\.3 注意限定词/)
  assert.match(result, /1\.4 检查区间上下限/)
  assert.doesNotMatch(result, /Action 1|Search\[route\]|1\.2/)
  assert.equal(result.match(/〔引文/g).length, 4)
})

test('原句编号稳定，补全同页截断的句子，分开列举项和实验行，不损坏数学字符', () => {
  const rationale = 'The settings can be changed on the fly by editing the plan.'
  const filler = 'A'.repeat(1460) + '. '
  const text = filler + rationale + ' Next page only.'
  const end = filler.length + rationale.length
  const { chunks, pages } = pageChunks(text, [{ page: 4, start: 0, end }, { page: 5, start: end, end: text.length }])
  for (const chunk of chunks.slice(0, 2)) {
    const source = citationContext(text, chunk, pages[0])
    assert.ok(citationUnits(source).includes(rationale))
    assert.doesNotMatch(source, /Next page/)
  }
  assert.deepEqual(citationUnits('Our contributions: (1) we train;\n(2) we test.\nAct 25.7 58.9\nReAct 27.4 60.9\nTable 1: Results.'),
    ['Our contributions: (1) we train;', '(2) we test.', 'Act 25.7 58.9', 'ReAct 27.4 60.9', 'Table 1: Results.'])
  const long = 'x'.repeat(319) + '𝑥'.repeat(380) + '。第二句。'
  const units = citationUnits(long)
  assert.ok(units.every(s => s.isWellFormed() && s.length <= 320))
  assert.equal(units.join(''), long)
})

function citationCall(units, chunk = 12) {
  return { root: { kind: 'tool-result', name: 'search_paper', isError: false, seq: 12,
    meta: { dprSearch: { paper: 'A/B/' + name, pages: [4], refs: [[chunk, 4]] } },
    content: [{ type: 'text', text: formatHits([{ chunk: { index: chunk }, page: 4, units }], 20, 'test') }] } }
}

test('概览优先给出直接结论，不把举例、多个分母和图表说明一并塞给模型', () => {
  const main = 'We show that the new method improves accuracy but increases the error rate on rare inputs.'
  const secondary = 'Our approach improves precision on a second benchmark.'
  const units = [main, 'The errors include a repeated step.', 'The method improves the score in Table 1.',
    'The error rates are 7%, 5% and 3% in these groups.', secondary]
  assert.deepEqual(overviewUnits(units), [main, null, null, null, secondary])
  assert.deepEqual(overviewUnits(units.slice(3, 4)), units.slice(3, 4))
  assert.deepEqual(overviewUnits(['Abstract', main, secondary], 6), [null, main, null])
  assert.deepEqual(overviewUnits(['摘要', main, secondary], 2), [null, main, secondary])
  assert.deepEqual(overviewUnits(['Results', main, secondary], 6), [null, main, secondary])
})

test('概览摘句保留原行号，省略行不授权跳转，不跨空位拼接，也不污染关键词命中', () => {
  const sentences = ['Short heading', 'We propose a method that handles exceptions.', 'Data 1 2',
    'The model improves on the baseline by 28%.', 'These findings show several limitations.', 'Unrelated text.']
  const selected = overviewUnits(sentences)
  assert.deepEqual(selected, [null, sentences[1], null, sentences[3], sentences[4], null])
  assert.deepEqual(overviewUnits(['A 1 2', 'B 3 4']), ['A 1 2', 'B 3 4'])
  const summary = citationCall(selected)
  const collect = (...calls) => {
    const refs = new Map()
    chat.dprTurnPages(calls, 5, 15, { topic: 'A/B', name }, new Map(), refs)
    return refs
  }
  assert.equal(collect(summary).has('12.2'), false)
  summary.root.meta.dprSearch.overview = true
  const refs = collect(summary)
  assert.equal(refs.has('12.1'), false)
  assert.equal(refs.has('12.3'), false)
  assert.equal(refs.get('12.4').q, sentences[3])
  assert.equal(chat.dprCitedRange(refs.get('12.4')).anchor.before, '')
  assert.equal(chat.dprCitedRange(refs.get('12.4')).anchor.after, sentences[4])
  assert.equal(collect(summary, citationCall(sentences)).get('12.3').q, sentences[2])
  const broken = structuredClone(summary)
  broken.root.content[0].text = broken.root.content[0].text.replace('12.4', '12.3')
  assert.equal(collect(broken).has('12.3'), false)
})

test('一个出处可保留复句的机制和效果，预览与点击同句，不拼入下一句或另一行数据', () => {
  const source = 'We use ' + 'several examples '.repeat(15) + 'to plan actions, while ' +
    'the observations '.repeat(5) + 'inform later decisions.'
  assert.ok(source.length > 360 && source.length <= 440)
  const units = citationUnits(source + ' Separate conclusion.\nA 21.1 22.7')
  assert.deepEqual(units, [source, 'Separate conclusion.', 'A 21.1 22.7'])
  const refs = new Map()
  chat.dprTurnPages([citationCall(units)], 5, 15, { topic: 'A/B', name }, new Map(), refs)
  assert.equal(refs.get('12.1').q, source)
  assert.equal(sandbox.dprEvidence.sourceExcerpt(exact([line(source)], source), source), source)
  const first = 'These observations '.repeat(9) + 'explain the performance.'
  const second = 'we find ' + 'one recurring error '.repeat(12) + 'in these runs.'
  assert.deepEqual(citationUnits(first + ' ' + second), [first, second])
})

test('实验数据的 vs. 和举例的 e.g. 不断句，旧编号只在同一次返回内补齐相邻比较值', () => {
  const units = ['A wins (60.9 vs.', '56.3) but loses (27.4 vs.', '29.4).']
  const comparison = units.join(' ')
  const example = 'The model can act on external sources (e.g. Wikipedia).'
  assert.deepEqual(citationUnits(comparison + ' ' + example), [comparison, example])
  const all = ['First sentence.', ...units, example]
  for (const index of [1, 2, 3]) {
    const range = chat.dprCitedRange({ units: all, index })
    assert.equal(range.q, comparison)
    assert.equal(range.anchor.before, all[0])
    assert.equal(range.anchor.after, example)
  }
  assert.equal(chat.dprCitedRange({ units: [units[0], example], index: 0 }).q, units[0])
  assert.equal(chat.dprCitedRange({ units: ['First sentence.', '29.4).'], index: 1 }).q, '29.4).')
})

test('原句编号与本轮原文及元数据必须一致，重复调用去重，编号冲突、缺行、串页或只有正文时不绑原句', () => {
  const ref = { topic: 'A/B', name }
  const first = citationCall([quote, 'An independent observation.'])
  const collect = (...calls) => {
    const refs = new Map(), evidence = new Map()
    chat.dprTurnPages(calls, 5, 15, ref, evidence, refs)
    return { refs, evidence }
  }
  const { refs, evidence } = collect(first, first)
  assert.equal(evidence.get(4).length, 1)
  assert.equal(refs.get('12.1').q, quote)
  assert.equal(refs.get('12.2').q, 'An independent observation.')
  assert.equal(collect(first, citationCall(['Something else.']), first).refs.get('12.1'), null)
  const mismatch = citationCall([quote])
  mismatch.root.meta.dprSearch.refs = [[13, 4]]
  assert.equal(collect(mismatch).evidence.size, 0)
  for (const change of ['12.2', '12.01', '11.1']) {
    const broken = citationCall([quote])
    broken.root.content[0].text = broken.root.content[0].text.replace('12.1', change)
    assert.equal(collect(broken).refs.has('12.1'), false)
  }
  delete mismatch.root.meta
  assert.equal(collect(mismatch).refs.size, 0)
})

test('旧的同块多次检索按回答选节选，数词区间与已加载的中文可辅助定位，拒绝跨片段猜测', () => {
  const first = 'The experiment compares four configurations.'
  const few = 'The method adapts using one to six in-context examples.'
  const edit = 'People can change the plan by editing individual steps.'
  const body = [first, few, edit].join(' ')
  const fragments = [{ chunk: 12, body, quote: first }, { chunk: 12, body, quote: '' }]
  const { passageExcerpt, retrievedQuote } = sandbox.dprEvidence
  const hints = { chunk: 12, fragments, hasTerm: chat.dprPassageTerms('只给 1～6 个例子就能学会') }
  assert.equal(retrievedQuote(fragments, []), '')
  assert.equal(passageExcerpt(hints), few)
  assert.equal(passageExcerpt({ ...hints, fragments: [fragments[1]] }), few)
  assert.equal(passageExcerpt({ ...hints, chunk: 0 }), '')
  assert.equal(passageExcerpt({ ...hints, chunk: 13 }), '')
  assert.equal(passageExcerpt({ ...hints, fragments: [...fragments, { chunk: 12, body: edit }] }), '')
  assert.equal(exact([line(few + few)], passageExcerpt(hints)), null)
  assert.equal(exact([line(first)], passageExcerpt(hints)), null)
  assert.equal(passageExcerpt({ ...hints, hasTerm: chat.dprPassageTerms('人类可以编辑计划中的步骤') },
    [line(first, .1), line(few, .2), line(edit, .4)], [line('人类可以编辑计划中的步骤。', .4)]), edit)
  assert.ok(translated([line('这种方法只需要一到六个示例。')], exact([line(few)], few), few))
  assert.equal(translated([line('这种方法只需要十一到六十个示例。')], exact([line(few)], few), few), null)
})

test('dsh 的普通页码只使用本轮、最终回答之前成功返回的同篇检索，允许嵌套调用', () => {
  const ref = { topic: 'A/B', name }
  const meta = { dprSearch: { paper: 'A/B/' + name, pages: [4, 6] } }
  const result = { kind: 'tool-result', name: 'search_paper', seq: 10, isError: false, meta }
  const select = (...roots) => chat.dprTurnPages(roots.map(root => ({ root })), 5, 20, ref)
  const nested = { ...result, name: 'execute', seq: 12, subCalls: [result] }
  assert.deepEqual([...select(nested, result)], [4, 6])
  assert.equal(select(), null)
  for (const change of [{ seq: 4 }, { seq: 20 }, { seq: 21 }, { isError: true }, { name: 'unrelated' },
    { kind: 'tool-call' }, { meta: null }, { meta: { dprSearch: { ...meta.dprSearch, pages: [1.1] } } }]) {
    assert.equal(select({ ...result, ...change }), null)
  }
  const foreign = { ...result, meta: { dprSearch: { paper: 'Another/' + name, pages: [4] } } }
  assert.equal(select(result, foreign), null)
  assert.equal(select({ ...nested, isError: true }), null)
  for (const refs of [[[1, 9]], [[2, 4], [2, 6]], [[0, 4]], [['1', 4]], ['broken']]) {
    const root = { ...result, meta: { dprSearch: { ...meta.dprSearch, refs } } }
    assert.equal(chat.dprTurnPages([{ root }], 5, 20, ref, new Map(), new Map()), null)
  }
})

test('dsh 旧会话只认本工具成套的结果头与页码链接，不从普通文本、混入的正文或损坏记录补页码', async () => {
  const { formatHits } = await import('../dist/search.js')
  const ref = { topic: 'A/B', name }
  const base = 'http://localhost:7777/paper-reader/?' + new URLSearchParams(ref)
  const hits = [4, 6].map((page, i) => ({
    chunk: { index: i + 1, text: 'See also ' + citationLink(base, 42, '') },
    page, citation: citationLink(base, page, quote), quote,
  }))
  const text = formatHits(hits, 8, 'seconds')
  const parse = t => chat.dprSearchPages([{ type: 'text', text: t }], ref)
  assert.deepEqual([...parse(text)], [4, 6])
  for (const bad of [hits[0].citation, text.replace('page=4', 'page=2'), text.replace('name=', 'name=X'),
    text.replace('4 页）', '3 页）'), text.replace('2 个：', '3 个：'), text + '\n=== 片段 7/8（第 7 页） ===']) {
    assert.equal(parse(bad), null)
  }
})

test('整页引用保留原字面形式，跳过未检索页、英文范围、小数和普通数字', () => {
  const matches = chat.dprPageMentions('见第 4 页、第６页或第 42 页。page 4, p. 6. Page 4.2, p. 4-5. 4 秒。', new Set([4, 6]))
  assert.deepEqual(Array.from(matches, m => m.label), ['第 4 页', '第６页', 'page 4', 'p. 6'])
})

test('补页码时只在本轮保留经过核对的片段，同页的冲突原句不猜，正文里的外链不能替代工具结果', async () => {
  const { formatHits } = await import('../dist/search.js')
  const ref = { topic: 'A/B', name }
  const base = 'http://localhost:7777/paper-reader/?' + new URLSearchParams(ref)
  const run = (body, q, page = 4) => ({
    root: { kind: 'tool-result', name: 'search_paper', isError: false, seq: 12,
      meta: { dprSearch: { paper: 'A/B/' + name, pages: [4] } },
      content: [{ type: 'text', text: formatHits([{ chunk: { index: 1, text: body },
        page, citation: citationLink(base, page, q), quote: q }], 5, 'seconds') }] },
  })
  const collect = (...calls) => {
    const map = new Map()
    assert.deepEqual([...chat.dprTurnPages(calls, 5, 15, ref, map)], [4])
    return map.get(4)
  }
  const { retrievedQuote } = sandbox.dprEvidence
  const first = run(quote, quote)
  const other = run('The first run took 999 seconds.', 'The first run took 999 seconds.')
  assert.equal(retrievedQuote(collect(first, first), []), quote)
  assert.equal(retrievedQuote(collect(first, other), []), '')
  assert.equal(retrievedQuote(collect(first, other), ['1283', '44%']), quote)
  assert.equal(retrievedQuote(collect(first), ['999']), '')
  assert.equal(retrievedQuote(collect(first), ['1283'], '图3'), '')
  assert.equal(retrievedQuote(collect(run('The baseline took 500 seconds. ' + quote, '')), ['1283']), quote)
  assert.equal(collect(run(quote, quote, 6)), undefined)
  assert.equal(collect(run(quote + '\n=== 片段 4/5（第 4 页） ===', quote)), undefined)
})

test('同一片段中的两句白话分别绑定原文。未知编号保留，旧连写标记共用前文线索（Chromium）', {
  skip: process.env.DPR_BROWSER ? false : '需要 DPR_BROWSER=chrome 和 playwright-core',
}, async t => {
  const { createRequire } = await import('node:module')
  const { chromium } = createRequire(import.meta.url)('playwright-core')
  const browser = await chromium.launch({ channel: process.env.DPR_BROWSER })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const units = ['Training only needs one to six examples.', 'The plan can be edited by a human.']
  const answer = '给几个例子就能用{〔引文 12.1〕}，人也能中途纠错{〔12.2〕}。{〔引文 12.3〕〔12.4〕〔12〕}'
  await page.setContent('<p>' + answer + '</p><p>只需 1～6 个示例〔引文 12〕 〔引文 13〕。另一句〔引文 12〕</p>')
  await page.evaluate(() => { window.__ModuleLoader__ = { load() {} } })
  await page.addScriptTag({ content: clientScript })
  const result = await page.evaluate(({ calls, paper }) => {
    const refs = new Map(), targets = new WeakMap()
    const pages = dprTurnPages(calls, 2, 14, paper, new Map(), refs)
    const undo = dprLinkPageText(document.body, pages, paper, targets, refs)
    const restore = dprStyleSources(document.body, targets, x => x)
    const buttons = Array.from(document.querySelectorAll('button'))
    const result = {
      quotes: buttons.slice(0, 2).map(b => targets.get(b).q),
      anchor: targets.get(buttons[1]).anchor,
      old: buttons.slice(2).map(b => dprCitationContext(b, targets).trim()),
      shown: document.querySelector('p').innerText,
      html: document.body.innerHTML,
    }
    restore()
    undo()
    return { ...result, restored: document.querySelector('p').textContent }
  }, { calls: [citationCall(units), citationCall([quote], 13)], paper: { topic: 'A/B', name } })
  assert.deepEqual(result.quotes, units)
  assert.deepEqual(result.anchor, { before: units[0], after: '' })
  const repeated = [line(units[1]), line(units[0]), line(units[1])]
  assert.equal(exact(repeated, units[1]), null)
  const located = exact(repeated, units[1], result.anchor)
  assert.equal(located.first.row, repeated[2])
  assert.equal(sandbox.dprEvidence.hitText(located), units[1])
  assert.equal(exact([...repeated, ...repeated], units[1], result.anchor), null)
  assert.equal(exact(repeated, units[1], { before: 'Other context.', after: '' }), null)
  assert.deepEqual(result.old, ['只需 1～6 个示例', '只需 1～6 个示例', '。另一句'])
  assert.equal(result.shown, '给几个例子就能用，人也能中途纠错。{〔引文 12.3〕〔12.4〕〔12〕}')
  assert.doesNotMatch(result.shown, /〔(?:引文 )?12\.[12]〕/)
  assert.doesNotMatch(result.html, /href=|Training only|edited by/)
  assert.equal(result.restored, answer)
})

test('表格引用只从同一行提取数值，有多个来源时不跨单元格（Chromium）', {
  skip: process.env.DPR_BROWSER ? false : '需要 DPR_BROWSER=chrome 和 playwright-core',
}, async t => {
  const { createRequire } = await import('node:module')
  const { chromium } = createRequire(import.meta.url)('playwright-core')
  const browser = await chromium.launch({ channel: process.env.DPR_BROWSER })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent('<table><tr><td>999 秒</td></tr><tr><td>1283 秒</td><td>44%</td><td><a>第 100 页</a></td></tr>' +
    '<tr><td>1100 秒<a>第 11 页</a></td><td>增加 27%<a>第 12 页</a></td></tr></table>')
  await page.evaluate(() => { window.__ModuleLoader__ = { load() {} } })
  await page.addScriptTag({ content: clientScript })
  const contexts = await page.evaluate(() => Array.from(document.querySelectorAll('a'), a => dprCitationContext(a).trim()))
  assert.deepEqual(contexts, ['1283 秒 44%', '1100 秒', '增加 27%'])
})

test('dsh 引用块下单列的页码逐条匹配原句，同页和长引文互不串用（Chromium）', {
  skip: process.env.DPR_BROWSER ? false : '需要 DPR_BROWSER=chrome 和 playwright-core',
}, async t => {
  const { createRequire } = await import('node:module')
  const { chromium } = createRequire(import.meta.url)('playwright-core')
  const browser = await chromium.launch({ channel: process.env.DPR_BROWSER })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const a = 'The library handles partitioning and distribution of the input.'
  const b = 'The program runs on ordinary machines. ' + 'The scheduler redistributes unfinished work. '.repeat(10).trim()
  const cite = '<p>——<strong>第 1 页</strong>（摘要）</p>'
  const block = text => '<blockquote>\n<p>“' + text + '”</p>\n</blockquote>\n'
  await page.setContent('<div id="answer">' + block(a) + cite +
    block(b) + '<p>——<strong>第 1 页</strong>（摘要）；第 2 页有定义</p>' +
    '<blockquote><p>' + quote + '</p></blockquote>' + cite +
    '<p>「' + a + '」</p><p>出处：第 1 页</p>' +
    block(a) + '<h3>另一节</h3>' + cite + block(b) + '<p>无关结论见第 1 页</p>' +
    '<blockquote><p>' + a + '</p><p>' + b + '</p></blockquote>' + cite +
    block(a + '”和“' + b) + cite + block('<code>' + a + '</code>') + cite +
    block(a) + '<p>——第 3 页</p></div>')
  await page.evaluate(() => { window.__ModuleLoader__ = { load() {} } })
  await page.addScriptTag({ content: clientScript })
  const quotes = await page.evaluate(() => {
    const row = document.getElementById('answer')
    const remove = dprLinkPageText(row, new Set([1, 2]), { topic: 'T', name: 'P' }, new WeakMap())
    const result = Array.from(row.querySelectorAll('button'), el => dprCitationHints(dprCitationContext(el)).quote || null)
    remove()
    return result
  })
  assert.deepEqual(quotes, [a, b, null, quote, a, null, null, null, null, null])
  const rows = [line(a), line(b, .35)]
  assert.equal(exact(rows, quotes[0]).first.row, rows[0])
  assert.equal(exact(rows, quotes[1]).first.row, rows[1])
  assert.equal(exact([...rows, line(b)], quotes[1]), null)
})

test('出处入口隐藏片段编号，保留章节名、同页不同引文、键盘操作和原始节点（Chromium）', {
  skip: process.env.DPR_BROWSER ? false : '需要 DPR_BROWSER=chrome 和 playwright-core',
}, async t => {
  const { createRequire } = await import('node:module')
  const { chromium } = createRequire(import.meta.url)('playwright-core')
  const browser = await chromium.launch({ channel: process.env.DPR_BROWSER })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent('<div data-chat-flow><div id="answer">' +
    '<p>定义。〔引文 5〕实现。〔引文 6〕</p>' +
    '<blockquote><p>“' + quote + '”</p></blockquote><p>——<strong>第 1 页</strong>（引言）</p>' +
    '<blockquote><p>“' + quote + '”</p></blockquote><p>——<strong>第 1 页</strong>（摘要）；第 2 页第 2 节介绍定义。</p>' +
    '<p>总结（第 1 页）。</p><p>在第 2 页。</p>' +
    '<p>〔引文 8〕<code>〔引文 5〕</code><a href="https://example.org">〔引文 6〕</a></p></div></div>')
  await page.evaluate(() => { window.__ModuleLoader__ = { load() {} } })
  await page.addScriptTag({ content: clientScript })
  const labels = await page.evaluate(() => {
    const row = document.querySelector('#answer')
    const orig = row.innerHTML, first = row.firstChild.firstChild
    const targets = new WeakMap()
    const remove = dprLinkPageText(row, new Set([1, 2]), { topic: 'T', name: 'A' }, targets, new Map([[5, 1], [6, 1]]))
    const reset = dprStyleSources(row, targets, key => key === 'citeJump' ? '查看出处 {n}' : '第 {p} 页')
    window.cleanup = () => {
      reset()
      remove()
      return row.innerHTML === orig && first === row.firstChild.firstChild
    }
    const buttons = [...row.querySelectorAll('button[data-dpr-source]')]
    window.activated = []
    row.addEventListener('click', e => window.activated.push(targets.get(e.target).chunk))
    return {
      titles: buttons.map(el => el.dataset.dprSource), first: buttons[0].getAttribute('aria-label'),
      quotes: buttons.filter(b => b.closest('blockquote')).map(b => dprCitationHints(dprCitationContext(b)).quote),
      text: row.innerText, untouched: !row.querySelector('a button,code button,button[href]'),
    }
  })
  assert.deepEqual(labels.titles, ['', '', '引言', '摘要', '第 2 节', ''])
  assert.equal(labels.first, '查看出处 1 · 第 1 页')
  assert.deepEqual(labels.quotes, [quote, quote])
  assert.ok(labels.untouched)
  assert.doesNotMatch(labels.text, /第 1 页|——|（摘要）/)
  assert.match(labels.text, /定义。实现。/)
  assert.match(labels.text, /总结。/)
  assert.match(labels.text, /在第 2 页。/)
  assert.match(labels.text, /〔引文 8〕/)
  for (const key of ['Tab', 'Enter', 'Tab', 'Space']) await page.keyboard.press(key)
  assert.deepEqual(await page.evaluate(() => window.activated), [5, 6])
  assert.ok(await page.evaluate(() => window.cleanup()))
})

test('表格和正文补链接，保留原有链接和代码，卸载恢复原节点（Chromium）', {
  skip: process.env.DPR_BROWSER ? false : '需要 DPR_BROWSER=chrome 和 playwright-core',
}, async t => {
  const { createRequire } = await import('node:module')
  const { chromium } = createRequire(import.meta.url)('playwright-core')
  const browser = await chromium.launch({ channel: process.env.DPR_BROWSER })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent('<div id="answer"><p>核对第 4 页、<strong>第６页</strong>和第 7 页。' +
    '<code>第 4 页</code><a href="#source">第 4 页</a><button>第 4 页</button></p>' +
    '<div data-variant="think"><p>第 4 页</p></div><table><tr><td>第 4 页，p. 6.</td></tr></table></div>')
  await page.evaluate(() => { window.__ModuleLoader__ = { load() {} } })
  await page.addScriptTag({ content: clientScript })
  const actual = await page.evaluate(() => {
    const row = document.querySelector('#answer')
    const original = row.innerHTML, content = row.textContent, first = row.querySelector('p').firstChild
    const targets = new WeakMap()
    const add = () => dprLinkPageText(row, new Set([4, 6]), { topic: 'A/B', name: 'M&D' }, targets)
    const remove = add(), second = add()
    const links = Array.from(row.querySelectorAll('button[data-dpr-citation]'), el => [el.hasAttribute('href'), targets.get(el)])
    const same = content === row.textContent && !row.querySelector('a a,code a,button a,[data-variant="think"] a')
    second()
    remove()
    return { links, same, restored: original === row.innerHTML && row.querySelector('p').firstChild === first }
  })
  assert.ok(actual.same && actual.restored)
  assert.deepEqual(actual.links, [4, 6, 4, 6].map(page => [false, { topic: 'A/B', name: 'M&D', page, q: '' }]))
})

test('桌面旧地址只允许本篇跨本机端口，兼容转义的 &、无页号、子路径和引文', () => {
  const base = 'http://127.0.0.1:58952/paper-reader'
  const ref = { topic: '分布式系统', name: 'mapreduce' }
  const old = 'http://127.0.0.1:3080/paper-reader/?topic=' + encodeURIComponent(ref.topic)
  const desktop = 'dsh-app://app/paper-reader'
  assert.equal(chat.dprReaderTarget(old + '&name=mapreduce&page=1', desktop, ref).page, 1)
  assert.equal(chat.dprReaderTarget(old + '&name=other', desktop, ref), null)
  assert.equal(chat.dprReaderTarget(old.replace('127.0.0.1', 'example.org') + '&name=mapreduce', desktop, ref), null)
  assert.equal(chat.dprReaderTarget(old + '&name=mapreduce', 'dsh-app://other/paper-reader', ref), null)
  for (const sep of ['&', '\\&', '%5C&', '&amp;']) {
    const target = chat.dprReaderTarget(old + sep + 'name=mapreduce', base, ref)
    assert.deepEqual({ ...target }, { ...ref, page: 0, q: '' })
  }
  const src = base + '?topic=A%2FB&name=Test%26Case&page=5&q=a%26b'
  assert.equal(chat.dprReaderTarget(src, base).q, 'a&b')
  assert.equal(chat.dprReaderTarget(src.replace(base, base + '/app/paper-reader'), base + '/app/paper-reader').page, 5)
  for (const href of [src.replace('58952', '7777'), src.replace('127.0.0.1', 'example.org'),
    src.replace('/paper-reader', '/paper-reader/api'), src + '&page=4', src.replace('page=5', 'page=-1'),
    src.replace('page=5', 'page=2.4'), old + '&name=other']) {
    assert.equal(chat.dprReaderTarget(href, base, ref), null)
  }
})

test('MapReduce 旧回答里的整篇链接在无检索的追问中仍可应用内打开，明确且唯一的第 1 页可直接定位（Chromium）', {
  skip: process.env.DPR_BROWSER ? false : '需要 DPR_BROWSER=chrome 和 playwright-core',
}, async t => {
  const { createRequire } = await import('node:module')
  const { chromium } = createRequire(import.meta.url)('playwright-core')
  const browser = await chromium.launch({ channel: process.env.DPR_BROWSER })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent('<div id="answer"><p><a target="_blank" href="http://127.0.0.1:58952/paper-reader/?topic=分布式系统\\&name=mapreduce">' +
    '<strong>📄 打开 MapReduce 论文（阅读器）</strong></a></p><p>前面那两句精髓都在<strong>第 1 页</strong>。翻到第 1 页即可。</p>' +
    '<p><code>第 3 页</code><a href="https://example.com/">其他网页</a></p></div>')
  await page.evaluate(() => { window.__ModuleLoader__ = { load() {} } })
  await page.addScriptTag({ content: clientScript })
  const actual = await page.evaluate(() => {
    const row = document.querySelector('#answer'), link = row.querySelector('a')
    const paper = { topic: '分布式系统', name: 'mapreduce' }
    const targets = new WeakMap()
    const bind = () => dprBindOldLinks(row, paper, 'dsh-app://app/paper-reader', targets)
    const remove = bind()
    const first = targets.get(link)
    const native = !link.hasAttribute('href') && !link.hasAttribute('target') && link.tabIndex === 0 &&
      row.querySelectorAll('a[href]').length === 1 && row.querySelector('a[href]').hostname === 'example.com'
    remove()
    const restored = !targets.has(link) && link.hasAttribute('href') && link.target === '_blank'
    row.querySelectorAll('p')[1].append('还有第 2 页。')
    bind()
    return { first, native, restored, multiple: targets.get(link).page }
  })
  assert.ok(actual.native && actual.restored)
  assert.deepEqual(actual.first, { topic: '分布式系统', name: 'mapreduce', page: 1, q: '' })
  assert.equal(actual.multiple, 0)
})

test('原句要唯一，允许跨行、软连字符和合字，不把负数当作正数', () => {
  const rows = [line('A dis-'), line('tributed ﬁle.')]
  assert.equal(exact(rows, 'distributed file').first.offset, 2)
  assert.ok(exact([line('A\u00adB')], 'AB'))
  assert.equal(exact([line('x=-20')], 'x=20'), null)
  assert.equal(exact([line('duplicate duplicate')], 'duplicate'), null)
  assert.ok(exact([line('The program’s execution.')], "The program's execution."))
  assert.equal(exact([line("worker’s worker's")], "worker's"), null)
})

test('重复原句可用同片段上下文消歧，仍拒绝重复的上下文和数值符号不一致的引文', () => {
  const q = 'The result is repeated.'
  const middle = 'Same wording. '.repeat(20)
  const first = 'Condition A. ' + middle + q
  const second = 'Condition B. ' + middle + q
  const rows = [line(first), line(second)]
  const anchor = { before: 'Condition B. ' + middle, after: '' }
  const hit = exact(rows, q, anchor)
  assert.equal(hit.first.row, rows[1])
  assert.equal(sandbox.dprEvidence.hitText(hit), q)
  assert.equal(exact(rows, q, { before: middle, after: '' }), null)
  assert.equal(exact(rows, q, { before: 'Condition C. ' + middle, after: '' }), null)
  const prefix = 'For the first series, the researchers used ABC'
  const suffix = '12B as the base model.'
  const wrapped = [line(prefix + '-'), line(suffix, .32)]
  assert.ok(exact(wrapped, prefix + suffix, anchor))
  assert.equal(exact([line(prefix + '-' + suffix)], prefix + suffix, anchor), null)
  assert.equal(exact([line(prefix + '-'), line('12.5%', .32)], prefix + '12.5%', anchor), null)
  assert.equal(exact([line(prefix + ' 3-'), line('12B', .32)], prefix + ' 312B', anchor), null)
})

test('旧译本长引文的估计须核对同栏缩进和多处标点，错位、跨栏或证据不足不画', () => {
  const src = [line('From this observation, we designed', .30, .116),
    line('a system which lets the programmer', .315),
    line('express a computation without managing', .33),
    line('its distribution across many machines.', .345)]
  const q = src.map(r => r.str).join(' ').split(', ')[1]
  const hit = exact(src, q)
  const zh = [line('基于这一观察，我们设计了一套', .301, .13),
    line('让程序员可以描述计算过程，而无需', .32), line('管理如何将计算分发到许多机器的系统。', .34)]
  const find = rows => translated(rows, hit, q, src)
  assert.equal(sandbox.dprEvidence.hitText(find(zh)), '我们设计了一套让程序员可以描述计算过程，而无需管理如何将计算分发到许多机器的系统。')
  assert.equal(translated(zh, hit, q), null)
  for (const wrong of [
    zh.map(r => ({ ...r, x: r.x + .4 })), zh.map(r => ({ ...r, x: .1 })),
    zh.map(r => ({ ...r, y: r.y + .03 })), zh.concat(zh),
    zh.map(r => ({ ...r, str: r.str.replace('，', '。') })),
    zh.map(r => ({ ...r, str: r.str.replace('许多', '100') })),
    [zh[0], zh[1], { ...zh[2], str: '系统。其他无关内容出现在这里' }],
  ]) assert.equal(find(wrong), null)
})

test('中译句定位要求原句证据、版面与唯一候选三者一致。仅标注命中句，排除错误的栏、数字和相邻句拼接', () => {
  const source = exact([line(quote)], quote)
  const rows = [line('之前。整'), line('个计算耗时 1283 秒，增加了 44％。之后。', .32)]
  const hit = translated(rows, source, quote)
  assert.equal(hit.first.offset, 3)
  assert.equal(hit.last.row.str.slice(hit.last.end), '之后。')
  for (const bad of ['耗时 1283 秒。增加了 44%。', '耗时 1283 秒，增加了 44。', '耗时 1283 秒，增加了 144%。',
    '耗时 1283 秒，增加了 44%。耗时 1283 秒，增加了 44%。', '耗时 12830 秒，增加了 44%。']) {
    assert.equal(translated([line(bad)], source, quote), null)
  }
  assert.equal(translated(rows.map(r => ({ ...r, x: .6 })), source, quote), null)
  assert.equal(translated(rows.map(r => ({ ...r, y: .6 })), source, quote), null)
  assert.equal(translated(rows, source, 'A short sentence.'), null)
  assert.ok(translated([line('使用 MapReduce。')], source, 'We use MapReduce.'))
})

test('同一行重复译句被 PDF 拆成多个文本块，第二处数字超出原句宽度时仍拒绝定位', () => {
  const source = exact([line(quote)], quote)
  const part = (str, x, w) => ({ str, x, w, y: .3 })
  const rows = [
    part('耗时 ', .1, .06), part('1283', .16, .05), part(' 秒，增加了 ', .21, .13),
    part('44%', .34, .04), part('。耗时 ', .38, .08),
  ]
  const find = tail => translated([...rows, part(tail, .46, .24)], source, quote)
  assert.ok(find('另外统计。'))
  assert.equal(find('1283 秒，增加了 44％。'), null)
})

test('译文索引只保留逐页段落对，跳过失败段、调试信息和跨页内容，保留空页', async () => {
  const { extractAlignment } = await import('../dist/translation-alignment.js')
  const clean = extractAlignment({
    cross_page: [{ paragraph: [{ pdf_unicode: 'cross-page', output: '无法分配到某一页' }] }],
    page: [
      { paragraph: [{ pdf_unicode: 'Original document', output: null }] },
      { paragraph: [
        { pdf_unicode: 'Typesetting and x', output: '如何排版<style>公式</style> {v1}',
          placeholders: [{ type: 'formula', placeholder: '{v1}', formula_chars: 'x' },
            { type: 'rich_text', left_placeholder: '<style>', right_placeholder: '</style>' }],
          input: 'raw prompt', llm_translate_trackers: [{ output: 'full response' }], error_message: 'private logs' },
        { pdf_unicode: 'Untranslated', output: 'Untranslated' }, null,
      ] },
    ],
  })
  assert.deepEqual(clean, { v: 1, pages: [[], [['Typesetting and x', '如何排版公式 x']]] })
  assert.equal(extractAlignment({ page: [{}] }), null)
  assert.equal(extractAlignment({ page: 'oops' }), null)
})

test('同一原句只定位当前版本中可唯一核对的译段，不能靠句子序号猜译句', () => {
  const source = 'Workers read the input. Work continues without interruption.'
  const target = '各个工作进程在读取输入后继续运算，不受影响。'
  const paragraph = [[source, target]]
  const find = (orig, translated, pairs = paragraph) => sandbox.dprEvidence.mapped(
    [line(orig)], [line(translated)], 'Workers read the input.', pairs)
  assert.equal(find(source, target).kind, 'paragraph')
  assert.equal(find(source, target).hit.rows[0].str, target)
  assert.ok(!find(source, '另一份译文。')?.hit)
  assert.ok(!find(source, target + target)?.hit)
  assert.ok(!find('Workers read the input. Other text.', target)?.hit)
  assert.ok(!find(source, target, paragraph.concat(paragraph))?.hit)
})

test('旧译文无数字的完整句，要求同栏近邻前后句都有不同的可比对标记', () => {
  const q = 'Work proceeds in parallel.'
  const orig = [line('There are M pieces. ' + q + ' Reduce processes the results.')]
  const hit = exact(orig, q)
  const find = s => translated([line(s)], hit, q, orig)
  const result = find('分为 M 份。各自并行执行。Reduce 处理结果。')
  assert.ok(result)
  assert.equal(result.first.row.str.slice(result.first.offset, result.last.end), '各自并行执行。')
  for (const text of ['分为多份。各自并行执行。Reduce 处理结果。', '分为 M 份。各自并行执行。处理结果。',
    '分为 M 份。先读取数据。各自并行执行。Reduce 处理结果。', '分为 M 份。增加 37%。Reduce 处理结果。']) {
    assert.equal(find(text), null)
  }
})

test('只有页码时仅比对独一无二的数值，保留正负号、千分位、小数和百分号', () => {
  const { numeric } = sandbox.dprEvidence
  const page = [line('总计 1,283 秒。增加 44 ％。另有 300 秒和 300 秒。数值可能是 −23.5 或 144%。')]
  const hits = numeric(page, ['1283', '44%', '300', '23.5', '44', '1,283'])
  assert.equal(hits.length, 2)
  assert.equal(hits[0].first.row.str.slice(hits[0].first.offset, hits[0].last.end), '1,283')
  assert.equal(hits[1].first.row.str.slice(hits[1].first.offset, hits[1].last.end), '44 ％')
  assert.equal(numeric(page, ['-23.5']).length, 1)
  assert.equal(numeric([line('123 456')], ['123456']).length, 0)
  const units = [line('输入速率为 13 GB/s，另有 13 Gb/s 与 2–4 GB/s 的结果。')]
  assert.equal(numeric(units, ['13GB/s']).length, 1)
  assert.equal(numeric(units, ['13MB/s', '4GB/s', '13']).length, 0)
})

test('页码链接用同页唯一数值定位完整相关句子，不扩展表格、跨栏或歧义命中', () => {
  const { numericContext, hitText } = sandbox.dprEvidence
  const values = ['1283', '44%', '300']
  const page = [line('经过 300 秒后完成。整'), line('个计算耗时 1,283 秒，时间增加了 44%。下句。', .32)]
  const result = numericContext(page, values)
  assert.equal(result.sentence, true)
  assert.deepEqual(Array.from(result.hits, hitText), ['整个计算耗时 1,283 秒，时间增加了 44%。'])
  const chunks = ['共计', ' ', '1283', ' ', '个任务，耗时下降', ' ', '44%', '。'].map(s => line(s))
  assert.deepEqual(Array.from(numericContext(chunks, values).hits, hitText), ['共计 1283 个任务，耗时下降 44%。'])
  assert.equal(numericContext([line('1283'), line('另一栏是正常的结果。', .30, .6)], values).sentence, false)
  assert.equal(numericContext([line(quote), line(quote, .32)], values).hits.length, 0)
  assert.equal(numericContext([line('17.2%  44%  60%')], values).sentence, false)
  assert.deepEqual(Array.from(numericContext([line('Baseline. ' + quote + ' Next.')], values).hits, hitText), [quote])
  const split = [line('输入速率是 13 GB/s。'), line('无关的正文。写入耗时 850 秒。全部完成耗时 891 秒。', .3, .6)]
  const rates = numericContext(split, ['13GB/s', '850', '891'])
  assert.deepEqual(Array.from(rates.hits, hitText), ['输入速率是 13 GB/s。', '写入耗时 850 秒。', '全部完成耗时 891 秒。'])
})

test('页码链接需有两处不同的逐字短语，重复表述、仅有一个术语和多句可能均不猜', () => {
  const { wording, hitText } = sandbox.dprEvidence
  const ask = '接收一个中间键及其对应的一组值，接着合并。'
  const sentence = '它接收一个中间键 I 以及该键对应的一组值。'
  const find = rows => wording(rows, s => ask.includes(s))
  assert.equal(hitText(find([line('上一句。' + sentence + '下一句。')])), sentence)
  assert.equal(find([line('接收一个中间键。')]), null)
  assert.equal(find([line('接收一个中间键，接收一个中间键。')]), null)
  assert.equal(find([line(sentence + sentence)]), null)
})

test('同篇对话以点击处的图号、引文、数值和单位为准，不把整段回答传入阅读器', () => {
  const client = { window: { __ModuleLoader__: { load() {} } } }
  runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), client)
  const parse = s => client.dprCitationHints(s, sandbox.dprEvidence.numericPattern)
  assert.deepEqual([...parse('从 13 GB/s 到 2–4 GB/s，耗时增加 44 ％。').values], ['13GB/s', '44%'])
  assert.equal(parse('如图 3 所示').label, '图3')
  assert.equal(parse('Figure 3 与 Table 3').label, undefined)
  assert.equal(parse('原文“different executions of this program”').quote, 'different executions of this program')
  const text = '接收一个中间键及其对应的一组值，接着合并。'
  assert.equal(parse(text).includes('接收一个中间键'), true)
  assert.equal(JSON.stringify(parse(text)).includes(text), false)
  assert.equal(parse('图 3：' + '文'.repeat(401) + '见此').label, undefined)
})

test('旧译文可用原句和译句共同保留的术语，拒绝远处、重复和无关术语', () => {
  const q = 'The Combiner performs partial merging before transmission.'
  const original = [line(q)]
  const source = exact(original, q)
  const find = rows => translated(rows, source, q, original)
  const local = line('通过网络发送之前，Combiner 先做部分合并。')
  assert.ok(find([local]))
  assert.equal(find([local, local]), null)
  assert.equal(find([line(local.str, .34)]), null)
  assert.equal(find([line('通过网络发送之前，先合并所有数据。')]), null)
})
