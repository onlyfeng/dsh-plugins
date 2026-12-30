import { createHash, randomUUID } from 'node:crypto'

export const maxProjectedReminders = 64
export const maxCarriedSessions = 512
// A literal in the user's history must never become a control instruction.
export const configurationUpdateMarker = '<dsh_task_clock_configuration_update:' + randomUUID() + '>'
export const reminderMarker = '<dsh_task_clock_reminder:' + randomUUID() + '>'
export const reminderTagPrefix = reminderMarker.slice(0, -1)
const reminderTags = new RegExp('(?:\n)?' + reminderTagPrefix + '(?::[0-9]+:[01])?>', 'g')
export const stripReminderTags = text => text.replace(reminderTags, '')
// Use a deterministic occurrence ID so two same-second reminders are distinct
// for ownership checks, while retries serialize the same clean request.
export const tagProjectedReminder = (text, ordinal, part) => text + '\n' + reminderTagPrefix + ':' + ordinal + ':' + part + '>'

const update = text => ({
  role: 'developer', source: { kind: 'task-clock' }, content: [{ type: 'text', text }],
})
const record = value => value && typeof value === 'object' && !Array.isArray(value)

export function projectPersistent(input) {
  const { messages, time, turn, configurationUpdate, replayStandard, baseline, budget, tick } = input
  const fallback = () => ({
    messages: [...messages, update(budget(false, false) + '\n' + tick)],
    replayed: false,
    compacted: false,
    state: { turn, configurationUpdate: false },
  })
  const live = input.previous?.turn === turn ? input.previous : undefined
  if (!configurationUpdate && !replayStandard) return fallback()
  const validBaseline = input.validBaseline ?? (() => true)
  const canReplay = state => state?.entries && state.configurationUpdate === configurationUpdate &&
    messages.length >= state.length && time.time >= state.entries.at(-1).now &&
    (!configurationUpdate || validBaseline(state.baseline))
  if (live && !canReplay(live)) return fallback()
  // A carried anchor may precede historical clock calls. It takes priority
  // over a fresh anchor, but only for an immediately following user turn.
  const carried = !live && input.carried?.turn === turn - 1 && canReplay(input.carried) &&
    input.userPosition >= input.carried.length ? input.carried : undefined
  const fresh = () => !configurationUpdate || (validBaseline(baseline) &&
    Number.isInteger(input.anchor) && messages[input.anchor]?.role === 'user')
  if (!live && !carried && !fresh()) return fallback()

  // Hash the live transcript once, retaining only its digest and insertion
  // positions. A latched fallback never scans or serializes the history.
  let previous = live ?? carried
  const hash = createHash('sha256').update(JSON.stringify([input.route, input.shape]))
  let prefix
  for (const [index, message] of messages.entries()) {
    if (index === previous?.length) prefix = hash.copy().digest('hex')
    hash.update(JSON.stringify(message))
  }
  const digest = hash.digest('hex')
  if (previous && previous.digest !== (prefix ?? digest)) {
    if (live || !fresh()) return fallback()
    previous = undefined
  }

  const newTurn = !!previous && previous === carried
  let entries = previous ? [...previous.entries] : []
  const renewed = !!previous && (newTurn || previous.deadline !== time.deadline)
  const last = entries.at(-1)
  let compacted = false
  if (!previous || renewed || (messages.length > previous.length && time.time !== last.now)) {
    if (entries.length >= maxProjectedReminders) {
      compacted = true
      const first = entries[0]
      // A new-task notice cancels any fixed limit printed in the first item.
      // A later rolling renewal cannot stand in for that notice.
      const boundary = !newTurn && entries.findLast(entry => entry.newTurn)
      const current = !renewed && entries.findLast(entry => entry.deadline === time.deadline)
      entries = entries.filter(entry => entry === first || entry === boundary || entry === current)
    }
    const first = !previous
    const reminders = []
    const at = first || renewed ? input.userPosition : -1
    // Never insert a new budget into a replayed prefix. Recovery, mid-turn
    // activation and rolling renewals without an initiating user stay at tail.
    const anchored = Number.isInteger(at) && at >= (previous?.length ?? 0) && messages[at]?.role === 'user'
    if (first && input.guidance) reminders.push(input.guidance)
    if (first || renewed) reminders.push(budget(renewed, newTurn))
    const notice = reminders.join('\n\n')
    entries.push({
      at: messages.length, now: time.time, ordinal: (last?.ordinal ?? 0) + 1,
      ...(anchored ? { before: at, reminders: [notice, tick] } : { reminders: [[notice, tick].filter(Boolean).join('\n')] }),
      ...(first || renewed ? { deadline: time.deadline } : {}),
      ...(newTurn ? { newTurn } : {}),
    })
  }

  const anchor = previous ? previous.anchor : input.anchor
  const result = []
  const wireReminder = (entry, index) => configurationUpdate
    ? tagProjectedReminder(entry.reminders[index], entry.ordinal, index) : entry.reminders[index]
  for (let at = 0, index = 0; at <= messages.length; at++) {
    while (entries[index]?.at === at) {
      const entry = entries[index++]
      result.push(update(wireReminder(entry, entry.reminders.length - 1)))
    }
    if (entries[index]?.before === at) result.push(update(wireReminder(entries[index], 0)))
    // Keep the protocol switch and tool declarations adjacent to the user.
    if (configurationUpdate && at === anchor) result.push(update(configurationUpdateMarker))
    if (at < messages.length) result.push(messages[at])
  }
  return {
    messages: result,
    replayed: newTurn,
    compacted,
    reminders: configurationUpdate ? entries.flatMap(entry => entry.reminders.map((_, i) => wireReminder(entry, i))) : [],
    state: {
      turn, anchor, length: messages.length, digest, deadline: time.deadline,
      configurationUpdate, baseline: previous ? previous.baseline : baseline, entries,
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
