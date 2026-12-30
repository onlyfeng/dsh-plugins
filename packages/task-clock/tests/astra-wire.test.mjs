import assert from 'node:assert/strict'
import { test } from 'node:test'
import { extendsWire, measureWire } from '../astra-wire.js'
import { reminderMarker, reminderTagPrefix, tagProjectedReminder } from '../projection.js'

const user = content => ({ role: 'user', content })
const developer = content => ({ role: 'developer', content })
const tag = (text = 'clock-1') => text + '\n' + reminderMarker
const switchItem = { type: 'configuration_update', reasoning: { effort: 'disabled' } }
const declaration = name => ({ type: 'additional_tools', tools: [{ type: 'function', name }] })
const body = {
  model: 'gpt-6.3-astra', instructions: 'work', tools: [{ type: 'function', name: 'external' }],
  tool_choice: 'auto', parallel_tool_calls: true, reasoning: { effort: 'high' },
  text: { format: { type: 'text' }, verbosity: 'low' }, previous_response_id: 'first',
  conversation: { id: 'fixture' }, prompt: { id: 'fixture', version: '1' },
  input: [switchItem, declaration('clock'), user('go'), developer(tag()), declaration('later')],
}
const measure = (payload, previous, texts = ['clock-1', 'clock-2']) => measureWire(payload, texts.map(tag), previous)

test('the full wire and eviction skeleton both bind all request fields, including omission vs. null', () => {
  const prior = measure(body).wire
  for (const [key, value] of Object.entries({
    model: 'different', instructions: 'different', tools: [], tool_choice: 'none', parallel_tool_calls: false,
    reasoning: { effort: 'medium' }, text: { ...body.text, verbosity: 'high' },
    previous_response_id: null, conversation: null, prompt: { id: 'fixture', version: '2' },
  })) {
    const { wire } = measure({ ...body, [key]: value }, prior)
    assert.equal(extendsWire(prior, wire, false), false, key)
    assert.equal(extendsWire(prior, wire, true), false, key)
  }
  const absent = measure({ ...body, conversation: undefined }).wire
  assert.equal(extendsWire(absent, measure({ ...body, conversation: null }, absent).wire, false), false)
  assert.equal(extendsWire(prior, undefined, false), false)
})

test('whole-body evidence sees sampling changes without changing the prefix digest', () => {
  const prior = measure(body).wire
  const changed = measure({ ...body, temperature: 0.3 }, prior).wire
  assert.equal(extendsWire(prior, changed, false), true)
  assert.notEqual(changed.body, prior.body)
  const untagged = { ...body, input: body.input.with(3, developer('clock-1')) }
  assert.equal(measure(untagged, prior).wire.body, prior.body)
})

test('only real reminder eviction may rewrite the full prefix, and never the switch or any tool item', () => {
  const prior = measure(body).wire
  const input = [switchItem, declaration('clock'), user('go'), declaration('later'), user('more'), developer(tag('clock-2'))]
  const evicted = measure({ ...body, input }, prior)
  assert.equal(extendsWire(prior, evicted.wire, true), true)
  assert.equal(extendsWire(prior, evicted.wire, false), false)
  const retry = measure({ ...body, input }, evicted.wire)
  assert.equal(extendsWire(evicted.wire, retry.wire, false), true)
  assert.deepEqual(retry.payload, evicted.payload)
  for (const [index, replacement] of [[0, { ...switchItem, reasoning: { effort: 'low' } }],
    [1, declaration('changed-clock')], [3, declaration('changed-later')]]) {
    assert.equal(extendsWire(prior, measure({ ...body, input: input.with(index, replacement) }, prior).wire, true), false)
  }
  assert.equal(extendsWire(prior, measure({ ...body, input: input.slice(0, 3) }, prior).wire, true), false)
})

test('an untagged host copy is not exempt, but an unchanged host copy survives reminder eviction', () => {
  const input = [user('first'), developer('clock-1'), developer(tag()), user('last')]
  const { wire } = measure({ input })
  const evicted = { input: [input[0], input[1], input[3], user('more')] }
  assert.equal(extendsWire(wire, measure(evicted, wire).wire, true), true)
  evicted.input[1] = developer('changed host message')
  assert.equal(extendsWire(wire, measure(evicted, wire).wire, true), false)
})

test('ambiguous tagged text and messages with extra blocks stay in the skeleton; no tag is sent', () => {
  const text = { type: 'input_text', text: tag() }
  const image = { type: 'input_image', image_url: 'fixture' }
  const ambiguous = [
    [developer(tag()), developer(tag())],
    [developer(tag()), user([{ type: 'input_text', text: tag() }])],
    [developer([text, image])],
    [developer([text, { type: 'input_text', text: 'extra' }])],
    [developer(tag('host edited'))],
    [developer(tag() + '\n' + reminderMarker)],
    [{ type: 'custom', ...developer(tag()) }],
  ]
  for (const items of ambiguous) {
    const request = { input: [user('first'), ...items, user('last')] }
    const measured = measure(request)
    assert.equal(measured.wire.skeletonLength, request.input.length)
    assert.ok(JSON.stringify(request).includes(reminderMarker), 'original is not mutated')
    assert.ok(!JSON.stringify(measured.payload).includes(reminderMarker))
    const next = measure({ input: [user('first'), user('last')] }, measured.wire)
    assert.equal(extendsWire(measured.wire, next.wire, true), false)
  }
  const valid = measure({ input: [{ type: 'message', ...developer([text]) }] })
  assert.equal(valid.wire.skeletonLength, 0)
  assert.deepEqual(valid.payload.input[0].content, [{ type: 'input_text', text: 'clock-1' }])
  const extraField = measure({ input: [developer(tag())], instructions: tag() })
  assert.equal(extraField.wire.skeletonLength, 1, 'a duplicate outside the transcript still makes ownership ambiguous')
  assert.equal(extraField.payload.instructions, 'clock-1')
  assert.deepEqual(measure({ input: [developer(tag() + '\n' + reminderMarker)] }).payload.input, [developer('clock-1')])
})

test('same-text reminders have separate ownership but a host copy still prevents eviction', () => {
  const a = tagProjectedReminder('same tick', 1, 1), b = tagProjectedReminder('same tick', 2, 1)
  const old = { input: [user('start'), developer(a), developer(b)] }
  const measured = measureWire(old, [a, b])
  assert.equal(measured.wire.skeletonLength, 1)
  assert.ok(!JSON.stringify(measured.payload).includes(reminderTagPrefix))
  const next = { input: [user('start'), developer(a), user('continue')] }
  assert.ok(extendsWire(measured.wire, measureWire(next, [a], measured.wire).wire, true))
  const ambiguous = measureWire({ ...old, instructions: b }, [a, b]).wire
  const changed = measureWire({ ...next, instructions: b }, [a], ambiguous).wire
  assert.equal(extendsWire(ambiguous, changed, true), false)
})
