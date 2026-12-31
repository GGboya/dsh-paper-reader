import { test } from 'node:test'
import assert from 'node:assert/strict'
import { TranslationIdleGuard } from '../dist/translate.js'

const minute = 60_000
const event = { kind: 'progress', type: 'progress_update', stage: 'Translate Paragraphs', part: 1, stageCurrent: 120006, stageTotal: 169188 }

test('RM0440 进度仍在增长时允许跨越 45 分钟，重复或回退不续期', t => {
    let now = 0
    t.mock.method(performance, 'now', () => now)
    const guard = new TranslationIdleGuard()
    for (const [time, count] of [[34, 120006], [42, 120009], [43, 120013], [80, 120014]]) {
        now = time * minute
        assert.equal(guard.expired(), false)
        guard.observe({ ...event, stageCurrent: count })
    }
    now = 124 * minute
    guard.observe({ ...event, stageCurrent: 120014 })
    guard.observe(event)
    guard.observe({ ...event, type: 'error', stageCurrent: 130000 })
    assert.equal(guard.expired(), false)
    now += minute
    assert.equal(guard.expired(), true)
})

test('无事件保留超时保护，阶段结束和新分卷只续期一次', t => {
    let now = 0
    t.mock.method(performance, 'now', () => now)
    const silent = new TranslationIdleGuard()
    const guard = new TranslationIdleGuard()
    guard.observe(event)
    now = 40 * minute
    const end = { ...event, type: 'progress_end' }
    guard.observe(end)
    now = 80 * minute
    assert.equal(silent.expired(), true)
    assert.equal(guard.expired(), false)
    guard.observe({ ...event, part: 2, stageCurrent: 0 })
    now = 120 * minute
    guard.observe(end)
    assert.equal(guard.expired(), false)
    now += 5 * minute
    assert.equal(guard.expired(), true)
})
