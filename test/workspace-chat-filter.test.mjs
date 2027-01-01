import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const context = vm.createContext({ window: { __ModuleLoader__: { load() {} } }, atob, CSS: { escape: s => s } })
vm.runInContext(source, context)
const { dprPaperWorkspaceRows: filter, dprWorkspaceFilterCss: css } = context
const base = Buffer.from('Topic/子专题/论文').toString('base64url')
const old = 'dpr-' + base
const recent = old + '-2'
const moved = 'dps-ab_cdef-1234-' + base + '-1'
const group = (id, sessionIds, path = '/papers/' + id) => ({ workspaceId: id, sessionIds, path })

test('工作区筛选同时处理历史会话、异地文献库和归档后留下的工作区', () => {
  const workspaces = {
    items: [group('a', [old, recent]), group('b', [moved]), group('c', ['normal'])],
    archivedSessionIds: [moved], pinnedSessionIds: [old],
  }
  const before = structuredClone(workspaces)
  const hidden = filter(workspaces)
  assert.deepEqual([...hidden.chats], [old, recent, moved])
  assert.deepEqual([...hidden.groups], ['a', 'b'])
  assert.deepEqual(workspaces, before)
  const style = css(hidden)
  assert.match(style, /data-slot="sidebar.workspaces"/)
  assert.ok(style.includes('data-row-key="session:' + recent + '"'))
  assert.ok(style.includes('data-row-key="workspace:b"'))
  assert.doesNotMatch(style, /workspace:c|session:normal/)
})

test('工作区按整组隐藏，混合、空白和无法核对的工作区保留', () => {
  const workspaces = { items: [
    group('mixed', [old, 'normal']), group('unknown', [recent, 'dpr-invalid']),
    group('empty', []), group('unknownScope', ['dps-wrong-' + base]),
    group('bad', [null]), group('pending', undefined),
  ] }
  assert.deepEqual([...filter(workspaces).groups], [])
  assert.deepEqual([...filter(workspaces).chats], [])
  assert.equal(css(filter(workspaces)), '')
  assert.equal(css(filter(null)), '')
})

test('兼容同级工作区行和嵌套工作区，不限定侧栏提供者，搜索不受影响', () => {
  const style = css(filter({ items: [group('paper-group', [moved])] }))
  assert.doesNotMatch(style, /data-plugin|dsh-better-workspace/)
  assert.match(style, /\[role="tree"\] :is\(:is\(\[data-row-key="workspace:paper-group"\]/)
  assert.match(style, /--dsh-workspace-indent/)
  assert.match(style, /data-sidebar-workspace-header.*:placeholder-shown/)
  for (const key of ['session:' + moved, 'overflow:paper-group', 'lim-paper-group', 'sg-paper-group|']) {
    assert.ok(style.includes('"' + key + '"'))
  }
})

test('工作区折叠后仍保留子工作区的入口，路径按目录边界判断', () => {
  const workspaces = { items: [
    group('parent', [old], 'C:\\papers\\A\\'),
    group('child', ['normal'], 'c:/Papers/A/project'),
    group('other', [moved], 'C:/papers/AB'),
  ] }
  assert.deepEqual([...filter(workspaces).groups], ['other'])
})

test('文献库尚未加载时也能识别稳定论文 ID，但不会解析成可打开的路径', () => {
  const id = 'c8e27598-6457-4a44-a334-a0ef48ad7d6a'
  const encode = name => Buffer.from('.dpr-id/' + name).toString('base64url')
  const current = 'dpr-' + encode(id)
  const scoped = 'dps-ab_cdef-1234-' + encode(id) + '-2'
  const rows = filter({ items: [
    group('stable', [current, scoped]),
    group('invalid', ['dpr-' + encode('invalid')]),
  ] })
  assert.deepEqual([...rows.groups], ['stable'])
  assert.equal(context.parseDprSession(current), null)
  context.parseDprSession.paths = new Map([[id, { topic: 'A', name: 'P' }]])
  context.parseDprSession.scope = 'ab_cdef-1234'
  assert.equal(context.parseDprSession(current), null)
  assert.deepEqual({ ...context.parseDprSession(scoped) }, { topic: 'A', name: 'P', n: 2 })
})
