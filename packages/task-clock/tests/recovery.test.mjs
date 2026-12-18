import assert from 'node:assert/strict'
import { test } from 'node:test'
import { admitRecovery, interrupted, markLimit, recoveryCommand } from '../recovery.js'
import { maxSleepMs as half } from '../clock.js'

const day = 2 * half
const config = { provider: 'example', model: 'gpt-6.3-astra', astraClock: 'local', legacyProvider: 'legacy' }
const route = { provider: config.provider, model: config.model, reasoningEffort: 'persistent' }
const normal = { ...route, reasoningEffort: 'high' }
const start = (turn = 1) => ({ type: 'turn/start', data: { turn } })
const end = (kind = 'interrupted', turn = 1) => ({ type: 'turn/end', data: { turn, reason: { kind } } })
const step = time => ({ type: 'step/start', time })
const user = (source = { kind: 'user' }) => ({ type: 'user/message', data: { source } })
const header = (config = route) => ({ type: 'request/header', data: { header: { config } } })
const log = [start(), step(10), user(), header(), step(half + 9), end()]

function session(events = log, inheritedEventCount = 0) {
  return {
    id: 's', inheritedEventCount, seq: events.length,
    readEvents: async (from, to) => events.slice(from, to),
    requestHeader: () => events.findLast(e => e.type === 'request/header')?.data.header,
  }
}

test('recovery requires an interrupted, admitted turn owned by this session', async () => {
  const original = { sessionId: 's', turn: 1, deadline: day + 10, provider: route.provider, model: route.model }
  assert.deepEqual(await interrupted(session(), config), original)
  assert.equal(await interrupted(session(log, log.length), config), undefined)
  for (const last of ['aborted', 'completed', 'error', 'blocked', 'forked', 'max-tokens']) {
    assert.equal(await interrupted(session([...log.slice(0, -1), end(last)]), config), undefined)
  }
  for (const events of [[], [start(), end()], [start(), step(10), header(), end()],
    [start(), step(10), user(), header(normal), end()], [start(), step(NaN), user(), header(), end()],
    [...log, start(2)], [...log, start(2), end('interrupted', 2)]]) {
    assert.equal(await interrupted(session(events), config), undefined)
  }
})

test('recovery pages backward, skips old turns and stops at the inherited boundary', async () => {
  const tools = Array(600).fill({ type: 'tool/result' })
  const history = [...tools, ...log.slice(0, 4), ...tools, ...log.slice(4)]
  const subject = session(history)
  const ranges = []
  subject.readEvents = async (from, end) => {
    ranges.push([from, end])
    return history.slice(from, end)
  }
  assert.deepEqual(await interrupted(subject, config), await interrupted(session(), config))
  assert.deepEqual(ranges, [[950, 1206], [694, 950], [438, 694]])
  subject.inheritedEventCount = 601
  assert.equal(await interrupted(subject, config), undefined)
  assert.deepEqual(ranges.at(-1), [601, 694])
  const finished = session([...history, end('completed', 2)])
  finished.readEvents = async (from, to) => {
    assert.equal(to - from, 256)
    return [end('completed', 2)]
  }
  assert.equal(await interrupted(finished, config), undefined)
})

test('a cancelled lookup reads no further pages and never queues a recovery', async () => {
  const controller = new AbortController()
  const subject = session([...log, ...Array(500).fill({ type: 'tool/result' })])
  let reads = 0
  subject.readEvents = async () => { reads++; controller.abort(); return [] }
  const agent = { session: subject, model: { current: () => route }, status: 'idle',
    inbox: { nextStep: [], nextTurn: [] }, followup: () => assert.fail('cancelled') }
  const cmd = recoveryCommand(config, () => true, () => undefined, new WeakMap(), () => true, {})
  await assert.rejects(cmd.handler({ agent, rawInput: 'recover', signal: controller.signal }), { name: 'AbortError' })
  assert.equal(reads, 1)
})

test('recovery never borrows a previous turn or pre-switch header for new input', async () => {
  const previous = [start(), step(10), user(), header(), end('completed'), start(2)]
  const changed = { type: 'model/selection', data: normal }
  for (const next of [
    [step(20), user()],
    [changed, step(20), user()],
    [step(20), user(), header(), changed, step(30)],
    [step(20), user(), header(), step(30), user()],
  ]) {
    assert.equal(await interrupted(session([...previous, ...next, end('interrupted', 2)]), config), undefined)
  }
})

test('recovery folds sparse headers, renewals, changes of effort and interrupted continuations', async () => {
  const recover = async events => (await interrupted(session(events), config))?.deadline
  assert.equal(await recover([start(), step(10), user(), header(), step(half + 10), end()]), day + half + 10)
  const previous = [start(), step(10), user(), header(), end('completed'), start(2)]
  assert.equal(await recover([...previous, step(20), user(), header(), end('interrupted', 2)]), day + 20)
  assert.equal(await recover([...previous, step(20), user(), step(40), header(normal), step(50), step(70), header(),
    end('interrupted', 2)]), day + 70)
  const resume = { kind: 'astra-recovery', turn: 1, deadline: day + 10, provider: 'example', sessionId: 's' }
  const restored = source => recover([...log, start(2), step(100), user(source), header(), end('interrupted', 2)])
  assert.equal(await restored(resume), day + 10)
  for (const patch of [{ sessionId: 'other' }, { turn: 0 }, { provider: 'other' }, { deadline: 'malformed' }]) {
    assert.equal(await restored({ ...resume, ...patch }), undefined)
  }
})

test('status is read-only and recovery queues a single explicit continuation with no tool replay', async () => {
  const sent = [], pending = new WeakMap()
  const agent = {
    session: session(), model: { current: () => route }, status: 'idle',
    inbox: { nextStep: [], nextTurn: [] }, followup: msg => sent.push(msg),
  }
  const agents = { turnBoundaryOf: () => ({ lastTurn: 1, openTurnStartSeq: null }) }
  const cmd = recoveryCommand(config, () => true, () => undefined, pending, () => true, agents)
  const invoke = rawInput => cmd.handler({ agent, rawInput, signal: new AbortController().signal })
  assert.match((await invoke('')).text, /\/astra recover/)
  assert.equal(sent.length, 0)
  agent.inbox.nextTurn.push({})
  assert.equal((await invoke('recover')).kind, 'error')
  agent.inbox.nextTurn.length = 0
  const results = await Promise.all([invoke('recover'), invoke('recover')])
  assert.deepEqual(results.map(r => r.kind), ['success', 'error'])
  assert.equal(sent.length, 1)
  assert.equal(sent[0].source.deadline, day + 10)
  assert.equal(sent[0].source.legacy, undefined)
  const decision = { kind: 'enter', messages: sent }
  const { decision: admitted, restored } = admitRecovery(decision, pending.get(agent), false)
  assert.equal(restored, day + 10)
  assert.equal(admitted.messages[0].source.legacy, false)
  assert.equal(admitted.messages[0].source.kind, 'astra-recovery')
  assert.equal(sent[0].source.kind, 'astra-recovery-pending')
  assert.equal(sent[0].content[0].type, 'text')
  assert.equal(pending.get(agent).id, sent[0].id)
})

test('manual recovery keeps a fixed limit across interruptions and rejects expired work', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 20 })
  const pending = new WeakMap(), sent = []
  const first = [start(), step(10), user({ kind: 'user', astraMaxDurationMs: 1000 }), header(),
    step(20), user(), header(), end()]
  const agent = {
    session: session(first), status: 'idle', inbox: { nextStep: [], nextTurn: [] },
    model: { current: () => route }, followup: msg => sent.push(msg),
  }
  const agents = { turnBoundaryOf: () => ({ lastTurn: 1, openTurnStartSeq: null }) }
  const cmd = recoveryCommand(config, () => true, () => undefined, pending, () => true, agents)
  const invoke = rawInput => cmd.handler({ agent, rawInput, signal: AbortSignal.timeout(1000) })
  assert.match((await invoke('')).text, /固定上限/)
  assert.equal((await invoke('recover')).kind, 'success')
  const { decision } = admitRecovery({ kind: 'enter', messages: sent }, pending.get(agent), false)
  pending.delete(agent)
  const resumed = session([...first, start(2), step(500), user(decision.messages[0].source), header(),
    { type: 'compaction/end' }, step(800), end('interrupted', 2)])
  const saved = await interrupted(resumed, { ...config, astraMaxDurationMs: day })
  assert.equal(saved.expiresAt, 1010)
  assert.equal(saved.deadline, 1010)
  t.mock.timers.tick(990)
  assert.doesNotMatch((await invoke('')).text, /\/astra recover/)
  assert.equal((await invoke('recover')).kind, 'error')
  assert.equal(sent.length, 1)
})

test('a switch to Persistent in a tool loop starts the fixed limit at that step', async () => {
  const [notice] = markLimit([], 500)
  const events = [start(), step(10), user(), header(normal), step(100), user(notice.source), header(),
    step(150), header(normal), step(200), header(), end()]
  const saved = await interrupted(session(events), config)
  assert.equal(saved.expiresAt, 600)
  assert.equal(saved.deadline, 600)
})

test('a delayed recovery cannot replay a turn after another recovery has finished', async () => {
  const sent = [], pending = new WeakMap()
  const delayed = Promise.withResolvers()
  const agent = {
    session: session(), model: { current: () => route }, status: 'idle',
    inbox: { nextStep: [], nextTurn: [] }, followup: msg => sent.push(msg),
  }
  let reads = 0, lastTurn = 1
  agent.session.readEvents = async () => ++reads === 1 ? log : delayed.promise
  const agents = { turnBoundaryOf: () => ({ lastTurn, openTurnStartSeq: null }) }
  const cmd = recoveryCommand(config, () => true, () => undefined, pending, () => true, agents)
  const invoke = () => cmd.handler({ agent, rawInput: 'recover', signal: new AbortController().signal })
  const first = invoke(), stale = invoke()
  assert.equal((await first).kind, 'success')
  // The original continuation has already run and returned to idle.
  lastTurn++
  pending.delete(agent)
  delayed.resolve(log)
  assert.equal((await stale).kind, 'error')
  assert.equal(sent.length, 1)
})

test('automatic discovery never resumes one Astra variant on another model of the same provider', async () => {
  const auto = { astraClock: 'auto' }
  const fast = { ...route, model: route.model + '-fast' }
  const events = [start(), step(10), user(), header(), step(100), header(fast), end()]
  const saved = await interrupted(session(events), auto)
  assert.equal(saved.model, fast.model)
  assert.equal(saved.deadline, day + 100)
  const agent = {
    session: session(events), model: { current: () => route }, status: 'idle',
    inbox: { nextStep: [], nextTurn: [] }, followup: () => assert.fail('cross-model resume'),
  }
  const cmd = recoveryCommand(auto, () => true, () => undefined, new WeakMap(), () => true)
  assert.equal((await cmd.handler({ agent, rawInput: 'recover', signal: AbortSignal.timeout(1000) })).kind, 'error')
})

test('a resumed turn can switch models or providers and resume again with only the final clock', async () => {
  const auto = { astraClock: 'auto' }
  const resume = { kind: 'astra-recovery', turn: 1, sessionId: 's', provider: route.provider, deadline: day + 10 }
  for (const notice of [resume, { ...resume, model: route.model }]) {
    for (const next of [{ ...route, model: route.model + '-fast' }, { ...route, provider: 'second' }]) {
      const resumeTurn = (...steps) => interrupted(session([
        ...log, start(2), step(100), user(notice), ...steps, end('interrupted', 2),
      ]), auto)
      const change = { type: 'model/selection', data: next }
      const switched = [header(), change, step(200), header(next)]
      assert.deepEqual(await resumeTurn(...switched, step(300)), {
        sessionId: 's', turn: 2, deadline: day + 200, provider: next.provider, model: next.model,
      })
      assert.equal((await resumeTurn(...switched, step(half + 200)))?.deadline, day + half + 200)
      assert.equal((await resumeTurn(...switched, step(400), header()))?.deadline, day + 400)
      // A later matching request cannot retroactively accept an earlier notice.
      assert.equal(await resumeTurn(header(next), step(300), header()), undefined)
      assert.equal(await resumeTurn(header(normal), step(300), header()), undefined)
      assert.equal(await resumeTurn(step(300), header()), undefined)
    }
  }
})

test('pinning the final route does not retroactively disqualify an admitted recovery', async () => {
  const resume = { kind: 'astra-recovery', turn: 1, sessionId: 's', provider: route.provider, deadline: day + 10 }
  for (const notice of [resume, { ...resume, model: route.model }]) {
    for (const final of [{ ...route, model: route.model + '-fast' }, { ...route, provider: 'other' }]) {
      const pinned = { ...config, provider: final.provider, model: final.model }
      const retry = (scope, first = route) => interrupted(session([
        ...log, start(2), step(100), user(notice), header(first), step(200), header(final), end('interrupted', 2),
      ]), scope)
      const saved = await retry(pinned)
      assert.equal(saved?.deadline, day + 200)
      assert.deepEqual(saved, await retry({ astraClock: 'auto' }))
      assert.equal(await retry(config), undefined)
      assert.equal(await retry(pinned, normal), undefined)
      assert.equal(await retry(pinned, { ...route, reasoningEffort: 'medium' }), undefined)
    }
  }
})

test('a 0.2 recovery uses the interrupted turn header after selecting Fast and switching back to automatic', async () => {
  const fast = { ...route, model: route.model + '-fast' }
  const updated = { ...config, astraClock: 'auto', model: fast.model }
  const old = { kind: 'astra-recovery', turn: 1, deadline: day + 10, provider: route.provider, sessionId: 's' }
  const attempt = (previous, target) => interrupted(session([
    ...previous, start(2), step(100), user(old), header(target), end('interrupted', 2),
  ]), updated)
  assert.equal((await attempt(log, route))?.deadline, day + 10)
  assert.equal((await attempt([...log.slice(0, -1), ...Array(400).fill({ type: 'tool/result' }), end()], route))?.deadline, day + 10)
  assert.equal(await attempt(log, fast), undefined)
  assert.equal(await attempt([], fast), undefined)
  assert.equal(await attempt([start(), step(10), user(), header(normal), end()], route), undefined)
  assert.equal(await attempt([start(), step(10), user(), header(), end('completed')], route), undefined)
  assert.equal(await attempt([start(), step(10), user(), header(), end(), start(1), end()], route), undefined)
})

test('a recovery notice predating model ids follows the interrupted legacy model after changing the primary', async () => {
  const updated = { ...config, model: route.model + '-fast', legacyModel: route.model }
  const legacy = { ...route, provider: config.legacyProvider, reasoningEffort: 'medium' }
  const old = { kind: 'astra-recovery', turn: 1, deadline: day + 10, provider: legacy.provider, sessionId: 's' }
  const attempt = async model => interrupted(session([start(), step(10), user(), header(legacy), end(),
    start(2), step(100), user(old), header({ ...legacy, model }),
    end('interrupted', 2)]), updated)
  assert.equal((await attempt(legacy.model))?.deadline, day + 10)
  assert.equal(await attempt(updated.model), undefined)
})

test('new recovery notices remember the historical legacy mapping across edits and removal', async () => {
  for (const effort of ['medium', undefined]) {
    const legacy = { ...route, provider: config.legacyProvider, reasoningEffort: effort }
    const history = [start(), step(10), user(), header(legacy), end()]
    const sent = []
    const agent = {
      session: session(history), model: { current: () => legacy }, status: 'idle',
      inbox: { nextStep: [], nextTurn: [] }, followup: msg => sent.push(msg),
    }
    const agents = { turnBoundaryOf: () => ({ lastTurn: 1, openTurnStartSeq: null }) }
    const pending = new WeakMap()
    const cmd = recoveryCommand(config, () => true, () => undefined, pending, () => true, agents)
    const result = await cmd.handler({ agent, rawInput: 'recover', signal: AbortSignal.timeout(1000) })
    assert.equal(result.kind, 'success')
    const { source } = admitRecovery({ kind: 'enter', messages: sent }, pending.get(agent), true).decision.messages[0]
    assert.equal(source.legacy, true)
    const retry = (scope, notice = source, first = legacy) => interrupted(session([
      ...history, start(2), step(100), user(notice), header(first), step(200), header(), end('interrupted', 2),
    ]), scope)
    const remapped = { ...config, legacyModel: route.model + '-fast' }
    for (const scope of [remapped, { ...config, legacyProvider: 'another' }, { astraClock: 'auto' }]) {
      assert.deepEqual(await retry(scope), {
        sessionId: 's', turn: 2, deadline: day + 200, provider: route.provider, model: route.model,
      })
      assert.equal(await retry(scope, { ...source, legacy: false }), undefined)
      assert.equal(await retry(scope, sent[0].source), undefined)
      assert.equal(await retry(scope, source, { ...legacy, reasoningEffort: 'high' }), undefined)
      assert.equal(await retry(scope, source, { ...legacy, reasoningEffort: 'persistent' }), undefined)
      assert.equal(await retry(scope, source, { ...legacy, model: remapped.legacyModel }), undefined)
    }
    const { legacy: marker, ...unmarked } = source
    const { model, ...old } = unmarked
    for (const historical of [unmarked, old]) {
      assert.equal((await retry(config, historical))?.deadline, day + 200)
      assert.equal(await retry(remapped, historical), undefined)
      assert.equal(await retry({ ...config, legacyProvider: 'another' }, historical), undefined)
    }
    assert.equal(await retry({ ...config, model: remapped.legacyModel }), undefined)
  }
})
