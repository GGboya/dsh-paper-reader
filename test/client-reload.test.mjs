// test/client-reload.test.mjs — 桌面端更新 / 停用再启用会重复执行 classic client.js。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const ROOT = dirname(fileURLToPath(import.meta.url))
const CLIENT = readFileSync(join(ROOT, '..', 'lib', 'client.js'), 'utf8')

test('R1 客户端可在旧版全局常量仍存在时连续导入两次', () => {
  const registrations = []
  const ctx = {
    window: { __ModuleLoader__: { load: (registration) => registrations.push(registration) } },
    console, atob,
  }
  vm.createContext(ctx)
  // 1.9.0 及更早版本留下的全局 lexical：修复版若仅把 const 改成 var，第一行仍会冲突。
  vm.runInContext(`
    const DPR_THEME_PREF_KEY = 'old';
    const DPR_THEME_MIRROR_KEY = 'old';
    const DPR_SYNC_SCROLL_KEY = 'old';
  `, ctx, { filename: 'client-old-globals.js' })
  vm.runInContext(CLIENT, ctx, { filename: 'client-first-import.js' })
  vm.runInContext(CLIENT, ctx, { filename: 'client-second-import.js' })
  assert.equal(registrations.length, 2, '两次导入都应完成模块注册')
  assert.equal(registrations[0].id, '@ggboy123/dsh-paper-reader')
  assert.equal(registrations[1].id, '@ggboy123/dsh-paper-reader')
  assert.equal(typeof registrations[1].factory, 'function')
})

test('R2 顶层不再新增全局 lexical 声明（函数声明可安全重复）', () => {
  assert.doesNotMatch(CLIENT, /^(?:const|let|class)\s/m,
    '文件顶层不得出现 const / let / class；更新与重启用会把脚本再次放进同一全局环境')
})

test('Windows 桌面专注模式避开原生标题栏，浏览器、Mac 和退出后的锚点位置不变', () => {
  const ctx = { window: { __ModuleLoader__: { load() {} } } }
  vm.runInNewContext(CLIENT, ctx)
  const geo = { left: 281, top: 80, width: 1001, height: 742 }
  const win = { platform: 'Win32', userAgent: 'Windows NT 10.0' }
  const layout = (nav, protocol, focused = true) => ({ ...ctx.dprReaderBounds(geo, focused, nav, protocol) })
  const desktop = layout(win, 'dsh-app:')
  assert.match(desktop.top, /40px.*titlebar-area-height/)
  assert.equal(desktop.height, 'calc(100% - ' + desktop.top + ')')
  assert.deepEqual(layout({ userAgent: 'Windows NT 10.0 Electron/39.0' }, 'http:'), desktop)
  const full = { top: '0px', left: '0px', width: '100%', height: '100%' }
  assert.deepEqual(layout(win, 'http:'), full)
  assert.deepEqual(layout({ platform: 'MacIntel', userAgent: 'Macintosh Electron/39.0' }, 'dsh-app:'), full)
  assert.deepEqual(layout(win, 'dsh-app:', false), { left: '281px', top: '80px', width: '1001px', height: '742px' })
})

test('R3 专题索引按路径分段计数，保持原排序，不混淆同前缀专题', () => {
  const ctx = { window: { __ModuleLoader__: { load() {} } } }
  vm.runInNewContext(CLIENT, ctx)
  const papers = ['A/B', 'A', 'AB', 'A/B/C', 'A/B', 'constructor'].map((topic, i) => ({ topic, name: String(i) }))
  const { direct, totals } = ctx.dprPaperIndex(papers)
  for (const path of ['A', 'A/B', 'A/B/C', 'AB', 'constructor', 'X']) {
    assert.deepEqual(Array.from(direct.get(path) || []), papers.filter(p => p.topic === path))
    assert.equal(totals.get(path) || 0, ctx.dprTopicPaperCount(papers, path))
  }
})

test('R4 损坏、缺字段或禁用的本地缓存不会让侧栏和阅读器白屏', () => {
  const ctx = { window: { __ModuleLoader__: { load() {} } } }
  vm.runInNewContext(CLIENT, ctx)
  assert.equal(ctx.dprLastPaper(), null)
  for (const raw of ['{', 'null', '[]', '{}', '{"name":3,"topic":"A"}']) {
    ctx.localStorage = { getItem: () => raw }
    assert.equal(ctx.dprLastPaper(), null)
  }
  ctx.localStorage = { getItem: () => '{"topic":"A/B","name":"论文"}' }
  assert.equal(ctx.dprLastPaper().topic, 'A/B')
})

test('R5 搬迁跳过条目时明确提示保留源目录，不能误报全部成功', () => {
  const ctx = { window: { __ModuleLoader__: { load() {} } } }
  vm.runInNewContext(CLIENT, ctx)
  const t = key => ({ setStoragePartial: 'keep {dir}: {n} {names}', setStorageDetached: 'detached {n}',
    setStorageDone: 'copied {dir}', setStorageSwitchDone: 'switched {dir}' })[key]
  const result = { dir: 'd/$&', migrated: true, skipped: ['a', 'b', 'c', 'd'], detachedSessions: 2 }
  const warning = ctx.dprRelocationResult(result, t)
  assert.equal(warning.ok, false)
  assert.equal(warning.text, 'keep d/$&: 4 a, b, c… · detached 2')
  assert.equal(ctx.dprRelocationResult({ dir: 'x', migrated: true, skipped: [] }, t).text, 'copied x')
  assert.equal(ctx.dprRelocationResult({ dir: 'y', migrated: false }, t).text, 'switched y')
})

test('R6 文献库跨层搜索、阅读筛选与旧进度兼容，结果保持原顺序', () => {
  const ctx = { window: { __ModuleLoader__: { load() {} } } }
  vm.runInNewContext(CLIENT, ctx)
  const papers = ['Ａttention', 'Transformer', 'Study', 'Other'].map(name => ({ topic: '模型/长文本', name }))
  const positions = {
    '模型/长文本/Ａttention': { legacy: true },
    '模型/长文本/Transformer': { p: 3, n: 9 },
    '模型/长文本/Study': { p: 4, n: 4 },
  }
  const filter = (query, state) => ctx.dprFilterPapers(papers, query, state, positions)
  assert.equal(filter(' ', 'all'), papers)
  assert.deepEqual(filter('attention  长文本', 'reading'), [papers[0]])
  assert.deepEqual(filter('模型', 'reading'), papers.slice(0, 2))
  assert.deepEqual(filter('', 'finished'), [papers[2]])
  assert.deepEqual(filter('', 'unread'), [papers[3]])
  assert.deepEqual(filter('模型 缺失', 'all'), [])
})
