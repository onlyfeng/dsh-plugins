import { isDeepStrictEqual } from 'node:util'
import { createClock, createTools, expired, limitReached, untilCheck } from './clock.js'
import { maxCarriedSessions, projectPersistent } from './projection.js'
import { intercept, isAstra, persistent, selected, targeted } from './astra-adapter.js'
import { extendsWire } from './astra-wire.js'
import { admitRecovery, idle, markLimit, recoveryCommand } from './recovery.js'

function primary(agent) {
  const header = agent?.session?.header
  return !!header && header.origin !== 'subagent' && header.origin !== 'side' &&
    !header.delegationDepth && !agent.options?.subagentDepth
}

function declared(request, name) {
  const tool = request.tools?.find(tool => tool.name === name)
  if (!tool) return false
  if (!tool.deferLoading) return true
  for (let i = request.messages.length - 1; i >= 0; i--) {
    const message = request.messages[i]
    if (message.role !== 'developer') continue
    const change = message.content.findLast(block => block.toolName === name &&
      (block.type === 'tool-addition' || block.type === 'tool-removal'))
    if (change) return change.type === 'tool-addition'
  }
  return false
}

function switchPosition(messages, at, tools) {
  if (at < 0) return
  const userID = messages[at].id
  // Earlier clock calls survive in history, but their request-only declarations
  // do not. A fresh switch must never place those declarations after the calls.
  for (const [index, message] of messages.entries()) {
    if (index > at && (message.role === 'assistant' || message.id === userID)) return
    if (message.role === 'assistant' && message.content.some(block =>
      block.type === 'tool-call' && tools.some(tool => tool.name === block.name))) return
  }
  return at
}

function withoutClockUpdates(messages, names) {
  const change = block => (block.type === 'tool-addition' || block.type === 'tool-removal') && names.includes(block.toolName)
  if (!messages.some(message => message.role === 'developer' && message.content.some(change))) return messages
  return messages.flatMap(message => {
    if (message.role !== 'developer') return [message]
    const content = message.content.filter(block => !change(block))
    if (content.length === message.content.length) return [message]
    return content.length ? [{ ...message, content }] : []
  })
}

function ownsDeclaration(request, clock, parent) {
  const declarations = request.tools?.filter(tool => tool.name === clock.name)
  if (!declarations?.length) return parent
  return declarations.every(tool =>
    (tool.description == null || tool.description === clock.description) &&
    (tool.parameters === undefined || isDeepStrictEqual(tool.parameters, clock.parameters)) &&
    (parent || (tool.description === clock.description && tool.parameters !== undefined)))
}

function withoutClockTools(request, clocks, step) {
  // Only a live parent can identify a tool change by name alone. A detached
  // summary needs a matching declaration, even when its session is known.
  const parent = !!(step?.active && step.started && step.time && step.signal === request.signal &&
    !step.signal.aborted && !limitReached(step.expiresAt))
  const names = clocks.filter(clock => ownsDeclaration(request, clock, parent && step.clocks.includes(clock)))
    .map(clock => clock.name)
  if (!names.length) return request
  const tools = request.tools?.filter(tool => !names.includes(tool.name))
  const messages = withoutClockUpdates(request.messages, names)
  if (tools?.length === request.tools?.length && messages === request.messages) return request
  return { ...request, messages, ...(tools ? { tools } : {}) }
}

// Model selection belongs to DSH. Only the return effort is ephemeral.
const routeKey = ({ provider, model }) => JSON.stringify([provider, model])

function toggleCommand(config, runtime, previous, llm) {
  return {
    name: persistent,
    description: '仅在当前会话切换 Astra 持续模式，再次执行恢复普通档',
    async handler({ agent, rawInput, signal }) {
      if (rawInput.trim()) return { kind: 'error', text: '使用 /persistent，无需参数。' }
      if (!primary(agent)) return { kind: 'error', text: '只支持主会话。' }
      if (!idle(agent)) return { kind: 'error', text: '会话有进行中或排队的任务。' }
      signal.throwIfAborted()
      const selection = agent.model.current()
      const unavailable = { kind: 'error', text: '请先选择已注册 Persistent 档的 Astra 模型。' }
      if (!isAstra(selection?.model) || selection.provider === config.legacyProvider) return unavailable
      const { session } = agent
      const { seq } = session
      const { provider, model, reasoningEffort } = selection
      const choices = runtime.choices(selection)
      const revision = runtime.revision
      let info
      try { info = await llm.resolveModelInfo(provider, model, signal) }
      catch {
        signal.throwIfAborted()
        return { kind: 'error', text: '无法确认当前模型的档位，请重新选择模型。' }
      }
      signal.throwIfAborted()
      if (!info) return unavailable
      const current = agent.model.current()
      if (!runtime.live || revision !== runtime.revision || choices !== runtime.choices(selection) ||
          session !== agent.session || seq !== session.seq || !idle(agent) || current?.provider !== provider ||
          current.model !== model || current.reasoningEffort !== reasoningEffort) {
        return { kind: 'error', text: '会话或模型已更改，请重新执行 /persistent。' }
      }
      const offers = id => info.reasoning?.efforts?.some(level => level.id === id)
      const key = routeKey(selection)
      const saved = previous.get(session) ?? new Map()
      if (reasoningEffort !== persistent) {
        if (!choices?.available || !offers(persistent)) return unavailable
        agent.model.select({ provider, model, reasoningEffort: persistent })
        saved.set(key, reasoningEffort)
        previous.set(session, saved)
        return { kind: 'success', text: '当前会话已开启 Persistent。再次执行 /persistent 可恢复普通档。' }
      }
      const last = saved.get(key)
      // The model can outlive its Persistent registration or its old levels.
      const restore = saved.has(key) && (last === undefined || offers(last)) ? last :
        [choices?.preferred, info.reasoning?.defaultEffort, 'medium', 'low', 'high', 'xhigh', 'max']
          .find(id => id && id !== persistent && offers(id))
      agent.model.select(restore === undefined ? { provider, model } : { provider, model, reasoningEffort: restore })
      saved.delete(key)
      return { kind: 'success', text: '当前会话已切回 ' + (restore ?? '模型默认档') + '。' }
    },
  }
}

function instructions(request, [read, sleep], clocks) {
  return [
    '<persistent_mode>',
    'Stay responsible for the user’s active goals through execution and verification. Inspect relevant context and take authorized next steps without waiting for another prompt. Respect scope, approvals, corrections, shorter limits and stops.',
    'For a concrete outcome, check the result against the acceptance criteria. For open-ended work, challenge the first workable answer, look for weaknesses and test promising alternatives. If an approach stalls, try another within scope.',
    'Track work you start until it succeeds, fails or reaches the requested stopping condition. An unchanged status is not completion. Monitor in this turn, not through a new scheduled task.',
    'Handle follow-up questions promptly without losing unfinished requests. Resume them unless the user redirects, pauses or cancels them. After a wait or compaction, recheck the goal, verified progress, stopping condition and next check.',
    'Share meaningful milestones and blockers as they arise. When blocked or approaching a fixed limit, report verified progress, the blocker and remaining work.',
    clocks.includes(read) && declared(request, read.name) && 'Use ' + read.name + ' for UTC and the current deadline after long work or waits.',
    clocks.includes(sleep) && declared(request, sleep.name) && 'Use ' + sleep.name + ' only while waiting for an external event with no useful work left in parallel. Prefer completion signals. Identify the next check before waiting, back off for slow jobs and inspect the result on wake. New input interrupts the wait.',
    declared(request, 'ask_user_question') && 'Use ask_user_question for a decision only the user can make. Follow the dedicated plan approval flow when applicable.',
    '</persistent_mode>',
  ].filter(Boolean).join('\n')
}

// Only the model-facing display is truncated to seconds. Tool results, replay
// identity, recovery and admission checks retain the exact millisecond values.
const utc = (iso, exact = false) => (exact ? iso.slice(0, -1) : iso.slice(0, -5)).replace('T', ' ') + ' UTC'
const tick = time => '<current_time_reminder>It is ' + utc(time.time) + '.</current_time_reminder>'

function budget(time, renewed, newTurn) {
  // A short user-set limit needs its exact instant; a 24-hour rolling budget
  // uses Codex's second-resolution UTC wording.
  const exact = time.expiresAt !== undefined
  return [
    '<developer_instructions>',
    'Use the available time for a thorough result. Before finishing, ask what you would do if the user said “keep going”. Take the most useful remaining step, check its outcome and reassess. Continue while another in-scope step could meaningfully improve or verify the result. Do not pad the task with idle waits or unrelated changes.',
    time.expiresAt === undefined
      ? 'The 24-hour budget refreshes at the first step after 12 hours. Do not rush to meet a rolling deadline.'
      : 'The rolling budget can refresh after 12 hours, but never beyond the fixed limit. Leave time to report unfinished work.',
    '</developer_instructions>',
    '',
    'The task deadline is ' + utc(time.deadline, exact) + (renewed ? '. This replaces the previous task deadline.' : '.'),
    newTurn && 'This is a new task. Any fixed limit from the previous task no longer applies.',
    time.expiresAt !== undefined && 'Fixed limit: ' + utc(new Date(time.expiresAt).toISOString(), true) + '. It cannot renew.',
  ].filter(line => line !== false).join('\n')
}

// A turn's submissions are evidence even if their response arrives too late
// to be confirmed. Weak keys keep only baselines still reachable by a caller.
function recordSubmission(chain, previous, sent, matches) {
  const stable = sent.state.configurationUpdate
  const key = previous ?? chain
  const sibling = chain.submissions.get(key)
  const conflict = chain.protocol !== undefined && chain.protocol !== stable
  const differs = sibling && (!isDeepStrictEqual(sibling.state, sent.state) ||
    sibling.wire?.body !== sent.wire?.body)
  if (chain.disputed || !matches || conflict || differs || sent.lineage?.disputed) {
    chain.disputed = true
    chain.lineage.disputed = true
    chain.submissions = new WeakMap()
    return false
  }
  chain.protocol = stable
  if (!sibling) chain.submissions.set(key, sent)
  return true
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
  // A nearer agent scope can shadow even an identical schema. The host
  // captures the executable definitions before projecting them to JSON.
  const assemblies = new WeakMap()
  // A summary can run after turn/end using the last request header. Keep only
  // its clock definitions until this agent is disposed or its scope changes.
  const clockScopes = new Map()
  const agentScopes = new WeakMap()
  function inspectClocks(get) {
    const owned = [], shadowed = []
    for (const clock of tools) {
      const entry = get(clock.name)
      if (entry === clock) owned.push(clock)
      else if (entry) shadowed.push(clock)
    }
    return { owned, shadowed }
  }
  function capture(agent, signal) {
    const { owned, shadowed } = assemblies.get(signal) ?? inspectClocks(name => ctx.tools.get?.(name, agent))
    // A route can replay an old declaration after an ordinary step has hidden
    // the clocks. An explicit replacement in this agent's scope takes priority.
    const previous = agentScopes.get(agent)?.clocks
    const summaryClocks = tools.filter(clock => owned.includes(clock) ||
      (previous?.includes(clock) && !shadowed.includes(clock)))
    return { clocks: owned, summaryClocks, hasShadow: shadowed.length > 0 }
  }
  function rememberScope(agent, clocks) {
    const record = { clocks }
    agentScopes.set(agent, record)
    clockScopes.set(agent.session.id, record)
  }
  ctx.systemPrompt.tools(({ signal, scope, toolStep }) => {
    if (signal && toolStep && toolStep.agent === scope) {
      const entries = toolStep.declarations
      assemblies.set(signal, inspectClocks(name => entries.find(tool => tool.name === name)))
    }
    return { schemas: [] }
  })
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
  const projections = new WeakMap()
  // Only the previous completed main turn can seed a new one. Request-only
  // reminders stay in this bounded in-process cache, not in the DSH log.
  const carriedTurns = new Map()
  const baselines = new WeakMap()
  const signalSteps = new WeakMap()
  const messageSteps = new WeakMap()
  // DSH keeps the same signal across steps, steers and model changes.
  // Only the rolling clock is route-specific.
  const limits = new WeakMap()
  function find(agent) {
    const step = steps.get(agent.session.id)
    return step?.agent === agent ? step : undefined
  }
  // Only watch the host's retry delay. Never cancel a request already in flight.
  function watchRetry(step, delayMs) {
    const ms = untilCheck(step.expiresAt)
    if (delayMs < ms || step.signal.aborted) return
    step.retryTimer = setTimeout(async () => {
      if (find(step.agent) !== step || step.signal.aborted) return
      if (!limitReached(step.expiresAt)) return watchRetry(step, delayMs)
      try { await step.agent.cancel({ kind: 'hook', reason: expired }, { keepInbox: true }) }
      catch { /* Dispatch also checks the limit if the host has already moved on. */ }
    }, Math.max(0, ms))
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
    const root = primary(agent)
    const carried = root && step === 1 ? carriedTurns.get(agent.session) : undefined
    if (root) carriedTurns.delete(agent.session)
    if (signal.aborted || proposed.kind === 'reject') {
      finish(agent)
      return proposed
    }
    const saved = pending.get(agent)
    pending.delete(agent)
    const active = root && selected(config, modelSelection) && runtime.supports(modelSelection)
    const valid = active && saved && saved.provider === route && saved.model === model && !limitReached(saved.expiresAt)
    const { decision, restored } = admitRecovery(proposed, valid ? saved : undefined, route === config.legacyProvider)
    const hostRecovered = decision.kind !== 'reject' && decision.messages.some(message =>
      message.source?.kind === 'session-auto-resume')
    if (!active || hostRecovered || restored !== undefined) projections.delete(signal)
    if (decision.kind === 'reject' || !targeted(config, route, model)) {
      if (decision.kind !== 'reject') {
        const scope = capture(agent, signal)
        if (scope.hasShadow || clockScopes.has(agent.session.id)) rememberScope(agent, scope.summaryClocks)
      }
      finish(agent)
      return decision
    }
    if (!active || find(agent)?.route !== route || find(agent)?.model !== model) clock.finish(agent)
    // Throwing before step/start returns claimed input to DSH's inbox. A
    // reject decision would silently settle a steer that just arrived.
    if (active && limitReached(limits.get(signal))) throw new Error(expired)
    const duration = active && !limits.has(signal) && restored === undefined ? config.astraMaxDurationMs : undefined
    const userID = active && step === 1 && restored === undefined && !hostRecovered
      ? decision.messages.find(message => message.source?.kind === 'user')?.id : undefined
    const prior = find(agent)
    const chain = prior?.signal === signal && prior.turn === turn && prior.active && active
      ? prior.chain : { submissions: new WeakMap(), lineage: {} }
    const token = Symbol()
    signalSteps.set(signal, token)
    steps.set(agent.session.id, { agent, route, model, signal, turn, step, root, active, restored, userID, modelSelection, token,
      chain, carried: userID == null ? undefined : carried,
      ...capture(agent, signal), attempt: 0, issued: 0, accepted: 0,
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
    if (!['step/start', 'step/end', 'turn/end', 'assistant/message', 'assistant/attempt', 'llm/retry', 'llm/retry-started'].includes(event.type)) return
    const step = steps.get(session.id)
    if (step?.agent.session !== session || step.turn !== event.data.turn) return
    if (event.type === 'step/end' && event.data.step === step.step) step.started = false
    if (['assistant/attempt', 'llm/retry', 'llm/retry-started'].includes(event.type) && event.data.step === step.step) {
      // Middleware can reject a completed stream or answer a retry directly.
      // Keep the sent comparison baseline, not its eligibility to carry.
      step.ordinary = undefined
      step.submittedProjection = undefined
      step.confirmedProjection = undefined
      step.attempt++
      step.accepted = step.issued
      if (event.type !== 'assistant/attempt') clearTimeout(step.retryTimer)
      if (event.type === 'llm/retry' && step.time?.expiresAt !== undefined) watchRetry(step, event.data.delayMs)
    } else if (event.type === 'assistant/message' && event.data.step === step.step && !event.data.interrupted) {
      // Only a committed response proves the effective effort and makes a
      // submitted projection eligible to carry past this turn.
      step.confirmedProjection = step.submittedProjection
      if (step.ordinary) {
        const saved = baselines.get(session) ?? new Map()
        saved.set(step.ordinary.key, step.ordinary)
        baselines.set(session, saved)
      }
    } else if (event.type === 'turn/end') {
      const projection = projections.get(step.signal)
      if (step.active && !step.signal.aborted && event.data.reason?.kind === 'completed' &&
          projection?.state.entries && projection === step.confirmedProjection &&
          !projection.lineage.disputed && (!projection.state.configurationUpdate || projection.wire)) {
        carriedTurns.delete(session)
        carriedTurns.set(session, projection)
        if (carriedTurns.size > maxCarriedSessions) carriedTurns.delete(carriedTurns.keys().next().value)
      }
      finish(step.agent)
    } else if (event.data.step === step.step && event.type === 'step/start') {
      step.started = true
      if (step.active || step.hasShadow || clockScopes.has(session.id)) rememberScope(step.agent, step.summaryClocks)
      if (!step.active) return
      if (step.duration) step.expiresAt = event.time + step.duration
      limits.set(step.signal, step.expiresAt)
      step.time = clock.prepare(step.agent, step.signal, event.time, step.restored, step.expiresAt)
    } else if (event.type === 'step/end' && event.data.step === step.step) {
      clearTimeout(step.retryTimer)
    }
  }, { global: true })
  ctx.on('agent/inbox/inserted', ({ agent }) => clock.interrupt(agent))
  ctx.on('agent/status', ({ agent, status }) => { if (status === 'idle') finish(agent) })
  ctx.on('agent/disposed', ({ agent }) => {
    if (clockScopes.get(agent.session.id) === agentScopes.get(agent)) clockScopes.delete(agent.session.id)
    agentScopes.delete(agent)
    carriedTurns.delete(agent.session)
    finish(agent)
  })
  ctx.tools.guard(({ agent, toolStep }) => {
    if (agent && toolStep && limitReached(find(agent)?.time?.expiresAt)) return expired
  })

  let warned = false
  const runtime = {
    live: true,
    revision: 0,
    views: new WeakMap(),
    choices: () => undefined,
    supports(selection) { return !!this.choices(selection)?.available },
    prune() {
      for (const step of steps.values()) {
        if (step.active && (!selected(config, step.modelSelection) || !runtime.supports(step.modelSelection))) {
          clock.finish(step.agent)
          projections.delete(step.signal)
          // Keep the admitted step's limit for late tools from its in-flight request.
          step.active = false
        }
      }
    },
    warn() {
      if (!warned) ctx.logger.warn('The pi-ai adapter is incompatible with local Astra Persistent.')
      warned = true
    },
    preparedStep: signal => signalSteps.get(signal),
    plan(request, efforts, preparedStep) {
      const step = steps.get(request.sessionId)
      const local = selected(config, request)
      const admitted = step && step.route === request.provider && step.model === request.model && step.signal === request.signal &&
        !step.signal.aborted && request.purpose === undefined
      if (admitted && step.restored !== undefined && (!efforts || !local || !runtime.supports(request))) {
        throw new Error('Astra Persistent route changed during recovery. Check the selected model and effort.')
      }
      // Unknown sessions on another route may use an identical external tool.
      const clocks = step?.summaryClocks ?? clockScopes.get(request.sessionId)?.clocks ??
        (targeted(config, request.provider, request.model) ? tools : [])
      if (!efforts) {
        return { request: request.purpose === 'compaction' ? withoutClockTools(request, clocks, step) : request }
      }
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
        return { request: {
          ...withoutClockTools(request, clocks, step),
          ...(local ? { reasoningEffort: side ? efforts.preferred : efforts.base } : {}),
        } }
      }
      if (!local) {
        // One turn signal spans multiple steps. A prepared call carries its
        // original step, and direct retries can reuse the same message array.
        const seen = messageSteps.get(request.messages)
        const selectedEffort = step.modelSelection.reasoningEffort
        if (!step.started || step.active || request.provider === config.legacyProvider ||
            (preparedStep !== undefined && preparedStep !== step.token) ||
            (seen !== undefined && seen !== step.token) ||
            (selectedEffort !== undefined && selectedEffort !== request.reasoningEffort)) return { request }
        messageSteps.set(request.messages, step.token)
        const ordinary = { key: routeKey(request), route: efforts.route, reasoningEffort: request.reasoningEffort }
        const order = ++step.issued
        return { request, onComplete() {
          if (!step.started || step.signal.aborted || order <= step.accepted) return
          step.accepted = order
          step.ordinary = ordinary
        } }
      }
      const attempt = step.attempt
      function checkStep() {
        if (!runtime.live || !step.active || !step.started || !step.time || step.signal.aborted || find(step.agent) !== step ||
            step.attempt !== attempt || (preparedStep !== undefined && preparedStep !== step.token)) {
          throw new Error('Astra Persistent has no active task clock for this step')
        }
        if (limitReached(step.expiresAt)) throw new Error(expired)
      }
      checkStep()
      // Choose the turn's projection on the first read of the stream.
      return { persistent: true, project() {
        checkStep()
        return runtime.project(request, efforts, step, attempt)
      } }
    },
    project(request, efforts, step, attempt) {
      const clocks = step.clocks.filter(clock => ownsDeclaration(request, clock, true))
      const guidance = instructions(request, tools, clocks)
      const chain = step.chain
      const previousProjection = projections.get(request.signal)
      const retained = previousProjection?.state.turn === step.turn ? previousProjection : undefined
      // Unknown dispatch can resolve between admission and the first read.
      const carried = step.carried?.lineage.disputed || step.carried?.lineage.unknown ? undefined : step.carried
      const completed = baselines.get(step.agent.session)?.get(routeKey(request))
      const baseline = completed && completed.route === efforts.route ? completed.reasoningEffort : efforts.preferred
      const stable = efforts.configurationUpdate === true
      const userPosition = !retained && step.userID != null
        ? request.messages.findIndex(message => message.role === 'user' && message.id === step.userID) : -1
      const projected = projectPersistent({
        messages: request.messages, time: step.time, turn: step.turn,
        route: [request.provider, request.model, efforts.route],
        shape: [request.system, guidance, request.tools, clocks.map(tool => tool.name)],
        previous: retained?.state, carried: carried?.state, userPosition,
        configurationUpdate: stable && chain.protocol !== false && !chain.disputed && !retained?.lineage.disputed, baseline,
        replayStandard: !stable && request.provider !== config.legacyProvider,
        validBaseline: value => value === undefined || (efforts.fixed?.includes(value) &&
          runtime.choices(request)?.fixed?.includes(value)),
        anchor: stable && !retained ? switchPosition(request.messages, userPosition, tools) : undefined,
        tick: tick(step.time),
        budget: (renewed, newTurn) => budget(step.time, renewed, newTurn),
        // Keep the ordinary system prefix unchanged on Stable routes.
        guidance: stable ? guidance : undefined,
      })
      const previousWire = projected.state.configurationUpdate
        ? retained?.wire ?? (projected.replayed ? carried.wire : undefined)
        : undefined
      // Share just an invalidation flag along real replays, not previous
      // turns' submission maps. A fresh anchor starts an independent lineage.
      const lineage = projected.replayed ? carried.lineage : chain.lineage
      let submitted = false, settled = false, unknown = false
      const settle = possiblySent => {
        if (settled) return
        settled = true
        if (submitted || !possiblySent) return
        // Until a real replay is submitted, an unconfirmed candidate cannot
        // affect its source. Resolving one callback clears only its own count.
        unknown = true
        chain.lineage.unknown = (chain.lineage.unknown ?? 0) + 1
      }
      const commit = wire => {
        if (submitted) return
        submitted = true
        if (unknown) chain.lineage.unknown--
        if (!runtime.live) return
        // Dispatch evidence survives cancellation, but cannot confirm a reply.
        const sent = { state: projected.state, wire, lineage }
        const matches = extendsWire(previousWire, wire, projected.compacted)
        const consistent = recordSubmission(chain, retained, sent, matches)
        const active = find(step.agent)
        if (!active?.active || active.chain !== chain) return
        if (!consistent) {
          // A retired response can veto this turn, never confirm or replace it.
          projections.set(request.signal, { state: { turn: step.turn, configurationUpdate: false }, lineage: chain.lineage })
          active.submittedProjection = undefined
          active.confirmedProjection = undefined
          return
        }
        if (settled || step.signal.aborted || active !== step || !step.started || step.attempt !== attempt) return
        if (projections.get(request.signal) !== previousProjection) return
        if (chain.lineage !== lineage) {
          if (chain.lineage.unknown) lineage.unknown = (lineage.unknown ?? 0) + chain.lineage.unknown
          chain.lineage = lineage
        }
        projections.set(request.signal, sent)
        step.submittedProjection = sent
      }
      if (!projected.state.configurationUpdate) {
        const system = [request.system, guidance].filter(Boolean).join('\n\n')
        return { commit, settle, projection: Object.freeze({ configurationUpdate: false }),
          request: { ...request, system, messages: projected.messages } }
      }
      const projection = Object.freeze({
        configurationUpdate: true,
        baseline: projected.state.baseline,
        reminders: Object.freeze(projected.reminders),
        clockNames: Object.freeze(clocks.map(tool => tool.name)),
        tools: Object.freeze(clocks.filter(tool => request.tools?.some(item => item.name === tool.name && !item.deferLoading))
          .map(tool => tool.name)),
        deferredTools: Object.freeze(clocks.filter(tool => request.tools?.some(item => item.name === tool.name && item.deferLoading) &&
          declared(request, tool.name)).map(tool => tool.name)),
      })
      return { commit, settle, projection, previousWire, request: { ...request, messages: projected.messages } }
    },
  }
  // DSH checks conflicts and validates allow lists against the unscoped
  // definitions. Model declarations and execution always use the agent view.
  const available = agent => agent === undefined || enabled(agent)
  ctx.tools.include({
    getAll: agent => available(agent) ? tools : [],
    get: (id, agent) => available(agent) ? tools.find(tool => tool.name === id) : undefined,
  })
  ctx.inject(['commands', 'agents', 'llm'], child => {
    child.commands.register(recoveryCommand(config, primary, agent => find(agent)?.time, pending, enabled, child.agents))
    try {
      child.commands.register(toggleCommand(config, runtime, previous, child.llm))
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
    clockScopes.clear()
    carriedTurns.clear()
    clock.dispose()
  })
}
