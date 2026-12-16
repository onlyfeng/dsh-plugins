import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createClock, createTools, maxSleepMs } from '../clock.js'
import { apply, Config } from '../index.js'

const target = { provider: 'fixture', model: 'long-task' }
const normal = { ...target, model: 'ordinary' }
const agentFor = model => ({ model: { current: () => model }, inbox: { nextStep: [] } })
const signal = new AbortController().signal

function host(config = Config(target)) {
  const events = {}
  const ctx = {
    effect(setup) { events.dispose = setup() },
    provide(key) { events.service = key },
    fiber: { restart() { events.restarted = true } },
    tools: {
      include(obj) { events.tools = obj },
      get(name, agent) { return events.tools.get(name, agent) },
    },
    systemPrompt: { section(obj) { events.prompt = obj.text } },
    on(event, callback) { events[event] = callback },
  }
  apply(ctx, config)
  return events
}

test('off waits for a complete generic route without registering tools or losing the legacy dependency', () => {
  for (const values of [{}, { provider: 'example' }, { model: 'example' }, { ...target, legacyProvider: 'old' }]) {
    const settings = Config({ ...values, astraClock: 'off' })
    const hooks = host(settings)
    assert.equal(hooks.service, 'astraClockReady')
    assert.equal(hooks.tools, undefined)
    assert.equal(hooks.prompt, undefined)
    Object.assign(settings, Config({ astraClock: 'auto' }))
    hooks['loader/volatile-update']()
    assert.equal(hooks.restarted, true)
  }
})

test('a live generic route change moves both tool visibility and prompts', () => {
  const config = Config(target)
  const hooks = host(config)
  assert.equal(hooks.service, 'astraClockReady')
  const before = agentFor(target), after = agentFor(normal)
  assert.equal(hooks.tools.getAll(before).length, 2)
  Object.assign(config, Config(normal))
  assert.equal(hooks.tools.getAll(before).length, 0)
  assert.equal(hooks.tools.getAll(after).length, 2)
  assert.equal(hooks.prompt({ agent: before, modelSelection: target, signal }), '')
  assert.match(hooks.prompt({ agent: after, modelSelection: normal, signal }), /task_clock_now/)
  hooks.dispose()
})

test('a live generic model or provider change interrupts waits and clears the former deadline', async () => {
  const config = Config(target)
  const hooks = host(config)
  const agent = agentFor(target)
  const [read, sleep] = hooks.tools.getAll(agent)
  let modelSelection = target
  agent.model.current = () => modelSelection
  for (const next of [normal, { ...normal, provider: 'other' }]) {
    const turn = { agent, modelSelection, signal }
    hooks.prompt(turn)
    const wait = sleep.execute({ duration_ms: 2000 }, turn)
    hooks['loader/volatile-update']()
    assert.ok(JSON.parse(await read.execute({}, turn)).deadline)
    Object.assign(config, Config(next))
    hooks['loader/volatile-update']()
    assert.equal(JSON.parse(await wait).status, 'interrupted')
    await assert.rejects(read.execute({}, turn), /inactive/)
    modelSelection = next
  }
  hooks.dispose()
})

test('per-agent and per-turn deadlines refresh once at the boundary', () => {
  let now = 0
  const clock = createClock(() => now)
  const a = {}, b = {}
  const first = clock.prepare(a, signal).deadline
  now = maxSleepMs - 1
  assert.equal(clock.prepare(a, signal).deadline, first)
  const other = clock.prepare(b, signal).deadline
  now++
  const refreshed = clock.prepare(a, signal).deadline
  assert.equal(Date.parse(refreshed), 3 * maxSleepMs)
  assert.equal(JSON.parse(clock.read(b)).deadline, other)
  now++
  assert.equal(clock.prepare(a, signal).deadline, refreshed)
  assert.notEqual(clock.prepare(a, new AbortController().signal).deadline, refreshed)
  clock.dispose()
  assert.throws(() => clock.read(b), /inactive/)
})

test('a wait ends promptly on new input, disposal or a turn change', async () => {
  const clock = createClock()
  const agent = agentFor(target)
  for (const interrupt of [() => clock.interrupt(agent), () => clock.finish(agent),
    () => clock.prepare(agent, new AbortController().signal), () => clock.dispose()]) {
    clock.prepare(agent, signal)
    const waiting = clock.sleep(agent, 2000, signal)
    interrupt()
    assert.equal(JSON.parse(await waiting).status, 'interrupted')
  }
  clock.prepare(agent, signal)
  assert.equal(JSON.parse(await clock.sleep(agent, 1, signal)).status, 'completed')
  agent.inbox.nextStep.push({})
  assert.equal(JSON.parse(await clock.sleep(agent, 2000, signal)).status, 'interrupted')
  for (const invalid of [0, -1, 2.5, maxSleepMs + 1]) {
    await assert.rejects(clock.sleep(agent, invalid, signal), /duration_ms/)
  }
})

test('scopes both tool discovery and lookup to the same provider and model', () => {
  const events = host(), agent = agentFor(target)
  const tools = events.tools.getAll(agent)
  assert.deepEqual(tools.map(t => t.name), ['task_clock_now', 'task_clock_sleep'])
  assert.equal(events.tools.get(tools[0].name, agent), tools[0])
  for (const model of [normal, { ...target, provider: 'other' }]) {
    const alternate = agentFor(model)
    assert.deepEqual(events.tools.getAll(alternate), [])
    assert.equal(events.tools.get(tools[0].name, alternate), undefined)
    assert.equal(events.prompt({ agent: alternate, modelSelection: model, signal }), '')
  }
  assert.equal(createTools(createClock(), 'other_clock')[1].name, 'other_clock_sleep')
  assert.throws(() => createTools(createClock(), 'bad prefix'))
})

test('generic guidance follows the exact declarations and web-only roots receive no clock snapshot', async () => {
  const hooks = host()
  const agent = agentFor(target)
  const turn = { agent, modelSelection: target, signal }
  const [read, sleep] = hooks.tools.getAll(agent)
  for (const tool of [read, sleep]) {
    const prompt = hooks.prompt({ ...turn, toolStep: { declares: entry => entry === tool } })
    assert.equal(prompt.includes(read.name), tool === read)
    assert.equal(prompt.includes(sleep.name), tool === sleep)
  }
  const decision = { kind: 'continue', messages: [] }
  hooks.tools.get = () => undefined
  assert.equal(hooks.prompt(turn), '')
  assert.equal(await hooks['agent/pre-step'](turn, () => decision), decision)
  await assert.rejects(read.execute({}, turn), /inactive/)
  hooks.dispose()
})

test('a program entry keeps the clock available to SDK calls without direct guidance or snapshots', async () => {
  const hooks = host()
  const agent = agentFor(target)
  const turn = { agent, modelSelection: target, signal }
  const [read, sleep] = hooks.tools.getAll(agent)
  const program = { name: 'run_code' }
  hooks.tools.get = name => name === program.name ? program : undefined
  const decision = { kind: 'enter', messages: [] }
  const step = hooks['agent/pre-step']
  assert.equal(hooks.prompt({ ...turn, toolStep: { declares: tool => tool === program } }), '')
  assert.equal(await step(turn, () => decision), decision)
  const deadline = JSON.parse(await read.execute({}, turn)).deadline
  assert.ok(deadline)
  assert.equal(await step(turn, () => decision), decision)
  assert.equal(JSON.parse(await read.execute({}, turn)).deadline, deadline)
  const waiting = sleep.execute({ duration_ms: 2000 }, turn)
  hooks['agent/inbox/inserted']({ agent })
  assert.equal(JSON.parse(await waiting).status, 'interrupted')
  await step({ ...turn, modelSelection: normal }, () => decision)
  await assert.rejects(read.execute({}, turn), /inactive/)
  hooks.dispose()
})

test('a normal turn clears state, snapshot never repeats the scoped instructions', async () => {
  const events = host(), agent = agentFor(target)
  const turn = { agent, modelSelection: target, signal }
  const step = events['agent/pre-step']
  const decision = { kind: 'continue', messages: [] }
  assert.match(events.prompt(turn), /task_clock_now/)
  const first = await step(turn, () => decision)
  assert.equal(first.messages.length, 1)
  assert.doesNotMatch(first.messages[0].content[0].text, /deadline|task_clock_now/)
  const read = events.tools.get('task_clock_now', agent)
  assert.ok(JSON.parse(await read.execute({}, turn)).deadline)
  assert.equal(await step({ ...turn, modelSelection: normal }, () => decision), decision)
  await assert.rejects(read.execute({}, turn), /inactive/)
  events.dispose()
})
