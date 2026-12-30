// test/storage-config.test.mjs — 存储目录：设置页改位置、整库搬迁、按位置区分伴读会话。
//
// 背景：文献库默认在 ~/.dsh-paper-reader/data（Windows 上落在系统盘 C:）。论文、转录缓存、译文
// 都往里存，C 盘容易被吃满；此前只能手改 profile 的 cordis.patch.yml 才能换位置。现在「设置 →
// 论文伴读 → 存储目录」里可以改，保存后立即生效。本文件守住：
//   S  纯函数（dist/storage-config.js）：优先级、路径校验的每一条规则、复制 + 校验 + 切换、失败时原库不动；
//   H  HTTP 路由：回显形状、confirm 栅栏、搬迁前后 /api/library 指向哪里、会话 id 按位置区分；
//   T  agent 工具：list_papers 如实报「存储目录不可用」而不是「文献库为空」；两种会话 id 都能反解；
//   U  客户端 + 文档：设置页有存储目录卡片、侧栏如实提示目录不可用、两份 README / docs 交代用法与代价。
//
// 只 import dist/*.js（Node 22 不能直接跑 TS）。跑前先 `npm run build`。
// 所有写操作一律在临时目录里做（绝不动 ~/.dsh-paper-reader 或真实文献库）。

import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import { copyFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = dirname(fileURLToPath(import.meta.url))
const REPO = join(ROOT, '..')
const HOME = mkdtempSync(join(tmpdir(), 'dpr-storage-home-'))
process.env.DSH_HOME = HOME
const S = await import(pathToFileURL(join(REPO, 'dist', 'storage-config.js')).href)
const { registerRoutes } = await import(pathToFileURL(join(REPO, 'dist', 'host.js')).href)
const { registerTools } = await import(pathToFileURL(join(REPO, 'dist', 'tools.js')).href)

const isWin = process.platform === 'win32'
const dirs = []
// 「原样 resolve」类断言的夹具必须是**平台原生绝对路径**：Windows 上 `/tmp/x` 只缺盘符（驱动器相对），
// resolve 会补上当前盘符变成 `D:\tmp\x`，而 join 不会——拿 POSIX 形状的夹具去比，两边必然对不上。
const PROFILE_DIR = join(tmpdir(), 'x', 'profile')
const ENV_DIR = join(tmpdir(), 'x', 'env')
/** 临时目录（统一登记，after 统一清）。 */
function tempDir(prefix = 'dpr-storage-') {
  const d = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(d)
  return d
}
/** 一个还没存在的目标路径（父目录存在）。 */
function freshTarget() {
  return join(tempDir('dpr-storage-parent-'), 'library')
}
test.after(() => { for (const d of [...dirs, HOME]) rmSync(d, { recursive: true, force: true }) })
afterEach(async () => { await S.clearStorageConfig() })

/** 临时库：专题 A 里有 P、Q 两篇（新布局，带笔记与隐藏的译文目录），子专题 A/B 里有 R；T 是空专题；回收站里有一包。 */
function newLibrary() {
  const root = tempDir()
  for (const [topic, name] of [['A', 'P'], ['A', 'Q'], ['A/B', 'R']]) {
    mkdirSync(join(root, topic, name), { recursive: true })
    writeFileSync(join(root, topic, name, `${name}.pdf`), `pdf-${name}`)
    writeFileSync(join(root, topic, name, `${name}.txt`), `text-${name}`)
    writeFileSync(join(root, topic, name, `${name}.notes.json`), `{"v":1,"notes":[]}`)
    mkdirSync(join(root, topic, name, '.translations', 'v2'), { recursive: true })
    writeFileSync(join(root, topic, name, '.translations', 'v2', 'zh.pdf'), 'zh')
    writeFileSync(join(root, topic, name, '.translations', 'index.json'), '{"v":1}')
  }
  mkdirSync(join(root, 'T'), { recursive: true })
  mkdirSync(join(root, '.trash', '20260101T000000Z-abc'), { recursive: true })
  writeFileSync(join(root, '.trash', '20260101T000000Z-abc', 'manifest.json'), '{"v":1}')
  return root
}

/** 目录快照：相对路径 → 内容 / dir（用于「一字未动」断言）。 */
function snapshot(dir) {
  const out = {}
  const walk = (abs, rel) => {
    for (const name of readdirSync(abs).sort()) {
      const a = join(abs, name)
      const r = rel ? `${rel}/${name}` : name
      const st = lstatSync(a)
      if (st.isDirectory()) { out[r] = 'dir'; walk(a, r) }
      else out[r] = readFileSync(a, 'utf8')
    }
  }
  walk(dir, '')
  return out
}
const b64 = (s) => Buffer.from(s).toString('base64url')

// ═══════════════════════════════════════════════════════════════════════════
// S. 纯函数
// ═══════════════════════════════════════════════════════════════════════════

test('S1 优先级：profile > 环境变量 > 默认；空白字符串按「没配」处理（不会落到进程工作目录）', () => {
  assert.deepEqual(S.baseLibraryDir(PROFILE_DIR, {}), { dir: PROFILE_DIR, source: 'profile' }, 'profile 路径原样 resolve')
  assert.equal(S.baseLibraryDir(undefined, { DSH_PAPER_READER_DATA: ENV_DIR }).source, 'env')
  assert.equal(S.baseLibraryDir('   ', { DSH_PAPER_READER_DATA: ENV_DIR }).dir, ENV_DIR, '空白 profile 值 ⇒ 环境变量')
  assert.equal(S.baseLibraryDir(undefined, {}).source, 'default')
  assert.equal(S.baseLibraryDir(undefined, {}).dir, join(homedir(), '.dsh-paper-reader', 'data'))
  assert.equal(S.baseLibraryDir('', {}).source, 'default', '空串不会解析成 cwd')
})

test('S2 生效位置：设置页 > profile；相对路径的覆盖值一律忽略；写完立刻生效，删掉立刻回落', async () => {
  const lib = newLibrary()
  assert.equal(S.resolveLibraryDir(PROFILE_DIR).dir, PROFILE_DIR)
  const target = freshTarget()
  await mkdirSync(target, { recursive: true })
  await S.writeStorageConfig(target)
  assert.deepEqual(S.resolveLibraryDir(PROFILE_DIR), { dir: target, source: 'file' })
  assert.deepEqual(await S.readStorageConfig(), { dir: target })
  // 覆盖值是相对路径 / 坏 JSON：当作没设（绝不让文献库落到进程工作目录）
  writeFileSync(S.storageConfigPath(), JSON.stringify({ dir: 'relative/lib' }))
  assert.equal(S.resolveLibraryDir(PROFILE_DIR).source, 'profile', '相对路径的覆盖值必须被忽略')
  writeFileSync(S.storageConfigPath(), '{not json')
  assert.equal(S.resolveLibraryDir(PROFILE_DIR).source, 'profile', '坏 JSON 必须被忽略')
  await S.writeStorageConfig(target)
  assert.equal(S.resolveLibraryDir(PROFILE_DIR).source, 'file')
  await S.clearStorageConfig()
  assert.equal(S.resolveLibraryDir(PROFILE_DIR).source, 'profile')
  assert.equal(existsSync(S.storageConfigPath()), false)
  assert.ok(lib)
})

test('S2b 配置文件权限 0600，且不含任何密钥字段', async () => {
  await S.writeStorageConfig(freshTarget())
  const mode = lstatSync(S.storageConfigPath()).mode & 0o777
  if (!isWin) assert.equal(mode, 0o600)
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(S.storageConfigPath(), 'utf8'))), ['dir'])
})

test('S3 输入整理：去引号（资源管理器「复制为路径」）、展开 ~、正斜杠归一', (t) => {
  const home = tempDir()
  const env = { homedir: home }
  const quoted = S.normalizeStorageInput(`"${join(home, 'my papers')}"`, env)
  assert.equal(quoted.value, join(home, 'my papers'))
  assert.equal(quoted.absolute, true)
  if (!isWin) {
    assert.equal(S.normalizeStorageInput('~/lib', env).value, join(home, 'lib'), 'POSIX 展开 ~')
    assert.equal(S.normalizeStorageInput(`${home}/a/b/`, env).value, join(home, 'a', 'b'), '末尾分隔符去掉')
  }
  assert.equal(S.normalizeStorageInput('   ', env), null)
  assert.equal(S.normalizeStorageInput(42, env), null)
  assert.equal(S.normalizeStorageInput('relative/lib', env).absolute, false, '相对路径如实标出，由调用方拒')
})

test('S4 目标校验——拒：空值 / 相对路径 / 根目录 / 用户目录及其上级 / dsh 目录 / 临时目录本身 / Windows 系统目录', () => {
  const lib = newLibrary()
  const bad = (raw, code, env = {}, migrate = false) => {
    const v = S.checkStorageTarget(raw, { from: lib, migrate, env: { home: HOME, ...env } })
    assert.equal(v.ok, false, `${JSON.stringify(raw)} 应被拒`)
    assert.equal(v.code, code, `${JSON.stringify(raw)} ⇒ ${v.code}：${v.error}`)
    assert.ok(v.error.length > 4, '错误必须有可读文案')
  }
  bad('', 'bad-path')
  bad(undefined, 'bad-path')
  bad('relative/lib', 'relative-path')
  bad(parseRoot(), 'mount-root')
  bad(homedir(), 'reserved-location')
  bad(dirname(homedir()), 'reserved-location') // C:\Users、/home：它们的每个子目录都会被当成专题
  bad(HOME, 'reserved-location')
  bad(join(HOME, '.dsh-paper-reader'), 'reserved-location')
  bad(tmpdir(), 'reserved-location')
  bad('C:\\Windows', 'reserved-location', { platform: 'win32', systemRoot: 'C:\\Windows', homedir: 'C:\\Users\\u', tmpdir: 'C:\\Users\\u\\AppData\\Local\\Temp' })
  bad('C:\\Program Files', 'reserved-location', { platform: 'win32', systemRoot: 'C:\\Windows', homedir: 'C:\\Users\\u', tmpdir: 'C:\\Users\\u\\AppData\\Local\\Temp' })
  bad('C:\\Users\\u', 'reserved-location', { platform: 'win32', systemRoot: 'C:\\Windows', homedir: 'C:\\Users\\u', tmpdir: 'C:\\Users\\u\\AppData\\Local\\Temp' })
  // 与当前目录相同（大小写/末尾斜杠不同也算相同）
  bad(lib, 'same-dir')
  bad(lib + '/', 'same-dir')
  // 已存在但不是目录 / 没有写权限
  const asFile = join(tempDir(), 'a-file')
  writeFileSync(asFile, 'x')
  bad(asFile, 'not-a-directory')
  // 搬迁：不合并、不覆盖；不与当前库互相包含
  const notEmpty = tempDir()
  writeFileSync(join(notEmpty, 'keep.txt'), 'x')
  bad(notEmpty, 'target-not-empty', {}, true)
  bad(join(lib, 'inside'), 'nested', {}, true)
  const outer = tempDir()
  const inner = join(outer, 'lib')
  mkdirSync(inner)
  assert.equal(S.checkStorageTarget(outer, { from: inner, migrate: true, env: { home: HOME } }).code, 'nested', '把当前库包住也算嵌套')
  // 只切换：非空目录却不是文献库 ⇒ 拒（不把无关文件夹硬认成文献库）
  bad(notEmpty, 'not-a-library')
  const winRoot = S.checkStorageTarget('C:\\', { from: null, migrate: false, env: { platform: 'win32' } })
  if (isWin) assert.equal(winRoot.code, 'mount-root')
  else assert.ok(!winRoot.ok, `盘符根在非 Windows 上也必须被拒（实际：${JSON.stringify(winRoot)}）`)
})

function parseRoot() {
  return isWin ? 'C:\\' : '/'
}

test('S5 目标校验——收：新目录 / 空目录 / 已有的文献库（只切换）；文案里不带任何服务端绝对路径', () => {
  const lib = newLibrary()
  const parent = tempDir()
  const env = { home: HOME }
  const fresh = join(parent, 'new-lib')
  assert.deepEqual(S.checkStorageTarget(fresh, { from: lib, migrate: true, env }), { ok: true, target: { dir: fresh, state: 'new' } })
  const empty = join(parent, 'empty-lib')
  mkdirSync(empty)
  assert.deepEqual(S.checkStorageTarget(empty, { from: lib, migrate: false, env }), { ok: true, target: { dir: empty, state: 'empty' } })
  // 外面已经有一个文献库（比如从别的机器拷过来的）：只切换可以认
  const other = newLibrary()
  assert.deepEqual(S.checkStorageTarget(other, { from: lib, migrate: false, env }), { ok: true, target: { dir: other, state: 'library' } })
  assert.equal(S.checkStorageTarget(other, { from: lib, migrate: true, env }).code, 'target-not-empty', '搬迁仍然要求空目录')
  // 校验失败只说规则，不回显 home / tmp 这些服务端路径
  const v = S.checkStorageTarget(homedir(), { from: lib, migrate: false, env })
  assert.ok(!JSON.stringify(v).includes(homedir()), '错误里不得出现服务端绝对路径')
})

test('S6 可用性：目录不存在 / 是文件 / 不可写，各自如实报原因；基准目录缺了会补建，设置页目录不代建', (t) => {
  const missing = join(tempDir(), 'gone')
  assert.deepEqual(S.storageAvailability(missing), { ok: false, code: 'missing', error: '目录不存在（磁盘没连接，或目录被移走/改名了）' })
  const asFile = join(tempDir(), 'f')
  writeFileSync(asFile, 'x')
  assert.equal(S.storageAvailability(asFile).code, 'not-dir')
  assert.deepEqual(S.storageAvailability(tempDir()), { ok: true })
  // 基准位置（profile/默认）是我们自己的目录：不存在就建
  const base = join(tempDir(), 'base', 'data')
  assert.deepEqual(S.ensureLibraryDir({ dir: base, source: 'profile' }), { ok: true })
  assert.ok(existsSync(base))
  // 设置页指定的目录不代建：磁盘没接上时要如实显示「不可用」
  const custom = join(tempDir(), 'custom')
  assert.equal(S.ensureLibraryDir({ dir: custom, source: 'file' }).code, 'missing')
  assert.equal(existsSync(custom), false, '不许悄悄建出空库')
  if (!isWin && process.getuid?.() !== 0) {
    const ro = tempDir()
    chmodSync(ro, 0o500)
    try { assert.equal(S.storageAvailability(ro).code, 'unwritable') } finally { chmodSync(ro, 0o700) }
  } else t.skip('权限语义因平台/用户而异，只验证了存在性分支')
})

test('S7 只切换：创建目录并落配置，当前库一字未动', async () => {
  const lib = newLibrary()
  const before = snapshot(lib)
  const target = freshTarget()
  const r = await S.relocateLibrary({ from: lib, to: target, migrate: false, home: HOME })
  assert.deepEqual(r, { ok: true, from: lib, dir: target, migrated: false, files: 0, bytes: 0, skipped: [] })
  assert.ok(existsSync(target), '新目录要建出来')
  assert.equal(readdirSync(target).length, 0, '只切换不搬文件')
  assert.deepEqual(snapshot(lib), before, '原库一字未动')
  assert.equal(S.resolveLibraryDir().dir, target)
})

test('S8 搬迁：整棵树原样复制（含隐藏目录/回收站/空专题），保留 mtime，校验通过才切换；原库一字未动、临时目录已清', async () => {
  const lib = newLibrary()
  const old = new Date(Date.now() - 2 * 3600 * 1000)
  utimesSync(join(lib, 'A', 'P', 'P.pdf'), old, old)
  const before = snapshot(lib)
  const target = freshTarget()
  const progress = []
  const r = await S.relocateLibrary({ from: lib, to: target, migrate: true, home: HOME, onProgress: (p) => progress.push(p) })
  assert.equal(r.migrated, true)
  // 库构造：每篇 5 个文件（pdf / txt / notes.json / 译文 v2 的 zh.pdf / index.json）× 3 + 回收站清单 1 个
  assert.equal(Object.values(before).filter((v) => v !== 'dir').length, 16)
  const real = 16
  assert.equal(r.files, real, `文件数必须等于原库的常规文件数（${real}）`)
  assert.deepEqual(r.skipped, [])
  assert.deepEqual(snapshot(target), before, '副本与原库逐字节一致（含 .trash / .translations / 空专题 T）')
  assert.deepEqual(snapshot(lib), before, '原库一字未动（绝不自动删）')
  assert.equal(statSync(join(target, 'A', 'P', 'P.pdf')).mtimeMs, statSync(join(lib, 'A', 'P', 'P.pdf')).mtimeMs, '保留 mtime（/api/pdf 的 ETag 用它）')
  assert.equal(S.resolveLibraryDir().dir, target, '校验通过后才切换配置')
  assert.deepEqual(readdirSync(dirname(target)), ['library'], '临时目录必须已清掉')
  // 进度：从 copy 走到 done，数字单调不减
  assert.equal(progress[0].phase, 'copy')
  assert.equal(progress.at(-1).phase, 'done')
  assert.equal(progress.at(-1).files, r.files)
  assert.equal(progress.at(-1).totalBytes, r.bytes)
  for (let i = 1; i < progress.length; i++) assert.ok(progress[i].files >= progress[i - 1].files, '进度不许倒退')
})

test('S8b 搬迁：目标的父路径不存在时一并创建', async () => {
  const lib = newLibrary()
  const deep = join(tempDir(), 'a', 'b', 'lib')
  const r = await S.relocateLibrary({ from: lib, to: deep, migrate: true, home: HOME })
  assert.equal(r.migrated, true)
  assert.ok(existsSync(join(deep, 'A', 'P', 'P.pdf')))
  assert.deepEqual(readdirSync(dirname(deep)), ['lib'], '只留下目标目录，没有临时目录')
})

test('S8c 搬迁：目标目录在执行时已不是空目录 ⇒ 最后一步失败、不切换，别人的文件一字未动', async () => {
  const lib = newLibrary()
  const target = freshTarget()
  mkdirSync(target)
  writeFileSync(join(target, 'not-mine.txt'), 'keep')
  await assert.rejects(
    S.relocateLibrary({ from: lib, to: target, migrate: true, home: HOME }),
    (e) => e instanceof S.RelocateError && e.code === 'copy-failed' && /目标目录没能就位/.test(e.message),
  )
  assert.equal(S.resolveLibraryDir().source, 'default', '没切换配置')
  assert.deepEqual(readdirSync(target), ['not-mine.txt'], '目标里别人的文件没动，半成品副本已清')
  assert.ok(existsSync(join(lib, 'A', 'P', 'P.pdf')))
})

test('S9 复制中途失败：不切换、原库不动、临时目录清掉、错误文案可读且不含系统原始报错', async () => {
  const lib = newLibrary()
  const before = snapshot(lib)
  const target = freshTarget()
  await assert.rejects(
    S.relocateLibrary({ from: lib, to: target, migrate: true, home: HOME, failAtCopy: 2 }),
    (e) => e instanceof S.RelocateError && e.code === 'copy-failed' && e.files === 2
      && /复制失败/.test(e.message) && /^[^:]*：[\w./-]+\.(pdf|txt|json)/m.test(e.message) && !/injected/.test(e.message),
    '必须在第 3 个文件处失败，指出是哪个文件（相对路径），且不带系统原始报错',
  )
  assert.equal(S.resolveLibraryDir().source, 'default', '失败后不切换配置')
  assert.equal(existsSync(target), false, '没校验通过的目标目录不该出现')
  assert.deepEqual(readdirSync(dirname(target)), [], '临时目录已清')
  assert.deepEqual(snapshot(lib), before)
})

test('S10 复制期间原库有增减 ⇒ 校验不通过、不切换（副本必须是一个一致的快照）', async () => {
  const lib = newLibrary()
  const target = freshTarget()
  let touched = false
  await assert.rejects(
    S.relocateLibrary({
      from: lib, to: target, migrate: true, home: HOME,
      copyImpl: async (from, to) => {
        await copyFile(from, to)
        if (!touched) { touched = true; writeFileSync(join(lib, 'A', 'late.txt'), 'appeared during copy') }
      },
    }),
    (e) => e.code === 'verify-failed' && /late\.txt/.test(e.message),
  )
  assert.equal(S.resolveLibraryDir().source, 'default')
  assert.equal(existsSync(target), false)
  rmSync(join(lib, 'A', 'late.txt'))
})

test('S11 复制失败原因对照表：常见 errno → 中文；未知 → 通用文案', () => {
  const t = S.copyFailureText
  assert.match(t('ENOSPC'), /空间不足/)
  assert.match(t('EACCES'), /权限/)
  assert.match(t('ENOENT'), /源文件消失|磁盘不可用/)
  assert.match(t('EBUSY'), /占用/)
  assert.match(t('EWHATEVER'), /系统错误/)
})

test('S12 符号链接原样复制、绝不跟随：链接指向的库外文件不会被搬走', async (t) => {
  if (isWin) return t.skip('此处测试相对目录符号链接的复制，Windows 不能用绝对目录联接代替')
  const lib = newLibrary()
  const outside = tempDir('dpr-storage-outside-')
  writeFileSync(join(outside, 'secret.bin'), 'outside-data')
  symlinkSync(join(outside, 'secret.bin'), join(lib, 'A', 'link.bin'), 'file')
  symlinkSync('P', join(lib, 'A', 'link-to-P'), 'dir')
  const target = freshTarget()
  const r = await S.relocateLibrary({ from: lib, to: target, migrate: true, home: HOME })
  assert.deepEqual(r.skipped, [])
  assert.ok(lstatSync(join(target, 'A', 'link.bin')).isSymbolicLink(), '链接仍是链接')
  assert.ok(!existsSync(join(target, 'A', 'secret.bin')), '库外文件绝不跟随复制')
  assert.equal(readFileSync(join(target, 'A', 'link-to-P', 'P.pdf'), 'utf8'), 'pdf-P', '相对链接在副本里仍然可用')
})

test('S13 会话 id：老位置沿用 dpr-；设置页指到别处用 dps-<位置>-；两种都能反解，非法仍 null', () => {
  const base = newLibrary()
  const elsewhere = freshTarget()
  assert.equal(S.sessionScopeFor({ dir: base, source: 'profile' }, base), null, 'profile 目录：不脱钩')
  assert.equal(S.sessionScopeFor({ dir: base, source: 'file' }, base), null, '设置页指回基准位置：不脱钩')
  const scope = S.sessionScopeFor({ dir: elsewhere, source: 'file' }, base)
  assert.equal(scope, S.locationToken(elsewhere))
  assert.equal(S.locationToken(elsewhere), S.locationToken(elsewhere), '同一个目录标识稳定')
  assert.notEqual(S.locationToken(elsewhere), S.locationToken(base))
  const legacy = S.sessionPrefixFor('A/B', 'P', null)
  assert.equal(legacy, `dpr-${b64('A/B/P')}`, '老位置的前缀与改造前逐字一致')
  const scoped = S.sessionPrefixFor('A/B', 'P', scope)
  assert.ok(scoped.startsWith(`dps-${scope}-`))
  for (const [id, want] of [[`${legacy}-3`, { topic: 'A/B', name: 'P' }], [`${scoped}-12`, { topic: 'A/B', name: 'P' }], [scoped, { topic: 'A/B', name: 'P' }]]) {
    assert.deepEqual(S.parsePaperSessionId(id), want, id)
  }
  for (const bad of [undefined, '', 'sess-abc', `dpr-${b64('P')}`, `dpr-${b64('A/B/')}`, `dpr-${b64('/P')}`, 'dps-', 'dps-short', `dps-${scope}`, `dps-${'z'.repeat(12)}-${b64('P')}`]) {
    assert.equal(S.parsePaperSessionId(bad), null, `非法会话 id 必须 null：${JSON.stringify(bad)}`)
  }
})

test('S14 体量统计：论文数 / 文件数 / 字节数；目录不可用返回 null', async () => {
  const lib = newLibrary()
  const bytes = Object.values(snapshot(lib)).filter((v) => v !== 'dir').reduce((n, v) => n + Buffer.byteLength(v), 0)
  assert.deepEqual(await S.libraryStats(lib), { papers: 3, files: 16, bytes })
  assert.equal(await S.libraryStats(join(lib, 'gone')), null)
})

// ═══════════════════════════════════════════════════════════════════════════
// H. HTTP 路由
// ═══════════════════════════════════════════════════════════════════════════

let spec = null
async function boot(dataDir, sessionItems = []) {
  registerRoutes({
    webServer: { register: (s) => { spec = s; return () => {} } },
    connection: { requestRejection: () => undefined },
    sessionController: { list: async () => ({ items: sessionItems }), create: async () => ({}) },
    workspaceController: {}, workspaceRegistry: {}, effect: (fn) => fn(),
  }, { dataDir })
  const srv = createServer((req, res) => spec.handler(req, res))
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${srv.address().port}/paper-reader`
  const call = async (p, opts) => {
    const r = await fetch(base + p, opts)
    const text = await r.text()
    let body = null
    try { body = JSON.parse(text) } catch { /* 非 JSON */ }
    return { status: r.status, body, text }
  }
  const post = (p, obj) => call(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(obj) })
  const close = () => new Promise((r) => srv.close(r))
  return { call, post, close }
}

test('H1 GET /api/library 带出 storage：位置、来源、可用性；设置页指向的目录没接上时如实报「不可用」而不是空库', async () => {
  const lib = newLibrary()
  const { call, close } = await boot(lib)
  try {
    const ok = await call('/api/library')
    assert.equal(ok.status, 200)
    assert.equal(ok.body.dataDir, lib)
    assert.deepEqual(ok.body.storage, { dir: lib, source: 'profile', available: true }, '键名 dataDir 保留（既有调用方）')
    // 设置页指到一个不存在的目录：不代建、如实报
    const gone = join(tempDir(), 'unplugged')
    await S.writeStorageConfig(gone)
    const bad = await call('/api/library')
    assert.deepEqual(bad.body.storage, { dir: gone, source: 'file', available: false, error: '目录不存在（磁盘没连接，或目录被移走/改名了）' })
    assert.deepEqual(bad.body.papers, [])
    assert.equal(existsSync(gone), false, '不许悄悄建出空库')
  } finally { await close() }
})

test('H2 GET /api/storage 回显；DELETE 清掉覆盖并回落到 profile 目录', async () => {
  const lib = newLibrary()
  const { call, close } = await boot(lib)
  try {
    const r = await call('/api/storage')
    assert.equal(r.status, 200)
    assert.equal(r.body.dir, lib)
    assert.equal(r.body.source, 'profile')
    assert.equal(r.body.baseDir, lib)
    assert.equal(r.body.available, true)
    assert.equal(r.body.stats.papers, 3)
    assert.equal(r.body.relocating, false)
    await S.writeStorageConfig(freshTarget())
    const custom = await call('/api/storage')
    assert.equal(custom.body.source, 'file')
    const del = await call('/api/storage', { method: 'DELETE' })
    assert.equal(del.status, 200)
    assert.equal(del.body.ok, true)
    assert.equal(del.body.dir, lib, '删除后回落到 profile 目录')
    assert.equal(del.body.source, 'profile')
  } finally { await close() }
})

test('H3 check：非法目标 400 + 机器码；合法目标回预览（篇数/大小/会脱钩的会话数都来自服务端）', async () => {
  const lib = newLibrary()
  const { post, close } = await boot(lib, [
    { sessionId: `dpr-${b64('A/P')}-1`, updatedAt: 1, running: false, blank: false },
    { sessionId: `dpr-${b64('A/Q')}-1`, updatedAt: 1, running: false, blank: false },
    { sessionId: 'sess-other', updatedAt: 1, running: false, blank: false },
  ])
  try {
    const bad = await post('/api/storage/check', { dir: 'relative', migrate: true })
    assert.equal(bad.status, 400)
    assert.equal(bad.body.code, 'relative-path')
    const target = freshTarget()
    const plan = await post('/api/storage/check', { dir: target, migrate: true })
    assert.equal(plan.status, 200, JSON.stringify(plan.body))
    assert.deepEqual(
      (({ ok, dir, state, migrate, from, detachedSessions }) => ({ ok, dir, state, migrate, from, detachedSessions }))(plan.body),
      { ok: true, dir: target, state: 'new', migrate: true, from: lib, detachedSessions: 2 },
      '只数当前库里论文名下的伴读会话',
    )
    assert.equal(plan.body.stats.papers, 3)
    assert.equal(plan.body.stats.files, 16)
    assert.equal(existsSync(target), false, '预览不建目录')
  } finally { await close() }
})

test('H4 relocate：confirm 栅栏；搬迁后 /api/library 指向新目录、原库仍在；会话 id 改用 dps-<位置>-（旧会话脱钩）', async () => {
  const lib = newLibrary()
  const oldSid = `dpr-${b64('A/P')}-1`
  const { call, post, close } = await boot(lib, [{ sessionId: oldSid, updatedAt: 1, running: false, blank: false }])
  try {
    const target = freshTarget()
    const noConfirm = await post('/api/storage/relocate', { dir: target, migrate: true })
    assert.equal(noConfirm.status, 400)
    assert.equal(noConfirm.body.code, 'confirm-mismatch')
    assert.equal(existsSync(target), false)
    const done = await post('/api/storage/relocate', { dir: target, migrate: true, confirm: 'relocate-library' })
    assert.equal(done.status, 200, JSON.stringify(done.body))
    assert.equal(done.body.migrated, true)
    assert.equal(done.body.dir, target)
    assert.equal(done.body.detachedSessions, 1)
    const lib2 = await call('/api/library')
    assert.equal(lib2.body.dataDir, target)
    assert.equal(lib2.body.storage.source, 'file')
    assert.deepEqual(lib2.body.papers.map((p) => `${p.topic}/${p.name}`).sort(), ['A/B/R', 'A/P', 'A/Q'])
    assert.ok(existsSync(join(lib, 'A', 'P', 'P.pdf')), '原库没有被删')
    assert.ok(existsSync(join(target, 'A', 'P', 'P.pdf')))
    // 旧会话（dpr- 前缀）不再挂在这篇论文名下；新会话用带位置标识的 id
    const sessions = await call('/api/sessions?topic=A&name=P')
    assert.equal(sessions.body.sessions.length, 0, '旧位置的会话脱钩')
    const created = await post('/api/sessions/new', { topic: 'A', name: 'P' })
    assert.equal(created.status, 200, JSON.stringify(created.body))
    assert.equal(created.body.n, 1)
    assert.equal(created.body.sessionId, `${S.sessionPrefixFor('A', 'P', S.locationToken(target))}-1`)
    assert.equal((await call('/api/storage/status')).body.busy, false)
    // 恢复默认：回到 profile 目录，旧会话重新对上
    await call('/api/storage', { method: 'DELETE' })
    assert.equal((await call('/api/library')).body.dataDir, lib)
    assert.equal((await call('/api/sessions?topic=A&name=P')).body.sessions.length, 1, '回到老位置：老会话重新挂回')
  } finally { await close() }
})

test('H5 只切换（不搬迁）：当前库的文件原地不动，会话同样按位置区分', async () => {
  const lib = newLibrary()
  const { call, post, close } = await boot(lib, [{ sessionId: `dpr-${b64('A/P')}-1`, updatedAt: 1, running: false, blank: false }])
  try {
    const before = snapshot(lib)
    const target = freshTarget()
    const r = await post('/api/storage/relocate', { dir: target, migrate: false, confirm: 'relocate-library' })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.migrated, false)
    assert.deepEqual((await call('/api/library')).body.papers, [], '新目录是空的')
    assert.deepEqual(snapshot(lib), before, '只切换不搬文件')
    assert.equal((await call('/api/sessions?topic=A&name=P')).status, 404, '论文不在新库里：如实 404')
  } finally { await close() }
})

test('H6 搬迁执行前重新校验：预览之后目标目录被占 ⇒ 400，原库与配置不动', async () => {
  const lib = newLibrary()
  const { call, post, close } = await boot(lib)
  try {
    const target = freshTarget()
    assert.equal((await post('/api/storage/check', { dir: target, migrate: true })).status, 200)
    mkdirSync(target, { recursive: true })
    writeFileSync(join(target, 'oops.txt'), 'x')
    const r = await post('/api/storage/relocate', { dir: target, migrate: true, confirm: 'relocate-library' })
    assert.equal(r.status, 400)
    assert.equal(r.body.code, 'target-not-empty')
    assert.equal((await call('/api/library')).body.dataDir, lib)
    assert.equal(readFileSync(join(target, 'oops.txt'), 'utf8'), 'x', '别人的文件不许动')
  } finally { await close() }
})

// ═══════════════════════════════════════════════════════════════════════════
// T. agent 工具
// ═══════════════════════════════════════════════════════════════════════════

function makeTools(dataDir) {
  const tools = {}
  registerTools({ tools: { register: (t) => { tools[t.name] = t } } }, { dataDir })
  return tools
}

test('profile 与环境变量中有同名论文时，列出、读取、更新始终命中同一个库；覆盖可热切换', async (t) => {
  const profile = newLibrary(), env = newLibrary(), override = newLibrary()
  const previous = process.env.DSH_PAPER_READER_DATA
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_PAPER_READER_DATA
    else process.env.DSH_PAPER_READER_DATA = previous
  })
  process.env.DSH_PAPER_READER_DATA = env
  const tools = makeTools(profile)
  const paper = { topic: 'A/B', name: 'R' }
  const exec = { agent: { id: S.sessionPrefixFor('A/B', 'R', null) + '-1' } }
  const study = dir => join(dir, 'A', 'B', 'R', 'R.study.json')
  assert.equal((await tools.list_papers.execute({}, exec)).dataDir, profile)
  await tools.study_update.execute({ action: 'set_plan', steps: ['通读', '实验', '结论'] }, exec)
  assert.ok(existsSync(study(profile)), '隐式会话定位应写到 profile 下的论文目录')
  assert.equal(existsSync(study(env)), false, '同名的其他库必须不受影响')
  assert.equal((await tools.study_progress.execute(paper, {})).hasRecord, true)
  await S.writeStorageConfig(override)
  assert.equal((await tools.study_progress.execute(paper, {})).hasRecord, false)
  await S.clearStorageConfig()
  assert.equal((await tools.study_progress.execute({}, exec)).hasRecord, true)
})

test('文献树与列表一致，父子专题同名 PDF 可以分别打开；仅提供篇名时仍报歧义', async () => {
  const lib = newLibrary()
  writeFileSync(join(lib, 'A', 'B', 'P.pdf'), 'nested-P')
  const { call, close } = await boot(lib)
  try {
    const { body } = await call('/api/library')
    assert.deepEqual(body.topics, ['A', 'T'])
    assert.deepEqual(body.tree[0].papers, ['P', 'Q'])
    assert.deepEqual(body.tree[0].children[0].papers, ['P', 'R'])
    assert.deepEqual(body.papers.map(p => `${p.topic}/${p.name}`), ['A/P', 'A/B/P', 'A/Q', 'A/B/R'])
    assert.equal(body.papers[1].legacy, true)
    assert.equal(body.papers[1].pdfPath, join(lib, 'A', 'B', 'P.pdf'))
    assert.equal((await call('/api/pdf?topic=A&name=P')).text, 'pdf-P')
    assert.equal((await call('/api/pdf?topic=A%2FB&name=P')).text, 'nested-P')
    await assert.rejects(makeTools(lib).study_progress.execute({ name: 'P' }, {}), /命中多篇/)
  } finally { await close() }
})

test('T1 list_papers：存储目录可用时 storageError=null；设置页目录没接上时如实报原因，不谎称「文献库为空」', async () => {
  const lib = newLibrary()
  const list = makeTools(lib).list_papers
  const ok = await list.execute({}, {})
  assert.equal(ok.storageError, null)
  assert.equal(ok.papers.length, 3)
  assert.match(list.output.render({}, ok)[0].text, /^文献库（/)
  const gone = join(tempDir(), 'unplugged')
  await S.writeStorageConfig(gone)
  const bad = await list.execute({}, {})
  assert.equal(bad.dataDir, gone)
  assert.match(bad.storageError, /目录不存在/)
  assert.deepEqual(bad.papers, [])
  const text = list.output.render({}, bad)[0].text
  assert.match(text, /存储目录不可用/)
  assert.doesNotMatch(text, /文献库为空/)
  assert.match(text, /设置 → 论文伴读 → 存储目录/, '指路：去哪里修')
  assert.equal(existsSync(gone), false)
})

test('T2 list_papers：基准目录不存在时补建（全新安装不报「不可用」）；工具按生效目录找论文', async () => {
  const fresh = join(tempDir(), 'brand', 'new')
  assert.equal(existsSync(fresh), false)
  const list = makeTools(fresh).list_papers
  assert.ok(existsSync(fresh), 'profile/默认目录是我们自己的：注册时缺了就建（与改造前一致）')
  const out = await list.execute({}, {})
  assert.equal(out.storageError, null)
  assert.match(list.output.render({}, out)[0].text, /文献库为空/)
})

test('T3 paperFromSessionId 认两种 id（dpr- / dps-<位置>-）；「当前会话绑定的论文」按**生效**目录解析', async () => {
  const { paperFromSessionId } = await import(pathToFileURL(join(REPO, 'dist', 'tools.js')).href)
  const { study_progress } = makeTools(newLibrary())
  assert.deepEqual(paperFromSessionId(`dpr-${b64('A/B/P')}-2`), { topic: 'A/B', name: 'P' })
  assert.deepEqual({ ...paperFromSessionId(`${S.sessionPrefixFor('A/B', 'R', S.locationToken('/nowhere'))}-1`) }, { topic: 'A/B', name: 'R' })
  assert.equal(paperFromSessionId('sess-abc'), null)
  // 搬到新目录后，agent 在旧会话里不带 name 调工具：读到的是**新位置**的档案（旧目录里故意没有）
  const lib = newLibrary()
  const target = freshTarget()
  await S.relocateLibrary({ from: lib, to: target, migrate: true, home: HOME })
  writeFileSync(join(target, 'A', 'P', 'P.study.json'), JSON.stringify({ v: 1, plan: [], quizzes: [] }))
  const exec = { agent: { id: `dpr-${b64('A/P')}-1` } }
  const out = await study_progress.execute({}, exec)
  assert.equal(out.paper, 'A/P')
  assert.equal(out.hasRecord, true, '档案只存在于新位置 ⇒ 证明工具读的是生效目录')
  assert.equal(existsSync(join(lib, 'A', 'P', 'P.study.json')), false)
})

// ═══════════════════════════════════════════════════════════════════════════
// U. 客户端 + 文档
// ═══════════════════════════════════════════════════════════════════════════

const read = (p) => readFileSync(join(REPO, p), 'utf8')

test('U1 设置面板有「存储目录」卡片：读写 /api/storage，预览数字来自服务端，确认后才执行', () => {
  const src = read('lib/client.js')
  assert.match(src, /function StorageCard\(/)
  assert.match(src, /h\(StorageCard, null\)/)
  for (const api of ["'/storage'", "'/storage/check'", "'/storage/relocate'"]) {
    assert.ok(src.includes(api), `客户端必须调用 ${api}`)
  }
  assert.match(src, /confirm: 'relocate-library'/, '执行必须带 confirm 栅栏')
  // 卸载契约：effect 回调必须返回 undefined 或清理函数
  assert.doesNotMatch(src.slice(src.indexOf('function StorageCard('), src.indexOf('function SyncScrollCard(')), /useEffect\(load, \[load\]\)/)
})

test('U2 侧栏：存储目录不可用时如实提示（不显示成「文献库为空」），并提供去设置的入口文案', () => {
  const src = read('lib/client.js')
  assert.match(src, /lib\.storage\.available === false/, '必须按服务端的 storage.available 判定，而不是自己猜')
  assert.match(src, /role: 'alert', 'data-dpr-storage-unavailable': ''/)
  assert.match(src, /t\('storageUnavailable'\)\.replace\('\{dir\}', lib\.storage\.dir\)/, '提示里要带出目录与原因')
  assert.match(src, /lib && !storageDown && topics\.length === 0/, '目录不可用时不再显示「文献库为空」')
  // 换了目录之后：侧栏刷新，并把当前论文对齐到新库（不在新库里就切第一篇或收起阅读器）
  assert.match(src, /addEventListener\('dpr:library-relocated'/)
  assert.match(src, /dispatchEvent\(new CustomEvent\('dpr:library-relocated'\)\)/)
})

test('U3 文案中英各一份且键齐全', () => {
  const src = read('lib/client.js')
  const zhAt = src.indexOf('const zh = {')
  const enAt = src.indexOf('const en = {')
  const zh = src.slice(zhAt, enAt)
  const en = src.slice(enAt, src.indexOf('let t = (k) => k'))
  // 一行上可能并排好几个键：按 `键: '…'` 逐个抠
  const keys = (block) => new Set([...block.matchAll(/[\s{,]([A-Za-z]\w*): ('|")/g)].map((m) => m[1]))
  for (const k of ['setStorageTitle', 'setStorageDesc', 'setStorageDir', 'setStoragePick', 'setStorageMigrate', 'setStorageSave', 'setStorageReset', 'storageUnavailable', 'setStorageResetConfirmTitle']) {
    assert.ok(keys(zh).has(k), `zh 缺 ${k}`)
    assert.ok(keys(en).has(k), `en 缺 ${k}`)
  }
})

test('U4 README（中英）与 docs/features（中英）都交代：入口、立即生效、原目录保留、旧会话脱钩', () => {
  const zh = read('README.md'), en = read('README_EN.md')
  const fz = read('docs/features.md'), fe = read('docs/features_EN.md')
  assert.match(zh, /存储目录/)
  assert.match(en, /Storage (directory|location)/)
  assert.match(fz, /## 存储目录[\s\S]{0,400}立即生效/, 'docs 要交代入口与立即生效')
  assert.match(fe, /## Storage directory[\s\S]{0,500}takes effect immediately/i)
  assert.match(zh, /设置 → 论文伴读 → 存储目录/)
  assert.match(en, /Settings → Paper Reader → Storage directory/)
  // 代价必须写明
  assert.match(fz, /原目录的文件不会自动删除/)
  assert.match(fe, /original directory are never deleted automatically/i)
  assert.match(fz, /历史伴读会话不会删除，但不再显示在原论文名下/)
  assert.match(fe, /past chats are not deleted but no longer show under their paper/i)
  // 目录不可用的降级必须如实：侧栏与 list_papers 都写明
  assert.match(fz, /存储目录不可用/)
  assert.match(fe, /storage directory unavailable/i)
})

test('批量上传时另一窗口切库，首份保留，余下文件不写入新库', async () => {
  const lib = newLibrary()
  const { call, post, close } = await boot(lib)
  try {
    const { libraryId } = (await call('/api/library')).body
    assert.ok(libraryId)
    const upload = name => call('/api/library/upload', {
      method: 'POST', headers: { 'x-dpr-topic': 'A', 'x-dpr-name': name + '.pdf', 'x-dpr-library': libraryId },
      body: '%PDF-' + 'x'.repeat(120),
    })
    assert.equal((await upload('First')).status, 200)
    const dir = freshTarget()
    assert.equal((await post('/api/storage/relocate', { dir, migrate: false, confirm: 'relocate-library' })).status, 200)
    const rejected = await upload('Second')
    assert.equal(rejected.status, 409)
    assert.equal(rejected.body.code, 'library-changed')
    assert.ok(existsSync(join(lib, 'A', 'First', 'First.pdf')))
    assert.ok(!existsSync(join(lib, 'A', 'Second')))
    assert.deepEqual((await call('/api/library')).body.papers, [])
  } finally { await close() }
})
