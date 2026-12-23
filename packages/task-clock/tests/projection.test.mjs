import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  applyConfigurationUpdate, configurationUpdateMarker, maxProjectedReminders, projectPersistent,
} from '../projection.js'

const start = Date.UTC(2026, 11, 22)
const iso = at => new Date(at).toISOString()
const message = text => ({ role: 'user', content: [{ type: 'text', text }] })
const tools = [
  { type: 'function', name: 'read_file' },
  { type: 'function', name: 'clock_curr_time' },
  { type: 'function', name: 'clock_sleep' },
]
const clockNames = ['clock_curr_time', 'clock_sleep']

function project(messages, time, previous, options = {}) {
  return projectPersistent({
    messages, time, previous, turn: 1, route: 'route', configurationUpdate: true,
    baseline: 'high', anchor: previous ? undefined : 0, ...options,
    content: renewed => (renewed ? 'renewed:' : 'time:') + time.time + ':' + time.deadline,
  })
}

function payload(projected, projection = {}) {
  return {
    instructions: 'test',
    input: projected.messages.map(item => ({ role: item.role, content: item.content[0].text })),
    tools: structuredClone(tools),
    reasoning: { effort: 'disabled', summary: 'auto' },
    ...projection,
  }
}

test('stable projection replays one anchor and keeps retries byte-identical', () => {
  const original = [message('work')]
  const first = project(original, { time: iso(start), deadline: iso(start + 1000) })
  assert.equal(first.state.configurationUpdate, true)
  assert.equal(first.messages[0].content[0].text, configurationUpdateMarker)
  assert.equal(first.state.entries.length, 1)

  const raw = [...original, { role: 'assistant', content: [] }, { role: 'tool', content: [] }]
  const time = { time: iso(start + 1000), deadline: iso(start + 1000) }
  const second = project(raw, time, first.state)
  assert.deepEqual(second.messages.slice(0, first.messages.length), first.messages)
  assert.equal(second.state.entries.length, 2)
  const retry = project(raw, time, second.state)
  assert.deepEqual(retry.messages, second.messages)
  assert.equal(retry.state.entries.length, 2)

  const body = applyConfigurationUpdate(payload(first), {
    configurationUpdate: true, baseline: first.state.baseline, clockNames, tools: clockNames,
  })
  assert.equal(body.reasoning.effort, 'high')
  assert.deepEqual(body.tools, [tools[0]])
  assert.equal(body.input[0].type, 'configuration_update')
  assert.equal(body.input[0].reasoning.effort, 'disabled')
  assert.deepEqual(body.input[1], { type: 'additional_tools', role: 'developer', tools: tools.slice(1) })
  assert.equal(body.input[2].role, 'user')
  assert.ok(!JSON.stringify(body).includes(configurationUpdateMarker))
})

test('stable mode latches legacy after an ineligible start, rewrite or route change', () => {
  const time = { time: iso(start), deadline: iso(start + 1000) }
  for (const previous of [undefined, project([message('old')], time).state]) {
    const input = previous ? [message('rewritten')] : [message('work')]
    const fallback = project(input, time, previous, { anchor: undefined })
    assert.equal(fallback.state.configurationUpdate, false)
    assert.equal(fallback.messages.length, 2)
    assert.notEqual(fallback.messages[0].content[0].text, configurationUpdateMarker)
    const next = project([...input, message('next')], { time: iso(start + 1000), deadline: time.deadline }, fallback.state)
    assert.equal(next.state.configurationUpdate, false)
    assert.equal(next.messages.length, 3)
  }
  const prior = project([message('work')], time)
  const changed = project([message('work'), message('next')], { time: iso(start + 1000), deadline: time.deadline },
    prior.state, { route: 'changed' })
  assert.equal(changed.state.configurationUpdate, false)
  const shaped = project([message('shaped')], time, undefined, { shape: ['system', ['clock_sleep']] })
  const shapedNext = project([message('shaped'), message('next')], { time: iso(start + 1000), deadline: time.deadline },
    shaped.state, { shape: ['system', ['clock_sleep']] })
  assert.equal(shapedNext.state.configurationUpdate, true)
  const changedShape = project([message('shaped'), message('next')], { time: iso(start + 1000), deadline: time.deadline },
    shaped.state, { shape: ['system', ['clock_curr_time']] })
  assert.equal(changedShape.state.configurationUpdate, false)
  const nextTurn = project([message('new task')], time, prior.state, { turn: 2, anchor: 0 })
  assert.equal(nextTurn.state.configurationUpdate, true)
})

test('reminder eviction retains the anchor and current renewed deadline', () => {
  assert.equal(maxProjectedReminders, 64)
  const messages = [message('work')]
  let previous
  let deadline = start + 24 * 3_600_000
  let anchor, anchorContent
  for (let i = 0; i <= maxProjectedReminders + 10; i++) {
    if (i === 3) deadline += 12 * 3_600_000
    const time = { time: iso(start + i * 1000), deadline: iso(deadline) }
    const result = project(messages, time, previous)
    previous = result.state
    const index = result.messages.findIndex(item => item.content[0].text === configurationUpdateMarker)
    anchor ??= index
    anchorContent ??= result.messages[anchor + 2].content[0].text
    assert.equal(index, anchor)
    assert.equal(result.messages[anchor + 2].content[0].text, anchorContent)
    assert.ok(previous.entries.length <= maxProjectedReminders)
    messages.push(message('step ' + i))
  }
  assert.ok(previous.entries.some(entry => entry.deadline === iso(deadline)))
  const final = project(messages, { time: iso(start + 100_000), deadline: iso(deadline) }, previous)
  assert.match(final.messages.at(-1).content[0].text, /time:/)
  assert.ok(final.messages.some(item => item.content[0].text.startsWith('renewed:') && item.content[0].text.endsWith(iso(deadline))))
  assert.equal(final.messages.filter(item => item.content[0].text === configurationUpdateMarker).length, 1)
})

test('rapid steps, multiple renewals and clock rollback do not move a switch or revive a retired prefix', () => {
  const messages = [{ ...message('ordinary'), role: 'assistant' }, message('work'), message('context')]
  const initial = structuredClone(messages)
  const turnStart = start + 24 * 3_600_000
  let previous, first
  let now = start
  let deadline = turnStart
  let evictions = 0
  for (let index = 0; index < 160; index++) {
    if (index % 17 === 4) {
      now += 12 * 3_600_000
      deadline = now + 24 * 3_600_000
    } else if (index % 10) now += 1000
    const time = { time: iso(now), deadline: iso(deadline) }
    const result = project(messages, time, previous, { anchor: previous ? undefined : 1 })
    first ??= result.messages
    assert.deepEqual(result.messages.slice(0, first.length), first)
    assert.equal(result.messages[1].content[0].text, configurationUpdateMarker)
    assert.equal(result.state.entries.findLast(entry => entry.deadline).deadline, time.deadline)
    if (previous && previous.entries.length > result.state.entries.length) evictions++
    assert.deepEqual(project(messages, time, result.state), result)
    previous = result.state
    messages.push(message('step ' + index))
  }
  assert.deepEqual(messages.slice(0, initial.length), initial)
  assert.equal(evictions, 2)
  const rollback = project(messages, { time: iso(start), deadline: iso(turnStart) }, previous)
  assert.equal(rollback.state.configurationUpdate, false)
  assert.equal(project(messages, { time: iso(now), deadline: iso(deadline) }, rollback.state).state.configurationUpdate, false)
})

test('native deferred clock declarations stay in place and satisfy activation', () => {
  for (const type of ['additional_tools', 'tool_search_output']) {
    const projected = project([message('work')], { time: iso(start), deadline: iso(start + 1000) })
    const body = payload(projected)
    body.tools = [tools[0], tools[1]]
    const marker = body.input.findIndex(item => item.content === configurationUpdateMarker)
    body.input.splice(marker, 0, { type, role: 'developer', tools: [tools[2]] })
    const result = applyConfigurationUpdate(body, {
      configurationUpdate: true, baseline: 'high', clockNames,
      tools: ['clock_curr_time'], deferredTools: ['clock_sleep'],
    })
    assert.deepEqual(result.tools, [tools[0]])
    const declarations = result.input.filter(item => item.type === 'additional_tools')
    assert.equal(declarations.length, type === 'additional_tools' ? 2 : 1)
    assert.deepEqual(result.input.find(item => item.type === type).tools, [tools[2]])
    assert.deepEqual(declarations.at(-1).tools, [tools[1]])
    assert.equal(JSON.stringify(result).match(/clock_sleep/g).length, 1)
  }
})

test('payload projection respects visible clock tools and legacy fallback', () => {
  const projected = project([message('work')], { time: iso(start), deadline: iso(start + 1000) })
  const onlyReader = applyConfigurationUpdate(payload(projected), {
    configurationUpdate: true, baseline: 'high', clockNames, tools: ['clock_curr_time'],
  })
  assert.deepEqual(onlyReader.tools, [tools[0]])
  assert.deepEqual(onlyReader.input[1].tools, [tools[1]])

  const noClocks = applyConfigurationUpdate(payload(projected), {
    configurationUpdate: true, baseline: undefined, clockNames, tools: [],
  })
  assert.deepEqual(noClocks.tools, [tools[0]])
  assert.equal(noClocks.input[0].type, 'configuration_update')
  assert.equal(noClocks.input.at(-1).role, 'developer')
  assert.equal(noClocks.input.some(item => item.type === 'additional_tools'), false)
  assert.equal(noClocks.reasoning.effort, undefined)
  assert.equal(noClocks.reasoning.summary, 'auto')

  const legacyBody = payload(projected)
  legacyBody.input = legacyBody.input.filter(item => item.content !== configurationUpdateMarker)
  const legacy = applyConfigurationUpdate(legacyBody, {
    configurationUpdate: false, baseline: 'high', clockNames, tools: clockNames,
  })
  assert.equal(legacy.reasoning.effort, 'disabled')
  assert.deepEqual(legacy.tools, tools)
  assert.equal(legacy.input.some(item => item.type === 'configuration_update'), false)

  const duplicate = payload(projected)
  duplicate.input.push({ role: 'developer', content: configurationUpdateMarker })
  assert.throws(() => applyConfigurationUpdate(duplicate, {
    configurationUpdate: true, baseline: 'high', clockNames, tools: clockNames,
  }), /invalid configuration updates/)
})

test('native initial declarations keep the ordinary prefix and move only visible clock functions', () => {
  const projected = project([message('work')], { time: iso(start), deadline: iso(start + 1000) })
  const custom = { type: 'custom', name: 'clock_curr_time' }
  const plan = { configurationUpdate: true, baseline: 'high', clockNames, tools: ['clock_curr_time'] }
  const body = payload(projected, { tools: [custom] })
  body.input.unshift({ type: 'additional_tools', role: 'developer', tools: [...tools, custom] })
  const result = applyConfigurationUpdate(body, plan)
  assert.deepEqual(result.tools, [custom])
  assert.deepEqual(result.input[0].tools, [tools[0], custom])
  assert.equal(result.input[1].type, 'configuration_update')
  assert.deepEqual(result.input[2].tools, [tools[1]])
  assert.equal(result.input[3].role, 'user')
  assert.doesNotMatch(JSON.stringify(result), /clock_sleep/)
})

test('native history requires its own final disabled switch and stays ahead of the new turn', () => {
  const projected = project([message('work')], { time: iso(start), deadline: iso(start + 1000) })
  const plan = { configurationUpdate: true, baseline: 'high', clockNames, tools: clockNames }
  const change = effort => ({ type: 'configuration_update', reasoning: { effort } })
  for (const ending of [undefined, 'medium', 'disabled']) {
    const body = payload(projected, { reasoning: { effort: 'medium' } })
    const previous = [change('high'), { role: 'assistant', content: 'prior turn' }]
    body.input.unshift(...previous)
    if (ending) body.input.push(change(ending))
    const original = structuredClone(body)
    if (ending !== 'disabled') {
      assert.throws(() => applyConfigurationUpdate(body, plan, true), /conflicting configuration updates/)
      assert.deepEqual(body, original)
    } else {
      const result = applyConfigurationUpdate(body, plan, true)
      assert.equal(result.reasoning.effort, 'medium')
      assert.deepEqual(result.input.slice(0, 3), [...previous, change('disabled')])
      assert.equal(result.input.filter(item => item.type === 'configuration_update').length, 2)
    }
  }
})

test('unexpected payloads never turn an anchored request into an unannounced protocol change', () => {
  const projected = project([message('work')], { time: iso(start), deadline: iso(start + 1000) })
  const plan = { configurationUpdate: true, baseline: 'high', clockNames, tools: clockNames }
  for (const override of [
    { truncation: 'auto' }, { reasoning: { mode: 'pro' } }, { input: [] },
    { input: [{ role: 'developer', content: configurationUpdateMarker }] },
    { tools: [tools[0], tools[1], { ...tools[2], type: 'custom' }] },
    { tools: [...tools, tools[1]] },
  ]) assert.throws(() => applyConfigurationUpdate(payload(projected, override), plan), /Astra Persistent/)
  const body = payload(projected)
  body.input[0].content = [{ type: 'input_text', text: configurationUpdateMarker }]
  body.input[1].content = configurationUpdateMarker
  applyConfigurationUpdate(body, plan)
  assert.equal(body.input[2].content, configurationUpdateMarker)
})

test('standard mode and latched fallback skip hashing the transcript', () => {
  const time = { time: iso(start), deadline: iso(start + 1000) }
  const messages = [{ ...message('text'), toJSON() { assert.fail('unexpected history scan') } }]
  const first = project(messages, time, undefined, { configurationUpdate: false })
  const later = project(messages, time, first.state)
  assert.equal(later.state.configurationUpdate, false)
  assert.equal(later.messages[0], messages[0])
})
