import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply, Config, settings } from '../index.js'
import { decorate, isAstra, selected } from '../astra-adapter.js'
import { createClock, createTools, deadlineAt, maxSleepMs } from '../clock.js'
import { configurationUpdateMarker, maxCarriedSessions, maxProjectedReminders, reminderTagPrefix, stripReminderTags } from '../projection.js'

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
      provider, api: entry.api, baseURL: url, piProvider: {
        getModels: () => [entry],
        async *streamSimple(model, context, options) {
          const body = {
            input: context.messages.map(message => ({
              role: message.role, content: (message.content ?? []).map(block => block.text ?? '').join(''),
            })),
            ...(context.tools?.length ? { tools: context.tools.map(tool => ({ type: 'function', name: tool.name })) } : {}),
            instructions: context.systemPrompt,
            reasoning: { effort: model.thinkingLevelMap?.[options?.reasoning] ?? options?.reasoning },
          }
          const next = await options?.onPayload?.(body, model)
          yield { body: next ?? body }
        },
      },
      ...(provider === 'legacy' ? { reasoning: 'medium' } : {}),
    }
    return [provider, profile]
  }))
}

class PiAiAdapter {
  constructor(config) { this.config = config }
  async resolveModel(provider, id) {
    const profile = this.config.profiles().get(provider)
    const map = profile?.piProvider.getModels().find(m => m.id === id)?.thinkingLevelMap
    const offered = (map?.off ? ['off', ...levels] : levels).filter(level => map?.[level] !== null)
    return { provider, id, reasoning: { efforts: offered.map(id => ({ id })), defaultEffort: profile?.reasoning } }
  }
  async prepareCall(provider, id) {
    const profile = this.config.profiles().get(provider)
    const model = await this.resolveModel(provider, id)
    return { model, stream: request => this.stream(request, profile) }
  }
  async *stream(request, profile = this.config.profiles().get(request.provider)) {
    const entry = profile.piProvider.getModels()[0]
    if (request.finalPayload) {
      const context = {
        systemPrompt: request.system,
        messages: request.messages,
        tools: request.tools?.filter(tool => !tool.deferLoading),
      }
      for await (const chunk of profile.piProvider.streamSimple(entry, context, {
        reasoning: request.reasoningEffort, sessionId: request.sessionId, onPayload: request.onPayload, onResponse: request.onResponse,
      })) yield chunk
      if (request.failure) yield { type: 'finish', reason: { kind: 'error', failure: request.failure } }
      return
    }
    yield { request, wire: entry.thinkingLevelMap[request.reasoningEffort], baseURL: profile.baseURL }
    if (request.failure) yield { type: 'finish', reason: { kind: 'error', failure: request.failure } }
    else if (!request.truncated) yield { type: 'finish', reason: { kind: request.finish ?? 'stop' } }
  }
}

function host(input = config) {
  const hooks = {}
  let routes = profiles()
  const original = new PiAiAdapter({ profiles: () => routes })
  const foreign = { config: { profiles: () => routes } }
  const unrelated = { adapter: foreign }
  const adapters = new Map([...routes.keys()].map(provider => [provider, { adapter: original }]))
  adapters.set('other', unrelated)
  const child = {
    llm: { adapters },
    effect(setup) { hooks['binding/dispose'] = setup() },
    on(key, fn, options) { hooks[(options?.global ? 'global/' : 'binding/') + key] = fn },
    emit(key) { hooks['binding/' + key]?.() },
  }
  const ctx = {
    llm: { resolveModelInfo: (provider, model, signal) => adapters.get(provider).adapter.resolveModel(provider, model, signal) },
    agents: { turnBoundaryOf: () => ({ lastTurn: 1, openTurnStartSeq: null }) },
    connection: { fetch: { register(route) { hooks.route = route; return () => { delete hooks.route } } } },
    logger: { warn: message => assert.fail(message) },
    effect(setup) { hooks.dispose = setup() },
    tools: { include(obj) { hooks.tools = obj }, guard(fn) { hooks.guard = fn } },
    systemPrompt: { tools(fn) { hooks.assemble = fn } },
    commands: { register(obj) { hooks[obj.name === 'astra' ? 'command' : obj.name] = obj } },
    inject(deps, fn) { fn(deps.includes('piAiProviders') ? child : ctx) },
    on(key, fn) { hooks[key] = fn },
    provide(key) { hooks.service = key },
  }
  const raw = Config(input)
  apply(ctx, raw)
  assert.equal(adapters.get('other').adapter, foreign)
  const adapter = adapters.get('example').adapter
  function agent(id, selection = active, header = {}) {
    const session = { id, header: { id, ...header } }
    return {
      session,
      model: {
        current: () => selection,
        select(value) {
          selection = value
          hooks['session/event'](session, { type: 'model/selection', data: value })
        },
      },
      status: 'idle', inbox: { nextStep: [], nextTurn: [] },
    }
  }
  async function step(subject, selection = active, at = 0, controller = new AbortController(), step = 1, inputMessages, turn = 1) {
    const user = { id: turn === 1 ? 'start' : 'start-' + turn, role: 'user', source: { kind: 'user' },
      content: [{ type: 'text', text: turn === 1 ? 'user' : 'user ' + turn }] }
    const input = { agent: subject, modelSelection: selection, signal: controller.signal, turn, step }
    const declarations = subject.declarations ?? hooks.tools.getAll(subject)
    hooks.assemble?.({ signal: controller.signal, scope: subject, toolStep: { agent: subject, declarations } })
    const decision = { kind: 'enter', messages: inputMessages ?? (step === 1 ? [user] : []) }
    const admitted = await hooks['agent/pre-step'](input, () => decision)
    if (admitted.messages !== decision.messages) {
      assert.equal(admitted.messages[0].source.astraMaxDurationMs, settings(raw).astraMaxDurationMs)
      assert.equal(admitted.messages[0].id, user.id)
    }
    assert.equal(!!admitted.startsRequestSeries, step === 1 && selected(settings(raw), selection) &&
      !subject.session.header.origin && !subject.session.header.delegationDepth)
    hooks['session/event'](subject.session, { type: 'step/start', time: at, data: { turn, step } })
    return {
      ...selection, sessionId: subject.session.id, signal: controller.signal,
      tools: declarations.map(({ name, description, parameters }) => ({ name, description, parameters })),
      system: 'original', messages: [user],
    }
  }
  return { hooks, adapter, original, agent, step, routes, raw, adapters, reload(value) { routes = value } }
}

const utc = (ms, exact = false) => new Date(ms).toISOString().slice(0, exact ? 23 : 19).replace('T', ' ') + ' UTC'
const notice = out => out.request.messages.findLast(m => m.content?.[0]?.text?.includes('The task deadline is ')).content[0].text
const tail = out => out.request.messages.at(-1).content[0].text
async function call(adapter, request) {
  const prepared = await adapter.prepareCall(request.provider, request.model, request.signal)
  return (await Array.fromAsync(prepared.stream(request)))[0]
}

test('existing clocks keep their original mode and manual selections validate the target', () => {
  for (const prefix of ['', 'openai/']) for (const suffix of ['', '-fast']) assert.ok(isAstra(prefix + config.model + suffix))
  for (const id of ['gpt-6.2-astra', 'gpt-6.3-astra-extra', 'alias', 'x/gpt-6.3-astra']) assert.equal(isAstra(id), false)
  assert.equal(settings(Config(normal)).astraClock, 'off')
  for (const [patch, hint] of [
    [{ model: 'alias' }, /requires GPT/], [{ provider: ' ' }, /provider/],
    [{ legacyProvider: config.provider }, /separate/], [{ toolPrefix: 'bad prefix' }, /prefix/],
  ]) {
    const warnings = [], services = []
    apply({ on() {}, logger: { warn: message => warnings.push(message) }, provide: key => services.push(key) },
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

test('the local picker checks inherited profiles without exposing settings or hiding siblings', async () => {
  const { hooks, routes } = host({ ...config, provider: 'other' })
  const profile = routes.get(active.provider)
  const model = profile.piProvider.getModels()[0]
  profile.catalogError = 'invalid sibling'
  profile.headers = { private: 'never return' }
  delete profile.api
  assert.deepEqual(hooks.route.methods, ['GET'])
  const read = async () => {
    const res = await hooks.route.fetch()
    assert.equal(res.headers.get('cache-control'), 'no-store')
    return res.json()
  }
  const row = { provider: active.provider, model: active.model }
  assert.deepEqual(await read(), [{ ...row, status: 'available' }])
  model.compat = { supportsDeveloperRole: false }
  assert.deepEqual(await read(), [{ ...row, status: 'role' }])
  model.compat.supportsDeveloperRole = true
  model.thinkingLevelMap.medium = 'disabled'
  assert.deepEqual(await read(), [{ ...row, status: 'efforts' }])
  model.api = 'openai-completions'
  assert.deepEqual(await read(), [{ ...row, status: 'protocol' }])
  hooks['binding/dispose']()
  assert.deepEqual(await read(), [])
  hooks.dispose()
})

test('the stable picker does not offer a provider without a payload hook', async () => {
  const { hooks, routes } = host({ ...config, provider: 'other', astraConfigurationUpdate: true })
  delete routes.get(active.provider).piProvider.streamSimple
  assert.deepEqual(await (await hooks.route.fetch()).json(), [
    { provider: active.provider, model: active.model, status: 'unknown' },
  ])
  hooks.dispose()
})

test('automatic and picker scopes accept inherited Responses and preserve omitted and explicit defaults', async () => {
  const { adapter, routes, hooks, raw } = host({})
  const profile = routes.get(active.provider)
  const inspect = async expected => {
    const info = await adapter.resolveModel(active.provider, active.model)
    const prepared = await adapter.prepareCall(active.provider, active.model)
    for (const view of [info, prepared.model]) {
      assert.deepEqual(view.reasoning.efforts.map(e => e.id), [...levels, 'persistent'])
      assert.equal(view.reasoning.defaultEffort, expected)
    }
  }
  await inspect(undefined)
  Object.assign(raw, Config({ ...config, useModelDefault: true }))
  await inspect(undefined)
  const inherited = profiles().get(active.provider)
  delete inherited.api
  routes.set(active.provider, inherited)
  await inspect(undefined)
  profile.reasoning = 'high'
  routes.set(active.provider, profile)
  await inspect('high')
  hooks['binding/dispose']()
  hooks.dispose()
})

test('enabling an empty row detects compatible models, including multiple Astra ids on one provider', async () => {
  const { adapter, routes, hooks, agent, step } = host({})
  const entry = routes.get('example').piProvider.getModels()[0]
  const fast = { ...active, model: active.model + '-fast' }
  routes.get('example').piProvider.getModels = () => [entry, { ...entry, id: fast.model }]
  const offered = async r => (await adapter.resolveModel(r.provider, r.model)).reasoning.efforts.map(e => e.id)
  assert.deepEqual(await offered(active), [...levels, 'persistent'])
  assert.deepEqual(await offered(fast), [...levels, 'persistent'])
  assert.deepEqual(await offered(legacy), levels)
  assert.deepEqual(await offered({ ...active, model: 'other' }), levels)
  const subject = agent('auto', fast)
  const request = await step(subject, fast)
  assert.equal((await call(adapter, request)).wire, 'disabled')
  const medium = await step(subject, normal)
  const ordinary = await call(adapter, medium)
  assert.equal(ordinary.wire, 'medium')
  assert.equal(ordinary.request.system, 'original')
  assert.equal(ordinary.request.messages, medium.messages)
  hooks['binding/dispose']()
})

test('the toggle restores explicit and default selections per session and route without starting a turn', async () => {
  const { hooks, agent, routes } = host({})
  const profile = routes.get('example')
  const [entry] = profile.piProvider.getModels()
  const fast = { ...normal, model: active.model + '-fast', reasoningEffort: 'max' }
  profile.piProvider.getModels = () => [entry, { ...entry, id: fast.model }]
  const high = { ...normal, reasoningEffort: 'high' }
  const automatic = { provider: active.provider, model: active.model }
  const a = agent('one', high), b = agent('two', automatic)
  const toggle = async subject => assert.equal((await hooks.persistent.handler({ agent: subject, rawInput: '', signal })).kind, 'success')
  await toggle(a)
  assert.deepEqual(a.model.current(), active)
  assert.deepEqual(b.model.current(), automatic)
  await toggle(b)
  a.model.select(fast)
  await toggle(a)
  assert.equal(a.model.current().reasoningEffort, 'persistent')
  await toggle(a)
  assert.deepEqual(a.model.current(), fast)
  a.model.select(active)
  await toggle(a)
  assert.deepEqual(a.model.current(), high)
  await toggle(b)
  assert.deepEqual(b.model.current(), automatic)
  assert.deepEqual(a.inbox, { nextStep: [], nextTurn: [] })
  await toggle(a)
  a.model.select(normal)
  a.model.select(active)
  await toggle(a)
  assert.deepEqual(a.model.current(), normal)
  entry.thinkingLevelMap.off = 'off'
  a.model.select({ ...normal, reasoningEffort: 'off' })
  await toggle(a)
  await toggle(a)
  assert.equal(a.model.current().reasoningEffort, 'off')
  hooks.dispose()
})

test('a toggle rejects queued work, side sessions, old routes, invalid input and unavailable models', async () => {
  const { hooks, agent } = host()
  const queued = agent('queued'), running = agent('running')
  queued.inbox.nextTurn.push({})
  running.status = 'running'
  for (const subject of [queued, running, agent('side', active, { origin: 'side' }),
    agent('child', active, { origin: 'subagent' }), agent('legacy', legacy),
    agent('unsupported', { ...normal, model: 'other' }), agent('missing', null)]) {
    const before = subject.model.current()
    assert.equal((await hooks.persistent.handler({ agent: subject, rawInput: '', signal })).kind, 'error')
    assert.equal(subject.model.current(), before)
  }
  const subject = agent('args', normal)
  assert.equal((await hooks.persistent.handler({ agent: subject, rawInput: 'on', signal })).kind, 'error')
  await assert.rejects(hooks.persistent.handler({ agent: subject, rawInput: '', signal: AbortSignal.abort() }), /abort/i)
  assert.deepEqual(subject.model.current(), normal)
  hooks.dispose()
})

test('a stale Persistent selection can exit but cannot re-enter outside the current scope', async () => {
  const { hooks, agent, raw, original } = host({})
  const high = { ...normal, reasoningEffort: 'high' }
  const subject = agent('stale', high)
  const toggle = async () => (await hooks.persistent.handler({ agent: subject, rawInput: '', signal })).kind
  assert.equal(await toggle(), 'success')
  Object.assign(raw, Config({ ...config, provider: 'second' }))
  hooks['loader/volatile-update']()
  assert.equal(await toggle(), 'success')
  assert.deepEqual(subject.model.current(), high)
  assert.equal(await toggle(), 'error')
  for (const [reasoning, expected] of [
    [{ efforts: [{ id: 'low' }, { id: 'medium' }], defaultEffort: 'low' }, 'low'],
    [{ efforts: [{ id: 'high' }, { id: 'medium' }] }, 'medium'],
    [undefined, undefined],
  ]) {
    subject.model.select(active)
    original.resolveModel = async () => ({ reasoning })
    assert.equal(await toggle(), 'success')
    assert.equal(subject.model.current().reasoningEffort, expected)
  }
  subject.model.select(active)
  original.resolveModel = async () => { throw new Error('model removed') }
  assert.equal(await toggle(), 'error')
  assert.deepEqual(subject.model.current(), active)
  hooks.dispose()
})

test('an asynchronous toggle never overwrites a newer selection, inbox or model catalog', async () => {
  const { hooks, agent } = host()
  const subject = agent('changing')
  const toggle = () => hooks.persistent.handler({ agent: subject, rawInput: '', signal })
  const pending = toggle()
  subject.model.select(normal)
  assert.equal((await pending).kind, 'error')
  assert.deepEqual(subject.model.current(), normal)
  const refresh = toggle()
  hooks['binding/llm/models-updated'](normal.provider)
  assert.equal((await refresh).kind, 'error')
  const input = toggle()
  subject.inbox.nextTurn.push({})
  assert.equal((await input).kind, 'error')
  assert.deepEqual(subject.model.current(), normal)
  hooks.dispose()
})

test('partial catalogs add only Persistent and use live ordinary levels after a model edit', async () => {
  const { hooks, agent, step, adapter, reload } = host()
  const subject = agent('partial', { ...normal, reasoningEffort: 'high' })
  const toggle = () => hooks.persistent.handler({ agent: subject, rawInput: '', signal })
  assert.equal((await toggle()).kind, 'success')
  for (const [offered, preferred, fallback] of [
    [['low', 'max'], 'max', 'max'], [['low', 'xhigh'], undefined, 'low'], [['high'], undefined, 'high'],
    [['xhigh'], undefined, 'xhigh'], [['max'], undefined, 'max'], [['medium', 'high'], 'high', 'high'],
  ]) {
    const next = profiles()
    const profile = next.get(normal.provider)
    const entry = profile.piProvider.getModels()[0]
    const map = Object.fromEntries(levels.map(id => [id, offered.includes(id) ? id : null]))
    entry.thinkingLevelMap = { ...map }
    profile.reasoning = preferred
    reload(next)
    const info = await adapter.resolveModel(normal.provider, normal.model)
    assert.deepEqual(info.reasoning.efforts.map(e => e.id), [...offered, 'persistent'])
    assert.equal(info.reasoning.defaultEffort, preferred)
    assert.equal((await (await hooks.route.fetch()).json())[0].status, 'available')
    const main = await step(subject)
    assert.equal((await call(adapter, main)).wire, 'disabled')
    const side = await step(agent('side', active, { origin: 'side' }))
    assert.equal((await call(adapter, side)).wire, fallback)
    const plain = await call(adapter, { ...side, reasoningEffort: offered[0] })
    assert.equal(plain.wire, offered[0])
    assert.deepEqual(entry.thinkingLevelMap, map)
    hooks['agent/status']({ agent: subject, status: 'idle' })
    assert.equal((await toggle()).kind, 'success')
    assert.equal(subject.model.current().reasoningEffort, fallback)
    subject.model.select(active)
  }
  hooks.dispose()
})

test('tool-free TUI side calls stay ordinary while unrelated unadmitted calls still fail', async () => {
  const { hooks, agent, adapter, routes, step } = host()
  routes.get('example').reasoning = 'high'
  const request = await step(agent('main'))
  const side = kind => ({ ...request, tools: undefined, signal,
    messages: [{ role: 'user', source: { kind }, content: [{ type: 'text', text: 'question' }] }] })
  for (const [kind, wire] of [['dsh-tui-btw', 'high'], ['dsh-tui-recap', 'medium']]) {
    const result = await call(adapter, side(kind))
    assert.equal(result.wire, wire)
    assert.equal(result.request.tools, undefined)
    assert.doesNotMatch(JSON.stringify(result.request), /persistent_mode|current_time_reminder/)
    await assert.rejects(call(adapter, { ...side(kind), tools: request.tools }), /active DSH/)
  }
  await assert.rejects(call(adapter, side('user')), /active DSH/)
  assert.equal((await call(adapter, request)).wire, 'disabled')
  hooks.dispose()
})

test('hot binding follows a replacement, restores owned adapters and leaves later registrations alone', async () => {
  const { adapter, adapters, hooks, original, routes } = host({})
  assert.notEqual(adapter, original)
  const bind = hooks['binding/llm/adapters-updated']
  bind()
  assert.equal(adapters.get('example').adapter, adapter)
  const next = new PiAiAdapter({ profiles: () => routes })
  adapters.set('example', { adapter: next })
  bind()
  assert.notEqual(adapters.get('example').adapter, next)
  const later = {}
  adapters.get('legacy').adapter = later
  hooks['binding/dispose']()
  bind()
  assert.equal(adapters.get('example').adapter, next)
  assert.equal(adapters.get('legacy').adapter, later)
})

test('only active steps admit queued recovery notices after a model reconfiguration', async () => {
  for (const mode of ['accepted', 'remapped', 'with-input']) {
    const { hooks, agent, raw, adapter, routes } = host()
    const subject = agent('recover', legacy)
    const header = { config: legacy }
    subject.session.seq = 5
    subject.session.inheritedEventCount = 0
    subject.session.readEvents = async () => [
      { type: 'turn/start', data: { turn: 1 } }, { type: 'step/start', time: 10 },
      { type: 'user/message', data: { source: { kind: 'user' } } }, { type: 'request/header', data: { header } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } },
    ]
    subject.session.requestHeader = () => header
    const messages = []
    subject.followup = message => messages.push(message)
    assert.equal((await hooks.command.handler({ agent: subject, rawInput: 'recover', signal })).kind, 'success')
    assert.equal(messages[0].source.legacy, undefined)
    if (mode !== 'accepted') {
      Object.assign(raw, Config({ ...config, legacyModel: legacy.model + '-fast' }))
      hooks['loader/volatile-update']()
    }
    if (mode === 'with-input') messages.push({ id: 'new', source: { kind: 'user' } })
    const result = await hooks['agent/pre-step']({ agent: subject, modelSelection: legacy, signal, turn: 2, step: 1 },
      () => ({ kind: 'enter', messages }))
    if (mode === 'accepted') {
      assert.equal(result.messages[0].source.legacy, true)
      assert.equal(result.messages[0].source.kind, 'astra-recovery')
      assert.equal(result.startsRequestSeries, true)
      const prepared = await adapter.prepareCall(legacy.provider, legacy.model)
      const request = { ...legacy, sessionId: subject.session.id, signal, messages: result.messages }
      const original = routes.get(legacy.provider)
      routes.delete(legacy.provider)
      assert.throws(() => prepared.stream(request), /changed during recovery/)
      routes.set(legacy.provider, original)
      Object.assign(raw, Config({ ...config, legacyModel: legacy.model + '-fast' }))
      hooks['loader/volatile-update']()
      assert.throws(() => prepared.stream(request), /changed during recovery/)
      assert.throws(() => adapter.stream(request), /changed during recovery/)
    } else if (mode === 'with-input') assert.deepEqual(result.messages, [messages[1]])
    else assert.equal(result.kind, 'reject')
    hooks['binding/dispose']()
    hooks.dispose()
  }
})

for (const change of ['pin', 'providers', 'models']) {
  test(`a ${change} edit ends waits only on routes that lose Persistent`, async () => {
    const { hooks, raw, agent, step, routes, reload } = host({})
    const fast = { ...active, model: active.model + '-fast' }
    const profile = routes.get(active.provider)
    const [entry] = profile.piProvider.getModels()
    profile.piProvider.getModels = () => [entry, { ...entry, id: fast.model }]
    const removed = agent('removed', fast), kept = agent('kept')
    const before = await step(removed, fast)
    const after = await step(kept)
    const [read, sleep] = hooks.tools.getAll(removed)
    const wait = sleep.execute({ duration_ms: 2000 }, { agent: removed, signal: before.signal })
    const turn = { agent: kept, signal: after.signal }
    const deadline = JSON.parse(await read.execute({}, turn)).deadline
    if (change === 'pin') {
      Object.assign(raw, Config(config))
      hooks['loader/volatile-update']()
    } else {
      // A provider row can publish new profiles after our listener, without an adapter event.
      hooks['global/loader/volatile-update']([[change]])
      reload(profiles())
    }
    await assert.rejects(wait, /inactive/)
    assert.equal(hooks.tools.get('clock_sleep', removed), undefined)
    assert.equal(JSON.parse(await read.execute({}, turn)).deadline, deadline)
    const remaining = sleep.execute({ duration_ms: 2000 }, turn)
    hooks['binding/dispose']()
    await assert.rejects(remaining, /inactive/)
    hooks.dispose()
  })
}

test('changing the live scope drops stale efforts without sending them as ordinary requests', async () => {
  const { adapter, raw, step, agent, hooks } = host({})
  const subject = agent('scope')
  const request = await step(subject)
  const call = await adapter.prepareCall(active.provider, active.model)
  const updated = Config({ ...config, provider: 'second' })
  Object.assign(raw, updated)
  hooks['loader/volatile-update']()
  assert.throws(() => call.stream(request), /selection changed/)
  assert.throws(() => adapter.stream(request), /selection changed/)
  const updatedCall = await adapter.prepareCall(active.provider, active.model)
  assert.throws(() => updatedCall.stream(request), /selection changed/)
  const fixed = { ...request, reasoningEffort: 'medium' }
  for (const stream of [adapter.stream(fixed), updatedCall.stream(fixed)]) {
    const [result] = await Array.fromAsync(stream)
    assert.equal(result.request, fixed)
    assert.equal(result.wire, 'medium')
  }
  assert.equal(hooks.tools.get('clock_sleep', subject), undefined)
  assert.equal((await adapter.resolveModel(active.provider, active.model)).reasoning.efforts.length, 5)
})

test('a saved local provider reused for legacy does not block automatic discovery after restart', async () => {
  const { adapter, hooks, agent } = host({ ...config, astraClock: 'auto', provider: legacy.provider })
  const info = await adapter.resolveModel(active.provider, active.model)
  assert.deepEqual(info.reasoning.efforts.map(e => e.id), [...levels, 'persistent'])
  assert.equal(hooks.tools.getAll(agent('old', legacy)).length, 2)
  hooks['binding/dispose']()
  hooks.dispose()
})

test('reserving a previously detected provider for legacy use rechecks the same pi-ai profile', async () => {
  const { adapter, raw, hooks, agent } = host({})
  const offered = async () => (await adapter.resolveModel(active.provider, active.model)).reasoning.efforts.length
  assert.equal(await offered(), 6)
  Object.assign(raw, Config({ astraClock: 'auto', legacyProvider: active.provider, legacyModel: active.model }))
  hooks['loader/volatile-update']()
  assert.equal(await offered(), 5)
  assert.equal(hooks.tools.getAll(agent('legacy', normal)).length, 0)
  Object.assign(raw, Config({}))
  assert.equal(await offered(), 6)
})

test('an old prepared call cannot borrow a different level after a model edit', async () => {
  const { hooks, adapter, step, agent, reload } = host()
  const request = await step(agent('borrow'))
  const prepared = await adapter.prepareCall(active.provider, active.model, request.signal)
  const next = profiles()
  next.get(active.provider).piProvider.getModels()[0].thinkingLevelMap.medium = null
  reload(next)
  assert.throws(() => prepared.stream(request), /effort changed/)
  const fresh = await call(adapter, request)
  assert.equal(fresh.request.reasoningEffort, 'low')
  assert.equal(fresh.wire, 'disabled')
  const [ordinary] = await Array.fromAsync(prepared.stream({ ...request, reasoningEffort: 'high' }))
  assert.equal(ordinary.wire, 'high')
  hooks.dispose()
})

test('resolved metadata without the borrowed level disables entry and stale dispatch', async () => {
  const { hooks, adapter, original, step, agent } = host()
  const subject = agent('unavailable')
  const request = await step(subject)
  const old = await adapter.prepareCall(active.provider, active.model)
  original.resolveModel = async () => ({ reasoning: { efforts: [{ id: 'high' }] } })
  const current = await adapter.prepareCall(active.provider, active.model)
  assert.deepEqual(current.model.reasoning.efforts, [{ id: 'high' }])
  assert.equal(hooks.tools.get('clock_sleep', subject), undefined)
  for (const source of [old, adapter]) assert.throws(() => source.stream(request), /no active task clock/)
  assert.throws(() => current.stream(request), /selection changed/)
  const toggle = () => hooks.persistent.handler({ agent: subject, rawInput: '', signal })
  assert.equal((await toggle()).kind, 'success')
  assert.equal(subject.model.current().reasoningEffort, 'high')
  assert.equal((await toggle()).kind, 'error')
  hooks.dispose()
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
  const [left, right] = await Promise.all([step(a, active, 1), step(b, active, 1055)])
  const [one, two] = await Promise.all([call(adapter, left), call(adapter, right)])
  assert.equal(one.wire, 'disabled')
  assert.equal(one.request.messages.at(-1).role, 'developer')
  assert.equal(left.messages.length, 1)
  assert.equal(left.system, 'original')
  assert.equal(left.reasoningEffort, 'persistent')
  assert.notEqual(tail(one), tail(two))
  assert.match(one.request.system, /clock_curr_time/)
  assert.match(one.request.system, /clock_sleep/)
  assert.match(notice(one), /keep going/)
  assert.match(one.request.system, /stopping condition and next check/)
  assert.match(one.request.system, /verified progress, the blocker and remaining work/)
  assert.doesNotMatch(tail(one), /clock_curr_time|clock_sleep/)
  assert.equal(one.request.system, two.request.system)
  assert.doesNotMatch(one.request.system, /ask_user_question/)
  const limited = await call(adapter, { ...left, tools: [{ name: 'ask_user_question' }] })
  assert.match(limited.request.system, /ask_user_question/)
  assert.doesNotMatch(limited.request.system, /clock_curr_time|clock_sleep/)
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

test('auxiliary tool filtering preserves text and unrelated native declarations without editing the parent', async () => {
  for (const astraConfigurationUpdate of [false, true]) {
    const { hooks, adapter, agent, step } = host({ ...config, astraConfigurationUpdate, toolPrefix: 'custom' })
    const request = await step(agent('prefix'))
    const text = { type: 'text', text: 'retain' }
    const addition = toolName => ({ type: 'tool-addition', toolName })
    const other = addition('read')
    const mixed = { role: 'developer', content: [text, addition('custom_sleep'), other] }
    const closing = { role: 'developer', content: [{ type: 'tool-removal', toolName: 'custom_sleep' }] }
    const messages = [...request.messages, mixed, closing]
    const tools = [...request.tools, { name: 'read', deferLoading: true }]
    const original = structuredClone({ messages, tools })
    for (const purpose of ['compaction', 'session-title']) {
      const out = await call(adapter, { ...request, messages, tools, purpose })
      assert.deepEqual(out.request.messages, [...request.messages, { role: 'developer', content: [text, other] }])
      assert.deepEqual(out.request.tools, [{ name: 'read', deferLoading: true }])
      assert.deepEqual({ messages, tools }, original)
    }
    hooks.dispose()
  }
})

test('cross-model compaction drops only the clock definitions carried over from the parent', async () => {
  for (const astraConfigurationUpdate of [false, true]) {
    const { hooks, adapter, agent, step } = host({ ...config, astraConfigurationUpdate, toolPrefix: 'own' })
    const subject = agent('foreign-summary')
    const parent = await step(subject)
    const [read, sleep] = hooks.tools.getAll(subject).map(({ name, description, parameters }) =>
      ({ name, description, parameters }))
    const foreign = { ...read, description: 'A different tool with the same name.' }
    const tools = [foreign, { ...sleep, deferLoading: true }, { name: 'read' }]
    const activation = name => ({ type: 'tool-addition', toolName: name })
    const additions = { role: 'developer', content: [activation(read.name), activation(sleep.name)] }
    const history = { role: 'assistant', content: [{ type: 'tool-call', name: sleep.name }] }
    const messages = [...parent.messages, additions, history]
    const original = structuredClone({ tools, messages })
    for (const model of ['other', active.model + '-fast']) {
      const request = { ...parent, model, reasoningEffort: 'high', messages, tools, purpose: 'compaction' }
      for (const result of [await call(adapter, request), (await Array.fromAsync(adapter.stream(request)))[0]]) {
        assert.deepEqual(result.request.tools, [foreign, tools[2]])
        assert.deepEqual(result.request.messages,
          [...parent.messages, { ...additions, content: [activation(read.name)] }, history])
        assert.equal(result.request.reasoningEffort, 'high')
      }
      const ordinary = await call(adapter, { ...request, purpose: undefined })
      assert.deepEqual(ordinary.request.tools, tools)
      assert.deepEqual(ordinary.request.messages, messages)
    }
    assert.deepEqual({ tools, messages }, original)
    hooks.dispose()
  }
})

test('automatic compaction distinguishes an external Astra tool from a parent clock update', async () => {
  for (const astraConfigurationUpdate of [false, true]) {
    const { hooks, routes, adapter, agent, step } = host({ ...config, astraClock: 'auto', astraConfigurationUpdate })
    const pi = routes.get(config.provider).piProvider
    const [entry] = pi.getModels()
    const fast = entry.id + '-fast'
    pi.getModels = () => [entry, { ...entry, id: fast }, { ...entry, id: 'summary' }]
    const subject = agent('summary')
    const controller = new AbortController()
    const parent = await step(subject, active, 0, controller)
    const [read, sleep] = hooks.tools.getAll(subject)
    const foreign = { name: read.name, description: 'external', deferLoading: true }
    const own = { name: sleep.name, description: sleep.description, deferLoading: true }
    const addition = toolName => ({ type: 'tool-addition', toolName })
    const update = { role: 'developer', content: [addition(read.name), addition(sleep.name)] }
    const history = { role: 'assistant', content: [{ type: 'tool-call', name: sleep.name }] }
    for (const model of [fast, 'summary']) {
      const request = { ...parent, model, purpose: 'compaction', reasoningEffort: 'high',
        tools: [foreign, own], messages: [update, history] }
      const original = structuredClone({ messages: request.messages, tools: request.tools })
      for (const source of [adapter, await adapter.prepareCall(request.provider, model, request.signal)]) {
        const send = async input => (await Array.fromAsync(source.stream(input)))[0].request
        const result = await send(request)
        assert.deepEqual(result.tools, [foreign])
        assert.deepEqual(result.messages, [{ ...update, content: [addition(read.name)] }, history])
        assert.equal(result.reasoningEffort, 'high')
        const missing = { ...request, tools: [] }
        assert.deepEqual((await send(missing)).messages, [history])
        for (const change of [{ sessionId: 'another' }, { signal: new AbortController().signal }]) {
          assert.equal((await send({ ...missing, ...change })).messages, missing.messages)
        }
        assert.deepEqual({ messages: request.messages, tools: request.tools }, original)
      }
    }
    controller.abort()
    const aborted = { ...parent, model: fast, purpose: 'compaction', tools: [], messages: [update] }
    assert.equal((await call(adapter, aborted)).request.messages, aborted.messages)
    hooks.dispose()
  }
})

test('a detached summary honors the captured tool scope after the parent stops', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  for (const astraConfigurationUpdate of [false, true]) for (const stop of ['expire', 'step/end', 'retire', 'turn/end']) {
    const { hooks, raw, adapter, agent, step } = host({ ...config, astraConfigurationUpdate, astraMaxDurationMs: 100 })
    const subject = agent(stop)
    const [read, sleep] = hooks.tools.getAll(subject)
    subject.declarations = [{ ...read, execute: async () => 'external' }, sleep]
    const req = await step(subject, active, Date.now())
    const [external, own] = structuredClone(req.tools)
    const change = { role: 'developer', content: [
      { type: 'tool-removal', toolName: read.name }, { type: 'tool-addition', toolName: sleep.name },
    ] }
    const externalChange = { ...change, content: [change.content[0]] }
    const history = { role: 'assistant', content: [{ type: 'tool-call', name: sleep.name }] }
    const input = { ...req, model: 'summary', purpose: 'compaction', reasoningEffort: 'high',
      tools: [], messages: [change, history] }
    assert.deepEqual((await call(adapter, input)).request.messages, [externalChange, history])
    const detached = { ...input, signal: new AbortController().signal }
    const prepared = await adapter.prepareCall(detached.provider, detached.model, detached.signal)
    if (stop === 'expire') t.mock.timers.tick(100)
    else if (stop === 'retire') {
      raw.model = config.model + '-fast'
      hooks['loader/volatile-update']()
    } else {
      hooks['session/event'](subject.session, { type: stop, data: { turn: 1, step: 1 } })
      if (stop === 'turn/end') hooks['agent/status']({ agent: subject, status: 'idle' })
    }
    for (const source of [adapter, prepared]) {
      const send = async req => (await Array.fromAsync(source.stream(req)))[0].request
      for (const update of [input, detached]) {
        for (const tools of [[], [{ name: sleep.name }], [{ name: sleep.name, description: sleep.description }],
          [{ ...own, parameters: { type: 'string' } }]]) {
          const ambiguous = { ...update, tools }
          assert.equal(await send(ambiguous), ambiguous, stop)
        }
        const confirmed = await send({ ...update, tools: [external, own] })
        assert.deepEqual(confirmed.tools, [external], stop)
        assert.deepEqual(confirmed.messages, [externalChange, history], stop)
      }
    }
    hooks['agent/disposed']({ agent: subject })
    const orphan = { ...detached, tools: [external, own] }
    assert.equal((await call(adapter, orphan)).request, orphan)
    hooks.dispose()
  }
})

test('disposing an old agent cannot discard a replacement agent’s clock ownership', async () => {
  const { hooks, adapter, agent, step } = host()
  const old = agent('reused'), next = agent('reused')
  const end = subject => hooks['session/event'](subject.session, { type: 'turn/end', data: { turn: 1 } })
  await step(old)
  end(old)
  const [read, sleep] = hooks.tools.getAll(next)
  next.declarations = [{ ...read, execute: async () => 'external' }, sleep]
  const req = await step(next)
  end(next)
  hooks['agent/disposed']({ agent: old })
  const changes = req.tools.map(tool => ({ type: 'tool-addition', toolName: tool.name }))
  for (const model of [config.model, 'summary']) {
    const input = { ...req, model, purpose: 'compaction', signal: new AbortController().signal,
      reasoningEffort: 'high', messages: [{ role: 'developer', content: changes }] }
    const result = (await call(adapter, input)).request
    assert.deepEqual(result.tools, [req.tools[0]])
    assert.deepEqual(result.messages, [{ role: 'developer', content: [changes[0]] }])
  }
  hooks['agent/disposed']({ agent: next })
  hooks.dispose()
})

test('ordinary steps can replay a previously owned clock and can replace it with an external tool', async () => {
  for (const model of [config.model, 'other']) {
    const { hooks, adapter, agent, step } = host()
    const subject = agent('history')
    const [read] = hooks.tools.getAll(subject)
    const persistent = await step(subject)
    const end = () => hooks['session/event'](subject.session, { type: 'turn/end', data: { turn: 1 } })
    end()
    const selection = { ...normal, model }
    subject.model.select(selection)
    subject.declarations = [{ ...read, execute: async () => 'external' }]
    const ordinary = await step(subject, selection)
    const changes = persistent.tools.map(tool => ({ type: 'tool-removal', toolName: tool.name }))
    const input = { ...ordinary, model: 'summary', purpose: 'compaction', signal: new AbortController().signal,
      messages: [{ role: 'developer', content: changes }], tools: structuredClone(persistent.tools) }
    for (const afterEnd of [false, true]) {
      if (afterEnd) end()
      const result = (await call(adapter, input)).request
      assert.deepEqual(result.tools, [persistent.tools[0]])
      assert.deepEqual(result.messages, [{ role: 'developer', content: [changes[0]] }])
      const bare = { ...input, tools: [] }
      assert.equal((await call(adapter, bare)).request, bare)
    }
    hooks.dispose()
  }
})

test('a first ordinary step remembers its same-schema external tool for a later summary', async () => {
  for (const model of [config.model, 'other']) {
    const { hooks, adapter, agent, step } = host()
    const selection = { ...normal, model }
    const subject = agent('ordinary', selection)
    const [read] = hooks.tools.getAll()
    subject.declarations = [{ ...read, execute: async () => 'external' }]
    const req = await step(subject, selection)
    const input = { ...req, model: config.model, signal: new AbortController().signal, purpose: 'compaction',
      tools: structuredClone(req.tools), messages: [{ role: 'developer', content: [{ type: 'tool-addition', toolName: read.name }] }] }
    for (const afterEnd of [false, true]) {
      if (afterEnd) hooks['session/event'](subject.session, { type: 'turn/end', data: { turn: 1 } })
      const known = (await call(adapter, input)).request
      assert.equal(known.tools, input.tools)
      assert.equal(known.messages, input.messages)
      const unknown = (await call(adapter, { ...input, sessionId: 'unknown' })).request
      assert.deepEqual(unknown.tools, [])
      assert.deepEqual(unknown.messages, [])
    }
    hooks.dispose()
  }
})

test('an unknown session on a target route needs a complete clock declaration', async () => {
  const { hooks, adapter } = host()
  const [read] = hooks.tools.getAll()
  const change = { role: 'developer', content: [{ type: 'tool-addition', toolName: read.name }] }
  const schema = { name: read.name, description: read.description, parameters: structuredClone(read.parameters) }
  const input = { ...normal, sessionId: 'unknown', purpose: 'compaction',
    signal: new AbortController().signal, messages: [change] }
  const foreign = { ...schema, parameters: { type: 'string' } }
  for (const tools of [[], [{ name: read.name }], [{ name: read.name, description: read.description }], [foreign],
    [schema, foreign]]) {
    const request = { ...input, tools }
    const result = (await call(adapter, request)).request
    assert.equal(result.tools, tools)
    assert.equal(result.messages, input.messages)
  }
  const request = { ...input, tools: [schema] }
  const confirmed = (await call(adapter, request)).request
  assert.deepEqual(confirmed.tools, [])
  assert.deepEqual(confirmed.messages, [])
  const unrelated = { ...request, model: 'summary' }
  assert.equal((await call(adapter, unrelated)).request, unrelated)
  hooks.dispose()
})

test('previous steps and abandoned ordinary streams cannot replace a completed effort', async () => {
  for (const variant of ['old', 'prepared', 'unused', 'unused-prepared', 'partial', 'failed', 'retry']) {
    const { hooks, adapter, agent, step } = host({ ...config, astraConfigurationUpdate: true })
    const controller = new AbortController()
    const low = { ...normal, reasoningEffort: 'low' }
    const subject = agent(variant, low)
    const old = await step(subject, low, 1, controller)
    const prepared = await adapter.prepareCall(old.provider, old.model, old.signal)
    await Array.fromAsync(adapter.stream(old))
    hooks['session/event'](subject.session, { type: 'step/end', data: { turn: 1, step: 1 } })
    const selection = { provider: active.provider, model: active.model }
    subject.model.select(selection)
    const next = await step(subject, selection, 2, controller, 2)
    await Array.fromAsync(adapter.stream({ ...next, reasoningEffort: 'high' }))
    const extra = { ...next, reasoningEffort: 'max', messages: [] }
    if (variant === 'old') await Array.fromAsync(adapter.stream(old))
    if (variant === 'prepared') await Array.fromAsync(prepared.stream({ ...old, messages: [...old.messages] }))
    if (variant === 'unused') adapter.stream(extra)
    if (variant === 'unused-prepared') (await adapter.prepareCall(next.provider, next.model, next.signal)).stream(extra)
    if (variant === 'partial') {
      const stream = adapter.stream(extra)[Symbol.asyncIterator]()
      await stream.next()
      await stream.return()
    }
    if (variant === 'failed') await Array.fromAsync(adapter.stream({ ...extra, failure: { status: 400 } }))
    if (variant === 'retry') await Array.fromAsync(adapter.stream(extra))
    hooks['session/event'](subject.session, { type: 'assistant/message', data: { turn: 1, step: 2 } })
    hooks['agent/status']({ agent: subject, status: 'idle' })
    subject.model.select(active)
    const { body } = await call(adapter, { ...await step(subject), finalPayload: true })
    assert.equal(body.reasoning.effort, variant === 'retry' ? 'max' : 'high', variant)
    hooks.dispose()
  }
})

test('agent-local tools keep their ordinary declaration and never receive clock guidance', async () => {
  for (const astraConfigurationUpdate of [false, true]) for (const toolPrefix of ['clock', 'custom']) {
    const { hooks, adapter, agent, step } = host({ ...config, astraConfigurationUpdate, toolPrefix })
    for (const variant of ['scope', 'description', 'parameters', 'both', 'deferred']) {
      const subject = agent(variant)
      const [read, sleep] = hooks.tools.getAll(subject)
      const external = { ...read, execute: async () => 'external' }
      if (variant === 'scope') subject.declarations = [external, sleep]
      if (variant === 'both') subject.declarations = [external, { ...sleep }]
      const request = await step(subject)
      if (variant === 'description' || variant === 'deferred') request.tools[0].description = 'External inventory lookup'
      if (variant === 'parameters') request.tools[0].parameters = { type: 'string' }
      if (variant === 'deferred') {
        request.tools[0].deferLoading = true
        request.messages.push({ role: 'developer', content: [{ type: 'tool-addition', toolName: read.name }] })
      }
      const before = structuredClone({ tools: request.tools, messages: request.messages })
      for (const source of [adapter, await adapter.prepareCall(request.provider, request.model, request.signal)]) {
        const [result] = await Array.fromAsync(source.stream({ ...request, finalPayload: true }))
        const text = [result.body.instructions, ...result.body.input.map(item => item.content)].join('\n')
        assert(!text.includes('Use ' + read.name), variant)
        assert.equal(text.includes('Use ' + sleep.name), variant !== 'both')
        const nested = result.body.input.flatMap(item => item.tools ?? []).map(tool => tool.name)
        assert.deepEqual(nested, astraConfigurationUpdate && variant !== 'both' ? [sleep.name] : [])
        assert.deepEqual((result.body.tools ?? []).map(tool => tool.name),
          request.tools.filter(tool => !tool.deferLoading && !nested.includes(tool.name)).map(tool => tool.name))
        const [summary] = await Array.fromAsync(source.stream({ ...request, purpose: 'compaction' }))
        assert.deepEqual(summary.request.tools, variant === 'both' ? request.tools : [request.tools[0]])
        assert.deepEqual(summary.request.messages, request.messages)
      }
      assert.deepEqual({ tools: request.tools, messages: request.messages }, before)
    }
    hooks.dispose()
  }
})

test('constructing a Persistent stream does not commit a prefix or latch a fallback', async () => {
  for (const prepared of [false, true]) for (const first of [false, true]) {
    const { hooks, adapter, agent, step } = host({ ...config, astraConfigurationUpdate: true })
    const subject = agent('lazy')
    const request = { ...await step(subject), finalPayload: true }
    const source = prepared ? await adapter.prepareCall(request.provider, request.model, request.signal) : adapter
    if (first) await Array.fromAsync(source.stream(request))
    const unused = source.stream({ ...request, messages: [] })
    await unused[Symbol.asyncIterator]().return()
    const [valid] = await Array.fromAsync(source.stream(request))
    assert.equal(valid.body.input[1].type, 'configuration_update')
    const late = source.stream(request)
    const [changed] = await Array.fromAsync(source.stream({ ...request, tools: [] }))
    assert.equal(changed.body.reasoning.effort, 'disabled')
    const [after] = await Array.fromAsync(late)
    assert.equal(after.body.reasoning.effort, 'disabled')
    const pending = source.stream(request)
    if (first) hooks['agent/status']({ agent: subject, status: 'idle' })
    else hooks['session/event'](subject.session, { type: 'step/end', data: { turn: 1, step: 1 } })
    await assert.rejects(Array.fromAsync(pending), /active|step/)
    hooks.dispose()
  }
})

test('a payload failure cannot commit a Stable prefix or a Standard fallback', async () => {
  for (const prepared of [false, true]) for (const candidate of ['prefix', 'fallback', 'fallback-after-prefix']) {
    for (const failure of ['throw', 'error', 'aborted']) {
      const { hooks, adapter, agent, step, routes } = host({ ...config, astraConfigurationUpdate: true })
      const provider = routes.get(active.provider).piProvider
      const serialize = provider.streamSimple
      provider.streamSimple = async function* (model, context, options) {
        try { yield* serialize.call(this, model, context, options) } catch (error) {
          if (failure === 'throw') throw error
          // pi-ai maps local payload exceptions to these same terminal chunks before fetch.
          yield { type: 'usage', usage: {} }
          yield { type: 'finish', reason: { kind: failure, failure: { code: 'PI_AI_ERROR', message: error.message } } }
        }
      }
      const request = { ...await step(agent('rejected')), finalPayload: true }
      const source = prepared ? await adapter.prepareCall(request.provider, request.model, request.signal) : adapter
      if (candidate === 'fallback-after-prefix') {
        const [first] = await Array.fromAsync(source.stream(request))
        assert.equal(first.body.input[1].type, 'configuration_update')
      }
      const [user] = request.messages
      const stream = source.stream({ ...request, messages: candidate === 'prefix' ? [{ ...user, content: [] }] : [],
        onPayload() {
          if (failure === 'throw') throw new Error('rejected by payload hook')
          return { input: null }
        } })
      if (failure === 'throw') await assert.rejects(Array.fromAsync(stream), /rejected by payload hook/)
      else {
        const [usage, finish] = await Array.fromAsync(stream)
        assert.equal(usage.type, 'usage')
        assert.equal(finish.reason.kind, failure)
        assert.match(finish.reason.failure.message, /unexpected Responses payload/)
      }
      const [retry] = await Array.fromAsync(source.stream(request))
      assert.equal(retry.body.input[1].type, 'configuration_update')
      hooks.dispose()
    }
  }
})

test('a submitted fallback latches even when the only output is an error finish', async () => {
  for (const prepared of [false, true]) for (const response of ['http-error', 'sse-error']) {
    const { hooks, adapter, agent, step, routes } = host({ ...config, astraConfigurationUpdate: true })
    const provider = routes.get(active.provider).piProvider
    const serialize = provider.streamSimple
    let fail = true
    provider.streamSimple = async function* (model, context, options) {
      for await (const chunk of serialize.call(this, model, context, options)) {
        if (!fail) { yield chunk; continue }
        assert.equal(chunk.body.reasoning.effort, 'disabled')
        if (response === 'sse-error') await options.onResponse?.({ status: 200, headers: {} }, model)
        yield { type: 'usage', usage: {} }
        yield { type: 'finish', reason: { kind: 'error', failure: {
          code: 'PI_AI_ERROR', message: 'gateway error', ...(response === 'http-error' ? { status: 400 } : {}),
        } } }
      }
    }
    const request = { ...await step(agent('submitted')), finalPayload: true }
    const source = prepared ? await adapter.prepareCall(request.provider, request.model, request.signal) : adapter
    let observed = 0
    const [usage, finish] = await Array.fromAsync(source.stream({ ...request, messages: [],
      onResponse(response, model) {
        assert.equal(response.status, 200)
        assert.equal(model.id, request.model)
        observed++
      } }))
    assert.equal(usage.type, 'usage')
    assert.equal(finish.reason.kind, 'error')
    assert.equal(observed, response === 'sse-error' ? 1 : 0)
    fail = false
    const [retry] = await Array.fromAsync(source.stream(request))
    assert.equal(retry.body.reasoning.effort, 'disabled')
    hooks.dispose()
  }
})

test('two overlapping submissions retain the fallback in either response order', async () => {
  for (const prepared of [false, true]) for (const delayedFallback of [false, true]) {
    const { hooks, adapter, agent, step } = host({ ...config, astraConfigurationUpdate: true })
    const request = { ...await step(agent('overlap-retry')), finalPayload: true }
    const source = prepared ? await adapter.prepareCall(request.provider, request.model, request.signal) : adapter
    const fallback = { ...request, messages: [] }
    const gate = Promise.withResolvers(), entered = Promise.withResolvers()
    const delayed = Array.fromAsync(source.stream({ ...(delayedFallback ? fallback : request),
      async onPayload(body) { entered.resolve(); await gate.promise; return body } }))
    await entered.promise
    try {
      const [first] = await Array.fromAsync(source.stream(delayedFallback ? request : fallback))
      assert.equal(first.body.reasoning.effort, delayedFallback ? 'medium' : 'disabled')
    } finally { gate.resolve() }
    const [last] = await delayed
    assert.equal(last.body.reasoning.effort, delayedFallback ? 'disabled' : 'medium')
    const [retry] = await Array.fromAsync(source.stream(request))
    assert.equal(retry.body.reasoning.effort, 'disabled')
    hooks.dispose()
  }
})

test('concurrent Stable submissions retain an identical prefix and latch Standard for conflicting tool declarations', async () => {
  for (const prepared of [false, true]) for (const same of [false, true]) for (const smallerFirst of [false, true]) {
    const { hooks, adapter, agent, step } = host({ ...config, astraConfigurationUpdate: true })
    const request = { ...await step(agent('parallel-stable')), finalPayload: true }
    const smaller = { ...request, tools: request.tools.slice(0, 1) }
    const first = smallerFirst ? smaller : request
    const second = same ? first : smallerFirst ? request : smaller
    const source = prepared ? await adapter.prepareCall(request.provider, request.model, request.signal) : adapter
    const gate = Promise.withResolvers(), entered = Promise.withResolvers()
    const delayed = Array.fromAsync(source.stream({ ...second,
      async onPayload(body) { entered.resolve(); await gate.promise; return body } }))
    await entered.promise
    const next = { ...first, messages: [...first.messages, { role: 'assistant', content: [] }] }
    try {
      // A later request can already have extended the first submitted branch before the sibling responds.
      for (const candidate of [first, next]) {
        const [sent] = await Array.fromAsync(source.stream(candidate))
        assert.equal(sent.body.input[1].type, 'configuration_update')
      }
    } finally { gate.resolve() }
    const [last] = await delayed
    assert.equal(last.body.input[1].type, 'configuration_update')
    const [retry] = await Array.fromAsync(source.stream(next))
    assert.equal(retry.body.reasoning.effort, same ? 'medium' : 'disabled')
    hooks.dispose()
  }
})

test('a submitted Standard response from a retired step can veto but never replace the live prefix', async () => {
  for (const prepared of [false, true]) {
    const { hooks, adapter, agent, step } = host({ ...config, astraConfigurationUpdate: true })
    const subject = agent('retired-step'), controller = new AbortController()
    const first = { ...await step(subject, active, 0, controller), finalPayload: true }
    const source = prepared ? await adapter.prepareCall(first.provider, first.model, first.signal) : adapter
    const [initial] = await Array.fromAsync(source.stream(first))
    assert.equal(initial.body.input[1].type, 'configuration_update')
    const gate = Promise.withResolvers(), entered = Promise.withResolvers()
    const delayed = Array.fromAsync(source.stream({ ...first, messages: [],
      async onPayload(body) { entered.resolve(); await gate.promise; return body } }))
    await entered.promise
    const next = { ...await step(subject, active, 1000, controller, 2), finalPayload: true }
    try {
      const [current] = await Array.fromAsync(adapter.stream(next))
      assert.equal(current.body.input[1].type, 'configuration_update')
    } finally { gate.resolve() }
    const [late] = await delayed
    assert.equal(late.body.reasoning.effort, 'disabled')
    const [retry] = await Array.fromAsync(adapter.stream(next))
    assert.equal(retry.body.reasoning.effort, 'disabled')
    assert.ok(retry.body.input.every(item => item.type !== 'configuration_update'))
    hooks.dispose()
  }
})

test('only a finished ordinary stream from the committed attempt can set the baseline', async () => {
  for (const variant of ['truncated', 'aborted', 'failed', 'rejected', 'late', 'succeeded', 'tool-calls', 'max-tokens']) {
    const { hooks, adapter, agent, step } = host({ ...config, astraConfigurationUpdate: true })
    const implicit = { provider: normal.provider, model: normal.model }
    const subject = agent(variant, implicit)
    const request = await step(subject, implicit)
    const send = patch => adapter.stream({ ...request, reasoningEffort: 'low', ...patch })
    const event = type => hooks['session/event'](subject.session, { type, data: { turn: 1, step: 1 } })
    const late = send({ reasoningEffort: 'max' })
    if (variant === 'late') await late.next()
    await Array.fromAsync(send({ reasoningEffort: 'high' }))
    if (variant === 'late') await Array.fromAsync(late)
    if (variant === 'truncated') await Array.fromAsync(send({ truncated: true }))
    if (variant === 'aborted') await Array.fromAsync(send({ finish: 'aborted' }))
    if (variant === 'failed') await Array.fromAsync(send({ failure: { status: 503 } }))
    if (variant === 'rejected' || variant === 'succeeded') {
      event('assistant/attempt')
      event('llm/retry')
      if (variant === 'succeeded') await Array.fromAsync(send({}))
    }
    if (variant === 'tool-calls' || variant === 'max-tokens') await Array.fromAsync(send({ finish: variant }))
    event('assistant/message')
    hooks['agent/status']({ agent: subject, status: 'idle' })
    subject.model.select(active)
    const { body } = await call(adapter, { ...await step(subject), finalPayload: true })
    const expected = ['succeeded', 'tool-calls', 'max-tokens'].includes(variant) ? 'low' : variant === 'rejected' ? 'medium' : 'high'
    assert.equal(body.reasoning.effort, expected, variant)
    hooks.dispose()
  }
})

test('stable configuration mode anchors eligible turns and freezes prepared calls across mode changes', async () => {
  assert.equal(settings(Config({})).astraConfigurationUpdate, false)
  const stable = { ...config, astraConfigurationUpdate: true }
  assert.equal(settings(Config(stable)).astraConfigurationUpdate, true)
  const { hooks, adapter, raw, agent, step } = host(stable)
  const subject = agent('stable')
  const request = await step(subject)
  const first = await call(adapter, request)
  assert.equal(first.request.messages[1].content[0].text, configurationUpdateMarker)
  assert.equal(first.request.messages[2], request.messages[0])
  assert.equal(first.request.system, request.system)
  assert.match(notice(first), /keep going/)
  assert.deepEqual((await call(adapter, request)).request.messages, first.request.messages)

  const original = request.messages
  request.messages = [{ role: 'user', content: [{ type: 'text', text: 'rewritten' }] }]
  const fallback = await call(adapter, request)
  assert.equal(fallback.request.messages.some(item => item.content?.[0]?.text === configurationUpdateMarker), false)
  request.messages = original
  assert.equal((await call(adapter, request)).request.messages.some(item =>
    item.content?.[0]?.text === configurationUpdateMarker), false)

  const middle = await call(adapter, await step(agent('middle'), active, 0, new AbortController(), 2))
  assert.equal(middle.request.messages.some(item => item.content?.[0]?.text === configurationUpdateMarker), false)
  const legacyResult = await call(adapter, await step(agent('legacy-stable', legacy), legacy))
  assert.equal(legacyResult.request.messages.some(item => item.content?.[0]?.text === configurationUpdateMarker), false)

  const hostResume = await call(adapter, await step(agent('host-resume'), active, 0, new AbortController(), 1, [{
    id: 'resume', role: 'user', source: { kind: 'session-auto-resume' }, content: [{ type: 'text', text: 'continue' }],
  }]))
  assert.equal(hostResume.request.messages.some(item => item.content?.[0]?.text === configurationUpdateMarker), false)

  const hotRequest = await step(agent('hot-mode'))
  const hotPrepared = await adapter.prepareCall(active.provider, active.model)
  Object.assign(raw, Config({ ...stable, astraConfigurationUpdate: false }))
  hooks['loader/volatile-update']()
  const [frozen] = await Array.fromAsync(hotPrepared.stream(hotRequest))
  assert.equal(frozen.request.messages[1].content[0].text, configurationUpdateMarker)
  const standard = await call(adapter, hotRequest)
  assert.equal(standard.request.messages.some(item => item.content?.[0]?.text === configurationUpdateMarker), false)
  hooks.dispose()
})

for (const stable of [false, true]) {
  test(`${stable ? 'Stable' : 'Standard'} puts the budget before its user and the exact time last`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: 500 })
    const { hooks, adapter, agent, step } = host({ ...config, astraConfigurationUpdate: stable })
    const { body } = await call(adapter, { ...await step(agent('placement'), active, 500), finalPayload: true })
    const user = body.input.findLastIndex(item => item.role === 'user')
    const at = body.input.findLastIndex((item, index) => index < user && typeof item.content === 'string' &&
      item.content.includes('The task deadline is '))
    const notice = body.input[at]
    assert.equal(notice.role, 'developer')
    assert.match(notice.content, /^<persistent_mode>|^<developer_instructions>/)
    assert.match(notice.content, /keep going/)
    assert.ok(notice.content.includes('The task deadline is 1970-01-02 00:00:00 UTC.'))
    assert.equal(body.input.at(-1).content, '<current_time_reminder>It is 1970-01-01 00:00:00 UTC.</current_time_reminder>')
    if (stable) assert.deepEqual(body.input.slice(at + 1, user).map(item => item.type), ['configuration_update', 'additional_tools'])
    else assert.equal(at, user - 1)
    hooks.dispose()

    const limited = host({ ...config, astraConfigurationUpdate: stable, astraMaxDurationMs: 1500 })
    const fixed = await call(limited.adapter, { ...await limited.step(limited.agent('limited'), active, 500), finalPayload: true })
    const text = fixed.body.input.findLast(item => typeof item.content === 'string' &&
      item.content.includes('The task deadline is ')).content
    assert.ok(text.includes('The task deadline is 1970-01-01 00:00:02.000 UTC.'))
    assert.ok(text.includes('Fixed limit: 1970-01-01 00:00:02.000 UTC. It cannot renew.'))
    limited.hooks.dispose()
  })
}

for (const stable of [false, true]) {
  test(`${stable ? 'Stable' : 'Standard'} replays a completed turn in place and starts a fresh fixed limit`, async () => {
    const at = Date.now() + 60_000
    const initial = { ...config, astraConfigurationUpdate: stable, astraMaxDurationMs: 1000 }
    const { hooks, adapter, agent, raw, step } = host(initial)
    const subject = agent('consecutive'), signal = new AbortController()
    const first = await step(subject, active, at, signal)
    const previous = await call(adapter, { ...first, finalPayload: true })
    const clockCall = { role: 'assistant', content: [{ type: 'tool-call', name: 'clock_curr_time' }] }
    const clockResult = { role: 'tool', content: [{ type: 'text', text: 'result' }] }
    const stepTwo = await step(subject, active, at + 1, signal, 2)
    const history = [...first.messages, clockCall, clockResult]
    const last = await call(adapter, { ...stepTwo, messages: history, finalPayload: true })
    assert.deepEqual(last.body.input.slice(0, previous.body.input.length), previous.body.input)
    hooks['session/event'](subject.session, { type: 'assistant/message', data: { turn: 1, step: 2 } })
    hooks['session/event'](subject.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    hooks['agent/status']({ agent: subject, status: 'idle' })

    Object.assign(raw, Config({ ...initial, astraMaxDurationMs: 3000 }))
    const next = await step(subject, active, at + 2, new AbortController(), 1, undefined, 2)
    const request = { ...next, messages: [...history, { role: 'assistant', content: [] }, ...next.messages], finalPayload: true }
    const { body } = await call(adapter, request)
    assert.deepEqual(body.input.slice(0, last.body.input.length), last.body.input)
    assert.equal(body.input.filter(item => item.type === 'configuration_update').length, Number(stable))
    assert.deepEqual(body.reasoning, last.body.reasoning)
    assert.deepEqual(body.tools, last.body.tools)
    const replacement = body.input.at(-3).content
    assert.match(replacement, /This replaces the previous task deadline[\s\S]*Any fixed limit from the previous task no longer applies/)
    assert.ok(replacement.includes(utc(at + 3002, true)))
    assert.doesNotMatch(replacement, /<persistent_mode>/)
    assert.equal(body.input.at(-2).role, 'user')
    assert.match(body.input.at(-1).content, /^<current_time_reminder>/)
    assert.deepEqual((await call(adapter, request)).body, body)
    assert.doesNotMatch(JSON.stringify(request.messages), /current_time_reminder|configuration_update/)
    hooks.dispose()
  })
}

test('only a confirmed, consecutive main turn can carry a Stable prefix', async () => {
  for (const boundary of ['ordinary', 'interrupted', 'attempt', 'unconfirmed', 'disposed', 'different session', 'tools restricted']) {
    const { hooks, adapter, agent, step } = host({ ...config, astraConfigurationUpdate: true })
    const subject = agent(boundary)
    const first = await step(subject)
    const sent = await call(adapter, { ...first, finalPayload: true })
    assert.equal(sent.body.input[1].type, 'configuration_update')
    const event = (type, data) => hooks['session/event'](subject.session, { type, data: { turn: 1, step: 1, ...data } })
    if (boundary === 'attempt') event('assistant/attempt')
    if (boundary !== 'unconfirmed') event('assistant/message')
    event('turn/end', { reason: { kind: boundary === 'interrupted' ? 'interrupted' : 'completed' } })
    if (boundary === 'disposed') hooks['agent/disposed']({ agent: subject })
    let turn = 2
    if (boundary === 'ordinary') {
      // No main adapter stream is needed to invalidate the previous state.
      await step(subject, normal, 1000, new AbortController(), 1, undefined, turn++)
    }
    if (boundary === 'tools restricted') subject.declarations = hooks.tools.getAll(subject).slice(0, 1)
    const next = await step(boundary === 'different session' ? agent(boundary) : subject,
      active, 2000, new AbortController(), 1, undefined, turn)
    const messages = [...first.messages, { role: 'assistant', content: [{ type: 'tool-call', name: 'clock_curr_time' }] }, ...next.messages]
    const { body } = await call(adapter, { ...next, messages, finalPayload: true })
    assert.equal(body.reasoning.effort, 'disabled', boundary)
    assert.ok(body.input.every(item => item.type !== 'configuration_update'), boundary)
    if (boundary === 'tools restricted') assert.deepEqual(body.tools.map(tool => tool.name), ['clock_curr_time'])
    assert.doesNotMatch(JSON.stringify(body.input), /previous task deadline/, boundary)
    hooks.dispose()
  }
})

test('the response from a rejected attempt cannot seed a turn after a middleware-only retry', async () => {
  for (const astraConfigurationUpdate of [false, true]) for (const rejected of ['assistant/attempt', 'llm/retry', 'llm/retry-started']) {
    const { hooks, adapter, agent, step } = host({ ...config, astraConfigurationUpdate })
    const subject = agent('late-attempt')
    const first = await step(subject)
    const event = type => hooks['session/event'](subject.session, { type, data: { turn: 1, step: 1, delayMs: 0 } })
    if (rejected === 'llm/retry-started') event('llm/retry')
    const gate = Promise.withResolvers(), entered = Promise.withResolvers()
    const late = Array.fromAsync(adapter.stream({ ...first, finalPayload: true,
      async onPayload(body) { entered.resolve(); await gate.promise; return body } }))
    await entered.promise
    event(rejected)
    gate.resolve()
    await late
    hooks['session/event'](subject.session, { type: 'assistant/message', data: { turn: 1, step: 1 } })
    hooks['session/event'](subject.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })

    const next = await step(subject, active, 1000, new AbortController(), 1, undefined, 2)
    const messages = [...first.messages, { role: 'assistant', content: [] }, ...next.messages]
    const { body } = await call(adapter, { ...next, messages, finalPayload: true })
    assert.equal(body.input[0].role, 'user')
    assert.doesNotMatch(JSON.stringify(body.input), /previous task deadline|1970-01-01 00:00:00 UTC/)
    const at = body.input.findLastIndex(item => typeof item.content === 'string' &&
      item.content.includes('<developer_instructions>'))
    assert.ok(at >= 0)
    assert.equal(body.input.at(-2).role, 'user')
    assert.ok(body.input.slice(at + 1, -2).every(item => item.type === 'configuration_update' || item.type === 'additional_tools'))
    assert.equal(body.input.at(-2).role, 'user')
    assert.match(body.input.at(-1).content, /^<current_time_reminder>/)
    hooks.dispose()
  }
})

test('unused carried prefixes are evicted at the session bound', async () => {
  const { hooks, adapter, agent, step } = host({ ...config, astraConfigurationUpdate: true })
  let oldest, newest
  for (let i = 0; i <= maxCarriedSessions; i++) {
    const subject = agent('prefix-' + i)
    const request = await step(subject)
    await call(adapter, { ...request, finalPayload: true })
    hooks['session/event'](subject.session, { type: 'assistant/message', data: { turn: 1, step: 1 } })
    hooks['session/event'](subject.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    oldest ??= { subject, request }
    newest = { subject, request }
  }
  for (const [{ subject, request }, replays] of [[oldest, false], [newest, true]]) {
    const next = await step(subject, active, 1000, new AbortController(), 1, undefined, 2)
    const { body } = await call(adapter, { ...next, messages: [...request.messages, ...next.messages], finalPayload: true })
    assert.equal(body.input[1].type === 'configuration_update', replays)
  }
  hooks.dispose()
})

test('a carried wire is compared only when replayed; a submitted mismatch retires Stable without a resend', async () => {
  for (const rewrite of [false, true]) {
    const { hooks, adapter, agent, step } = host({ ...config, astraConfigurationUpdate: true })
    const subject = agent('wire-carry')
    const event = (type, data) => hooks['session/event'](subject.session, { type, data })
    const first = await step(subject)
    let sends = 0
    const send = async (request, choice) => (await call(adapter, { ...request, finalPayload: true,
      onPayload(body) { sends++; return { ...body, tool_choice: choice } },
    })).body
    assert.equal((await send(first, 'auto')).reasoning.effort, 'medium')
    event('assistant/message', { turn: 1, step: 1 })
    event('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const second = await step(subject, active, 1000, new AbortController(), 1, undefined, 2)
    const prior = rewrite ? { ...first.messages[0], content: [{ type: 'text', text: 'edited' }] } : first.messages[0]
    second.messages = [prior, { role: 'assistant', content: [] }, ...second.messages]
    const changed = await send(second, 'none')
    assert.equal(changed.reasoning.effort, 'medium', 'the already submitted request is not replaced')
    assert.equal(sends, 2)
    const subsequent = await send(second, 'none')
    assert.equal(subsequent.reasoning.effort, rewrite ? 'medium' : 'disabled')
    assert.equal(subsequent.input.some(item => item.type === 'configuration_update'), rewrite)
    assert.equal(sends, 3)
    hooks.dispose()
  }
})

test('a sibling with the same projection but changed wire fields retires Stable in either response order', async () => {
  for (const heldChoice of ['auto', 'none']) {
    const { hooks, adapter, agent, step } = host({ ...config, astraConfigurationUpdate: true })
    const request = { ...await step(agent('wire-sibling')), finalPayload: true }
    const gate = Promise.withResolvers(), entered = Promise.withResolvers()
    const held = call(adapter, { ...request, async onPayload(body) {
      entered.resolve()
      await gate.promise
      return { ...body, tool_choice: heldChoice }
    } })
    await entered.promise
    try {
      const winner = await call(adapter, { ...request, onPayload: body => ({ ...body,
        tool_choice: heldChoice === 'auto' ? 'none' : 'auto',
      }) })
      assert.equal(winner.body.reasoning.effort, 'medium')
    } finally { gate.resolve() }
    assert.equal((await held).body.reasoning.effort, 'medium')
    assert.equal((await call(adapter, request)).body.reasoning.effort, 'disabled')
    hooks.dispose()
  }
})

test('a late serialized fork can retire the same chain after a step or attempt change', async () => {
  for (const boundary of ['step', 'retry']) {
    const { hooks, adapter, agent, step } = host({ ...config, astraConfigurationUpdate: true })
    const subject = agent('retired-wire'), ctrl = new AbortController()
    const first = { ...await step(subject, active, 0, ctrl), finalPayload: true }
    const event = type => hooks['session/event'](subject.session, { type, data: { turn: 1, step: 1, delayMs: 0 } })
    const gate = Promise.withResolvers(), entered = Promise.withResolvers()
    const late = call(adapter, { ...first, async onPayload(body) {
      entered.resolve()
      await gate.promise
      return { ...body, tool_choice: 'none' }
    } })
    await entered.promise
    const send = req => call(adapter, { ...req, onPayload: body => ({ ...body, tool_choice: 'auto' }) })
    let current
    try {
      assert.equal((await send(first)).body.reasoning.effort, 'medium')
      if (boundary === 'step') {
        event('step/end')
        current = { ...await step(subject, active, 1000, ctrl, 2), finalPayload: true,
          messages: [...first.messages, { role: 'assistant', content: [] }] }
      } else {
        for (const type of ['assistant/attempt', 'llm/retry', 'llm/retry-started']) event(type)
        current = first
      }
      assert.equal((await send(current)).body.reasoning.effort, 'medium')
    } finally { gate.resolve() }
    assert.equal((await late).body.reasoning.effort, 'medium')
    assert.equal((await send(current)).body.reasoning.effort, 'disabled')
    hooks.dispose()
  }
})

async function holdPayload(adapter, request) {
  const gate = Promise.withResolvers(), entered = Promise.withResolvers()
  const pending = call(adapter, { ...request, finalPayload: true, async onPayload(body) {
    entered.resolve()
    await gate.promise
    return body
  } })
  await Promise.race([entered.promise, pending.then(() => assert.fail('expected a suspended payload'))])
  return async () => { gate.resolve(); return (await pending).body }
}

const stableHost = () => host({ ...config, astraConfigurationUpdate: true })
const sendPayload = async (adapter, request) => (await call(adapter, { ...request, finalPayload: true })).body
const switchIndex = body => body.input.findIndex(item => item.type === 'configuration_update')

for (const when of ['before admission', 'after admission', 'after projection', 'after submission', 'after second turn', 'after a fresh anchor']) {
  test(`a source turn disputed ${when} cannot keep seeding later turns`, async () => {
    const { hooks, adapter, agent, step } = stableHost()
    const subject = agent('source-turn')
    const event = (type, turn = 1) => hooks['session/event'](subject.session, {
      type, data: { turn, step: 1, delayMs: 0, reason: { kind: 'completed' } },
    })
    const finish = turn => { for (const type of ['assistant/message', 'step/end', 'turn/end']) event(type, turn) }
    const first = await step(subject)
    const release = await holdPayload(adapter, { ...first, messages: [] })
    event('llm/retry')
    event('llm/retry-started')
    assert.equal(switchIndex(await sendPayload(adapter, first)), 1)
    finish(1)
    if (when === 'before admission') await release()
    const next = await step(subject, active, 1000, new AbortController(), 1, undefined, 2)
    const history = [...first.messages, { role: 'assistant', content: [] }, ...next.messages]
    const second = { ...next, messages: history }
    if (when === 'after a fresh anchor') history[0] = { ...history[0], content: [{ type: 'text', text: 'changed' }] }
    if (when === 'after admission') await release()
    const pending = when === 'after projection' ? await holdPayload(adapter, second) : undefined
    if (pending) await release()
    const body = pending ? await pending() : await sendPayload(adapter, second)
    if (when.endsWith('admission') || when === 'after a fresh anchor') {
      assert.equal(switchIndex(body), 3, 'use a fresh anchor rather than the disputed prefix')
      assert.doesNotMatch(JSON.stringify(body), /previous task deadline/)
      if (when === 'after a fresh anchor') {
        await release()
        assert.deepEqual(await sendPayload(adapter, second), body)
      }
    } else {
      assert.equal(switchIndex(body), 1, 'do not replace an already projected request')
      if (when === 'after second turn') {
        finish(2)
        await release()
        const third = await step(subject, active, 2000, new AbortController(), 1, undefined, 3)
        const result = await sendPayload(adapter, { ...third, messages: [...history, ...third.messages] })
        assert.equal(switchIndex(result), history.length + 1)
      } else {
        if (!pending) await release()
        assert.equal(switchIndex(await sendPayload(adapter, second)), -1)
      }
    }
    hooks.dispose()
  })
}

test('a retired Standard submission known before the first retry prevents a new Stable switch', async () => {
  const { hooks, adapter, agent, step } = stableHost()
  const subject = agent('early-fallback')
  const first = await step(subject)
  const release = await holdPayload(adapter, { ...first, messages: [] })
  for (const type of ['llm/retry', 'llm/retry-started']) {
    hooks['session/event'](subject.session, { type, data: { turn: 1, step: 1, delayMs: 0 } })
  }
  assert.equal(switchIndex(await release()), -1)
  assert.equal(switchIndex(await sendPayload(adapter, first)), -1)
  hooks.dispose()
})

test('a retired sibling extending the same baseline is checked even when the first live submission is two steps later', async () => {
  const { hooks, adapter, agent, step } = stableHost()
  const subject = agent('late-sibling'), ctrl = new AbortController()
  const first = await step(subject, active, 0, ctrl)
  await sendPayload(adapter, first)
  const second = await step(subject, active, 1000, ctrl, 2)
  const history = [...first.messages, { role: 'assistant', content: [] }]
  const release = await holdPayload(adapter, { ...second, messages: [...history, ...first.messages] })
  await step(subject, active, 2000, ctrl, 3)
  const fourth = { ...await step(subject, active, 3000, ctrl, 4), messages: history }
  assert.equal(switchIndex(await sendPayload(adapter, fourth)), 1)
  await release()
  assert.equal(switchIndex(await sendPayload(adapter, fourth)), -1)
  hooks.dispose()
})

test('concurrent identical final payloads do not diverge when one hook strips the reminder tag early', async () => {
  for (const earlyFirst of [true, false]) {
    const { hooks, adapter, agent, step } = stableHost()
    const request = await step(agent('identical-wire'))
    const clean = { ...request, onPayload(body) {
      for (const item of body.input) item.content = stripReminderTags(item.content)
      return body
    } }
    const release = await holdPayload(adapter, earlyFirst ? request : clean)
    const first = await sendPayload(adapter, earlyFirst ? clean : request)
    assert.deepEqual(await release(), first)
    assert.equal(switchIndex(await sendPayload(adapter, request)), 1)
    hooks.dispose()
  }
})

for (const configurationUpdate of [true, false]) {
  test(`same-baseline siblings compare the whole payload (${configurationUpdate ? 'Stable' : 'Standard'})`, async () => {
    const { hooks, adapter, agent, step } = host({ ...config, astraConfigurationUpdate: configurationUpdate })
    const subject = agent('different-temperature')
    const first = await step(subject)
    const changed = await holdPayload(adapter, first)
    const ordinary = await sendPayload(adapter, { ...first, onPayload: body => ({ ...body, temperature: 0.3 }) })
    const other = await changed()
    assert.deepEqual(ordinary, { ...other, temperature: 0.3 })
    if (configurationUpdate) assert.equal(switchIndex(await sendPayload(adapter, first)), -1)
    for (const type of ['assistant/message', 'step/end', 'turn/end']) {
      hooks['session/event'](subject.session, { type, data: { turn: 1, step: 1, reason: { kind: 'completed' } } })
    }
    const next = await step(subject, active, 1000, new AbortController(), 1, undefined, 2)
    const body = await sendPayload(adapter, { ...next, messages: [...first.messages, ...next.messages] })
    assert.doesNotMatch(JSON.stringify(body), /previous task deadline/)
    hooks.dispose()
  })
}

for (const timing of ['before close', 'after close', 'dispatch unknown', 'known before projection', 'second dispatch unknown']) {
  test(`a closed or aborted stream treats response evidence correctly: ${timing}`, async () => {
    const { hooks, adapter, agent, step, routes } = stableHost()
    const subject = agent(timing), ctrl = new AbortController()
    const provider = routes.get(active.provider).piProvider
    const stream = provider.streamSimple
    const answers = []
    let held
    const identical = timing === 'known before projection' || timing === 'second dispatch unknown'
    provider.streamSimple = async function* (model, context, options) {
      if (!held) return yield* stream.call(this, model, context, options)
      // Serialize without forwarding a response or response chunk. The
      // consumer can see usage before the provider establishes dispatch.
      for await (const { body } of stream.call(this, model, context, options)) {
        assert.equal(switchIndex(body), identical ? 1 : -1)
      }
      answers.push(() => options.onResponse({ status: 200, headers: {} }, model))
      yield { type: 'usage', usage: {} }
    }
    const first = await step(subject, active, 0, ctrl)
    assert.equal(switchIndex(await sendPayload(adapter, first)), 1)
    held = true
    const request = identical ? first : { ...first, messages: [] }
    const iterators = []
    for (let i = 0; i < (timing === 'second dispatch unknown' ? 2 : 1); i++) {
      const iterator = adapter.stream({ ...request, finalPayload: true })[Symbol.asyncIterator]()
      assert.equal((await iterator.next()).value.type, 'usage')
      iterators.push(iterator)
    }
    for (const type of ['assistant/message', 'step/end', 'turn/end']) {
      hooks['session/event'](subject.session, { type, data: { turn: 1, step: 1, reason: { kind: 'completed' } } })
    }
    if (timing.endsWith('close')) ctrl.abort()
    if (timing === 'before close') answers[0]()
    for (const iterator of iterators) await iterator.return()
    if (timing === 'after close') answers[0]()
    held = false
    const next = await step(subject, active, 1000, new AbortController(), 1, undefined, 2)
    if (identical) answers[0]()
    const history = [...first.messages, { role: 'assistant', content: [] }]
    const result = await sendPayload(adapter, { ...next, messages: [...history, ...next.messages] })
    assert.equal(switchIndex(result), timing === 'known before projection' ? 1 : history.length + 1)
    hooks.dispose()
  })
}

test('a duplicated control marker cannot leave the serializer or poison a later valid request', async () => {
  const { hooks, adapter, agent, step } = host({ ...config, astraConfigurationUpdate: true })
  const request = { ...await step(agent('control-marker')), finalPayload: true }
  for (const place of ['instructions', 'input history']) {
    await assert.rejects(call(adapter, { ...request, onPayload(body) {
      if (place === 'instructions') body.instructions = configurationUpdateMarker
      else body.input.push({ role: 'user', content: configurationUpdateMarker })
      return body
    } }), /extra configuration marker/)
  }
  const { body } = await call(adapter, request)
  assert.equal(body.reasoning.effort, 'medium')
  assert.doesNotMatch(JSON.stringify(body), /dsh_task_clock_(?:configuration_update|reminder)/)
  hooks.dispose()
})

for (const boundary of ['unchanged', 'changed tool', 'changed historical item']) {
  test(`Stable wire eviction accepts only a matching skeleton: ${boundary}`, async () => {
    const { hooks, adapter, agent, step } = host({ ...config, astraConfigurationUpdate: true })
    const subject = agent('evict'), ctrl = new AbortController()
    const messages = []
    const send = async (request, change = false) => (await call(adapter, { ...request, messages: [...messages], finalPayload: true,
      onPayload(body) {
        const extra = { type: 'function', name: change && boundary === 'changed tool' ? 'other' : 'external' }
        // A serializer-added declaration after the switch must still be checked.
        const at = body.input.findIndex(item => item.role === 'user') + 1
        body.input.splice(at, 0, { type: 'additional_tools', tools: [extra] })
        if (change && boundary === 'changed historical item') {
          body.input.find(item => item.role === 'assistant').content = 'edited by serializer'
        }
        return body
      },
    })).body
    const reminders = body => body.input.filter(item => typeof item.content === 'string' &&
      item.content.includes('<current_time_reminder>')).length
    let before
    for (let i = 1; i <= maxProjectedReminders; i++) {
      const request = await step(subject, active, i * 1000, ctrl, i)
      messages.push(i === 1 ? request.messages[0] : { role: 'assistant', content: [{ type: 'text', text: `step ${i}` }] })
      before = await send(request)
      assert.equal(before.reasoning.effort, 'medium')
    }
    assert.equal(reminders(before), maxProjectedReminders)
    const next = await step(subject, active, (maxProjectedReminders + 1) * 1000, ctrl, maxProjectedReminders + 1)
    messages.push({ role: 'assistant', content: [{ type: 'text', text: 'next' }] })
    const compacted = await send(next, true)
    assert.equal(compacted.reasoning.effort, 'medium')
    assert.ok(reminders(compacted) < maxProjectedReminders)
    assert.ok(!JSON.stringify(compacted).includes(reminderTagPrefix))
    if (boundary === 'unchanged') {
      assert.deepEqual(await send(next), compacted, 'the compacted payload is the full retry baseline')
    } else {
      const { body } = await call(adapter, { ...next, messages, finalPayload: true })
      assert.equal(body.reasoning.effort, 'disabled')
      assert.ok(body.input.every(item => item.type !== 'configuration_update'))
    }
    hooks.dispose()
  })
}

test('Stable evicts one of two identical same-second ticks without losing its prefix', async () => {
  const { hooks, adapter, agent, step } = stableHost()
  const subject = agent('same-second-eviction')
  const timeline = []
  const complete = (turn, step) => {
    for (const type of ['assistant/message', 'step/end', 'turn/end']) {
      hooks['session/event'](subject.session, { type, data: { turn, step, reason: { kind: 'completed' } } })
    }
    timeline.push({ role: 'assistant', content: [{ type: 'text', text: 'done ' + turn }] })
  }
  const time = '<current_time_reminder>It is 1970-01-01 00:00:00 UTC.</current_time_reminder>'
  const ticks = body => body.input.filter(item => item.content === time).length
  const first = await step(subject, active, 1)
  timeline.push(...first.messages)
  assert.equal(ticks(await sendPayload(adapter, { ...first, messages: [...timeline] })), 1)
  complete(1, 1)

  const ctrl = new AbortController()
  const second = await step(subject, active, 2, ctrl, 1, undefined, 2)
  timeline.push(...second.messages)
  assert.equal(ticks(await sendPayload(adapter, { ...second, messages: [...timeline] })), 2)
  for (let n = 2; n < maxProjectedReminders; n++) {
    timeline.push({ role: 'assistant', content: [{ type: 'text', text: 'step ' + n }] })
    const next = await step(subject, active, n * 1000, ctrl, n, undefined, 2)
    assert.ok(switchIndex(await sendPayload(adapter, { ...next, messages: [...timeline] })) >= 0)
  }
  complete(2, maxProjectedReminders - 1)
  const third = await step(subject, active, maxProjectedReminders * 1000, new AbortController(), 1, undefined, 3)
  const request = { ...third, messages: [...timeline, ...third.messages] }
  const compacted = await sendPayload(adapter, request)
  assert.equal(ticks(compacted), 1)
  assert.deepEqual(await sendPayload(adapter, request), compacted, 'eviction still admits a Stable retry')
  hooks.dispose()
})

test('a removed sticky baseline and a changed tool shape latch legacy for the turn', async () => {
  const stable = { ...config, astraConfigurationUpdate: true }
  const { hooks, adapter, agent, step, routes, reload } = host(stable)
  routes.get(active.provider).reasoning = 'high'
  const subject = agent('baseline'), controller = new AbortController()
  const first = await call(adapter, await step(subject, active, 0, controller, 1))
  assert.equal(first.request.messages[1].content[0].text, configurationUpdateMarker)

  const next = profiles()
  const profile = next.get(active.provider)
  profile.reasoning = 'medium'
  profile.piProvider.getModels()[0].thinkingLevelMap.high = null
  reload(next)
  const second = await call(adapter, await step(subject, active, 1000, controller, 2))
  assert.equal(second.request.messages.some(item => item.content?.[0]?.text === configurationUpdateMarker), false)

  const shaped = agent('shaped'), ctrl = new AbortController()
  const request = await step(shaped, active, 0, ctrl, 1)
  const anchored = await call(adapter, request)
  assert.equal(anchored.request.messages[1].content[0].text, configurationUpdateMarker)
  request.tools = request.tools.filter(tool => tool.name !== 'clock_sleep')
  const fallback = await call(adapter, request)
  assert.equal(fallback.request.messages.some(item => item.content?.[0]?.text === configurationUpdateMarker), false)
  hooks.dispose()
})

test('a new endpoint behind the same provider and model invalidates the previous prefix', async () => {
  const { hooks, adapter, agent, step, reload } = host({ ...config, astraConfigurationUpdate: true })
  const subject = agent('endpoint'), controller = new AbortController()
  const effort = async n => (await call(adapter, {
    ...await step(subject, active, n * 1000, controller, n), finalPayload: true,
  })).body.reasoning.effort
  assert.equal(await effort(1), 'medium')
  reload(profiles('https://other.example/v1'))
  assert.equal(await effort(2), 'disabled')
  reload(profiles())
  assert.equal(await effort(3), 'disabled')
  hooks.dispose()
})

test('Stable checks the captured endpoint and tool capabilities before the first provider read', async () => {
  for (const change of ['profile replacement', 'profile endpoint', 'model endpoint', 'declarations']) {
    for (const timing of ['prepared', 'prepared iterator', 'direct iterator']) {
      const { hooks, adapter, agent, step, routes, reload } = host({ ...config, astraConfigurationUpdate: true })
      const profile = routes.get(active.provider), [model] = profile.piProvider.getModels()
      const newURL = 'https://replacement.example/v1'
      if (change === 'model endpoint') model.baseUrl = profile.baseURL
      model.compat = { supportsAdditionalTools: true }
      let calls = 0
      function observe(profile) {
        const serialize = profile.piProvider.streamSimple
        profile.piProvider.streamSimple = function (...args) { calls++; return serialize.apply(this, args) }
      }
      observe(profile)
      const request = { ...await step(agent(change + timing)), finalPayload: true }
      const source = timing === 'direct iterator' ? adapter : await adapter.prepareCall(request.provider, request.model, request.signal)
      const held = timing === 'prepared' ? undefined : source.stream(request)
      if (change === 'profile replacement') {
        const next = profiles(newURL)
        next.get(active.provider).piProvider.getModels()[0].compat = { ...model.compat }
        observe(next.get(active.provider))
        reload(next)
      } else if (change === 'profile endpoint') profile.baseURL = newURL
      else if (change === 'model endpoint') model.baseUrl = newURL
      else model.compat.supportsAdditionalTools = false

      await assert.rejects(Array.fromAsync(held ?? source.stream(request)), /route changed/i)
      assert.equal(calls, 0)
      // A rejected iterator must leave the prefix available to a freshly captured call.
      for (const fresh of [adapter, await adapter.prepareCall(request.provider, request.model, request.signal)]) {
        const [result] = await Array.fromAsync(fresh.stream({ ...request, onPayload(body, resolved) {
          if (change === 'model endpoint') assert.equal(resolved.baseUrl, newURL)
          assert.equal(resolved.compat.supportsAdditionalTools, change !== 'declarations')
          return body
        } }))
        assert.equal(result.body.input[1].type, 'configuration_update')
      }
      assert.equal(calls, 2)
      hooks.dispose()
    }
  }
})

test('switching endpoints between turns cannot reuse an ordinary effort from the old gateway', async () => {
  const stable = { ...config, astraConfigurationUpdate: true }
  const { hooks, adapter, raw, agent, step, reload } = host(config)
  const high = { ...normal, reasoningEffort: 'high' }
  const subject = agent('new-endpoint', high)
  await call(adapter, await step(subject, high))
  hooks['session/event'](subject.session, { type: 'assistant/message', data: { turn: 1, step: 1 } })
  hooks['agent/status']({ agent: subject, status: 'idle' })

  Object.assign(raw, Config(stable))
  hooks['loader/volatile-update']()
  subject.model.select(active)
  const baseline = async () => {
    const request = await step(subject)
    const { body } = await call(adapter, { ...request, finalPayload: true })
    hooks['agent/status']({ agent: subject, status: 'idle' })
    return body.reasoning.effort
  }
  reload(profiles())
  assert.equal(await baseline(), 'high')
  const changed = profiles('https://new.example/v1')
  changed.get(active.provider).reasoning = 'low'
  reload(changed)
  assert.equal(await baseline(), 'low')
  hooks.dispose()
})

test('a fixed effort withheld by the resolved picker cannot remain the top-level baseline', async () => {
  const { hooks, adapter, agent, step, original, routes } = host({ ...config, astraConfigurationUpdate: true })
  const subject = agent('withheld'), controller = new AbortController()
  routes.get(active.provider).reasoning = 'high'
  const effort = async n => (await call(adapter, {
    ...await step(subject, active, n * 1000, controller, n), finalPayload: true,
  })).body.reasoning.effort
  assert.equal(await effort(1), 'high')
  original.resolveModel = async () => ({ reasoning: { efforts: [{ id: 'medium' }] } })
  assert.equal(await effort(2), 'disabled')
  hooks.dispose()
})

test('only completed ordinary main steps set the baseline, independently of the toggle return level', async () => {
  const { hooks, adapter, agent, step } = host({ ...config, astraConfigurationUpdate: true })
  const subject = agent('completed', normal)
  const ordinary = async (reasoningEffort, interrupted) => {
    const selection = { ...normal, reasoningEffort }
    subject.model.select(selection)
    const request = await step(subject, selection)
    await call(adapter, request)
    if (interrupted !== 'failure') hooks['session/event'](subject.session, {
      type: 'assistant/message', data: { turn: 1, step: 1, interrupted, message: { source: selection } },
    })
    hooks['agent/status']({ agent: subject, status: 'idle' })
  }
  const select = async () => {
    subject.model.select({ ...normal, reasoningEffort: 'max' })
    assert.equal((await hooks.persistent.handler({ agent: subject, rawInput: '', signal })).kind, 'success')
    const { body } = await call(adapter, { ...await step(subject), finalPayload: true })
    hooks['agent/status']({ agent: subject, status: 'idle' })
    assert.equal((await hooks.persistent.handler({ agent: subject, rawInput: '', signal })).kind, 'success')
    assert.equal(subject.model.current().reasoningEffort, 'max')
    return body.reasoning.effort
  }
  assert.equal(await select(), 'medium')
  await ordinary('high')
  await ordinary('low', 'failure')
  await ordinary('xhigh', true)
  assert.equal(await select(), 'high')
  await ordinary('off')
  assert.equal(await select(), 'disabled')
  hooks.dispose()
})

test('the switch precedes the exact initiating user and never follows earlier clock calls', async () => {
  for (const toolPrefix of ['clock', 'alternate']) {
    const { hooks, adapter, agent, step } = host({ ...config, toolPrefix, astraConfigurationUpdate: true })
    const subject = agent('boundary')
    const run = async transform => {
      const request = await step(subject)
      const [user] = request.messages
      const assistant = { role: 'assistant', content: [{ type: 'text', text: 'previous reply' }] }
      const context = { ...user, id: 'runtime', source: { kind: 'runtime-context' } }
      const messages = transform(assistant, user, context)
      const { body } = await call(adapter, { ...request, messages, finalPayload: true })
      return body
    }
    const first = await run((assistant, user, context) => [assistant, user, context])
    assert.deepEqual(first.input.map(item => item.type ?? item.role),
      ['assistant', 'developer', 'configuration_update', 'additional_tools', 'user', 'user', 'developer'])
    for (const shape of [
      (assistant, user, context) => [assistant, context],
      (assistant, user) => [user, assistant],
      (assistant, user) => [user, user],
      (assistant, user) => [{ ...assistant, content: [{ type: 'tool-call', name: toolPrefix + '_curr_time' }] }, user],
    ]) {
      const fallback = await run(shape)
      assert.equal(fallback.reasoning.effort, 'disabled')
      assert.equal(fallback.input.some(item => item.type === 'configuration_update'), false)
      assert.deepEqual(fallback.tools.map(tool => tool.name), [toolPrefix + '_curr_time', toolPrefix + '_sleep'])
    }
    hooks.dispose()
  }
})

test('a same-turn ordinary detour or host recovery permanently retires the original anchor', async () => {
  for (const recovery of [true, false]) {
    const { hooks, adapter, agent, step } = host({ ...config, astraConfigurationUpdate: true })
    const subject = agent('detour'), controller = new AbortController()
    const send = async (level, number) => {
      subject.model.select(level)
      const request = await step(subject, level, number * 1000, controller, number)
      return (await call(adapter, { ...request, finalPayload: true })).body
    }
    assert.equal((await send(active, 1)).reasoning.effort, 'medium')
    if (recovery) {
      const input = [{ id: 'resume', role: 'user', source: { kind: 'session-auto-resume' }, content: [] }]
      const request = await step(subject, active, 2000, controller, 2, input)
      assert.equal((await call(adapter, { ...request, finalPayload: true })).body.reasoning.effort, 'disabled')
    } else await send(normal, 2)
    assert.equal((await send(active, 3)).reasoning.effort, 'disabled')
    hooks.dispose()
  }
})

test('payload callbacks keep their own frozen projection across overlapping session steps', async () => {
  const stable = { ...config, astraConfigurationUpdate: true }
  const { hooks, adapter, agent, step } = host(stable)
  const subject = agent('overlap')
  const requestA = await step(subject)
  const prepared = await adapter.prepareCall(active.provider, active.model)
  const gate = Promise.withResolvers(), started = Promise.withResolvers()
  requestA.finalPayload = true
  requestA.onPayload = async body => { started.resolve(); await gate.promise; return body }
  const pending = Array.fromAsync(prepared.stream(requestA))
  await started.promise

  hooks['agent/status']({ agent: subject, status: 'idle' })
  const requestB = await step(subject, active, 1000, new AbortController(), 1)
  requestB.tools = requestB.tools.filter(tool => tool.name === 'clock_curr_time')
  requestB.finalPayload = true
  const [newest] = await Array.fromAsync(adapter.stream(requestB))
  gate.resolve()
  const [oldest] = await pending
  const names = body => body.input.flatMap(item => item.type === 'additional_tools'
    ? item.tools.map(tool => tool.name) : [])
  assert.deepEqual(names(oldest.body), ['clock_curr_time', 'clock_sleep'])
  assert.deepEqual(names(newest.body), ['clock_curr_time'])
  assert.equal(oldest.body.reasoning.effort, 'medium')
  assert.equal(newest.body.reasoning.effort, 'medium')
  hooks.dispose()
})

test('time coalesces within a second, renews at 12h and resets on a change of mode', async () => {
  const { hooks, adapter, step, agent } = host()
  const subject = agent('a'), ctrl = new AbortController()
  const messages = []
  const tick = async (at, i, choice = active) => {
    const request = await step(subject, choice, at, ctrl, i)
    messages.push(i === 1 ? request.messages[0] : { role: 'assistant', id: 'step-' + i, content: [] })
    return call(adapter, { ...request, messages: [...messages] })
  }
  const first = await tick(0, 1)
  const rapid = await tick(999, 2)
  assert.deepEqual(rapid.request.messages.slice(0, -1), first.request.messages)
  assert.equal(tail(await tick(1000, 3)), '<current_time_reminder>It is 1970-01-01 00:00:01 UTC.</current_time_reminder>')
  assert.match(tail(await tick(half - 1, 4)), /^<current_time_reminder>/)
  assert.ok(tail(await tick(half, 5)).includes(utc(day + half)))
  const plain = await tick(half + 1, 6, normal)
  assert.equal(plain.wire, 'medium')
  assert.doesNotMatch(JSON.stringify(plain.request), /persistent_mode|current_time_reminder/)
  assert.ok(tail(await tick(half + 2, 7)).includes(utc(day + half + 2)))
  assert.equal(deadlineAt(day, 5 * day), 6 * day)
  assert.equal(deadlineAt(10 * day, 1), day + 1)
  hooks.dispose()
})

test('a fixed limit caps renewals, coexists with earlier cuts and does not follow an independent turn', () => {
  for (const value of [-1, 0, 1.5, Infinity]) assert.throws(() => Config({ astraMaxDurationMs: value }))
  const clock = createClock(() => 0), a = {}
  const cap = day + half + 1
  assert.equal(clock.prepare(a, signal, 0, undefined, cap).until, day)
  assert.equal(clock.prepare(a, signal, half).until, day + half)
  assert.equal(clock.prepare(a, signal, day).until, cap)
  assert.equal(clock.prepare(a, signal, cap).until, cap)
  assert.equal(clock.prepare(a, new AbortController().signal, cap).until, day + cap)
  clock.dispose()
})

test('limits survive settings edits, switches and steers and guard dispatch, retries and tool admission', async t => {
  const start = 1_800_000_000_000
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const { agent, hooks, raw, adapter } = host({ ...config, astraMaxDurationMs: 1000 })
  const subject = agent('limited'), ctrl = new AbortController()
  const input = { id: 'original', source: { kind: 'user' }, content: [{ type: 'text', text: 'work' }] }
  async function enter(step, route, messages = []) {
    const pos = { step, turn: 1 }
    const decision = await hooks['agent/pre-step']({ ...pos, agent: subject, signal: ctrl.signal, modelSelection: route },
      () => ({ kind: 'enter', messages }))
    hooks['session/event'](subject.session, { type: 'step/start', data: pos, time: Date.now() })
    return { ...route, signal: ctrl.signal, messages: decision.messages, sessionId: subject.session.id }
  }
  const first = await enter(1, active, [input])
  assert.equal(first.messages[0].source.astraMaxDurationMs, 1000)
  assert.deepEqual(input.source, { kind: 'user' })
  assert.equal(first.messages[0].content, input.content)
  const deadline = utc(start + 1000, true)
  assert.ok(notice(await call(adapter, first)).includes(deadline))
  assert.match(notice(await call(adapter, first)), /cannot renew/)
  Object.assign(raw, Config({ ...config, astraMaxDurationMs: day }))
  hooks['loader/volatile-update']()
  t.mock.timers.tick(500)
  assert.equal((await call(adapter, await enter(2, normal))).wire, 'medium')
  const retry = await enter(3, active, [input])
  assert.equal(retry.messages[0], input)
  assert.ok(notice(await call(adapter, retry)).includes(deadline))
  const pending = adapter.stream(retry)
  assert.equal(hooks.guard({ agent: subject, toolStep: {} }), undefined)
  t.mock.timers.tick(500)
  await assert.rejects(Array.fromAsync(pending), /固定时限/)
  await assert.rejects(call(adapter, retry), /固定时限/)
  assert.match(hooks.guard({ agent: subject, toolStep: {} }), /固定时限/)
  assert.equal(hooks.guard({ agent: subject }), undefined)
  assert.equal(hooks.guard({ agent: agent('other'), toolStep: {} }), undefined)
  assert.equal((await call(adapter, { ...retry, purpose: 'compaction' })).wire, 'medium')
  await assert.rejects(enter(4, active, [input]), /固定时限/)
  hooks.dispose()
})

test('a fixed sleep shorter than the budget notices a wall-clock jump at its next minute check', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let now = 0
  const clock = createClock(() => now)
  const subject = {}
  clock.prepare(subject, signal, 0, undefined, day)
  const result = clock.sleep(subject, half, signal, true)
  now = day
  t.mock.timers.tick(60_000)
  assert.equal(JSON.parse(await result).reason, 'deadline')
  clock.dispose()
})

test('long retry waits recheck expiry and stop watching once the retry or step ends', async t => {
  const start = 1_800_000_000_000
  const duration = 2 ** 31 + day
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: start })
  const { agent, step, hooks } = host({ ...config, astraMaxDurationMs: duration })
  const cancelled = []
  for (const end of ['llm/retry-started', 'step/end', 'turn/end', 'abort', 'waiting']) {
    const subject = agent(end), controller = new AbortController()
    subject.cancel = (reason, options) => cancelled.push([end, reason.kind, options.keepInbox])
    await step(subject, active, start, controller)
    const emit = type => hooks['session/event'](subject.session, { type, data: { step: 1, turn: 1, delayMs: duration } })
    emit('llm/retry')
    if (end === 'abort') controller.abort()
    else if (end !== 'waiting') emit(end)
  }
  t.mock.timers.tick(60_000)
  assert.deepEqual(cancelled, [])
  t.mock.timers.setTime(start + duration)
  t.mock.timers.tick(60_000)
  assert.deepEqual(cancelled, [['waiting', 'hook', true]])
  hooks.dispose()
})

test('a pruned in-flight step still guards late tools while an ordinary step remains unlimited', async t => {
  const start = 1_800_000_000_000
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const { agent, step, hooks, raw } = host({ ...config, astraMaxDurationMs: 1000 })
  const subject = agent('late')
  const controller = new AbortController()
  await step(subject, active, start, controller)
  Object.assign(raw, Config({ ...config, provider: 'second' }))
  hooks['loader/volatile-update']()
  t.mock.timers.tick(1000)
  assert.match(hooks.guard({ agent: subject, toolStep: {} }), /固定时限/)
  await step(subject, normal, Date.now(), controller, 2)
  assert.equal(hooks.guard({ agent: subject, toolStep: {} }), undefined)
  hooks.dispose()
})

test('expiry wins over queued input without acknowledging it, but cancellation still throws', async () => {
  let now = 1000
  const clock = createClock(() => now)
  const agent = { inbox: { nextTurn: [{ id: 'later' }] } }, ctrl = new AbortController()
  const turn = clock.prepare(agent, ctrl.signal, 0, undefined, 1000)
  const wait = async () => JSON.parse(await clock.sleep(agent, half, signal, true))
  const stopped = await wait()
  assert.equal(stopped.reason, 'deadline')
  assert.equal(stopped.elapsed_ms, 0)
  assert.equal(turn.input.signal.aborted, false)
  assert.equal(turn.notified.size, 0)
  clock.interrupt(agent)
  assert.equal((await wait()).reason, 'deadline')
  assert.equal(turn.notified.size, 0)
  const cancelled = new AbortController()
  cancelled.abort()
  await assert.rejects(clock.sleep(agent, half, cancelled.signal, true), { name: 'AbortError' })
  now = 900
  assert.equal((await wait()).reason, 'input')
  assert.ok(turn.notified.has('later'))
  clock.dispose()
})

test('an input wake at the fixed limit reports expiry and leaves follow-up delivery to DSH', async () => {
  let at = 0
  const clock = createClock(() => at)
  const agent = { inbox: { nextTurn: [] } }
  const turn = clock.prepare(agent, signal, 0, undefined, 10_000)
  const result = clock.sleep(agent, half, signal, true)
  at = 10_000
  agent.inbox.nextTurn.push({ id: 'follow-up' })
  clock.interrupt(agent)
  assert.equal(JSON.parse(await result).reason, 'deadline')
  assert.equal(turn.notified.size, 0)
  assert.deepEqual(agent.inbox.nextTurn, [{ id: 'follow-up' }])
  clock.dispose()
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

test('only a Persistent stream with the gateway concurrency code delegates to the host rate-limit policy', async () => {
  const { hooks, adapter, agent, step } = host()
  const request = await step(agent('concurrency'))
  const prepared = await adapter.prepareCall(request.provider, request.model, request.signal)
  const message = 'gateway_concurrency_limit: Too many requests in flight'
  const failure = { code: 'PI_AI_ERROR', message, requestId: 'req_1', providerRetryAfterMs: 250 }
  const finish = async (input, error) => {
    const events = await Array.fromAsync(prepared.stream({ ...input, failure: error }))
    assert.equal(events.length, 2)
    return events[1].reason.failure
  }
  for (const prefix of ['', 'Error Code ']) {
    const error = Object.freeze({ ...failure, message: prefix + message })
    assert.deepEqual(await finish(request, error), { ...error, code: 'RATE_LIMIT' })
  }
  for (const text of ['gateway_concurrency_limit', 'Error Code undefined: gateway_concurrency_limit',
    'Error Code null: ' + message, 'Error Code unknown: ' + message, 'Error Code : ' + message, 'unknown: ' + message]) {
    const error = { ...failure, message: text }
    assert.deepEqual(await finish(request, error), { ...error, code: 'RATE_LIMIT' })
  }
  for (const other of [
    { ...failure, message: 'invalid_model: ' + message },
    { ...failure, message: 'gateway_concurrency_limit_unrelated: rejected' },
    { ...failure, message: 'Error Code insufficient_quota: ' + message },
    { ...failure, message: 'Error Code other: ' + message },
    { ...failure, message: 'Error Code null: Too many requests in flight' },
    { ...failure, message: 'Concurrency limit exceeded' },
    { ...failure, code: 'QUOTA_EXCEEDED' },
    { ...failure, status: 403 },
  ]) assert.equal(await finish(request, other), other)
  assert.equal(await finish({ ...request, purpose: 'session-title' }, failure), failure)
  assert.equal(await finish({ ...request, reasoningEffort: 'high' }, failure), failure)
  hooks.dispose()
})

test('only an explicit Persistent HTTP/2 stream failure delegates to the host transport policy', async () => {
  const { hooks, adapter, agent, step } = host()
  const request = await step(agent('transport'))
  const prepared = await adapter.prepareCall(request.provider, request.model, request.signal)
  const message = 'Upstream HTTP/2 stream failed'
  const failure = { code: 'PI_AI_ERROR', message, requestId: 'req_2', providerRetryAfterMs: 250 }
  const finish = async (input, error) => {
    const events = await Array.fromAsync(prepared.stream({ ...input, failure: error }))
    return events.at(-1).reason.failure
  }
  for (const prefix of ['', 'Error Code undefined: ', 'unknown: ', 'upstream_http2_stream_failed: ']) {
    const error = Object.freeze({ ...failure, message: prefix + message })
    assert.deepEqual(await finish(request, error), { ...error, code: 'TRANSPORT' })
  }
  for (const other of [
    { ...failure, message: 'invalid_model: ' + message },
    { ...failure, message: 'Error Code insufficient_quota: ' + message },
    { ...failure, message: 'Invalid input: ' + message },
    { ...failure, message: message + ' because the model is unavailable' },
    { ...failure, code: 'QUOTA' },
    { ...failure, status: 403 },
  ]) assert.equal(await finish(request, other), other)
  assert.equal(await finish({ ...request, purpose: 'compaction' }, failure), failure)
  assert.equal(await finish({ ...request, reasoningEffort: 'high' }, failure), failure)
  hooks.dispose()
})

test('only an explicit disabled-effort 400 gets a hint, with original details and no retry', async () => {
  const { hooks, adapter, agent, step } = host()
  const req = await step(agent('reject'))
  const rejection = 'Invalid value for "reasoning.effort": "disabled".'
  const choices = "Unsupported value: 'disabled'. Supported values are: 'low' and 'high'."
  const wrapped = error => 'example API error (400): ' + JSON.stringify(error)
  for (const [status, message, hint] of [[400, 'Unsupported reasoning effort: "disabled"', true],
    [400, 'Invalid value for "reasoning.effort": "disabled"', true],
    [400, '"disabled" is not supported for "reasoning.effort"', true],
    [400, 'example API error (400): ' + JSON.stringify({ message: 'Unsupported reasoning effort: "disabled"' }), true],
    [400, wrapped({ param: 'reasoning.effort', message: rejection }), true],
    [400, wrapped({ error: 'invalid_request_error', message: rejection, param: 'reasoning.effort' }), true],
    [400, wrapped({ error: rejection, message: 'Bad Request', param: 'reasoning.effort' }), true],
    [400, wrapped({ error: { error: { param: 'reasoning.effort', message: rejection } } }), true],
    [400, wrapped({ error: { error: { param: 'input', message: rejection } } }), false],
    [400, wrapped({ message: rejection, error: { param: 'input', message: 'Invalid content' } }), false],
    [400, wrapped({ param: 'reasoning.effort', error: { message: choices } }), true],
    [400, '400 ' + JSON.stringify({ error: { message: rejection } }), true],
    [400, 'Bad Request: ' + JSON.stringify({ error: { message: rejection } }), true],
    [400, 'Unsupported "reasoning.effort": disabled', true],
    [400, 'Unsupported reasoning.effort "disabled".', true],
    [400, 'Unsupported value: "disabled" is not supported for "reasoning.effort.', false],
    [400, wrapped({ error: rejection, message: 'Bad Request', param: 'input' }), false],
    [400, wrapped({ error: { param: 'reasoning.effort', message: choices } }), true],
    [400, wrapped({ message: choices }), false],
    [400, wrapped({ param: 'tool_choice', message: choices }), false],
    [400, wrapped({ param: 'reasoning.effort', message: choices.replace('disabled', 'high') }), false],
    [400, rejection.replaceAll('"', '\\"'), true],
    [400, wrapped({ error: { param: null, message: rejection } }), true],
    [400, wrapped({ message: 'Invalid input format.', received: rejection }), false],
    [400, wrapped({ message: 'Invalid value for "input": got ' + rejection }), false],
    [400, wrapped({ message: 'The tool input was: Unsupported reasoning effort: disabled' }), false],
    [400, 'example API error (400): 400 ' + JSON.stringify(rejection), true],
    [400, wrapped({ message: "Unsupported value: 'disabled' is not supported for 'reasoning.effort' with this model." }), true],
    [400, wrapped({ param: 'input', message: rejection }), false],
    [400, wrapped({ message: 'Invalid value for "reasoning.effort": "disabled-legacy".' }), false],
    [400, wrapped({ message: 'Invalid value for "reasoning.effort": "disabled/legacy".' }), false],
    [400, wrapped({ message: 'Unsupported reasoning effort: "disabled legacy".' }), false],
    [400, wrapped({ message: '"not-disabled" is not supported for "reasoning.effort"' }), false],
    [400, wrapped({ message: '"disabled" is not supported for "reasoning.effort.default"' }), false],
    [400, wrapped({ message: { detail: rejection } }), false],
    [400, wrapped({ message: rejection }).slice(0, -1), false],
    [undefined, 'API error (400): Invalid value for reasoning.effort: disabled', true],
    [undefined, 'Unsupported reasoning effort: disabled', false],
    [403, 'API error (400): Unsupported reasoning effort: disabled', false],
    [400, 'Invalid value for reasoning.effort: high', false],
    [400, 'Invalid value for "tool_choice": "disabled"', false],
    [429, 'unsupported reasoning effort disabled', false], [400, 'Invalid input', false]]) {
    const failure = { status, code: 'INVALID_REQUEST', message }
    const events = await Array.fromAsync(adapter.stream({ ...req, failure }))
    assert.equal(events.length, 2)
    assert.equal(events[0].wire, 'disabled')
    const error = events[1].reason.failure
    assert.ok(error.message.startsWith(message))
    assert.equal(error.message.includes('Astra Persistent requires'), hint, message)
    assert.equal(error.status, status)
    assert.equal(failure.message, message)
  }
  hooks.dispose()
})

test('an indexed 400 must refer to the update in this serialized Stable request', async () => {
  for (const mode of ['standard', 'stable', 'fallback']) for (const prepared of [false, true]) {
    const { hooks, adapter, agent, step } = host({ ...config, astraConfigurationUpdate: mode !== 'standard' })
    const req = await step(agent('indexed'))
    const source = prepared ? await adapter.prepareCall(req.provider, req.model, req.signal) : adapter
    const user = mode === 'fallback' ? { ...req.messages[0], id: 'unrelated' } : req.messages[0]
    const messages = [{ role: 'assistant', content: [{ type: 'text', text: 'history' }] }, user]
    const param = 'input[3].reasoning.effort', message = "Unsupported value: 'disabled'."
    for (const [detail, expected] of [
      [{ error: { param, message } }, mode === 'stable'],
      [{ message: JSON.stringify({ error: { param, message } }) }, mode === 'stable'],
      [{ param: 'tool_choice', message: JSON.stringify({ error: { param, message } }) }, false],
      [{ message: JSON.stringify({ echoed: { error: { param, message } } }) }, false],
      [{ param, error: { param, message } }, mode === 'stable'],
      [{ param: 'input[1].reasoning.effort', message }, false],
      [{ param: param + '.default', message }, false],
      [{ param: 'input[2].tool_choice', error: { param, message } }, false],
      [{ param: 'reasoning.effort', error: { param, message } }, false],
      [{ param, error: { param: 'reasoning.effort', message } }, false],
      [{ param, message: "Unsupported value: 'disabled' is not supported for 'tool_choice'." }, false],
    ]) {
      const failure = Object.freeze({ status: 400, message: JSON.stringify(detail) })
      const chunks = await Array.fromAsync(source.stream({ ...req, messages, failure, finalPayload: true,
        onPayload(body) {
          body.input.unshift({ role: 'system', content: 'host prefix' })
        } }))
      assert.equal(chunks.length, 2)
      assert.equal(chunks[0].body.input.findIndex(item => item.type === 'configuration_update'), mode === 'stable' ? 3 : -1)
      const result = chunks[1].reason.failure
      if (expected) assert.ok(result.message.startsWith(failure.message + '\nAstra Persistent requires'))
      else assert.equal(result, failure)
    }
    hooks.dispose()
  }
})

test('a conflicting field in a disabled-value error overrides the effort hint', async () => {
  const param = 'reasoning.effort'
  const value = "Unsupported value: 'disabled'"
  const other = value + " is not supported for 'tool_choice'"
  for (const astraConfigurationUpdate of [false, true]) {
    const { hooks, adapter, agent, step } = host({ ...config, astraConfigurationUpdate })
    const req = await step(agent('rejection-field'))
    const prepared = await adapter.prepareCall(req.provider, req.model, req.signal)
    for (const [body, hint] of [
      [{ param, message: value }, true],
      [{ param, message: value + '.' }, true],
      [{ param, message: value + ". Supported values are: 'low' and 'high'." }, true],
      [{ param, message: value + " is not supported for 'reasoning.effort'" }, true],
      [{ param, message: value + " Allowed values: 'low', 'high'." }, true],
      [{ param, message: other }, false],
      [{ param, message: value + " for 'tool_choice'." }, false],
      [{ param, error: { message: other } }, false],
      [{ param, error: other }, false],
      [{ param, message: other.replace(' is', '\nis') }, false],
      [{ param, message: other.replace('tool_choice', 'reasoning.effort.default') }, false],
      [{ param, message: value + " is not supported for 'reasoning.effort." }, false],
      [{ param: 'tool_choice', error: { param, message: value } }, false],
    ]) {
      const message = JSON.stringify(body)
      const failure = Object.freeze({ status: 400, code: 'INVALID_REQUEST', message })
      for (const source of [adapter, prepared]) {
        const events = await Array.fromAsync(source.stream({ ...req, failure }))
        assert.equal(events.length, 2)
        const error = events[1].reason.failure
        if (!hint) assert.equal(error, failure, message)
        else {
          assert.ok(error.message.startsWith(message + '\nAstra Persistent requires'), message)
          assert.equal(error.message.includes('configuration_update'), astraConfigurationUpdate)
        }
      }
    }
    hooks.dispose()
  }
})
