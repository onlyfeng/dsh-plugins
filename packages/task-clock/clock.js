// One clock per agent and turn. The host owns scheduling and cancellation.
import { setTimeout as delay } from 'node:timers/promises'

const hour = 3_600_000
export const maxSleepMs = 12 * hour

export function guidance(prefix) {
  return [
    'Work within the current task and respect explicit limits and stop requests.',
    'The local 24-hour deadline refreshes on the next step after 12 hours.',
    'Use ' + prefix + '_now for UTC time and ' + prefix + '_sleep only when waiting for external work.',
    'Check new input when interrupted. Finish as soon as the task is complete.',
  ].join('\n')
}

export function createClock(now = Date.now) {
  const active = new Map()

  function finish(agent) {
    active.get(agent)?.input.abort()
    active.delete(agent)
  }

  function prepare(agent, signal) {
    if (!agent || signal.aborted) return
    const at = now()
    let turn = active.get(agent)
    if (turn?.signal !== signal) {
      finish(agent)
      turn = { signal, anchor: at, input: new AbortController() }
      active.set(agent, turn)
    }
    if (turn.input.signal.aborted) turn.input = new AbortController()
    if (at - turn.anchor >= 12 * hour) turn.anchor = at
    turn.deadline = new Date(turn.anchor + 24 * hour).toISOString()
    turn.time = new Date(at).toISOString()
    return turn
  }

  function current(agent) {
    const turn = active.get(agent)
    if (!turn || turn.signal.aborted) throw new Error('Task clock is inactive')
    return turn
  }

  function read(agent) {
    return JSON.stringify({ current_time: new Date(now()).toISOString(), deadline: current(agent).deadline })
  }

  async function sleep(agent, duration, signal) {
    const turn = current(agent)
    if (!Number.isInteger(duration) || duration < 1 || duration > maxSleepMs) {
      throw new RangeError('duration_ms must be an integer from 1 to ' + maxSleepMs)
    }
    if (agent.inbox?.nextStep?.length) turn.input.abort()
    const wake = AbortSignal.any([signal, turn.signal, turn.input.signal])
    const start = performance.now()
    try {
      await delay(duration, undefined, { signal: wake })
    } catch (error) {
      if (!wake.aborted) throw error
    }
    return JSON.stringify({
      status: wake.aborted ? 'interrupted' : 'completed',
      elapsed_ms: Math.round(performance.now() - start),
      current_time: new Date(now()).toISOString(),
    })
  }

  return {
    prepare, read, sleep, finish,
    interrupt(agent) { active.get(agent)?.input.abort() },
    dispose() { for (const key of active.keys()) finish(key) },
  }
}

export function createTools(clock, prefix) {
  if (!/^[a-z][a-z0-9_]{0,39}$/.test(prefix)) throw new Error('Invalid task clock tool prefix')
  const output = {
    schema: { type: 'string' },
    render: (_args, text) => [{ type: 'text', text }],
  }
  return [{
    name: prefix + '_now',
    description: 'Read UTC time and this task’s local deadline.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output,
    async execute(_args, { agent }) { return clock.read(agent) },
  }, {
    name: prefix + '_sleep',
    description: 'Wait for duration_ms or a new message and report elapsed time and UTC.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['duration_ms'],
      properties: { duration_ms: { type: 'integer', minimum: 1, maximum: maxSleepMs } },
    },
    output,
    execute({ duration_ms }, { agent, signal }) { return clock.sleep(agent, duration_ms, signal) },
  }]
}
