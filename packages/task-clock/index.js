import { randomUUID } from 'node:crypto'
import z from '@deepseek-ai/schemastery'
import { createClock, createTools, guidance } from './clock.js'
import { applyAstra } from './astra.js'

export const name = 'task-clock'
export const inject = ['tools', 'systemPrompt']
export const Config = z.object({
  provider: z.string().volatile(),
  model: z.string().volatile(),
  toolPrefix: z.string(),
  astraClock: z.union(['off', 'local', 'auto']).volatile(),
  astraConfigurationUpdate: z.boolean().volatile(),
  astraMaxDurationMs: z.number().step(1).min(1).max(8_000_000_000_000_000).volatile(),
  useModelDefault: z.boolean().volatile(),
  legacyProvider: z.string().volatile(),
  legacyModel: z.string().volatile(),
})

// The empty bundle row opts into discovery when enabled. Existing generic
// clocks have a provider/model but no Astra option, and keep their old mode.
export function settings(raw) {
  const read = field => typeof field?.get === 'function' ? field.get() : field
  return {
    get provider() { return read(raw.provider) },
    get model() { return read(raw.model) },
    get astraMaxDurationMs() { return read(raw.astraMaxDurationMs) },
    get astraConfigurationUpdate() { return read(raw.astraConfigurationUpdate) === true },
    get useModelDefault() { return read(raw.useModelDefault) },
    get astraClock() {
      return read(raw.astraClock) ?? (this.provider == null && this.model == null ? 'auto' : 'off')
    },
    get legacyProvider() { return read(raw.legacyProvider) },
    get legacyModel() { return read(raw.legacyModel) },
    toolPrefix: raw.toolPrefix,
  }
}

function binding(config) {
  if (config.astraClock !== 'off') return 'astra'
  return config.provider?.trim() && config.model?.trim() && !config.legacyProvider ? 'generic' : 'inactive'
}

export function apply(ctx, raw) {
  const config = settings(raw)
  const mode = binding(config)
  const clock = mode === 'generic' ? createClock() : undefined
  let { provider, model } = config
  // An incomplete generic route stays inactive. Cordis must replace tools
  // and hooks only when changing implementations or retrying a failed setup.
  let retry = false
  ctx.on('loader/volatile-update', () => {
    if (retry || mode !== binding(config)) return ctx.fiber.restart()
    if (clock && (provider !== config.provider || model !== config.model)) {
      clock.dispose()
      provider = config.provider
      model = config.model
    }
  })
  // A 0.2 profile may still require this service even with Astra switched off.
  ctx.provide('astraClockReady', Object.freeze({}))
  if (mode !== 'generic') {
    try {
      if (mode === 'astra') applyAstra(ctx, config)
    } catch (error) {
      // A bad local model, prefix or name collision must not prevent the
      // pi-ai plugin from serving every other provider in this profile.
      retry = true
      ctx.logger.warn('Local Astra Persistent unavailable. Keeping pi-ai defaults. ' + error.message)
    }
    return
  }
  const { toolPrefix = 'task_clock' } = config
  const selected = value => binding(config) === 'generic' && !!value?.provider && !!value.model &&
    value.provider === config.provider && value.model === config.model
  const tools = createTools(clock, toolPrefix)
  // An unscoped query enumerates definitions. Scoped lookup and listing must agree.
  const visible = scope => scope === undefined || selected(scope?.model?.current?.())
  ctx.tools.include({
    getAll: scope => visible(scope) ? tools : [],
    get: (id, scope) => visible(scope) ? tools.find(tool => tool.name === id) : undefined,
  })
  // A preset can hide tools even when the provider and model match. DSH
  // captures the exact declarations for prompt assembly before pre-step.
  const offered = (agent, tool) => ctx.tools.get(tool.name, agent) === tool

  ctx.systemPrompt.section({
    name,
    order: 900,
    interpolate: false,
    text({ agent, modelSelection, signal, toolStep }) {
      if (!agent || !signal || signal.aborted || !selected(modelSelection)) return ''
      const [read, sleep] = tools.map(tool => (toolStep ? toolStep.declares(tool) : offered(agent, tool)) && tool)
      if (!read && !sleep) return ''
      const turn = clock.prepare(agent, signal)
      return guidance(read, sleep) + '\nThe task deadline is ' + turn.deadline + '.'
    },
  })

  ctx.on('agent/pre-step', async ({ agent, modelSelection, signal }, next) => {
    const decision = await next()
    if (signal.aborted || decision.kind === 'reject') return decision
    if (!selected(modelSelection)) {
      clock.finish(agent)
      return decision
    }
    if (!tools.some(tool => offered(agent, tool))) {
      // A PTC root declares only run_code. Keep turn state for calls via its
      // SDK, which owns binding visibility and permissions. Do not advertise
      // direct tools or add snapshots on the strength of run_code alone.
      if (ctx.tools.get('run_code', agent)) clock.prepare(agent, signal)
      else clock.finish(agent)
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
  ctx.effect(() => () => clock.dispose())
}
