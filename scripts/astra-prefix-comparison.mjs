// Wire-level controls for the disposable Responses gateway. Never infer tokens
// or cache hits from these measurements, or print session keys or transcripts.
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'

const explicit = [
  { label: 'prefix', arms: ['ordinary', 'standard', 'stable'] },
  { label: 'long prefix', arms: ['ordinary', 'stable', 'standard'], seed: true },
]
export const prefixTrials = [...explicit, ...explicit.map(trial => ({
  ...trial, label: 'native ' + trial.label, native: true,
}))]

const history = Array.from({ length: 1024 }, (_, i) =>
  `Record ${i}: synthetic inventory item ${i * 37}, quantity ${i % 13}`.padEnd(63, '.') + '\n').join('')
const warmReply = 'Prefix control: previous assistant message 7b41'
const clocks = ['clock_curr_time', 'clock_sleep']
const updateItem = item => item.type === 'configuration_update'
const toolItem = item => item.type === 'additional_tools'
const isClock = tool => tool.name.startsWith('clock_')
const prompt = text => item => item.role === 'user' && item.content[0]?.text === text
const fields = body => Object.fromEntries(['instructions', 'tools', 'reasoning', 'include']
  .filter(key => Object.hasOwn(body, key)).map(key => [key, body[key]]))

// Only ask for a clock when the declarations in scope at the triggering
// input allow it. This is a fixture rule, not a claim about a real gateway.
export function prefixReply(scenario, body) {
  if (!scenario || !prefixTrials.some(t => scenario.startsWith(`probe ${t.label} `))) return
  if (scenario.endsWith(' seed') || scenario.endsWith(' warm')) {
    const seed = scenario.endsWith(' seed')
    return { type: 'message', id: seed ? 'msg_seed' : 'msg_warm', role: 'assistant',
      content: [{ type: 'output_text', text: seed ? history : warmReply, annotations: [] }] }
  }
  if (body.input.some(item => item.type === 'function_call')) return
  const at = body.input.findIndex(prompt(scenario))
  assert.ok(at >= 0)
  const prior = body.input.slice(0, at)
  const effort = prior.findLast(updateItem)?.reasoning.effort ?? body.reasoning?.effort
  if (effort !== 'disabled') return
  const tools = [...body.tools ?? [], ...prior.filter(toolItem).flatMap(item => item.tools)]
  assert.ok(tools.some(tool => tool.name === 'clock_curr_time'))
  return { type: 'function_call', id: 'fc_prefix', call_id: 'call_prefix', name: 'clock_curr_time', arguments: '{}' }
}

// Compare only within a session. Missing retention is not evidence of a TTL.
export function checkCacheFields(first, ...rest) {
  const states = []
  for (const key of ['prompt_cache_key', 'prompt_cache_retention', 'prompt_cache_options']) {
    const present = Object.hasOwn(first, key)
    for (const body of rest) {
      assert.ok(Object.hasOwn(body, key) === present && isDeepStrictEqual(body[key], first[key]), `${key} changed within session`)
    }
    states.push(present ? 'unchanged' : 'omitted')
  }
  return `key/retention/options ${states.join('/')}`
}

function prefixLength(before, after) {
  let n = 0
  while (n < before.length && JSON.stringify(before[n]) === JSON.stringify(after[n])) n++
  return n
}

// Sum the JSON UTF-8 sizes of whole matching input items only. This is not
// the byte prefix of the HTTP envelope (which also contains other fields).
function common(before, after) {
  const n = prefixLength(before, after)
  const bytes = items => items.reduce((total, item) => total + Buffer.byteLength(JSON.stringify(item)), 0)
  return `${n}/${before.length} items, ${bytes(before.slice(0, n))}/${bytes(before)} B`
}

function checkHistory(reference, actual) {
  assert.equal(prefixLength(reference, actual), reference.length, 'pre-user history changed')
}

function checkContinuation(first, next, replay) {
  assert.deepEqual(fields(next), fields(first))
  // Older Standard implementations regenerate the final reminder on each tool step.
  const kept = replay ? first.input : first.input.slice(0, -1)
  checkHistory(kept, next.input)
  if (!replay) {
    for (const body of [first, next]) assert.match(body.input.at(-1).content, /^<persistent_mode>/)
    assert.equal(next.input[kept.length].type, 'function_call')
  }
  const calls = next.input.filter(item => item.type === 'function_call')
  const outputs = next.input.filter(item => item.type === 'function_call_output')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, 'clock_curr_time')
  assert.equal(calls[0].call_id, 'call_prefix')
  assert.equal(outputs.length, 1)
  assert.equal(outputs[0].call_id, calls[0].call_id)
  assert.ok(next.input.indexOf(outputs[0]) > next.input.indexOf(calls[0]))
}

export function verifyPrefixTrial(cases, { label, arms, seed, native }, replayStandard, splitBudget) {
  const seeds = seed ? cases(label + ' seed', 3) : []
  const warm = cases(label + ' warm', 3)
  const captures = cases(label + ' compare', 5)
  const first = {}, next = {}
  const rows = []
  for (const [i, arm] of arms.entries()) {
    const body = captures.shift()
    first[arm] = body
    if (arm !== 'ordinary') next[arm] = captures.shift()
    const cache = checkCacheFields(warm[i], ...[seeds[i], body, next[arm]].filter(Boolean))
    const initial = warm[i].input.findLast(updateItem)?.reasoning.effort
    assert.equal(initial ?? warm[i].reasoning.effort, 'high')
    assert.equal(warm[i].input.length, warm[0].input.length)
    checkHistory(warm[0].input, warm[i].input)
    assert.deepEqual(fields(warm[i]), fields(warm[0]))
    if (seed) checkHistory(seeds[i].input, warm[i].input)
    rows.push(`${arm}: warm -> first ${common(warm[i].input, body.input)}` +
      (next[arm] ? `; first -> tool step ${common(body.input, next[arm].input)}` : '') + `; ${cache}`)
  }
  const { ordinary, standard, stable } = first
  // Session reminders can also have the user role. Match the exact prompt.
  const warmAt = warm[0].input.findIndex(prompt(`probe ${label} warm`))
  assert.ok(warmAt >= 0)
  if (seed) {
    const reply = warm[0].input.slice(0, warmAt).find(item => item.role === 'assistant')
    assert.ok(reply?.content[0].text === history, 'missing or truncated 64 KiB seed')
  }
  checkHistory(warm[0].input, ordinary.input)
  assert.deepEqual(fields(ordinary), fields(warm[0]))
  const at = ordinary.input.findIndex(prompt(`probe ${label} compare`))
  assert.ok(at > warm[0].input.length)
  const previous = ordinary.input.slice(0, at)
  const replies = previous.slice(warm[0].input.length).filter(item => item.role === 'assistant')
  assert.equal(replies.length, 1)
  assert.deepEqual(replies[0].content.map(part => part.text), [warmReply])
  if (Object.hasOwn(replies[0], 'id')) assert.equal(replies[0].id, 'msg_warm')
  // A native adapter can start with an additional_tools item and replay high
  // after earlier inputs. These are baseline declarations, not new switches.
  const baseline = previous.filter(toolItem)
  const initialTools = baseline.flatMap(item => item.tools)
  assert.equal(baseline.length, native && toolItem(previous[0]) ? 1 : 0)
  if (!native) assert.equal(ordinary.input.some(updateItem), false)
  assert.equal([...(ordinary.tools ?? []), ...initialTools].some(isClock), false)
  assert.ok(ordinary.input.filter(updateItem).every(item => item.reasoning.effort === 'high'))
  assert.equal(standard.reasoning.effort, 'disabled')
  // The inherited adapter can encode all initial tools as a leading batch.
  // With no ordinary tools (e.g. rc.2), Standard can create that batch for
  // the clocks alone. It is not a Stable declaration at the turn boundary.
  const standardOffset = Number(toolItem(standard.input[0]))
  assert.ok(standardOffset >= baseline.length)
  for (const body of [standard, next.standard]) {
    assert.equal(body.input.some(updateItem), false)
    const batches = body.input.filter(toolItem)
    assert.equal(batches.length, standardOffset)
    if (standardOffset) {
      assert.ok(native)
      assert.equal(batches[0], body.input[0])
      if (!baseline.length) {
        assert.ok(!ordinary.tools?.length && !body.tools?.length)
        assert.ok(batches[0].tools.every(isClock))
      }
    }
    const declared = [...body.tools ?? [], ...batches.flatMap(item => item.tools)]
    assert.deepEqual(declared.filter(isClock).map(tool => tool.name), clocks)
    assert.deepEqual(declared.filter(tool => !isClock(tool)), [...ordinary.tools ?? [], ...initialTools])
  }
  if (splitBudget) {
    const notice = stable.input[at]
    assert.equal(notice.role, 'developer')
    assert.match(notice.content, /^<persistent_mode>[\s\S]+<developer_instructions>/)
    const guidance = notice.content.split('\n\n<developer_instructions>')[0]
    const budget = notice.content.slice(guidance.length + 2)
    assert.match(budget, /^<developer_instructions>/)
    assert.match(guidance, /Use clock_curr_time/)
    // Standard strips the historical effort declarations on this route and
    // adds guidance to the first developer message, after any initial tools.
    // Both modes put this turn's budget before the initiating user message.
    const expected = ordinary.input.slice(baseline.length, at).filter(item => !updateItem(item))
    assert.equal(expected[0].role, 'developer')
    expected[0] = { ...expected[0], content: guidance + '\n\n' + expected[0].content }
    expected.push({ role: 'developer', content: budget }, ordinary.input[at])
    // The arms are separate sessions started at different instants. Compare the
    // new pre-user budget structurally, not its wall-clock timestamp.
    const normalize = items => JSON.parse(JSON.stringify(items)
      .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{3})?(?:Z| UTC)/g, '<time>'))
    checkHistory(normalize(expected), normalize(standard.input.slice(standardOffset)))
  } else {
    const reminder = stable.input.slice(at + 3).find(item => item.role === 'developer' &&
      typeof item.content === 'string' && item.content.startsWith('<persistent_mode>'))
    const guidance = /^<persistent_mode>\n([\s\S]+?)\nThe task deadline is /.exec(reminder?.content)?.[1]
    assert.match(guidance, /Use clock_curr_time/)
    // Standard strips the historical effort declarations on this route and
    // adds guidance to the first developer message, after any initial tools.
    const expected = ordinary.input.slice(baseline.length, at + 1).filter(item => !updateItem(item))
    assert.equal(expected[0].role, 'developer')
    expected[0] = { ...expected[0], content: guidance + '\n\n' + expected[0].content }
    checkHistory(expected, standard.input.slice(standardOffset))
  }
  assert.deepEqual(fields(stable), fields(ordinary))
  checkHistory(previous, stable.input)
  for (const body of [stable, next.stable]) {
    assert.equal(body.input.slice(at).filter(updateItem).length, 1)
    assert.equal(body.input.slice(at).filter(toolItem).length, 1)
  }
  const [update, added, user] = stable.input.slice(at + Number(splitBudget))
  assert.equal(update.type, 'configuration_update')
  assert.equal(update.reasoning.effort, 'disabled')
  assert.equal(added.type, 'additional_tools')
  assert.deepEqual(added.tools.map(tool => tool.name), clocks)
  assert.deepEqual(user, ordinary.input[at])
  checkContinuation(standard, next.standard, replayStandard)
  checkContinuation(stable, next.stable, true)

  // Negative controls on copies: a correct boundary alone must not pass.
  const edited = structuredClone(stable.input)
  const part = edited.find(item => item.role === 'assistant').content[0]
  const mid = Math.floor(part.text.length / 2)
  part.text = part.text.slice(0, mid) + '#' + part.text.slice(mid + 1)
  assert.throws(() => checkHistory(previous, edited), /pre-user history changed/)
  const changed = { ...stable }
  if (Object.hasOwn(changed, 'prompt_cache_key')) delete changed.prompt_cache_key
  else changed.prompt_cache_key = 'unexpected'
  assert.throws(() => checkCacheFields(stable, changed), /prompt_cache_key changed/)
  console.log(`${label}: Stable preserved ${at}/${at} pre-user items; negative controls rejected.\n  ${rows.join('\n  ')}`)
}

export function verifyAcrossTurns(cases, prefix, stable, splitBudget) {
  for (const kind of ['same', 'changed']) {
    const label = prefix + 'carry ' + kind
    const [first, last] = cases(label + ' first', 2)
    const [next] = cases(label + ' second', 1)
    assert.equal(prefixLength(last.input, next.input), last.input.length,
      `${label}: completed turn was not preserved (${last.reasoning?.effort} -> ${next.reasoning?.effort})`)
    checkHistory(first.input, last.input)
    assert.deepEqual(fields(last), fields(first))
    assert.deepEqual(fields(next), fields(last))
    const cache = checkCacheFields(first, last, next)

    const beforeUser = first.input.findIndex(prompt('probe ' + label + ' first'))
    assert.ok(beforeUser >= 0)
    const disabled = last.input.filter(item => updateItem(item) && item.reasoning.effort === 'disabled')
    const batches = last.input.filter(toolItem)
    if (stable) {
      assert.notEqual(first.reasoning?.effort, 'disabled')
      assert.equal(disabled.length, 1)
      assert.equal(disabled[0], last.input[beforeUser - 2])
      const clockBatches = batches.filter(item => item.tools.some(isClock))
      assert.equal(clockBatches.length, 1)
      assert.equal(clockBatches[0], last.input[beforeUser - 1])
      assert.deepEqual(clockBatches[0].tools.map(tool => tool.name), clocks)
      assert.ok(!(first.tools ?? []).some(isClock))
    } else {
      assert.equal(first.reasoning.effort, 'disabled')
      assert.equal(disabled.length, 0)
      assert.deepEqual([...first.tools ?? [], ...batches.flatMap(item => item.tools)].filter(isClock).map(tool => tool.name), clocks)
    }

    const deadline = /The task deadline is (.+? UTC|\S+Z)\.( This replaces the previous task deadline\.)?/
    const reminders = items => items.flatMap((item, index) => {
      const match = typeof item.content === 'string' && deadline.exec(item.content)
      if (!match) return []
      assert.equal(item.role, 'developer')
      if (!splitBudget) assert.match(item.content, /<current_time_reminder>/)
      return [{ timestamp: match[1], replacement: match[2], index }]
    })
    const initial = reminders(last.input)
    assert.equal(initial.length, 1)
    assert.equal(initial[0].replacement, undefined)
    const calls = last.input.filter(item => item.type === 'function_call')
    const outputs = last.input.filter(item => item.type === 'function_call_output')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].name, 'clock_curr_time')
    assert.equal(outputs.length, 1)
    assert.equal(outputs[0].call_id, calls[0].call_id)
    assert.ok(last.input.indexOf(outputs[0]) > last.input.indexOf(calls[0]))
    const rest = next.input.slice(last.input.length)
    const user = rest.findIndex(prompt('probe ' + label + ' second'))
    assert.ok(user > 0)
    assert.ok(rest.slice(0, user).some(item => item.role === 'assistant' && item.content[0]?.text === 'done'))
    assert.ok(rest.every(item => !updateItem(item) && !toolItem(item) && !item.type?.startsWith('function_call')))
    const replacement = reminders(rest)
    assert.equal(replacement.length, 1)
    assert.equal(replacement[0].replacement, ' This replaces the previous task deadline.')
    assert.equal(Date.parse(replacement[0].timestamp) - Date.parse(initial[0].timestamp), kind === 'same' ? 0 : 1000)
    if (splitBudget) {
      assert.equal(replacement[0].index, user - 1)
      assert.match(rest.at(-1).content, /^<current_time_reminder>/)
    } else {
      assert.ok(replacement[0].index > user)
    }
    console.log(`${prefix ? label : 'explicit ' + label}: ${stable ? 'Stable' : 'Standard'} kept ${common(last.input, next.input)} and replaced the deadline; ${cache}`)
  }
}

export function verifyRewrite(cases) {
  const [warm] = cases('rewrite warm', 1)
  const [first, copy, edited, restored] = cases('rewrite', 4)
  const cache = checkCacheFields(warm, first, copy, edited, restored)
  const at = warm.input.findIndex(prompt('probe rewrite warm'))
  assert.ok(at >= 0)
  checkHistory(warm.input, first.input)
  checkHistory(first.input, copy.input)
  assert.deepEqual(fields(copy), fields(first))
  assert.equal(first.reasoning.effort, 'high')
  assert.deepEqual(first.input.filter(updateItem).map(item => item.reasoning.effort), ['disabled'])
  assert.deepEqual(first.input.filter(toolItem).flatMap(item => item.tools.map(tool => tool.name)), clocks)
  for (const body of [edited, restored]) {
    assert.equal(body.reasoning.effort, 'disabled')
    assert.equal(body.input.some(item => updateItem(item) || toolItem(item)), false)
    assert.deepEqual(body.tools.filter(isClock).map(tool => tool.name), clocks)
    assert.ok(prompt(body === edited ? 'probe rewrite edit' : 'probe rewrite warm')(body.input[at]))
  }
  console.log(`explicit rewrite: Stable on unchanged copy, Standard on edit and after restoring history; ${cache}`)
}
