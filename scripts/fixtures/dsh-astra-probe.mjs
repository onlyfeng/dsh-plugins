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

async function verify(ctx, { sessionId, recover, limits, toggle, concurrency, staleExit, http2, exerciseSettings }) {
  // Some rc.2 installs predate Astra in pi-ai's built-in model list.
  // Gate only on catalog membership, never on our own injected effort.
  if (exerciseSettings && (await ctx.llm.listModels('openai')).some(item => item.id === route.model)) {
    const inherited = { ...selection, provider: 'openai' }
    const handle = await ctx.agents.create({
      sessionId: randomUUID(), meta: { cwd: process.cwd() }, agentOptions: inherited,
    })
    try {
      await run(ctx, handle.agent, 'inherited persistent')
      handle.agent.model.select({ ...inherited, reasoningEffort: 'medium' })
      await run(ctx, handle.agent, 'inherited ordinary')
    } finally { await handle.dispose() }
  } else if (exerciseSettings) console.log('No inherited Astra catalog entry')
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
    const idle = waitIdle(ctx, agent)
    agent.followup(message('rejection'))
    await idle
    const reason = (await agent.session.readEvents()).findLast(e => e.type === 'turn/end').data.reason
    assert.equal(reason.kind, 'error')
    assert.match(reason.error.message, /Unsupported reasoning effort[\s\S]*Astra Persistent requires/)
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
