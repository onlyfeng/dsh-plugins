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

async function verify(ctx, { sessionId, recover }) {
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
      const idle = waitIdle(ctx, agent)
      const result = await command(agent, '/astra recover')
      assert.equal(result.kind, 'success', result.text)
      await idle
      assert.equal((await command(agent, '/astra recover')).kind, 'error')
      assertFreshHeader(await run(ctx, agent, 'independent'))
    } finally { await handle.dispose() }
    return
  }
  const main = await create(randomUUID())
  try {
    const { agent } = main
    const events = await run(ctx, agent, 'read and wait')
    const results = events.filter(event => event.type === 'tool/result').map(event => event.data.message)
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
