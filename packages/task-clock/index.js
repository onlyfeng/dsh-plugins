import { randomUUID } from 'node:crypto'
import z from '@deepseek-ai/schemastery'
import { createClock, createTools, guidance } from './clock.js'

export const name = 'task-clock'
export const inject = ['tools', 'systemPrompt']
export const Config = z.object({
  provider: z.string(),
  model: z.string(),
  toolPrefix: z.string().default('task_clock'),
})

export function apply(ctx, { provider, model, toolPrefix = 'task_clock' }) {
  if (!provider.trim() || !model.trim()) throw new Error('Task clock needs a provider and model')
  const selected = value => value?.provider === provider && value.model === model
  const clock = createClock()
  const tools = createTools(clock, toolPrefix)
  const instructions = guidance(toolPrefix)
  // An unscoped query enumerates definitions. Scoped lookup and listing must agree.
  const visible = scope => scope === undefined || selected(scope?.model?.current?.())
  ctx.tools.include({
    getAll: scope => visible(scope) ? tools : [],
    get: (id, scope) => visible(scope) ? tools.find(tool => tool.name === id) : undefined,
  })

  ctx.systemPrompt.section({
    name,
    order: 900,
    interpolate: false,
    text({ agent, modelSelection, signal }) {
      if (!agent || !signal || signal.aborted || !selected(modelSelection)) return ''
      const turn = clock.prepare(agent, signal)
      return instructions + '\nThe task deadline is ' + turn.deadline + '.'
    },
  })

  ctx.on('agent/pre-step', async ({ agent, modelSelection, signal }, next) => {
    const decision = await next()
    if (signal.aborted || decision.kind === 'reject') return decision
    if (!selected(modelSelection)) {
      clock.finish(agent)
      return decision
    }
    const turn = clock.prepare(agent, signal)
    const ms = Date.parse(turn.time)
    if (ms >= turn.last && ms - turn.last < 1000) return decision
    turn.last = ms
    // Only a timestamp goes into history. Instructions stay in the scoped prompt.
    const stamp = '<current_time_reminder>It is ' + turn.time + '.</current_time_reminder>'
    const snapshot = {
      id: randomUUID(), role: 'user',
      source: { kind: name, form: 'snapshot', sections: [{ name, text: stamp }] },
      content: [{ type: 'text', text: stamp }],
    }
    return { ...decision, messages: [...decision.messages, snapshot] }
  })
  ctx.on('agent/inbox/inserted', ({ agent }) => clock.interrupt(agent))
  ctx.on('agent/status', ({ agent, status }) => { if (status === 'idle') clock.finish(agent) })
  ctx.on('agent/disposed', ({ agent }) => clock.finish(agent))
  ctx.on('dispose', () => clock.dispose())
}
