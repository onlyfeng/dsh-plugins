// Loaded only by verify-astra-profile.mjs in a disposable DSH home.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

export const name = 'verify-astra'
export const inject = ['llm', 'sessions', 'agents', 'commands', 'tools']
const route = { provider: 'example', model: 'gpt-6.3-astra' }
const selection = { ...route, reasoningEffort: 'persistent' }
const levels = ['low', 'medium', 'high', 'xhigh', 'max']
const message = text => ({ role: 'user', id: randomUUID(), source: { kind: 'user' }, content: [{ type: 'text', text }] })

function waitIdle(ctx, agent) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for idle')), 15000)
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') { clearTimeout(timer); dispose(); resolve() }
    }, { global: true })
  })
}

async function run(ctx, agent, text) {
  const idle = waitIdle(ctx, agent)
  agent.followup(message(text))
  await idle
  const events = await agent.session.readEvents()
  const reason = events.findLast(event => event.type === 'turn/end').data.reason
  assert.equal(reason.kind, 'completed', JSON.stringify(reason))
  return events
}

async function rejected(ctx, agent, text) {
  const idle = waitIdle(ctx, agent)
  agent.followup(message(text))
  await idle
  const events = await agent.session.readEvents()
  const reason = events.findLast(event => event.type === 'turn/end').data.reason
  assert.equal(reason.kind, 'error')
  return reason.error.message
}

async function checkReplay(ctx, path, native = false) {
  const prefix = native ? 'probe native ' : 'probe '
  const handle = await ctx.agents.create({
    sessionId: randomUUID(), meta: { cwd: process.cwd() }, agentOptions: { ...path, reasoningEffort: 'high' },
  })
  try {
    const { agent } = handle
    const select = reasoningEffort => agent.model.select({ ...path, reasoningEffort })
    const toggle = async () => {
      const { result } = await ctx.commands.execute(agent, '/persistent', [], AbortSignal.timeout(5000))
      assert.equal(result.kind, 'success', result.text)
    }
    await run(ctx, agent, prefix + 'ordinary')
    if (!native) {
      select('low')
      assert.match(await rejected(ctx, agent, 'probe failed'), /Rejected ordinary/)
      select('max')
    }
    await toggle()
    const events = await run(ctx, agent, prefix + 'switch')
    assert.equal(events.filter(e => e.type === 'tool/call').length, 1)
    assert.equal(events.filter(e => e.type === 'llm/retry').length, 1)
    assert.doesNotMatch(JSON.stringify(agent.session.deriveMessages()), /<persistent_mode>|dsh_task_clock_configuration_update/)
    await toggle()
    assert.equal(agent.model.current().reasoningEffort, native ? 'high' : 'max')
    await run(ctx, agent, prefix + 'return')
  } finally { await handle.dispose() }
}

async function checkAcrossTurns(ctx, path, prefix) {
  for (const [kind, delay] of [['same', 0], ['changed', 1000]]) {
    const handle = await ctx.agents.create({
      sessionId: randomUUID(), meta: { cwd: process.cwd() }, agentOptions: { ...path, reasoningEffort: 'persistent' },
    })
    const { agent } = handle
    const now = Date.now
    let at = now()
    const label = `probe ${prefix}carry ${kind}`
    try {
      // DSH records step/start with Date.now(). Hold it still to exercise equal deadlines deterministically.
      Date.now = () => at
      const first = await run(ctx, agent, label + ' first')
      at += delay
      const second = await run(ctx, agent, label + ' second')
      assert.deepEqual(second.filter(e => e.type === 'turn/end').map(e => e.data.reason.kind), ['completed', 'completed'])
      const toolEvents = events => events.filter(e => e.type === 'tool/call' || e.type === 'tool/result')
      const invoked = toolEvents(first)
      assert.deepEqual(invoked.map(e => e.type), ['tool/call', 'tool/result'])
      assert.equal(invoked[0].data.name, 'clock_curr_time')
      assert.deepEqual(toolEvents(second), invoked)
      assert.ok(await ctx.sessions.flush(agent.session))
      const injected = /persistent_mode|current_time_reminder|dsh_task_clock_configuration_update|This replaces the previous task deadline/
      assert.doesNotMatch(JSON.stringify(await agent.session.readEvents()), injected)
      assert.doesNotMatch(JSON.stringify(agent.session.deriveMessages()), injected)
    } finally { Date.now = now; await handle.dispose() }
  }
}

// Each arm gets its own session, but identical messages and tool call IDs.
async function comparePrefixes(ctx, path, { label, arms, seed }) {
  const settings = ctx.get('settings')
  const setStable = astraConfigurationUpdate => settings.update('task-clock', { astraConfigurationUpdate },
    settings.describe().find(item => item.ns === 'task-clock').revision)
  for (const arm of arms) {
    const handle = await ctx.agents.create({
      sessionId: randomUUID(), meta: { cwd: process.cwd() }, agentOptions: { ...path, reasoningEffort: 'high' },
    })
    try {
      const { agent } = handle
      if (arm === 'standard') await setStable(false)
      if (seed) await run(ctx, agent, 'probe ' + label + ' seed')
      await run(ctx, agent, 'probe ' + label + ' warm')
      if (arm !== 'ordinary') agent.model.select({ ...path, reasoningEffort: 'persistent' })
      const events = await run(ctx, agent, 'probe ' + label + ' compare')
      const calls = events.filter(e => e.type === 'tool/call').map(e => e.data.name)
      assert.deepEqual(calls, arm === 'ordinary' ? [] : ['clock_curr_time'])
    } finally {
      await handle.dispose()
      if (arm === 'standard') await setStable(true)
    }
  }
}

// Dispatch an identical copy first, then change one historical message via
// the same adapter path. The final step sees the original stored history.
async function checkRewrite(ctx, path) {
  const handle = await ctx.agents.create({
    sessionId: randomUUID(), meta: { cwd: process.cwd() }, agentOptions: { ...path, reasoningEffort: 'high' },
  })
  const { agent } = handle
  let step = 0
  const off = ctx.on('llm/stream', async function* (options, next) {
    if (options.sessionId !== agent.session.id || options.purpose || options.reasoningEffort !== 'persistent') return yield* next()
    step++
    if (step !== 2 && step !== 3) return yield* next()
    const original = options.messages
    const at = original.findIndex(item => item.role === 'user' && item.content[0]?.text === 'probe rewrite warm')
    assert.ok(at >= 0)
    const copy = structuredClone(original[at])
    if (step === 3) copy.content[0].text = 'probe rewrite edit'
    // DSH freezes the middleware arguments. Dispatch a copy via the same
    // registered adapter, preserving the admitted session and step signal.
    const adapter = ctx.llm.adapters.get(path.provider).adapter
    const prepared = await adapter.prepareCall(path.provider, path.model, options.signal)
    yield* prepared.stream({ ...options, messages: original.with(at, copy) })
  })
  try {
    await run(ctx, agent, 'probe rewrite warm')
    agent.model.select({ ...path, reasoningEffort: 'persistent' })
    const events = await run(ctx, agent, 'probe rewrite')
    assert.equal(step, 4)
    assert.deepEqual(events.filter(e => e.type === 'tool/call').map(e => e.data.name), Array(3).fill('clock_curr_time'))
    assert.doesNotMatch(JSON.stringify(agent.session.deriveMessages()), /probe rewrite edit/)
  } finally { off(); await handle.dispose() }
}

async function checkDeferredToolWire(ctx, path, prefix) {
  const handle = await ctx.agents.create({
    sessionId: randomUUID(), meta: { cwd: process.cwd() }, agentOptions: { ...path, reasoningEffort: 'persistent' },
  })
  const { agent } = handle
  const prompt = `probe ${prefix}deferred tool wire`
  const tool = { name: 'fixture_deferred_external', description: 'External fixture tool',
    parameters: { type: 'object', properties: {}, additionalProperties: false }, deferLoading: true }
  const change = type => ({ role: 'developer', id: randomUUID(), source: { kind: 'tool-registry' },
    content: [{ type, toolName: tool.name }] })
  const add = change('tool-addition'), remove = change('tool-removal')
  let sent = 0, previous, originalShape
  const off = ctx.on('llm/stream', async function* (options, next) {
    if (options.sessionId !== agent.session.id || options.purpose || options.reasoningEffort !== 'persistent') return yield* next()
    sent++
    const original = options.messages
    const user = original.findIndex(item => item.role === 'user' && item.content[0]?.text === prompt)
    assert.ok(user >= 0)
    const messages = original.toSpliced(user + 1, 0, add)
    if (sent > 1) {
      // Keep the removal at the first tool result, so the third request also appends to the second.
      const firstResult = original.findIndex(item => item.role === 'tool')
      assert.ok(firstResult > user)
      messages.splice(firstResult + 2, 0, remove)
      assert.ok(messages.length > previous.length)
      assert.deepEqual(messages.slice(0, previous.length), previous)
    }
    const tools = [...options.tools, tool]
    const shape = { system: options.system, tools }
    if (sent === 1) originalShape = shape
    else assert.deepEqual(shape, originalShape)
    previous = messages
    const adapter = ctx.llm.adapters.get(path.provider).adapter
    const prepared = await adapter.prepareCall(path.provider, path.model, options.signal)
    yield* prepared.stream({ ...options, messages, tools })
  })
  try {
    const events = await run(ctx, agent, prompt)
    assert.equal(sent, 3)
    assert.deepEqual(events.filter(e => e.type === 'tool/call').map(e => e.data.name), ['clock_curr_time', 'clock_curr_time'])
    assert.equal(events.filter(e => e.type === 'tool/result').length, 2)
    assert.ok(!events.some(e => e.type === 'llm/retry'))
    assert.doesNotMatch(JSON.stringify(agent.session.deriveMessages()), /fixture_deferred_external|dsh_task_clock_reminder/)
  } finally { off(); await handle.dispose() }
}

async function switchCheck(ctx, boundaries, prefixTrials, wireFork) {
  const path = { ...route, provider: 'transition' }
  if (wireFork) await checkDeferredToolWire(ctx, path, '')
  if (boundaries) {
    for (const trial of prefixTrials) if (!trial.native) await comparePrefixes(ctx, path, trial)
    await checkRewrite(ctx, path)
  }
  await checkReplay(ctx, path)
  const implicit = await ctx.agents.create({
    sessionId: randomUUID(), meta: { cwd: process.cwd() }, agentOptions: path,
  })
  try {
    const { agent } = implicit
    await run(ctx, agent, 'probe implicit')
    agent.model.select({ ...path, reasoningEffort: 'persistent' })
    await run(ctx, agent, 'probe implicit switch')
  } finally { await implicit.dispose() }

  const fresh = await ctx.agents.create({
    sessionId: randomUUID(), meta: { cwd: process.cwd() }, agentOptions: { ...path, reasoningEffort: 'persistent' },
  })
  try {
    const { agent } = fresh
    assert.match(await rejected(ctx, agent, 'probe rejected'), /Unsupported reasoning effort[\s\S]*disable astraConfigurationUpdate/)
    if (boundaries) {
      const error = await rejected(ctx, agent, 'probe indexed refusal')
      assert.match(error, /input\[\d+\]\.reasoning\.effort[\s\S]*disable astraConfigurationUpdate/)
    }
    assert.equal(agent.model.current().reasoningEffort, 'persistent')
    let lift
    const off = ctx.on('session/event', (session, event) => {
      if (session === agent.session && event.type === 'tool/call' && !lift) {
        lift = agent.ctx.tools.restrict({ allow: ['clock_curr_time'] })
      }
    }, { global: true })
    try {
      await run(ctx, agent, 'probe restrict')
      assert.ok(lift)
      assert.equal(ctx.tools.get('clock_sleep', agent), undefined)
    } finally { off(); lift?.() }
  } finally { await fresh.dispose() }

  // The loop has already prepared this step when the llm/stream middleware runs.
  // Toggle in both directions between preparation and the adapter's payload hook.
  const hot = await ctx.agents.create({
    sessionId: randomUUID(), meta: { cwd: process.cwd() }, agentOptions: { ...path, reasoningEffort: 'persistent' },
  })
  const settings = ctx.get('settings')
  let sent = 0
  const off = ctx.on('llm/stream', async function* (options, next) {
    if (options.sessionId === hot.agent.session.id && !options.purpose) {
      sent++
      if (sent <= 2) await settings.update('task-clock', { astraConfigurationUpdate: sent === 2 },
        settings.describe().find(item => item.ns === 'task-clock').revision)
    }
    return yield* next()
  })
  try {
    await run(ctx, hot.agent, 'probe hot')
    assert.equal(sent, 3)
  } finally { off(); await hot.dispose() }
}

function assertFreshHeader(events) {
  const start = events.findLastIndex(e => e.type === 'step/start')
  const input = events.findLastIndex(e => e.type === 'user/message' && e.data.source?.kind === 'user')
  const header = events.findLastIndex(e => e.type === 'request/header')
  assert.ok(start >= 0 && input > start && header > input)
  assert.equal(events[header].data.header.config.reasoningEffort, 'persistent')
}

async function interrupt(ctx, agent, action) {
  const idle = waitIdle(ctx, agent)
  const dispose = ctx.on('session/event', (session, event) => {
    if (session !== agent.session || event.type !== 'tool/call' || event.data.name !== 'clock_sleep') return
    dispose()
    setTimeout(() => {
      if (action === 'stop') agent.cancel({ kind: 'user' })
      else if (action === 'followup') agent.followup(message('next task'))
      else agent.steer(message('new input'))
    }, 50)
  }, { global: true })
  agent.followup(message('wait for ' + action))
  await idle
  const events = await agent.session.readEvents()
  const reason = events.findLast(e => e.type === 'turn/end').data.reason
  assert.equal(reason.kind, action === 'stop' ? 'aborted' : 'completed')
  if (action === 'steer') {
    const result = events.findLast(e => e.type === 'tool/result').data.message
    assert.equal(JSON.parse(result.content[0].text).reason, 'input')
    assertFreshHeader(events)
  }
  if (action === 'followup') {
    const results = events.filter(e => e.type === 'tool/result').slice(-2)
    assert.deepEqual(results.map(e => JSON.parse(e.data.message.content[0].text).reason), ['input', 'elapsed'])
    assertFreshHeader(events)
  }
}

async function retryCheck(ctx) {
  for (const mode of ['exhaust', 'cancel', 'off']) {
    const provider = mode === 'off' ? 'noRetry' : 'second'
    const handle = await ctx.agents.create({
      sessionId: randomUUID(), meta: { cwd: process.cwd() }, agentOptions: { ...selection, provider },
    })
    const { agent } = handle
    const dispose = ctx.on('session/event', (session, event) => {
      if (mode === 'cancel' && session === agent.session && event.type === 'llm/retry') {
        agent.cancel({ kind: 'user' })
      }
    }, { global: true })
    try {
      const idle = waitIdle(ctx, agent)
      agent.followup(message(mode))
      await idle
      const events = await agent.session.readEvents()
      const reason = events.findLast(e => e.type === 'turn/end').data.reason
      const retries = events.filter(e => e.type === 'llm/retry')
      assert.deepEqual(retries.map(e => e.data.failure.code), mode === 'off' ? [] : ['TRANSPORT'])
      assert.equal(events.filter(e => e.type === 'llm/retry-started').length, mode === 'exhaust' ? 1 : 0)
      assert.equal(reason.kind, mode === 'cancel' ? 'aborted' : 'error')
      if (mode === 'cancel') assert.equal(reason.reason.kind, 'user')
      else assert.equal(reason.error.code, 'TRANSPORT')
      assert.ok(!events.some(e => e.type === 'tool/call'))
    } finally { dispose(); await handle.dispose() }
  }
}

async function settingsCheck(ctx) {
  const settings = ctx.get('settings')
  const enabled = async (provider, model = route.model) =>
    (await ctx.llm.resolveModelInfo(provider, model)).reasoning.efforts.some(level => level.id === 'persistent')
  const modes = async () => Promise.all([
    enabled(route.provider), enabled(route.provider, route.model + '-fast'), enabled('second'),
    enabled('incompatible'), enabled('legacy'),
  ])
  const descriptor = () => settings.describe().find(item => item.ns === 'task-clock')
  const save = async patch => {
    await settings.update('task-clock', patch, descriptor().revision)
    await [...ctx.get('loader').entries()].find(entry => entry.options.id === 'task-clock').fiber.await()
  }
  const original = descriptor().revision
  assert.deepEqual(await modes(), [true, true, true, false, false])
  const automatic = await ctx.llm.resolveModelInfo(route.provider, route.model)
  await save({ astraClock: 'off' })
  assert.deepEqual(await modes(), [false, false, false, false, false])
  const originalModel = await ctx.llm.resolveModelInfo(route.provider, route.model)
  assert.equal(automatic.reasoning.defaultEffort, originalModel.reasoning.defaultEffort)
  assert.equal(ctx.tools.get('task_clock_now'), undefined)
  assert.equal(ctx.tools.get('clock_curr_time'), undefined)
  await save({ provider: route.provider })
  assert.equal(ctx.tools.get('task_clock_now'), undefined)
  await save({ model: route.model })
  assert.ok(ctx.tools.get('task_clock_now'))
  await save({ astraClock: 'auto' })
  assert.deepEqual(await modes(), [true, true, true, false, false])
  const beforeSave = await ctx.llm.resolveModelInfo('second', route.model)
  await save({ provider: 'second', model: route.model, astraClock: 'local', useModelDefault: true })
  const afterSave = await ctx.llm.resolveModelInfo('second', route.model)
  assert.equal(beforeSave.reasoning.defaultEffort, afterSave.reasoning.defaultEffort)
  assert.deepEqual(await modes(), [false, false, true, false, false])
  await assert.rejects(settings.update('task-clock', { astraClock: 'auto' }, original))
  await save({ astraClock: 'auto' })
  assert.deepEqual(await modes(), [true, true, true, false, false])
  await save({ astraClock: 'off' })
  assert.deepEqual(await modes(), [false, false, false, false, false])
  assert.ok(ctx.tools.get('task_clock_now'))
  assert.equal(ctx.tools.get('clock_curr_time'), undefined)
  await save({ astraClock: 'auto' })
  assert.deepEqual(await modes(), [true, true, true, false, false])
  assert.equal(ctx.tools.get('task_clock_now'), undefined)
  assert.ok(ctx.tools.get('clock_curr_time'))
  await save({ ...route, astraClock: 'local', legacyProvider: 'legacy', useModelDefault: false })
  assert.deepEqual(await modes(), [true, false, false, false, false])
}

// Model a summary of another tool registry's history. An external tool can
// reuse a clock name, while the other clock still belongs to this plugin.
async function checkSummaryTools(ctx, provider, model, label, boundaries) {
  const parameters = { type: 'object', properties: {}, additionalProperties: false }
  const base = { name: 'read_file', description: 'Read a file', parameters }
  const read = ctx.tools.get('clock_curr_time')
  const external = boundaries ? { name: read.name, description: read.description,
    parameters: { ...parameters, properties: { source: { type: 'string' } } } }
    : { name: 'clock_curr_time', description: 'external', parameters }
  const { name, description, parameters: sleepParameters } = ctx.tools.get('clock_sleep')
  const additions = [external, { name, description, parameters: sleepParameters }]
  const update = { role: 'developer', id: randomUUID(), source: { kind: 'tool-registry' },
    content: additions.map(tool => ({ type: 'tool-addition', toolName: tool.name })) }
  const stream = ctx.llm.stream({
    provider, model, sessionId: randomUUID(), purpose: 'compaction', reasoningEffort: 'high',
    messages: [message('summary source'), update, message('probe ' + label)],
    tools: [base, ...additions], toolHistory: { tools: [base], updates: [{ messageId: update.id, additions }] },
  })
  for await (const chunk of stream) {
    if (chunk.type === 'finish') assert.equal(chunk.reason.kind, 'stop', JSON.stringify(chunk.reason))
  }
}

// Agent registrations take precedence over a global tool of the same name.
// The second override deliberately has the exact same public schema.
async function checkOverrides(ctx, provider, prefix) {
  for (const name of ['clock_curr_time', 'clock_sleep']) {
    const handle = await ctx.agents.create({
      sessionId: randomUUID(), meta: { cwd: process.cwd() }, agentOptions: { ...selection, provider },
    })
    try {
      const { agent } = handle
      const clock = ctx.tools.get(name, agent)
      const other = { ...clock, execute: async () => 'external' }
      if (name === 'clock_curr_time') other.description = 'External inventory lookup'
      const remove = agent.ctx.tools.register(other)
      try {
        assert.equal(ctx.tools.get(name, agent), other)
        await run(ctx, agent, 'probe ' + prefix + 'override ' + name)
      } finally { remove() }
    } finally { await handle.dispose() }
  }
}

// The adapter completes, but middleware rejects that response. The retry
// supplies its own message without dispatching a second provider request.
async function checkOrdinaryRetry(ctx) {
  const path = { ...route, provider: 'transition' }
  const handle = await ctx.agents.create({
    sessionId: randomUUID(), meta: { cwd: process.cwd() }, agentOptions: { ...path, reasoningEffort: 'high' },
  })
  const { agent } = handle
  let attempts = 0
  const dispose = ctx.on('llm/stream', async function* (options, next) {
    if (options.sessionId !== agent.session.id || options.purpose || options.reasoningEffort !== 'low') return yield* next()
    if (++attempts === 1) {
      const chunks = await Array.fromAsync(next())
      assert.equal(chunks.at(-1).reason.kind, 'stop')
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TRANSPORT', message: 'Retry fixture' } } }
    } else {
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Local recovery' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  })
  try {
    await run(ctx, agent, 'probe middleware high')
    agent.model.select({ ...path, reasoningEffort: 'low' })
    const events = await run(ctx, agent, 'probe middleware attempt')
    assert.equal(attempts, 2)
    assert.equal(events.filter(e => e.type === 'assistant/attempt').length, 1)
    agent.model.select({ ...path, reasoningEffort: 'persistent' })
    await run(ctx, agent, 'probe middleware switch')
  } finally { dispose(); await handle.dispose() }
}

async function checkStableBoundaries(ctx) {
  const path = { ...selection, provider: 'transition' }
  const handle = await ctx.agents.create({
    sessionId: randomUUID(), meta: { cwd: process.cwd() }, agentOptions: path,
  })
  const adapter = ctx.llm.adapters.get(path.provider).adapter
  const pi = adapter.config.profiles().get(path.provider).piProvider
  const model = pi.getModels().find(item => item.id === path.model)
  const compat = Object.getOwnPropertyDescriptor(model, 'compat')
  const serialize = pi.streamSimple
  let invalidate = false, checked = false
  // Exercise the actual pi-ai payload hook before it attempts HTTP.
  pi.streamSimple = function (model, context, options) {
    if (!invalidate) return serialize.call(this, model, context, options)
    invalidate = false
    return serialize.call(this, model, context, { ...options,
      onPayload: (body, target) => options.onPayload({ ...body, truncation: 'auto' }, target),
    })
  }
  const off = ctx.on('llm/stream', async function* (options, next) {
    if (options.sessionId !== handle.agent.session.id || options.purpose) return yield* next()
    assert.equal(checked, false)
    const prepare = () => adapter.prepareCall(path.provider, path.model, options.signal)
    const held = (await prepare()).stream(options)
    model.compat = { ...model.compat, supportsAdditionalTools: model.compat?.supportsAdditionalTools !== true }
    await assert.rejects(Array.fromAsync(held), /route changed/i)
    const fresh = await prepare()
    invalidate = true
    const failed = await Array.fromAsync(fresh.stream(options))
    assert.equal(failed.at(-1)?.reason?.kind, 'error')
    assert.match(failed.at(-1).reason.failure.message, /automatic truncation/i)
    assert.equal(invalidate, false)
    assert.ok(options.tools.some(tool => tool.name === 'clock_sleep'))
    checked = true
    yield* fresh.stream({ ...options, tools: options.tools.filter(tool => tool.name !== 'clock_sleep') })
  })
  try {
    await run(ctx, handle.agent, 'probe stable boundaries')
    assert.equal(checked, true)
  } finally {
    off()
    pi.streamSimple = serialize
    if (compat) Object.defineProperty(model, 'compat', compat)
    else delete model.compat
    await handle.dispose()
  }
}

async function verify(ctx, { sessionId, recover, limits, toggle, concurrency, staleExit, http2, stable, scopedTools, overrides, boundaries, exerciseSettings, prefixTrials, acrossTurns, wireFork }) {
  if (exerciseSettings && acrossTurns) await checkAcrossTurns(ctx, { ...route, provider: 'transition' }, '')
  if (boundaries && exerciseSettings && stable) await checkStableBoundaries(ctx)
  if (exerciseSettings && overrides) await checkOverrides(ctx, 'transition', '')
  if (exerciseSettings && overrides && stable) await checkOrdinaryRetry(ctx)
  if (exerciseSettings && scopedTools) await checkSummaryTools(ctx, 'transition', route.model + '-fast', 'summary tools', boundaries)
  // Some rc.2 installs predate Astra in pi-ai's built-in model list.
  // Gate only on catalog membership, never on our own injected effort.
  if (exerciseSettings && (await ctx.llm.listModels('openai')).some(item => item.id === route.model)) {
    const inherited = { ...selection, provider: 'openai' }
    if (acrossTurns) await checkAcrossTurns(ctx, inherited, 'native ')
    if (overrides) await checkOverrides(ctx, inherited.provider, 'native ')
    if (scopedTools) await checkSummaryTools(ctx, inherited.provider, inherited.model, 'native summary tools', boundaries)
    if (stable && boundaries) {
      for (const trial of prefixTrials) if (trial.native) await comparePrefixes(ctx, inherited, trial)
    }
    if (wireFork) await checkDeferredToolWire(ctx, inherited, 'native ')
    if (stable) await checkReplay(ctx, { ...route, provider: 'openai' }, true)
    const handle = await ctx.agents.create({
      sessionId: randomUUID(), meta: { cwd: process.cwd() }, agentOptions: inherited,
    })
    try {
      if (stable) {
        const { agent } = handle
        agent.model.select({ ...inherited, reasoningEffort: 'high' })
        await run(ctx, agent, 'inherited ordinary prefix')
        agent.model.select(inherited)
        const lift = agent.ctx.tools.restrict({ allow: ['clock_curr_time'] })
        let active = true
        const off = ctx.on('session/event', (session, event) => {
          if (session !== agent.session || event.type !== 'tool/call' || event.data.name !== 'clock_curr_time') return
          release()
        }, { global: true })
        const release = () => { if (active) { active = false; off(); lift() } }
        try {
          await run(ctx, agent, 'inherited persistent with dynamic tool activation')
          const events = await agent.session.readEvents()
          assert.deepEqual(events.filter(event => event.type === 'tool/call').map(event => event.data.name),
            ['clock_curr_time', 'clock_sleep'])
          // A native deferred activation can be present in an auxiliary prefix.
          // Its declaration and the block referring to it have to leave together.
          const messages = agent.session.deriveMessages()
          const tools = agent.session.requestHeader().tools
          // DSH can route summarization to a different model with the original tools.
          for (const target of [inherited, { provider: 'transition', model: 'other' }]) {
            for await (const chunk of ctx.llm.stream({
              ...target, purpose: 'compaction', sessionId: agent.session.id,
              messages: target === inherited ? messages : [...messages, message('probe compaction')],
              toolHistory: agent.session.toolHistory(), tools,
            })) {
              if (chunk.type === 'finish') assert.equal(chunk.reason.kind, 'stop', JSON.stringify(chunk.reason))
            }
          }
        } finally { release() }
      } else await run(ctx, handle.agent, 'inherited persistent')
      handle.agent.model.select({ ...inherited, reasoningEffort: 'medium' })
      await run(ctx, handle.agent, 'inherited ordinary')
    } finally { await handle.dispose() }
  } else if (exerciseSettings) console.log('No inherited Astra catalog entry')
  if (exerciseSettings && stable) await switchCheck(ctx, boundaries, prefixTrials, wireFork)
  if (exerciseSettings && http2) await retryCheck(ctx)
  if (exerciseSettings) await settingsCheck(ctx)
  const info = await ctx.llm.resolveModelInfo(route.provider, route.model)
  assert.deepEqual(info.reasoning.efforts.map(level => level.id), [...levels, 'persistent'])
  assert.equal(info.reasoning.defaultEffort, 'medium')
  const controller = ctx.get('modelController')
  if (controller) {
    const catalog = await controller.catalog()
    const group = catalog.groups.find(item => item.id === route.provider)
    const model = group.models.find(item => item.id === route.model)
    assert.deepEqual(model.reasoning.efforts.map(level => level.id), [...levels, 'persistent'])
  }
  const other = await ctx.llm.resolveModelInfo(route.provider, 'other')
  assert.deepEqual(other.reasoning.efforts.map(level => level.id), levels)
  const command = async (agent, line) => (await ctx.commands.execute(agent, line, [], AbortSignal.timeout(5000))).result
  const create = (id, options = selection, meta = {}) => ctx.agents.create({
    sessionId: id, meta: { cwd: process.cwd(), ...meta }, agentOptions: options,
  })
  if (recover) {
    const handle = await ctx.agents.resume({ resumeSessionId: sessionId })
    try {
      const { agent } = handle
      const status = await command(agent, '/astra')
      assert.match(status.text, /\/astra recover/)
      if (limits) assert.match(status.text, /固定上限/)
      const idle = waitIdle(ctx, agent)
      const result = await command(agent, '/astra recover')
      assert.equal(result.kind, 'success', result.text)
      await idle
      assert.equal((await command(agent, '/astra recover')).kind, 'error')
      assertFreshHeader(await run(ctx, agent, 'independent'))
      if (toggle) {
        assert.equal((await command(agent, '/persistent')).kind, 'success')
        assert.equal(agent.model.current().reasoningEffort, 'medium')
        const settings = ctx.get('settings')
        await settings.update('task-clock', { astraClock: 'auto' },
          settings.describe().find(item => item.ns === 'task-clock').revision)
        const partial = { provider: 'partial', model: route.model }
        const info = await ctx.llm.resolveModelInfo(partial.provider, partial.model)
        assert.deepEqual(info.reasoning.efforts.map(level => level.id), ['low', 'high', 'persistent'])
        const other = await create(randomUUID(), { ...partial, reasoningEffort: 'low' })
        try {
          const parent = other.agent
          assert.equal((await command(parent, '/persistent')).kind, 'success')
          assertFreshHeader(await run(ctx, parent, 'partial catalog'))
          const side = await create(randomUUID(), parent.model.current(), { origin: 'side', parentSession: parent.session.id })
          try {
            assert.equal((await command(side.agent, '/persistent')).kind, 'error')
            await run(ctx, side.agent, 'ordinary side request')
            side.agent.model.select({ ...partial, reasoningEffort: 'low' })
            await run(ctx, side.agent, 'explicit side effort')
          } finally { await side.dispose() }
          if (staleExit) {
            await settings.update('task-clock', { astraClock: 'local' },
              settings.describe().find(item => item.ns === 'task-clock').revision)
            const removed = await ctx.llm.resolveModelInfo(partial.provider, partial.model)
            assert.deepEqual(removed.reasoning.efforts.map(level => level.id), ['low', 'high'])
          }
          assert.equal((await command(parent, '/persistent')).kind, 'success')
          assert.equal(parent.model.current().reasoningEffort, 'low')
          if (staleExit) assert.equal((await command(parent, '/persistent')).kind, 'error')
          await run(ctx, parent, 'restored fixed effort')
          assert.equal(agent.model.current().reasoningEffort, 'medium')
        } finally { await other.dispose() }
      }
    } finally { await handle.dispose() }
    return
  }
  const main = await create(randomUUID())
  try {
    const { agent } = main
    const events = await run(ctx, agent, 'read and wait')
    if (concurrency) {
      const retries = events.filter(event => event.type === 'llm/retry')
      const codes = http2 ? ['RATE_LIMIT', 'TRANSPORT'] : ['RATE_LIMIT']
      assert.deepEqual(retries.map(event => event.data.failure.code), codes)
      assert.equal(events.filter(event => event.type === 'llm/retry-started').length, codes.length)
    }
    const results = events.filter(event => event.type === 'tool/result').map(event => event.data.message)
    assert.deepEqual(events.filter(e => e.type === 'tool/call').map(e => e.data.name), ['clock_curr_time', 'clock_sleep'])
    assert.equal(results.length, 2)
    const [now, wait] = results.map(m => JSON.parse(m.content[0].text))
    assert.equal(wait.reason, 'elapsed')
    assert.equal(wait.deadline, now.deadline)
    assert.doesNotMatch(JSON.stringify(agent.session.deriveMessages()), /<persistent_mode>|<current_time_reminder>/)
    for (const effort of [...levels, undefined]) {
      agent.model.select({ ...route, ...(effort ? { reasoningEffort: effort } : {}) })
      assert.equal(ctx.tools.get('clock_sleep', agent), undefined)
      await run(ctx, agent, 'ordinary ' + effort)
    }
    const child = await create(randomUUID(), selection, { origin: 'subagent', parentSession: agent.session.id, delegationDepth: 1 })
    try {
      assert.equal(ctx.tools.get('clock_sleep', child.agent), undefined)
      await run(ctx, child.agent, 'child')
    } finally { await child.dispose() }
    agent.model.select({ provider: 'legacy', model: route.model })
    await run(ctx, agent, 'legacy')
    for (const purpose of ['session-title', 'compaction']) {
      const options = { ...selection, purpose, sessionId: agent.session.id, messages: [message(purpose)] }
      for await (const chunk of ctx.llm.stream(options)) {
        if (chunk.type === 'finish') assert.equal(chunk.reason.kind, 'stop')
      }
    }
    agent.model.select(selection)
    await interrupt(ctx, agent, 'steer')
    await interrupt(ctx, agent, 'stop')
    assert.equal((await command(agent, '/astra recover')).kind, 'error')
    // The first turn already used a clock. This request must stay on the
    // standard protocol even when the experimental setting is enabled.
    const diagnostic = await rejected(ctx, agent, 'rejection')
    assert.match(diagnostic, /Unsupported reasoning effort[\s\S]*Astra Persistent requires/)
    assert.match(diagnostic, /select a fixed effort/)
    assert.equal(agent.model.current().reasoningEffort, 'persistent')

    // Both an agent allow list and a policy refusal must apply to the new tools.
    const lift = agent.ctx.tools.restrict({ allow: ['clock_curr_time'] })
    try {
      assert.equal(ctx.tools.get('clock_sleep', agent), undefined)
      await run(ctx, agent, 'only the clock reader is allowed')
    } finally { lift() }
    const allowAgain = ctx.on('tools/pre-execute', async (exec, next) => exec.name === 'clock_sleep'
      ? { kind: 'deny', reason: 'waiting denied by fixture' } : next(), { global: true, prepend: true })
    try {
      const restricted = await run(ctx, agent, 'waiting is denied')
      const refusal = restricted.findLast(e => e.type === 'tool/result').data.message
      assert.match(refusal.content[0].text, /waiting denied by fixture/)
    } finally { allowAgain() }
    await interrupt(ctx, agent, 'followup')
  } finally { await main.dispose() }

  if (limits) {
    const settings = ctx.get('settings')
    const setLimit = ms => settings.update('task-clock', { astraMaxDurationMs: ms },
      settings.describe().find(item => item.ns === 'task-clock').revision)
    await setLimit(1000)
    for (const scenario of ['sleep', 'retry']) {
      const handle = await create(randomUUID())
      try {
        const { agent } = handle
        const idle = waitIdle(ctx, agent)
        agent.followup(message('limit ' + scenario))
        await idle
        const events = await agent.session.readEvents()
        const reason = events.findLast(e => e.type === 'turn/end').data.reason
        if (scenario === 'sleep') {
          const result = events.findLast(e => e.type === 'tool/result').data.message
          assert.equal(JSON.parse(result.content[0].text).reason, 'deadline')
          assert.match(reason.error.message, /固定时限/)
        } else {
          assert.ok(events.some(e => e.type === 'llm/retry'))
          assert.ok(!events.some(e => e.type === 'llm/retry-started'))
          assert.equal(reason.kind, 'aborted')
          assert.match(reason.reason.reason, /固定时限/)
        }
      } finally { await handle.dispose() }
    }
    // The next process starts without a configured limit and must keep this one.
    await setLimit(60_000)
  }

  // End just after the request has reached the test server. Only this fixture
  // process is stopped. No time tool was called in the interrupted session.
  const { agent } = await create(sessionId)
  ctx.on('llm/stream', async function* (options, next) {
    if (options.sessionId !== sessionId) return yield* next()
    await ctx.sessions.flush(agent.session)
    for await (const chunk of next()) {
      if (chunk.type === 'finish' && chunk.reason.kind === 'stop') process.exit(74)
      yield chunk
    }
  })
  await run(ctx, agent, 'interrupt')
  throw new Error('The simulated crash did not run')
}

export function apply(ctx, config) {
  const exit = ctx.get('appExit')
  ctx.effect(() => ctx.get('appReady').onReady(() => {
    verify(ctx, config).then(() => { console.log('Astra recovery verified'); exit(0) }, error => {
      console.error(error)
      exit(1)
    })
  }))
}
