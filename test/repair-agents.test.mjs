import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { parameterSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import { repairAgentInstructions } from '../src/repair-agents.ts'

// Exercise DSH's actual schema projection without registering or running a tool.
function definition(name, extra = {}) {
  return {
    name,
    parameters: parameterSchemaSpecToJsonSchema({
      description: { type: 'string', required: true },
      prompt: { type: 'string', required: true },
      name: { type: 'string' },
      ...extra,
    }),
  }
}

test('session ID only delegates discovery to the live host, with explicit limits', () => {
  const prompt = repairAgentInstructions()
  assert.match(prompt, /当前会话实际可调用.*subagent 或 subagent_fork/)
  assert.match(prompt, /简单.*不委派.*仅在复杂任务.*独立检查/)
  assert.match(prompt, /含后续复核累计最多 3 个子代理.*失败也计数/)
  assert.match(prompt, /沿用当前模型和计费渠道/)
  assert.match(prompt, /禁止.*递归委派/)
  assert.match(prompt, /每份 prompt.*只读.*禁止调用任何工具.*付费操作.*继续委派/)
  assert.match(prompt, /真实完成通知.*只有主会话.*PDF 校对工具/)
  assert.match(prompt, /超时.*单独完成.*不得模拟/)
})

test('scoped discovery only offers compatible visible tools and never executes them', () => {
  const seen = []
  const prompt = repairAgentInstructions(name => {
    seen.push(name)
    if (name === 'subagent') return {
      ...definition(name, { provider: { type: 'string' } }),
      execute() { assert.fail('must not dispatch') },
    }
  })
  assert.deepEqual(seen, ['subagent', 'subagent_fork'])
  assert.match(prompt, /优先用 subagent .*必要的选区资料/)
  assert.doesNotMatch(prompt, /subagent_fork/)
  const fork = repairAgentInstructions(name => name === 'subagent_fork' ? definition(name) : undefined)
  assert.match(fork, /允许共享完整历史时用 subagent_fork/)
  assert.doesNotMatch(fork, /\bsubagent\b/)
})

test('missing, incompatible or failing scoped lookup stays in one session', () => {
  for (const lookup of [
    () => undefined,
    () => definition('list_subagent_models'),
    name => ({ name }),
    name => definition(name, { prompt: { type: 'number', required: true } }),
    name => definition(name, { provider: { type: 'string', required: true } }),
    () => { throw new Error('scope expired') },
  ]) {
    const prompt = repairAgentInstructions(lookup)
    assert.match(prompt, /单会话完成，禁止委派/)
    assert.doesNotMatch(prompt, /subagent|scope expired/)
  }
})
