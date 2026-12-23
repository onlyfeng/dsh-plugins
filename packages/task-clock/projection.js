import { createHash, randomUUID } from 'node:crypto'

export const maxProjectedReminders = 64
// A literal in the user's history must never become a control instruction.
export const configurationUpdateMarker = '<dsh_task_clock_configuration_update:' + randomUUID() + '>'

const update = text => ({
  role: 'developer', source: { kind: 'task-clock' }, content: [{ type: 'text', text }],
})
const record = value => value && typeof value === 'object' && !Array.isArray(value)

export function projectPersistent(input) {
  const { messages, time, turn, configurationUpdate, baseline, content } = input
  const previous = input.previous?.turn === turn ? input.previous : undefined
  const fallback = () => ({
    messages: [...messages, update(content(false))],
    state: { turn, configurationUpdate: false },
  })
  const anchor = previous ? previous.anchor : input.anchor
  if (!configurationUpdate || !Number.isInteger(anchor) || messages[anchor]?.role !== 'user' ||
      (previous && (!previous.configurationUpdate || messages.length < previous.length ||
        time.time < previous.entries.at(-1).now))) return fallback()

  // Check the old prefix while hashing the live transcript once. Standard
  // requests and latched fallbacks never serialize the conversation here.
  const hash = createHash('sha256').update(JSON.stringify([input.route, input.shape]))
  let prefix
  for (const [index, message] of messages.entries()) {
    if (index === previous?.length) prefix = hash.copy().digest('hex')
    hash.update(JSON.stringify(message))
  }
  const digest = hash.digest('hex')
  if (previous && previous.digest !== (prefix ?? digest)) return fallback()

  let entries = previous ? [...previous.entries] : []
  const last = entries.at(-1)
  const renewed = !!previous && previous.deadline !== time.deadline
  if (!previous || renewed || (messages.length > previous.length && time.time !== last.now)) {
    if (entries.length >= maxProjectedReminders) {
      const first = entries[0]
      const current = entries.findLast(entry => entry.deadline === time.deadline)
      entries = [first, ...(current && current !== first ? [current] : [])]
    }
    entries.push({
      at: messages.length, now: time.time, content: content(renewed, !entries.length),
      ...(!entries.length || renewed ? { deadline: time.deadline } : {}),
    })
  }

  const result = [...messages]
  for (const [index, entry] of entries.entries()) {
    result.splice(entry.at + index, 0, update(entry.content))
  }
  // Switch before the initiating user, independent of the post-input clock.
  result.splice(anchor, 0, update(configurationUpdateMarker))
  return {
    messages: result,
    state: {
      turn, anchor, length: messages.length, digest, deadline: time.deadline,
      configurationUpdate: true, baseline: previous ? previous.baseline : baseline, entries,
    },
  }
}

function marker(item) {
  if (!record(item) || (item.role !== 'developer' && item.role !== 'system')) return false
  const text = typeof item.content === 'string' ? item.content
    : Array.isArray(item.content) && item.content.length === 1 && record(item.content[0]) &&
      typeof item.content[0].text === 'string' ? item.content[0].text
      : undefined
  return text === configurationUpdateMarker
}

export function applyConfigurationUpdate(body, projection, native = false) {
  if (!Array.isArray(body?.input)) throw new Error('Astra Persistent received an unexpected Responses payload')
  const markers = body.input.flatMap((item, index) => marker(item) ? [index] : [])
  const reasoning = record(body.reasoning) ? body.reasoning : {}
  if (!markers.length && !projection?.configurationUpdate) {
    body.reasoning = { ...reasoning, effort: 'disabled' }
    return body
  }
  if (markers.length !== 1 || !projection?.configurationUpdate || body.input[markers[0] + 1]?.role !== 'user') {
    throw new Error('Astra Persistent received invalid configuration updates')
  }
  if (body.truncation === 'auto' || reasoning.mode === 'pro') {
    throw new Error('Astra Persistent configuration_update requires standard reasoning without automatic truncation.')
  }
  const tail = body.input.at(-1)
  const nativeSwitch = native && tail?.type === 'configuration_update' && tail.reasoning?.effort === 'disabled'

  const names = new Set(projection.clockNames)
  const immediate = new Set(projection.tools)
  const deferred = new Set(projection.deferredTools ?? [])
  const added = []
  const seen = new Set()
  // pi-ai may put the initial tools in a leading additional_tools batch.
  // Split out the immediate clocks there too, leaving native activations in place.
  function retain(tool, native) {
    if (tool?.type !== 'function' || !names.has(tool.name)) return true
    const activated = native && deferred.has(tool.name)
    if (!activated && !immediate.has(tool.name)) return false
    if (seen.has(tool.name)) throw new Error('Astra Persistent received duplicate clock declarations')
    seen.add(tool.name)
    if (!activated) added.push(tool)
    return activated
  }
  const retained = Array.isArray(body.tools) ? body.tools.filter(tool => retain(tool, false)) : []
  const input = []
  let at
  for (const [index, item] of body.input.entries()) {
    if (nativeSwitch && index === body.input.length - 1) continue
    if (item?.type === 'configuration_update' && (!nativeSwitch || index > markers[0])) {
      throw new Error('Astra Persistent received conflicting configuration updates')
    }
    if (index === markers[0]) {
      at = input.length
    } else if ((item?.type === 'additional_tools' || item?.type === 'tool_search_output') && Array.isArray(item.tools)) {
      const tools = item.tools.filter(tool => retain(tool, true))
      if (tools.length === item.tools.length) input.push(item)
      else if (item.type === 'tool_search_output') throw new Error('Astra Persistent received an unexpected tool search result')
      else if (tools.length) input.push({ ...item, tools })
    } else input.push(item)
  }
  if ([...immediate, ...deferred].some(name => !seen.has(name))) {
    throw new Error('Astra Persistent could not project the visible clock tools')
  }
  if (Array.isArray(body.tools)) {
    if (retained.length) body.tools = retained
    else delete body.tools
  }

  if (!nativeSwitch && projection.baseline) body.reasoning = { ...reasoning, effort: projection.baseline }
  else if (!nativeSwitch) {
    const ordinary = { ...reasoning }
    delete ordinary.effort
    if (Object.keys(ordinary).length) body.reasoning = ordinary
    else delete body.reasoning
  }
  const update = { type: 'configuration_update', reasoning: { effort: 'disabled' } }
  const additional = added.length ? [{ type: 'additional_tools', role: 'developer', tools: added }] : []
  input.splice(at, 0, update, ...additional)
  body.input = input
  return body
}
