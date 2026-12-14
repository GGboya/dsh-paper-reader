import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runInNewContext } from 'node:vm'
import { citationInstructions, chunkQuote, evidenceQuote, pageChunks } from '../dist/citations.js'
import { searchChunks } from '../dist/search.js'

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
    assert.match(guide, /〔引文 N〕/)
    assert.match(guide, /除非用户明确问页码/)
    assert.doesNotMatch(guide, /&page=|&q=|https?:/)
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
  assert.equal((await search()).hits[0].citation, undefined)
  writeFileSync(stem + '.pages.json', JSON.stringify({ pages: [
    { page: 3, start: 0, end: prior.length }, { page: 4, start: prior.length + 2, end: text.length },
  ] }))
  const result = await search()
  const hit = result.hits[0]
  assert.equal(hit.page, 4)
  assert.equal(hit.text, quote)
  assert.equal(hit.quote, quote)
  assert.equal(hit.citation, '〔引文 2〕')
  const content = tools.search_paper.output.render(args, result)
  assert.ok(content[0].text.includes('可引用 〔引文 2〕 对应原句「' + quote + '」'))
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
  assert.equal(evidence.get(4)[0].quote, quote)
  assert.equal(chat.dprTurnPages([{ root: { ...native, meta: undefined } }], 5, 15, paper), null)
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
