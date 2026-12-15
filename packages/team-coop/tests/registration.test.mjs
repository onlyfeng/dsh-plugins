import assert from 'node:assert/strict'
import test from 'node:test'
import { apply } from '../index.js'

const names = ['team_cooperate', 'team_staffing', 'team_allocate']

async function mount(t, tools) {
  const ctx = {
    tools,
    commands: { register() {} },
    systemPrompt: { context() {} },
    subagents: { rootOf: agent => agent.parent ?? agent },
    agentPresets: { composedPreset: context => context.preset },
    effect(setup) { t.after(setup()) },
  }
  await apply(ctx)
}

test('0.3 tool lookups and lists follow the live root preset and preserve definition identity', async t => {
  let registry
  await mount(t, { include(value) { registry = value }, register: assert.fail })
  const root = { ctx: { preset: 'standard' }, session: { header: { agentPreset: 'federated-team' } } }
  const child = { ctx: { preset: 'federated-worker' }, parent: root, session: {} }
  const all = registry.getAll()
  assert.deepEqual(all.map(tool => tool.name), names)
  const check = (agent, visible) => {
    assert.deepEqual(registry.getAll(agent).map(tool => tool.name), visible)
    for (const tool of all) {
      assert.equal(registry.get(tool.name, agent), visible.includes(tool.name) ? tool : undefined)
    }
    assert.equal(registry.get('unknown', agent), undefined)
  }
  check(root, [])
  check(child, [])
  root.ctx.preset = 'federated-team'
  check(root, names)
  check(child, ['team_cooperate'])
  root.ctx.preset = 'standard'
  check(root, [])
  check(child, [])
})

test('0.2 still registers all three native tool conditions', async t => {
  const entries = []
  await mount(t, { register(tool, options) { entries.push([tool, options]) } })
  assert.deepEqual(entries.map(([tool]) => tool.name), names)
  for (const [, { when }] of entries) {
    assert.equal(when({ agent: { session: {}, ctx: { preset: 'standard' } } }), false)
    assert.equal(when({ agent: { session: {}, ctx: { preset: 'federated-team' } } }), true)
  }
})
