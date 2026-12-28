import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

export const name = 'verify-plugins'
export const inject = ['agents', 'agentPresets', 'tools', 'web']

export function apply(ctx) {
  const exit = ctx.get('appExit')
  ctx.effect(() => ctx.get('appReady').onReady(() => {
    verify(ctx).then(() => {
      console.log('DSH plugins verified')
      exit(0)
    }, error => {
      console.error(error)
      exit(1)
    })
  }))
}

async function verify(ctx) {
  const route = { provider: 'fixture', baseURL: 'https://models.example.test/api' }
  const header = request => {
    const headers = new Headers()
    return ctx.waterfall('llm-pi-ai/request-headers', request, headers, () => headers).get('x-session-id')
  }
  assert.equal(header({ ...route, sessionId: 'example' }), 'example')
  assert.equal(header({ ...route, sessionId: 'example', provider: 'other' }), null)
  assert.equal(header({ ...route, sessionId: 'example', baseURL: route.baseURL + '/other' }), null)
  assert.equal(header(route), null)

  const signal = AbortSignal.timeout(30_000)
  const providers = ctx.web.listProviders().search.map(provider => provider.id)
  for (const id of ['gateway-messages', 'gateway-responses']) assert.ok(providers.includes(id), id)
  assert.ok(await ctx.web.searchReady())
  const result = await ctx.web.search({ query: 'onlyfeng-smoke-query', maxResults: 1 }, signal)
  assert.match(result.content, /local fixture/)

  const handle = await ctx.agents.create({
    sessionId: randomUUID(), meta: { cwd: process.cwd(), agentPreset: 'standard' },
    setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, 'standard') },
  })
  const { agent } = handle
  try {
    const modelSelection = { provider: 'fixture', model: 'long-task' }
    assert.equal(ctx.tools.get('task_clock_now', agent), undefined)
    agent.model.select(modelSelection)
    const input = { agent, signal, modelSelection, session: agent.session, scope: agent }
    const { sections } = await agent.ctx.systemPrompt.assemble(input)
    assert.ok(sections.some(section => section.name === 'task-clock' && section.text.includes('task_clock_now')))
    const time = JSON.parse(await ctx.tools.get('task_clock_now', agent).execute({}, input))
    assert.ok(Date.parse(time.deadline) > Date.parse(time.current_time))
    const sleep = JSON.parse(await ctx.tools.get('task_clock_sleep', agent).execute({ duration_ms: 1 }, input))
    assert.equal(sleep.status, 'completed')
    agent.model.select({ ...modelSelection, model: 'other' })
    assert.equal(ctx.tools.get('task_clock_now', agent), undefined)
  } finally { await handle.dispose() }
}
