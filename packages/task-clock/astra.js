import { createClock, createTools, expired, limitReached } from './clock.js'
import { intercept, isAstra, persistent, selected, targeted } from './astra-adapter.js'
import { admitRecovery, idle, markLimit, recoveryCommand } from './recovery.js'

function primary(agent) {
  const header = agent?.session?.header
  return !!header && header.origin !== 'subagent' && header.origin !== 'side' &&
    !header.delegationDepth && !agent.options?.subagentDepth
}

const visible = (request, name) => request.tools?.some(tool => tool.name === name && !tool.deferLoading)

// Model selection belongs to DSH. Only the return effort is ephemeral.
const routeKey = ({ provider, model }) => JSON.stringify([provider, model])

function toggleCommand(config, runtime, previous) {
  return {
    name: persistent,
    description: '仅在当前会话切换 Astra 持续模式，再次执行恢复普通档',
    handler({ agent, rawInput, signal }) {
      if (rawInput.trim()) return { kind: 'error', text: '使用 /persistent，无需参数。' }
      if (!primary(agent)) return { kind: 'error', text: '只支持主会话。' }
      if (!idle(agent)) return { kind: 'error', text: '会话有进行中或排队的任务。' }
      signal.throwIfAborted()
      const selection = agent.model.current()
      const choices = selection && runtime.choices(selection)
      if (!choices || selection.provider === config.legacyProvider) {
        return { kind: 'error', text: '请先选择已注册 Persistent 档的 Astra 模型。' }
      }
      const { provider, model, reasoningEffort } = selection
      const key = routeKey(selection)
      const saved = previous.get(agent.session) ?? new Map()
      if (reasoningEffort !== persistent) {
        agent.model.select({ provider, model, reasoningEffort: persistent })
        saved.set(key, reasoningEffort)
        previous.set(agent.session, saved)
        return { kind: 'success', text: '当前会话已开启 Persistent。再次执行 /persistent 可恢复普通档。' }
      }
      const last = saved.get(key)
      const restore = saved.has(key) && (last === undefined || choices.offered.includes(last))
        ? last : choices.preferred
      agent.model.select(restore === undefined ? { provider, model } : { provider, model, reasoningEffort: restore })
      saved.delete(key)
      return { kind: 'success', text: '当前会话已切回 ' + (restore ?? '模型默认档') + '。' }
    },
  }
}

function instructions(request, [read, sleep]) {
  return [
    'Respect the user’s scope, corrections, shorter limits and stops. Inspect relevant context. Continue useful work until verified or blocked on the user. Finish early when done.',
    'Resume from verified state after compaction. Parallelize independent tools when useful. Share material findings and limitations.',
    'The local 24-hour deadline renews on the next step after 12 hours, subject to any fixed limit. Prefer completion signals.',
    visible(request, read.name) && 'Use ' + read.name + ' for UTC and the current deadline.',
    visible(request, sleep.name) && 'Use ' + sleep.name + ' only for necessary waits. New input wakes it. Keep the next check and stopping condition in context and check the result on wake.',
    visible(request, 'ask_user_question') && 'When an unresolved decision belongs to the user, use ask_user_question, including at the end of a turn. Follow the dedicated plan approval flow when applicable.',
  ].filter(Boolean).join('\n')
}

function reminder(time) {
  return [
    '<persistent_mode>',
    'The task deadline is ' + time.deadline + '.',
    time.expiresAt !== undefined && 'Fixed limit: ' + new Date(time.expiresAt).toISOString() + '. Finish before it.',
    '</persistent_mode>',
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
  const previous = new WeakMap()
  // DSH keeps the same signal across steps, steers and model changes.
  // Only the rolling clock is route-specific.
  const limits = new WeakMap()
  function find(agent) {
    const step = steps.get(agent.session.id)
    return step?.agent === agent ? step : undefined
  }
  function finish(agent) {
    clock.finish(agent)
    pending.delete(agent)
    clearTimeout(find(agent)?.retryTimer)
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
    const valid = active && saved && saved.provider === route && saved.model === model && !limitReached(saved.expiresAt)
    const { decision, restored } = admitRecovery(proposed, valid ? saved : undefined, route === config.legacyProvider)
    if (decision.kind === 'reject' || !targeted(config, route, model)) {
      finish(agent)
      return decision
    }
    if (!active || find(agent)?.route !== route || find(agent)?.model !== model) clock.finish(agent)
    // Throwing before step/start returns claimed input to DSH's inbox. A
    // reject decision would silently settle a steer that just arrived.
    if (active && limitReached(limits.get(signal))) throw new Error(expired)
    const duration = active && !limits.has(signal) && restored === undefined ? config.astraMaxDurationMs : undefined
    steps.set(agent.session.id, { agent, route, model, signal, turn, step, root, active, restored, modelSelection,
      duration, expiresAt: restored !== undefined ? saved.expiresAt : limits.get(signal) })
    // DSH normally omits identical request headers across turns. Ask it to
    // log a fresh header after admitting user input, including a steer or
    // recovery. Tool-only steps can keep the current series.
    if (active && (step === 1 || duration || restored !== undefined || decision.messages.some(m => m.source?.kind === 'user'))) {
      const messages = duration && (step > 1 || decision.messages.length) ? markLimit(decision.messages, duration) : decision.messages
      return { ...decision, messages, startsRequestSeries: true }
    }
    return decision
  })
  ctx.on('session/event', (session, event) => {
    if (event.type === 'model/selection' && event.data.reasoningEffort !== persistent) {
      previous.get(session)?.delete(routeKey(event.data))
    }
    if (!['step/start', 'turn/end', 'llm/retry', 'llm/retry-started'].includes(event.type)) return
    const step = steps.get(session.id)
    if (step?.agent.session !== session || step.turn !== event.data.turn) return
    if (event.type === 'turn/end') finish(step.agent)
    else if (step.active && event.data.step === step.step && event.type === 'step/start') {
      if (step.duration) step.expiresAt = event.time + step.duration
      limits.set(step.signal, step.expiresAt)
      step.time = clock.prepare(step.agent, step.signal, event.time, step.restored, step.expiresAt)
    } else if (step.active && event.data.step === step.step && step.expiresAt !== undefined) {
      clearTimeout(step.retryTimer)
      // End only a host retry wait that would outlast the fixed limit.
      const remaining = step.expiresAt - Date.now()
      if (event.type === 'llm/retry' && event.data.delayMs >= remaining) {
        step.retryTimer = setTimeout(() => {
          if (find(step.agent) === step && step.active && !step.signal.aborted) {
            step.agent.cancel({ kind: 'hook', reason: expired }, { keepInbox: true })
          }
        }, Math.max(0, remaining))
      }
    }
  }, { global: true })
  ctx.on('agent/inbox/inserted', ({ agent }) => clock.interrupt(agent))
  ctx.on('agent/status', ({ agent, status }) => { if (status === 'idle') finish(agent) })
  ctx.on('agent/disposed', ({ agent }) => finish(agent))
  ctx.tools.guard(({ agent, toolStep }) => {
    if (agent && toolStep && limitReached(find(agent)?.time?.expiresAt)) return expired
  })

  let warned = false
  const runtime = {
    live: true,
    views: new WeakMap(),
    choices: () => undefined,
    supports(selection) { return !!this.choices(selection) },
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
    plan(request, efforts) {
      const step = steps.get(request.sessionId)
      const local = selected(config, request)
      const admitted = step && step.route === request.provider && step.model === request.model && step.signal === request.signal &&
        !step.signal.aborted && request.purpose === undefined
      if (admitted && step.restored !== undefined && (!efforts || !local || !runtime.supports(request))) {
        throw new Error('Astra Persistent route changed during recovery. Check the selected model and effort.')
      }
      if (!efforts) return { request }
      if (!admitted || !step.root) {
        // The TUI sends /btw and /recap as tool-free, untagged side calls
        // with the parent's last effort and a separate cancellation signal.
        const last = request.messages.at(-1)
        const source = !admitted && request.purpose === undefined && !request.tools?.length &&
          last?.role === 'user' && last.source?.kind
        const side = source === 'dsh-tui-btw' || (admitted && step.agent.session.header.origin === 'side')
        if (local && !admitted && request.purpose === undefined && !side && source !== 'dsh-tui-recap') {
          throw new Error('Astra Persistent requires an active DSH conversation turn')
        }
        const filtered = request.tools?.filter(tool => !tools.some(t => t.name === tool.name))
        return { request: {
          ...request,
          ...(local ? { reasoningEffort: side ? efforts.preferred : efforts.base } : {}),
          ...(filtered ? { tools: filtered } : {}),
        } }
      }
      if (!local) return { request }
      if (!runtime.live || !step.active || !step.time) throw new Error('Astra Persistent has no active task clock')
      if (limitReached(step.expiresAt)) throw new Error(expired)
      const system = [request.system, instructions(request, tools)].filter(Boolean).join('\n\n')
      const text = reminder(step.time)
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
    try {
      child.commands.register(toggleCommand(config, runtime, previous))
    } catch (error) {
      if (!error.message.includes('command "persistent" is already registered')) throw error
      ctx.logger.warn('Another plugin owns /persistent. Choose Persistent in the effort picker.')
    }
  })
  intercept(ctx, config, runtime)
  ctx.effect(() => () => {
    runtime.live = false
    for (const step of steps.values()) clearTimeout(step.retryTimer)
    steps.clear()
    clock.dispose()
  })
}
