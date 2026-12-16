import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply, Config } from '../index.js'
import { decorate, isAstra, selected } from '../astra-adapter.js'
import { createClock, createTools, deadlineAt, maxSleepMs } from '../clock.js'

const config = { provider: 'example', model: 'gpt-6.3-astra', astraClock: 'local', legacyProvider: 'legacy' }
const normal = { provider: config.provider, model: config.model, reasoningEffort: 'medium' }
const active = { ...normal, reasoningEffort: 'persistent' }
const legacy = { provider: 'legacy', model: config.model, reasoningEffort: 'medium' }
const half = maxSleepMs
const day = 2 * half
const signal = new AbortController().signal
const levels = ['low', 'medium', 'high', 'xhigh', 'max']

function profiles(url = 'https://gateway.example/v1') {
  return new Map(['example', 'legacy'].map(provider => {
    const mapped = provider === 'legacy' ? { medium: 'disabled' } : Object.fromEntries(levels.map(x => [x, x]))
    const entry = { id: config.model, api: 'openai-responses', reasoning: true, thinkingLevelMap: mapped }
    const profile = {
      provider, api: entry.api, baseURL: url, piProvider: { getModels: () => [entry] },
      ...(provider === 'legacy' ? { reasoning: 'medium' } : {}),
    }
    return [provider, profile]
  }))
}

class FixtureAdapter {
  constructor(config) { this.config = config }
  async resolveModel(provider, id) {
    const profile = this.config.profiles().get(provider)
    return { provider, id, reasoning: { efforts: levels.map(id => ({ id })), defaultEffort: profile?.reasoning } }
  }
  async prepareCall(provider, id) {
    const profile = this.config.profiles().get(provider)
    const model = await this.resolveModel(provider, id)
    return { model, stream: request => this.stream(request, profile) }
  }
  async *stream(request, profile = this.config.profiles().get(request.provider)) {
    const entry = profile.piProvider.getModels()[0]
    yield { request, wire: entry.thinkingLevelMap[request.reasoningEffort], baseURL: profile.baseURL }
    if (request.failure) yield { type: 'finish', reason: { kind: 'error', failure: request.failure } }
  }
}

function host() {
  const hooks = {}
  const ctx = {
    tools: { include(obj) { hooks.tools = obj } },
    commands: { register(obj) { hooks.command = obj } },
    inject(_deps, fn) { fn(ctx) },
    on(key, fn) { hooks[key] = fn },
    provide(key) { hooks.service = key },
  }
  apply(ctx, Config(config))
  const original = new FixtureAdapter({ profiles: () => routes })
  let routes = profiles()
  const llm = { registerAdapter: (_names, adapter) => adapter }
  const wrap = name => hooks['internal/get']({ fiber: { entry: { options: { name } } } }, 'llm', null, () => llm)
  assert.equal(wrap('unrelated'), llm)
  const adapter = wrap('@deepseek-ai/dsh-llm-pi-ai').registerAdapter(['example', 'legacy'], original)
  function agent(id, selection = active, header = {}) {
    return {
      model: { current: () => selection }, session: { id, header: { id, ...header } },
      status: 'idle', inbox: { nextStep: [], nextTurn: [] },
    }
  }
  async function step(subject, selection = active, at = 0, controller = new AbortController(), step = 1) {
    const input = { agent: subject, modelSelection: selection, signal: controller.signal, turn: 1, step }
    const decision = { kind: 'enter', messages: [] }
    const admitted = await hooks['agent/pre-step'](input, () => decision)
    assert.equal(admitted.messages, decision.messages)
    assert.equal(!!admitted.startsRequestSeries, step === 1 && selected(config, selection) &&
      !subject.session.header.origin && !subject.session.header.delegationDepth)
    hooks['session/event'](subject.session, { type: 'step/start', time: at, data: { turn: 1, step } })
    return {
      ...selection, sessionId: subject.session.id, signal: controller.signal,
      tools: hooks.tools.getAll(subject).map(({ name }) => ({ name })),
      system: 'original', messages: [{ role: 'user', content: [{ type: 'text', text: 'user' }] }],
    }
  }
  return { hooks, adapter, original, agent, step, routes, reload(value) { routes = value } }
}

const tail = out => out.request.messages.at(-1).content[0].text
async function call(adapter, request) {
  const prepared = await adapter.prepareCall(request.provider, request.model, request.signal)
  return (await Array.fromAsync(prepared.stream(request)))[0]
}

test('local Persistent requires a recognized Astra deployment and explicit mode', () => {
  for (const prefix of ['', 'openai/']) for (const suffix of ['', '-fast']) assert.ok(isAstra(prefix + config.model + suffix))
  for (const id of ['gpt-6.2-astra', 'gpt-6.3-astra-extra', 'alias', 'x/gpt-6.3-astra']) assert.equal(isAstra(id), false)
  assert.equal(Config(normal).astraClock, 'off')
  for (const [patch, hint] of [
    [{ model: 'alias' }, /requires GPT/], [{ provider: ' ' }, /provider/],
    [{ legacyProvider: config.provider }, /separate/], [{ toolPrefix: 'bad prefix' }, /prefix/],
  ]) {
    const warnings = [], services = []
    apply({ logger: { warn: message => warnings.push(message) }, provide: key => services.push(key) },
      Config({ ...config, ...patch }))
    assert.deepEqual(services, ['astraClockReady'])
    assert.match(warnings[0], hint)
  }
  assert.equal(selected(config, { ...active, provider: 'other' }), false)
  assert.equal(selected(config, { ...active, model: 'other' }), false)
  assert.equal(selected(config, normal), false)
  assert.equal(selected(config, active), true)
  assert.equal(selected(config, legacy), true)
})

test('only the exact Responses model gets a new choice and prepared calls preserve their original configuration', async () => {
  const { hooks, adapter, original, agent, step, reload, routes } = host()
  assert.equal(hooks.service, 'astraClockReady')
  const offered = async (id = config.model) => (await adapter.resolveModel('example', id)).reasoning
  assert.deepEqual((await offered()).efforts.map(x => x.id), [...levels, 'persistent'])
  assert.equal((await offered()).defaultEffort, 'medium')
  assert.equal((await offered('other')).efforts.length, levels.length)
  assert.equal((await original.resolveModel('example', config.model)).reasoning.defaultEffort, undefined)
  const request = await step(agent('frozen'))
  const prepared = adapter.prepareCall('example', config.model, request.signal)
  const changed = profiles('https://new.example/v1')
  reload(changed)
  const [out] = await Array.fromAsync((await prepared).stream(request))
  assert.equal(out.wire, 'disabled')
  assert.equal(out.baseURL, routes.get('example').baseURL)
  assert.equal((await call(adapter, request)).baseURL, changed.get('example').baseURL)
  assert.equal(routes.get('example').piProvider.getModels()[0].thinkingLevelMap.medium, 'medium')
  for (const edit of [
    profile => { profile.api = 'openai-completions' },
    profile => { profile.piProvider.getModels()[0].api = 'anthropic-messages' },
    profile => { profile.piProvider.getModels()[0].reasoning = false },
    profile => { profile.piProvider.getModels()[0].thinkingLevelMap.medium = 'high' },
    profile => { profile.piProvider.getModels()[0].compat = { supportsDeveloperRole: false } },
  ]) {
    const invalid = profiles()
    edit(invalid.get('example'))
    reload(invalid)
    assert.equal((await offered()).efforts.length, levels.length)
    assert.deepEqual(hooks.tools.getAll(agent('invalid')), [])
  }
  reload(routes)
  hooks.dispose()
  assert.equal((await offered()).efforts.length, levels.length)
  let warnings = 0
  const other = {}
  assert.equal(decorate(other, config, { warn() { warnings++ } }), other)
  assert.equal(warnings, 1)
})

test('simultaneous turns, children, side conversations and auxiliary requests do not share reminders or clocks', async () => {
  const { hooks, adapter, agent, step } = host()
  const a = agent('a'), b = agent('b')
  const [left, right] = await Promise.all([step(a, active, 1), step(b, active, 55)])
  const [one, two] = await Promise.all([call(adapter, left), call(adapter, right)])
  assert.equal(one.wire, 'disabled')
  assert.equal(one.request.messages.at(-1).role, 'developer')
  assert.equal(left.messages.length, 1)
  assert.equal(left.system, 'original')
  assert.equal(left.reasoningEffort, 'persistent')
  assert.notEqual(tail(one), tail(two))
  assert.match(tail(one), /clock_curr_time/)
  assert.doesNotMatch(one.request.system, /ask_user_question/)
  const limited = await call(adapter, { ...left, tools: [{ name: 'ask_user_question' }] })
  assert.match(limited.request.system, /ask_user_question/)
  assert.doesNotMatch(tail(limited), /clock_curr_time|clock_sleep/)
  for (const purpose of ['compaction', 'session-title']) {
    const aux = await call(adapter, { ...left, purpose })
    assert.equal(aux.wire, 'medium')
    assert.deepEqual(aux.request.tools, [])
    assert.equal(aux.request.system, 'original')
    assert.equal(aux.request.messages, left.messages)
  }
  for (const header of [{ origin: 'side' }, { origin: 'subagent' }, { delegationDepth: 1 }]) {
    const child = agent('child', active, header)
    const request = await step(child)
    assert.deepEqual(request.tools, [])
    assert.equal(hooks.tools.get('clock_sleep', child), undefined)
    assert.equal((await call(adapter, request)).wire, 'medium')
  }
  assert.deepEqual(hooks.tools.getAll().map(t => t.name), ['clock_curr_time', 'clock_sleep'])
  assert.equal(hooks.tools.getAll(agent('normal', normal)).length, 0)
  await assert.rejects(call(adapter, { ...left, sessionId: 'unknown' }), /active DSH/)
  await assert.rejects(call(adapter, { ...left, signal }), /active DSH/)
  hooks['agent/status']({ agent: a, status: 'idle' })
  await assert.rejects(call(adapter, left), /active DSH/)
  assert.equal(tail(await call(adapter, right)), tail(two))
  const old = await step(agent('legacy', legacy), legacy)
  assert.equal((await call(adapter, old)).wire, 'disabled')
  assert.equal((await call(adapter, { ...old, purpose: 'session-title' })).wire, 'medium')
  hooks.dispose()
})

test('time coalesces within a second, renews at 12h and resets on a change of mode', async () => {
  const { hooks, adapter, step, agent } = host()
  const subject = agent('a'), ctrl = new AbortController()
  const tick = async (at, i, choice = active) => call(adapter, await step(subject, choice, at, ctrl, i))
  const first = tail(await tick(0, 1))
  assert.equal(tail(await tick(999, 2)), first)
  assert.notEqual(tail(await tick(1000, 3)), first)
  assert.ok(tail(await tick(half - 1, 4)).includes(new Date(day).toISOString()))
  assert.ok(tail(await tick(half, 5)).includes(new Date(day + half).toISOString()))
  const plain = await tick(half + 1, 6, normal)
  assert.equal(plain.wire, 'medium')
  assert.doesNotMatch(JSON.stringify(plain.request), /persistent_mode|current_time_reminder/)
  assert.ok(tail(await tick(half + 2, 7)).includes(new Date(day + half + 2).toISOString()))
  assert.equal(deadlineAt(day, 5 * day), 6 * day)
  assert.equal(deadlineAt(10 * day, 1), day + 1)
  hooks.dispose()
})

test('clock sleep distinguishes elapsed time, new input and cancellation, with no orphan timer', async () => {
  const clock = createClock()
  const [now, sleep] = createTools(clock, 'clock', true)
  const agent = { inbox: { nextStep: [], nextTurn: [] } }
  const turn = new AbortController()
  clock.prepare(agent, turn.signal)
  const read = JSON.parse(await now.execute({}, { agent }))
  const result = JSON.parse(await sleep.execute({ duration_ms: 1 }, { agent, signal }))
  assert.equal(result.reason, 'elapsed')
  assert.equal(result.deadline, read.deadline)
  const waiting = sleep.execute({ duration_ms: half }, { agent, signal })
  clock.interrupt(agent)
  assert.equal(JSON.parse(await waiting).reason, 'input')
  clock.prepare(agent, turn.signal)
  const stopped = sleep.execute({ duration_ms: half }, { agent, signal })
  turn.abort()
  await assert.rejects(stopped, { name: 'AbortError' })
  await assert.rejects(now.execute({}, { agent }), /inactive/)
  clock.dispose()
})

test('queued follow-ups wake once per message, including input arriving during a sleep', async () => {
  const clock = createClock()
  const agent = { inbox: { nextStep: [], nextTurn: [{ id: 'first' }] } }
  const wait = async ms => JSON.parse(await clock.sleep(agent, ms, signal, true)).reason
  clock.prepare(agent, signal)
  assert.equal(await wait(5), 'input')
  clock.prepare(agent, signal)
  agent.inbox.nextTurn = [{ id: 'first' }]
  assert.equal(await wait(5), 'elapsed')
  const sleeping = wait(half)
  agent.inbox.nextTurn.push({ id: 'second' })
  clock.interrupt(agent)
  assert.equal(await sleeping, 'input')
  clock.prepare(agent, signal)
  assert.equal(await wait(5), 'elapsed')
  agent.inbox.nextTurn.push({ id: 'third' })
  assert.equal(await wait(5), 'input')
  clock.dispose()
})

test('only an explicit disabled-effort 400 gets a hint, with original details and no retry', async () => {
  const { hooks, adapter, agent, step } = host()
  const req = await step(agent('reject'))
  for (const [status, message, hint] of [[400, 'Unsupported reasoning effort: "disabled"', true],
    [429, 'unsupported reasoning effort disabled', false], [400, 'Invalid input', false]]) {
    const failure = { status, code: 'INVALID_REQUEST', message }
    const events = await Array.fromAsync(adapter.stream({ ...req, failure }))
    assert.equal(events.length, 2)
    assert.equal(events[0].wire, 'disabled')
    const error = events[1].reason.failure
    assert.ok(error.message.startsWith(message))
    assert.equal(error.message.includes('Astra Persistent requires'), hint)
    assert.equal(error.status, status)
    assert.equal(failure.message, message)
  }
  hooks.dispose()
})
