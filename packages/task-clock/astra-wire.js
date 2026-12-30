import { createHash } from 'node:crypto'
import { configurationUpdateMarker, reminderTagPrefix, stripReminderTags } from './projection.js'

const headerFields = [
  'model', 'instructions', 'tools', 'tool_choice', 'parallel_tool_calls',
  'reasoning', 'text', 'previous_response_id', 'conversation', 'prompt',
]

function standaloneText(item) {
  if ((item?.role !== 'developer' && item?.role !== 'system') ||
      (item.type !== undefined && item.type !== 'message')) return
  if (typeof item.content === 'string') return item.content
  if (!Array.isArray(item.content) || item.content.length !== 1) return
  const [block] = item.content
  if (typeof block === 'string') return block
  if (['input_text', 'text'].includes(block?.type) && typeof block.text === 'string') return block.text
}

// A provider hook can copy or restructure a tagged message. Strip all copies
// before sending, but count their original texts to detect ambiguous ownership.
// Clone only changed branches; Responses payloads are JSON data.
function clean(value, tagged) {
  if (typeof value === 'string') {
    if (value.includes(configurationUpdateMarker)) throw new Error('Astra Persistent received an extra configuration marker')
    if (!value.includes(reminderTagPrefix)) return value
    tagged.set(value, (tagged.get(value) ?? 0) + 1)
    const stripped = stripReminderTags(value)
    if (stripped.includes(reminderTagPrefix)) throw new Error('Astra Persistent received an invalid reminder marker')
    return stripped
  }
  if (!value || typeof value !== 'object') return value
  let result = value
  for (const key of Object.keys(value)) {
    if (key.includes(configurationUpdateMarker) || key.includes(reminderTagPrefix)) {
      throw new Error('Astra Persistent received an internal marker in a payload key')
    }
    const child = clean(value[key], tagged)
    if (child === value[key]) continue
    if (result === value) result = Array.isArray(value) ? value.slice() : { ...value }
    result[key] = child
  }
  return result
}

// Measure the actual outgoing JSON, not the pre-serialization DSH messages.
// Keep only digests and item counts. The skeleton is used solely when this
// projection really evicted reminders, never to accept a normal prefix rewrite.
export function measureWire(body, reminders, previous) {
  const tagged = new Map()
  const payload = clean(body, tagged)
  const own = new Set(reminders)
  // An object preserves absent vs. explicit null request fields.
  const header = JSON.stringify(Object.fromEntries(headerFields.map(key => [key, payload[key]])))
  const hash = createHash('sha256').update(header)
  const skeleton = hash.copy()
  let prefix, skeletonPrefix, kept = 0
  for (const [index, item] of payload.input.entries()) {
    if (index === previous?.length) prefix = hash.copy().digest('hex')
    const json = JSON.stringify(item ?? null)
    hash.update('\n').update(json)
    const text = standaloneText(body.input[index])
    if (own.has(text) && tagged.get(text) === 1) continue
    if (kept === previous?.skeletonLength) skeletonPrefix = skeleton.copy().digest('hex')
    skeleton.update('\n').update(json)
    kept++
  }
  const length = payload.input.length, digest = hash.digest('hex'), skeletonDigest = skeleton.digest('hex')
  return {
    payload,
    wire: {
      body: bodyDigest(payload),
      length, digest, prefix: length === previous?.length ? digest : prefix,
      skeletonLength: kept, skeleton: skeletonDigest,
      skeletonPrefix: kept === previous?.skeletonLength ? skeletonDigest : skeletonPrefix,
    },
  }
}

// Siblings are complete sends, not prefixes: include every serialized field.
export const bodyDigest = payload => createHash('sha256').update(JSON.stringify(payload)).digest('hex')

export function extendsWire(previous, wire, compacted) {
  if (!previous) return true
  return !!wire && (compacted ? previous.skeleton === wire.skeletonPrefix : previous.digest === wire.prefix)
}
