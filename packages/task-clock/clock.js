// One clock per agent and turn. The host owns scheduling and cancellation.
import timers from 'node:timers/promises'

const hour = 3_600_000
export const maxSleepMs = 12 * hour
const budgetMs = 24 * hour

// Live requests and recovery fold the same durable step timestamps.
export function deadlineAt(previous, at, expiresAt = Infinity) {
  if (!Number.isSafeInteger(previous) || previous > at + budgetMs || at >= previous - maxSleepMs) {
    return Math.min(at + budgetMs, expiresAt)
  }
  return Math.min(previous, expiresAt)
}

export const expired = 'Astra Persistent 已达到本轮固定时限。请发送新任务继续。'
export const limitReached = (expiresAt, at = Date.now()) => expiresAt !== undefined && at >= expiresAt
// Recheck fixed wall-clock limits after a suspended machine or a clock jump.
export const untilCheck = (expiresAt, at = Date.now()) => Math.min(60_000, expiresAt - at)

export function guidance(read, sleep) {
  return [
    'Work within the current task and respect explicit limits and stop requests.',
    'The local 24-hour deadline refreshes on the next step after 12 hours.',
    read && 'Use ' + read.name + ' for UTC time.',
    sleep && 'Use ' + sleep.name + ' only when waiting for external work.',
    'Check new input when interrupted. Finish as soon as the task is complete.',
  ].filter(Boolean).join('\n')
}

export function createClock(now = Date.now) {
  const active = new Map()

  function finish(agent) {
    active.get(agent)?.input.abort()
    active.delete(agent)
  }

  function prepare(agent, signal, at = now(), restored, expiresAt) {
    if (!agent || signal.aborted) return
    let turn = active.get(agent)
    if (turn?.signal !== signal) {
      finish(agent)
      turn = { signal, until: restored, expiresAt, input: new AbortController(), notified: new Set() }
      active.set(agent, turn)
    }
    if (turn.input.signal.aborted) turn.input = new AbortController()
    const until = deadlineAt(turn.until, at, turn.expiresAt)
    if (!turn.time || until !== turn.until || at < turn.tick || at - turn.tick >= 1000) {
      turn.tick = at
      turn.time = new Date(at).toISOString()
      turn.until = until
      turn.deadline = new Date(until).toISOString()
    }
    return turn
  }

  function current(agent) {
    const turn = active.get(agent)
    if (!turn || turn.signal.aborted) throw new Error('Task clock is inactive')
    return turn
  }

  function read(agent, astra = false) {
    const time = new Date(now()).toISOString()
    return JSON.stringify({ [astra ? 'current' : 'current_time']: time, deadline: current(agent).deadline })
  }

  async function sleep(agent, duration, signal, astra = false) {
    const turn = current(agent)
    if (!Number.isInteger(duration) || duration < 1 || duration > maxSleepMs) {
      throw new RangeError('duration_ms must be an integer from 1 to ' + maxSleepMs)
    }
    const report = (reason, at, elapsed_ms = 0) => JSON.stringify({
      reason, elapsed_ms, current: new Date(at).toISOString(), deadline: turn.deadline,
    })
    // A tool can reach execution just after the host checked its guard.
    if (astra && turn.expiresAt !== undefined) {
      signal.throwIfAborted()
      const at = now()
      if (limitReached(turn.expiresAt, at)) return report('deadline', at)
    }
    // A follow-up stays queued for the entire turn. Remember delivered wakes
    // by message id even when DSH rebuilds its inbox projection.
    const queued = () => agent.inbox?.nextTurn ?? []
    const key = message => message.id ?? message
    const input = turn.input
    if (agent.inbox?.nextStep?.length || queued().some(m => !turn.notified.has(key(m)))) input.abort()
    const wake = AbortSignal.any([signal, turn.signal, input.signal])
    const start = performance.now()
    try {
      if (turn.expiresAt === undefined) await timers.setTimeout(duration, undefined, { signal: wake })
      else {
        const remaining = () => Math.min(untilCheck(turn.expiresAt, now()), start + duration - performance.now())
        for (let ms = remaining(); ms > 0; ms = remaining()) {
          await timers.setTimeout(Math.ceil(ms), undefined, { signal: wake })
        }
      }
    } catch (error) {
      if (!wake.aborted) throw error
    }
    const elapsed_ms = Math.round(performance.now() - start)
    const end = now()
    if (astra) {
      signal.throwIfAborted()
      turn.signal.throwIfAborted()
      if (active.get(agent) !== turn) throw new Error('Task clock is inactive')
      if (limitReached(turn.expiresAt, end)) return report('deadline', end, elapsed_ms)
    }
    if (input.signal.aborted && turn.input === input) {
      turn.notified = new Set(queued().map(key))
      turn.input = new AbortController()
    }
    if (astra) return report(wake.aborted ? 'input' : 'elapsed', end, elapsed_ms)
    return JSON.stringify({
      status: wake.aborted ? 'interrupted' : 'completed',
      elapsed_ms, current_time: new Date(end).toISOString(),
    })
  }

  return {
    prepare, read, sleep, finish,
    interrupt(agent) { active.get(agent)?.input.abort() },
    dispose() { for (const key of active.keys()) finish(key) },
  }
}

export function createTools(clock, prefix, astra = false) {
  if (!/^[a-z][a-z0-9_]{0,39}$/.test(prefix)) throw new Error('Invalid task clock tool prefix')
  const output = {
    schema: { type: 'string' },
    render: (_args, text) => [{ type: 'text', text }],
  }
  return [{
    name: prefix + (astra ? '_curr_time' : '_now'),
    description: 'Read UTC time and this task’s local deadline.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output,
    async execute(_args, { agent }) { return clock.read(agent, astra) },
  }, {
    name: prefix + '_sleep',
    description: 'Wait for duration_ms or a new message and report elapsed time and UTC.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['duration_ms'],
      properties: { duration_ms: { type: 'integer', minimum: 1, maximum: maxSleepMs } },
    },
    output,
    execute({ duration_ms }, { agent, signal }) { return clock.sleep(agent, duration_ms, signal, astra) },
  }]
}
