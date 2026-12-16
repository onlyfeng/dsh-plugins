import { createClock, createTools } from './clock.js'
import { intercept, isAstra, selected, targeted } from './astra-adapter.js'
import { admitRecovery, recoveryCommand } from './recovery.js'

function primary(agent) {
  const header = agent?.session?.header
  return !!header && header.origin !== 'subagent' && header.origin !== 'side' &&
    !header.delegationDepth && !agent.options?.subagentDepth
}

const visible = (request, name) => request.tools?.some(tool => tool.name === name && !tool.deferLoading)

function instructions(request) {
  return [
    'Follow the user’s outcome, scope and corrections. Inspect the relevant code and context before acting. Verify results and report limitations.',
    'After context compaction, continue from the last verified state. Use independent tools in parallel when useful. Share material findings during longer work.',
    visible(request, 'ask_user_question') && 'When an unresolved decision belongs to the user, use ask_user_question, including at the end of a turn. Follow the dedicated plan approval flow when applicable.',
  ].filter(Boolean).join('\n')
}

function reminder(request, time, [read, sleep]) {
  return [
    '<persistent_mode>',
    'Continue useful work until the requested outcome is verified or further progress requires the user. Respect shorter limits, course changes and stops. Finish early when done.',
    'The local 24-hour budget renews at the next step after 12 hours. Prefer completion signals. Keep the next check and stopping condition in context.',
    visible(request, read.name) && 'Use ' + read.name + ' for UTC and the current deadline.',
    visible(request, sleep.name) && 'Use ' + sleep.name + ' only when waiting is necessary. New input wakes the wait. Check the result after waking.',
    '</persistent_mode>',
    'The task deadline is ' + time.deadline + '.',
    '<current_time_reminder>It is ' + time.time + '.</current_time_reminder>',
  ].filter(Boolean).join('\n')
}

export function applyAstra(ctx, config) {
  if (config.astraClock === 'local' && !config.provider?.trim()) throw new Error('Astra Persistent needs a provider')
  if (config.astraClock === 'local' && !isAstra(config.model)) throw new Error('astraClock requires GPT-6.3 Astra or Astra Fast')
  if (config.legacyProvider && (!config.legacyProvider.trim() ||
      (config.astraClock === 'local' && config.legacyProvider === config.provider))) {
    throw new Error('The legacy provider must be a separate route')
  }
  const clock = createClock()
  const tools = createTools(clock, config.toolPrefix ?? 'clock', true)
  const enabled = agent => {
    if (!primary(agent)) return false
    const selection = agent.model.current()
    return selected(config, selection) && runtime.supports(selection)
  }
  // A request must belong to the admitted agent step. Session id alone can
  // also match a concurrent title, compaction or side request.
  const steps = new Map()
  const pending = new WeakMap()
  function find(agent) {
    const step = steps.get(agent.session.id)
    return step?.agent === agent ? step : undefined
  }
  function finish(agent) {
    clock.finish(agent)
    pending.delete(agent)
    if (find(agent)) steps.delete(agent.session.id)
  }
  ctx.on('agent/pre-step', async ({ agent, modelSelection, signal, turn, step }, next) => {
    const proposed = await next()
    const route = modelSelection.provider
    const model = modelSelection.model
    if (signal.aborted || proposed.kind === 'reject') {
      finish(agent)
      return proposed
    }
    const saved = pending.get(agent)
    pending.delete(agent)
    const root = primary(agent)
    const active = root && selected(config, modelSelection) && runtime.supports(modelSelection)
    const valid = active && saved && saved.provider === route && saved.model === model
    const { decision, restored } = admitRecovery(proposed, valid ? saved : undefined, route === config.legacyProvider)
    if (decision.kind === 'reject' || !targeted(config, route, model)) {
      finish(agent)
      return decision
    }
    if (!active || find(agent)?.route !== route || find(agent)?.model !== model) clock.finish(agent)
    steps.set(agent.session.id, { agent, route, model, signal, turn, step, root, active, restored, modelSelection })
    // DSH normally omits identical request headers across turns. Ask it to
    // log a fresh header after admitting user input, including a steer or
    // recovery. Tool-only steps can keep the current series.
    if (active && (step === 1 || restored !== undefined || decision.messages.some(m => m.source?.kind === 'user'))) {
      return { ...decision, startsRequestSeries: true }
    }
    return decision
  })
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'step/start' && event.type !== 'turn/end') return
    const step = steps.get(session.id)
    if (step?.agent.session !== session || step.turn !== event.data.turn) return
    if (event.type === 'turn/end') finish(step.agent)
    else if (step.active && event.data.step === step.step) {
      step.time = clock.prepare(step.agent, step.signal, event.time, step.restored)
    }
  }, { global: true })
  ctx.on('agent/inbox/inserted', ({ agent }) => clock.interrupt(agent))
  ctx.on('agent/status', ({ agent, status }) => { if (status === 'idle') finish(agent) })
  ctx.on('agent/disposed', ({ agent }) => finish(agent))

  let warned = false
  const runtime = {
    live: true,
    views: new WeakMap(),
    supports: () => false,
    prune() {
      for (const step of steps.values()) {
        if (step.active && (!selected(config, step.modelSelection) || !runtime.supports(step.modelSelection))) {
          clock.finish(step.agent)
          step.active = false
          step.time = undefined
        }
      }
    },
    warn() {
      if (!warned) ctx.logger.warn('The pi-ai adapter is incompatible with local Astra Persistent.')
      warned = true
    },
    plan(request, available) {
      const step = steps.get(request.sessionId)
      const local = selected(config, request)
      const admitted = step && step.route === request.provider && step.model === request.model && step.signal === request.signal &&
        !step.signal.aborted && request.purpose === undefined
      if (admitted && step.restored !== undefined && (!available || !local || !runtime.supports(request))) {
        throw new Error('Astra Persistent route changed during recovery. Check the selected model and effort.')
      }
      if (!available) return { request }
      if (!admitted || !step.root) {
        if (local && !admitted && request.purpose === undefined) {
          throw new Error('Astra Persistent requires an active DSH conversation turn')
        }
        const filtered = request.tools?.filter(tool => !tools.some(t => t.name === tool.name))
        return { request: {
          ...request,
          ...(local ? { reasoningEffort: 'medium' } : {}),
          ...(filtered ? { tools: filtered } : {}),
        } }
      }
      if (!local) return { request }
      const system = [request.system, instructions(request)].filter(Boolean).join('\n\n')
      if (!runtime.live || !step.active || !step.time) throw new Error('Astra Persistent has no active task clock')
      const text = reminder(request, step.time, tools)
      const update = { role: 'developer', source: { kind: 'task-clock' }, content: [{ type: 'text', text }] }
      return { persistent: true, request: { ...request, system, messages: [...request.messages, update] } }
    },
  }
  // DSH checks conflicts and validates allow lists against the unscoped
  // definitions. Model declarations and execution always use the agent view.
  const available = agent => agent === undefined || enabled(agent)
  ctx.tools.include({
    getAll: agent => available(agent) ? tools : [],
    get: (id, agent) => available(agent) ? tools.find(tool => tool.name === id) : undefined,
  })
  ctx.inject(['commands', 'agents'], child => {
    child.commands.register(recoveryCommand(config, primary, agent => find(agent)?.time, pending, enabled, child.agents))
  })
  intercept(ctx, config, runtime)
  ctx.effect(() => () => {
    runtime.live = false
    steps.clear()
    clock.dispose()
  })
}
