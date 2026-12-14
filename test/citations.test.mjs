import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runInNewContext } from 'node:vm'
import { citationInstructions, citationLink, chunkQuote, evidenceQuote, pageChunks } from '../dist/citations.js'
import { searchChunks } from '../dist/search.js'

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
    assert.ok(!guide.includes(name))
  }
  assert.equal(citationInstructions({}), '')
  assert.equal(citationInstructions({ agent: { id: 'general' } }), '')
  assert.equal(citationInstructions({ agent: { id }, session: { id: 'unrelated' } }), '')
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

test('原句保留数字、大小写与标点。页面链接不指定阅读语言，未找到相关句子时不传 q', () => {
  assert.equal(evidenceQuote('Prior text. ' + quote + ' Last.', '1283 seconds'), quote)
  assert.equal(evidenceQuote(quote, 'unrelated'), '')
  assert.equal(evidenceQuote('It took 11283 seconds.', '1283 seconds'), '')
  assert.equal(evidenceQuote('It took a few seconds.', '1283 seconds'), '')
  assert.equal(evidenceQuote('It uses 144% more memory.', '44%'), '')
  assert.equal(evidenceQuote('耗时 45 秒。耗时下降了 3.8%。', '3.8%'), '耗时下降了 3.8%。')
  const base = 'http://localhost/paper-reader/?topic=A&name=(B)'
  const link = citationLink(base, 8, 'a (test) 4% & #?')
  const u = new URL(link.slice(link.indexOf('](') + 2, -1))
  assert.equal(u.searchParams.get('q'), 'a (test) 4% & #?')
  assert.equal(u.searchParams.get('name'), '(B)')
  assert.equal(citationLink(base, 8, ''), '[第 8 页](http://localhost/paper-reader/?topic=A&name=%28B%29&page=8)')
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

test('真实 search_paper 输出提供可复制的定位链接，未接入 Web 或无页码时不编造链接', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dpr-cite-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  process.env.DSH_HOME = join(root, 'home')
  delete process.env.TYPESAFE_API_KEY
  delete process.env.DSH_EMBED_API_KEY
  const { apply } = await import('../dist/index.js')
  const { noteOrigin } = await import('../dist/origin.js')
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
  assert.equal((await search()).readerUrl, null)
  noteOrigin('127.0.0.1:3476')
  assert.equal((await search()).hits[0].citation, undefined)
  writeFileSync(stem + '.pages.json', JSON.stringify({ pages: [
    { page: 3, start: 0, end: prior.length }, { page: 4, start: prior.length + 2, end: text.length },
  ] }))
  const result = await search()
  const hit = result.hits[0]
  assert.equal(hit.page, 4)
  assert.equal(hit.text, quote)
  assert.equal(hit.quote, quote)
  assert.ok(tools.search_paper.output.render(args, result)[0].text.includes(hit.citation))
  const meta = tools.search_paper.output.presentationMeta(args,
    { ...result, hits: [hit, hit, { ...hit, page: null }] })
  assert.deepEqual(meta, { dprSearch: { paper: 'A/B/' + name, pages: [4] } })
  const u = new URL(hit.citation.split('](')[1].slice(0, -1))
  assert.deepEqual(Object.fromEntries(u.searchParams), { topic: 'A/B', name, page: '4', q: quote })
})

const clientScript = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const chat = { window: { __ModuleLoader__: { load() {} } }, URL }
runInNewContext(clientScript, chat)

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
  const parse = t => chat.dprLegacySearchPages([{ type: 'text', text: t }], ref)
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
    const add = () => dprLinkPageText(row, new Set([4, 6]), { topic: 'A/B', name: 'M&D' }, 'http://localhost/base/paper-reader')
    const remove = add(), second = add()
    const links = Array.from(row.querySelectorAll('a[data-dpr-citation]'), a => a.href)
    const same = content === row.textContent && !row.querySelector('a a,code a,button a,[data-variant="think"] a')
    second()
    remove()
    return { links, same, restored: original === row.innerHTML && row.querySelector('p').firstChild === first }
  })
  assert.ok(actual.same && actual.restored)
  assert.deepEqual(actual.links, [4, 6, 4, 6].map(n => 'http://localhost/base/paper-reader/?topic=A%2FB&name=M%26D&page=' + n))
})

test('原句要唯一，允许跨行、软连字符和合字，不把负数当作正数', () => {
  const rows = [line('A dis-'), line('tributed ﬁle.')]
  assert.equal(exact(rows, 'distributed file').first.offset, 2)
  assert.ok(exact([line('A\u00adB')], 'AB'))
  assert.equal(exact([line('x=-20')], 'x=20'), null)
  assert.equal(exact([line('duplicate duplicate')], 'duplicate'), null)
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
