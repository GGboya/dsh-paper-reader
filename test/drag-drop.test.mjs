// test/drag-drop.test.mjs — 侧栏拖拽论文到别的专题。
//
// 背景：改论文所属专题此前只能「⋯ → 移动到…」再在下拉里选（方案 §B2.3 当时为了避开官方侧栏的
// 拖拽手柄，没做 HTML5 拖拽）。用户反馈：希望能直接拖。现在**论文行**可以拖到目标专题上松手即移动；
// **专题**不做拖拽（仍用「移动到…」）。本文件守住：
//   P  纯函数（lib/client.js 顶层）：拖拽载荷的编解码、落点判定；
//   S  源码契约：载荷只带自定义 MIME、dragover 不读数据、drop 才校验、与「移动到…」同一条链路、菜单入口保留；
//   D  文档：两份 README / docs 交代拖拽，并说明专题不拖拽。
//
// 只读源码与文档，不碰磁盘上的文献库。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const ROOT = dirname(fileURLToPath(import.meta.url))
const REPO = join(ROOT, '..')
const read = (p) => readFileSync(join(REPO, p), 'utf8')
const CLIENT = read('lib/client.js')

function loadClientPure() {
  const ctx = { window: { __ModuleLoader__: { load: () => {} } }, console, atob }
  vm.createContext(ctx)
  vm.runInContext(CLIENT + `
;globalThis.__dpr = {
  mime: typeof dprDragMime === 'function' ? dprDragMime : null,
  encode: typeof dprEncodeDrag === 'function' ? dprEncodeDrag : null,
  decode: typeof dprDecodeDrag === 'function' ? dprDecodeDrag : null,
  canDrop: typeof dprCanDropPaper === 'function' ? dprCanDropPaper : null,
};`, ctx, { filename: 'client-dnd-inline.js' })
  return ctx.__dpr
}

/** 取 `name(` … `) {` 之后的函数体原文（从 `{` 起的配对代码块，跳过字符串/注释）。 */
function fnBlock(name) {
  return braceBlock(CLIENT, CLIENT.indexOf('{', CLIENT.indexOf(')', CLIENT.indexOf(name))))
}
function braceBlock(src, at) {
  assert.equal(src[at], '{')
  let depth = 0
  let i = at
  let kind = 'code'
  while (i < src.length) {
    const c = src[i]
    const d = src[i + 1]
    if (kind === 'line') { if (c === '\n') kind = 'code' } else if (kind === 'block') { if (c === '*' && d === '/') { kind = 'code'; i++ } } else if (kind === 'str') { if (c === '\\') i++; else if (c === kind) kind = 'code' } else if (c === '/' && d === '/') { kind = 'line'; i++ } else if (c === '/' && d === '*') { kind = 'block'; i++ } else if (c === '\'' || c === '"' || c === '`') kind = c
    else if (c === '{') depth++
    else if (c === '}') { depth--; if (depth === 0) return src.slice(at, i + 1) }
    i++
  }
  throw new Error('braceBlock: 没有配对的 }')
}

// ═══════════════════════════════════════════════════════════════════════════
// P. 纯函数
// ═══════════════════════════════════════════════════════════════════════════

const P = loadClientPure()

test('P1 载荷：自定义 MIME + JSON{topic,name}；嵌套专题路径与中文名原样往返', () => {
  assert.equal(P.mime(), 'application/x-dpr-paper')
  const raw = P.encode('A/B/子专题', 'Attention Is All You Need')
  assert.deepEqual(JSON.parse(raw), { topic: 'A/B/子专题', name: 'Attention Is All You Need' })
  assert.deepEqual({ ...P.decode({ getData: (t) => (t === P.mime() ? raw : '') }) }, { topic: 'A/B/子专题', name: 'Attention Is All You Need' })
})

test('P2 解码：别人的拖拽 / 坏 JSON / 缺字段 ⇒ null（不会把一段文字当成论文去移动）', () => {
  const dt = (data) => ({ getData: (t) => data[t] || '' })
  assert.equal(P.decode(dt({ 'text/plain': 'A/P' })), null, '只带文字的拖拽不算')
  assert.equal(P.decode(dt({ [P.mime()]: '{not json' })), null)
  assert.equal(P.decode(dt({ [P.mime()]: JSON.stringify({ topic: 'A' }) })), null, '缺论文名')
  assert.equal(P.decode(dt({ [P.mime()]: JSON.stringify({ topic: '', name: 'P' }) })), null, '空专题')
  assert.equal(P.decode(dt({ [P.mime()]: JSON.stringify({ topic: 'A', name: 42 }) })), null)
  assert.equal(P.decode(null), null)
  assert.equal(P.decode({}), null, '没有 getData 的对象（旧壳/测试桩）不抛')
})

test('P3 落点判定：只能落到另一个专题；拖回原专题、空目标、坏拖拽一律 false', () => {
  const dragging = { topic: 'A/B', name: 'P' }
  assert.equal(P.canDrop('C', dragging), true)
  assert.equal(P.canDrop('A', dragging), true, '移到父专题也算移动')
  assert.equal(P.canDrop('A/B', dragging), false, '拖回原专题是空操作')
  assert.equal(P.canDrop('A', { topic: 'A', name: 'P' }), false)
  assert.equal(P.canDrop('', dragging), false)
  assert.equal(P.canDrop(undefined, dragging), false)
  assert.equal(P.canDrop('C', null), false)
  assert.equal(P.canDrop('C', { topic: 'A', name: '' }), false)
  // 仅大小写不同的专题名在大小写不敏感盘上是同一个目录 ⇒ 原样比较会放行，交给服务端 move-paper 拒绝
  assert.equal(P.canDrop('a', { topic: 'A', name: 'P' }), true)
})

// ═══════════════════════════════════════════════════════════════════════════
// S. 源码契约
// ═══════════════════════════════════════════════════════════════════════════

test('S1 论文行可拖：dragstart 只写自定义 MIME（不写文字/链接），改名时不拖；dragend 清干净', () => {
  const row = CLIENT.slice(CLIENT.indexOf("'data-dpr-row': '', 'data-dpr-paper': progressKey,"), CLIENT.indexOf("onClick: () => enter(p.topic, p.name), onKeyDown:"))
  assert.match(row, /draggable: !renamingThisPaper/, '正在原地改名时不能拖（否则选不了输入框里的字）')
  assert.match(row, /e\.dataTransfer\.setData\(dprDragMime\(\), dprEncodeDrag\(p\.topic, p\.name\)\)/)
  assert.doesNotMatch(row, /setData\('text\/plain'|setData\('text\/uri-list'|setData\("text/, '不得带文字/链接载荷（误拖进对话输入框会被当成文本插进去）')
  assert.match(row, /effectAllowed = 'move'/)
  assert.match(row, /\.dpr-row-menu-trigger, \.dpr-row-menu, input/, '从「⋯」或输入框上按下并拖动不该拖整行')
  assert.match(row, /onDragEnd: \(\) => \{ draggingRef\.current = null; clearDropHints\(\) \}/, '松手/取消后清掉落点高亮与悬停定时器')
})

test('S2 专题行是落点：dragover 只认类型不读数据（浏览器在 dragover 阶段不给读）；拖回原专题不给落点', () => {
  const over = fnBlock('const onTopicDragOver = ')
  assert.match(over, /Array\.from\(dt\.types\)\.includes\(dprDragMime\(\)\)/)
  assert.doesNotMatch(over, /getData\(/, 'dragover 阶段读不到数据：这里绝不能依赖 getData')
  assert.match(over, /if \(dragging && dragging\.topic === path\) return/, '拖回原专题：不 preventDefault ⇒ 不显示可放置')
  assert.match(over, /dt\.dropEffect = 'move'/)
  assert.match(over, /e\.currentTarget\.classList\.add\('dpr-drop-target'\)/, '落点高亮直接改 DOM class')
  // 悬停展开：折叠的专题拖上去停一会儿自动展开（深层子专题不用先松手）
  assert.match(over, /if \(collapsed && !springRef\.current\)/)
  assert.match(over, /setTimeout\(\(\) => \{[\s\S]*?setClosed\(\(c\) => \{ const n = \{ \.\.\.c, \[path\]: false \}/)
  const leave = fnBlock('const onTopicDragLeave = ')
  assert.match(leave, /e\.currentTarget\.contains\(next\)\) return/, '行内子元素之间移动不算离开')
  assert.match(leave, /clearTimeout\(springRef\.current\)/, '离开就取消悬停展开')
})

test('S3 drop：先 preventDefault、解出论文、清高亮，再用 dprCanDropPaper 校验，复用 doMovePaper（与「移动到…」同一条链路）', () => {
  const drop = fnBlock('const onTopicDrop = ')
  assert.ok(drop.indexOf('e.preventDefault()') < drop.indexOf('dprDecodeDrag(e.dataTransfer)'), '必须先阻止浏览器默认行为')
  assert.match(drop, /const dragging = dprDecodeDrag\(e\.dataTransfer\)/)
  assert.ok(drop.indexOf('clearDropHints()') < drop.indexOf('dprCanDropPaper(path, dragging)'), '无论成不成，落点高亮都要清')
  assert.match(drop, /if \(!dprCanDropPaper\(path, dragging\)\) return/)
  assert.match(drop, /void doMovePaper\(dragging\.topic, dragging\.name, path\)/)
  // 专题行确实挂了这三个处理器
  const topicRow = CLIENT.slice(CLIENT.indexOf("className: 'dpr-topic-row', role: 'treeitem'"), CLIENT.indexOf("h('span', { style: { ...S.caret"))
  assert.match(topicRow, /onDragOver: \(e\) => onTopicDragOver\(e, path, collapsed\)/)
  assert.match(topicRow, /onDragLeave: onTopicDragLeave/)
  assert.match(topicRow, /onDrop: \(e\) => onTopicDrop\(e, path\)/)
  assert.doesNotMatch(topicRow, /draggable: true/, '专题本身不拖拽（仍用「移动到…」，避开官方侧栏的拖拽手柄）')
})

test('S4 落点样式存在；菜单里的「移动到…」入口保留（键盘/不习惯拖拽的人仍可用）', () => {
  assert.match(CLIENT, /\.dpr-topic-row\.dpr-drop-target\{background:[^}]*box-shadow:inset 0 0 0 1px/)
  assert.match(CLIENT, /function MovePaperDialog\(/)
  assert.match(CLIENT, /label: t\('movePaper'\), onSelect: \(\) => setMovingPaper\(\{ topic: p\.topic, name: p\.name \}\)/)
})

// ═══════════════════════════════════════════════════════════════════════════
// D. 文档
// ═══════════════════════════════════════════════════════════════════════════

test('D1 两份 README 与两份 docs/features 都交代：论文可拖到别的专题、专题不拖拽、会话脱钩', () => {
  assert.match(read('README.md'), /论文可直接\*\*拖到别的专题\*\*/)
  assert.match(read('README_EN.md'), /\*\*drag a paper onto another topic\*\*/)
  const zh = read('docs/features.md'), en = read('docs/features_EN.md')
  assert.match(zh, /论文可以直接拖到别的专题/)
  assert.match(en, /Drag a paper onto another topic/)
  assert.match(zh, /专题本身的移动仍用「移动到…」/)
  assert.match(en, /Moving a topic itself still uses "Move to\.\.\."/)
  assert.match(zh, /历史伴读会话不删除，但会与新位置脱钩/)
  assert.match(en, /past chats are kept but detach from the new location/)
})
