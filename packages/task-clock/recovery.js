import { randomUUID } from 'node:crypto'
import { isAstra, persistent, selected } from './astra-adapter.js'
import { deadlineAt, expired, limitReached } from './clock.js'

const recovery = 'astra-recovery'
const queued = 'astra-recovery-pending'

// Pair a single duration with DSH's durable step/start timestamp. Do not
// put a running timestamp in the user's text or rebuild it from live settings.
export function markLimit(messages, duration) {
  const input = messages.find(m => m.source?.kind === 'user')
  if (input) return messages.map(m => m === input
    ? { ...m, source: { ...m.source, astraMaxDurationMs: duration } } : m)
  // Switching into Persistent during a tool loop can have no new user input.
  return [...messages, {
    id: randomUUID(), role: 'user',
    source: { kind: 'astra-limit', form: 'notice', summary: 'Persistent time limit', astraMaxDurationMs: duration },
    content: [{ type: 'text', text: 'A local time limit applies to this task only.' }],
  }]
}

// Queuing a command does not prove that a persistent step consumed it.
// Only the message returned to DSH from an admitted step becomes evidence.
export function admitRecovery(decision, saved, legacy) {
  if (!decision.messages.some(m => m.source?.kind === queued)) return { decision }
  const messages = []
  let restored
  for (const message of decision.messages) {
    if (message.source?.kind !== queued) messages.push(message)
    else if (saved && message.id === saved.id && restored === undefined) {
      messages.push({ ...message, source: { ...message.source, kind: recovery, legacy } })
      restored = saved.deadline
    }
  }
  // Drop a stale continuation before it reaches a different model. Preserve
  // genuine input if DSH claimed it together with the queued notice.
  if (restored === undefined && !messages.some(m => m.source?.kind === 'user')) return { decision: { kind: 'reject' } }
  return { decision: { ...decision, messages }, restored }
}

// New notices identify the route as it was when recovery was admitted.
// Unmarked notices predate admission checks. Accept medium for those only
// while the complete dedicated provider/model mapping still matches.
function matchesNotice(config, notice, route) {
  if (!route?.provider || route.provider !== notice.provider || !isAstra(route.model)) return false
  if (route.reasoningEffort === persistent) return notice.legacy === undefined || notice.legacy === false
  if (route.reasoningEffort !== 'medium' && route.reasoningEffort !== undefined) return false
  return notice.legacy === true || (notice.legacy === undefined && route.provider === config.legacyProvider &&
    selected(config, route))
}

// Walk back to the last owned turn only. Keep clock evidence, never tool
// results, user content, or the system prompt embedded in a request header.
async function readTurn(session, end, signal) {
  const floor = session.inheritedEventCount
  const events = []
  let turn
  while (end > floor) {
    const from = Math.max(floor, end - 256)
    signal?.throwIfAborted()
    const page = await session.readEvents(from, end)
    signal?.throwIfAborted()
    for (let i = page.length - 1; i >= 0; i--) {
      const { type, time, data } = page[i]
      if (type === 'turn/end') {
        if (turn !== undefined || data.reason.kind !== 'interrupted') return
        turn = data.turn
      } else if (type === 'turn/start') {
        if (turn === undefined || data.turn !== turn) return
        return { turn, start: from + i, events: events.reverse() }
      } else if (turn !== undefined) {
        if (type === 'step/start' || type === 'model/selection') events.push({ type, time })
        if (type === 'request/header') events.push({ type, route: data.header.config })
        if (type === 'user/message' && ['user', 'astra-limit', recovery, queued].includes(data.source?.kind)) {
          events.push({ type, source: data.source })
        }
      }
    }
    end = from
  }
}

// Reuse the host's durable clock and interrupted-turn closer. An inherited
// prefix or an explicit stop must never become a continuation candidate.
export async function interrupted(session, config, signal) {
  const target = session.requestHeader()?.config
  if (!selected(config, target)) return
  const last = await readTurn(session, session.seq, signal)
  if (!last) return
  // Only 0.2 notices need the model from the preceding interrupted turn.
  let previous
  if (last.events.some(e => e.source?.kind === recovery && e.source.model === undefined)) {
    const prior = await readTurn(session, last.start, signal)
    if (prior?.turn === last.turn - 1) previous = prior.events.findLast(e => e.route)?.route
  }

  // Only a header in this turn confirms admission. Tool continuations may
  // reuse it until a selection change or fresh input requires another one.
  let route, changed = false
  let deadline, at, notice, expiresAt, admitted = false
  function commitStep() {
    if (at === undefined) return
    // The notice belongs to the step that consumed it. That step can admit
    // the turn even when a later model switch starts a different clock.
    let restored
    if (notice && matchesNotice(config, notice, route) &&
        (notice.model === route.model || (notice.model === undefined &&
          matchesNotice(config, notice, previous) && previous.model === route.model))) {
      admitted = true
      restored = notice.deadline
      if (Number.isSafeInteger(notice.expiresAt)) expiresAt = notice.expiresAt
    }
    notice = undefined
    deadline = route?.provider === target.provider && route.model === target.model && selected(config, route)
      ? deadlineAt(deadline ?? restored, at, expiresAt)
      : undefined
  }
  for (const event of last.events) {
    if (event.type === 'step/start') {
      commitStep()
      if (changed) route = undefined
      changed = false
      at = event.time
      if (!Number.isSafeInteger(at) || at < 0 || !Number.isFinite(new Date(deadlineAt(undefined, at)).getTime())) return
    }
    if (event.type === 'model/selection') changed = true
    if (event.type === 'request/header' && at !== undefined) route = event.route
    if (event.type === 'user/message' && at !== undefined) {
      const source = event.source
      if ((source?.kind === 'user' || source?.kind === 'astra-limit') && expiresAt === undefined &&
          Number.isSafeInteger(source.astraMaxDurationMs) && source.astraMaxDurationMs > 0 &&
          Number.isFinite(new Date(at + source.astraMaxDurationMs).getTime())) {
        expiresAt = at + source.astraMaxDurationMs
      }
      if (source?.kind === 'user' || source?.kind === recovery || source?.kind === queued) route = undefined
      if (source?.kind === recovery && source.sessionId === session.id &&
          source.turn === last.turn - 1 && Number.isSafeInteger(source.deadline)) notice = source
      if (source?.kind === 'user') admitted = true
    }
  }
  commitStep()
  if (!admitted || !deadline) return
  return { sessionId: session.id, turn: last.turn, deadline, provider: target.provider, model: target.model,
    ...(expiresAt === undefined ? {} : { expiresAt }) }
}

export const idle = agent => agent.status === 'idle' && !agent.inbox.nextTurn.length && !agent.inbox.nextStep.length
const limitText = time => time.expiresAt === undefined ? '' : '，固定上限为 ' + new Date(time.expiresAt).toISOString()

export function recoveryCommand(config, primary, current, pending, enabled, agents) {
  return {
    name: 'astra',
    description: '查看 Astra 持续模式状态，或恢复最近意外中断的任务',
    input: { hint: '[status|recover]' },
    async handler({ agent, rawInput, signal }) {
      const action = rawInput.trim() || 'status'
      if (action !== 'recover' && action !== 'status') return { kind: 'error', text: '使用 /astra 或 /astra recover。' }
      if (!primary(agent)) return { kind: 'error', text: '只支持主会话。' }
      const selection = agent.model.current()
      if (!enabled(agent)) {
        return { kind: 'error', text: '请先在目标 Astra 模型上选择 Persistent 档位。' }
      }
      const live = current(agent)
      if (action === 'status' && live) return { kind: 'success', text: limitReached(live.expiresAt)
        ? expired : 'Astra Persistent 运行中，当前截止时间为 ' + live.deadline + limitText(live) }
      if (!idle(agent)) return { kind: 'error', text: '会话有进行中或排队的任务。' }
      const saved = await interrupted(agent.session, config, signal)
      signal.throwIfAborted()
      if (!saved || saved.provider !== selection.provider || saved.model !== selection.model) {
        return action === 'status'
          ? { kind: 'success', text: '已选择 Astra Persistent。下一项任务会单独计时。' +
              (config.astraMaxDurationMs ? '每轮固定上限为 ' + config.astraMaxDurationMs / 1000 + ' 秒。' : '') }
          : { kind: 'error', text: '当前路由没有可恢复的意外中断任务。' }
      }
      // readEvents can finish after another continuation has run to completion.
      // Recheck the synchronous host projection, even if the agent is idle again.
      const boundary = agents.turnBoundaryOf(agent.session)
      if (boundary.lastTurn !== saved.turn || boundary.openTurnStartSeq !== null) {
        return { kind: 'error', text: '任务轮次已变化，请重新查看 /astra。' }
      }
      if (limitReached(saved.expiresAt)) return { kind: action === 'status' ? 'success' : 'error', text: expired }
      if (action === 'status') {
        return { kind: 'success', text: '上轮意外中断，原截止时间为 ' + new Date(saved.deadline).toISOString() + limitText(saved) + '。用 /astra recover 继续。' }
      }
      const latest = agent.model.current()
      if (!idle(agent) || !enabled(agent) || latest.provider !== saved.provider || latest.model !== saved.model || pending.has(agent)) {
        return { kind: 'error', text: '会话或模型已变化，请重新查看 /astra。' }
      }
      const message = {
        id: randomUUID(), role: 'user',
        source: { kind: queued, form: 'notice', summary: 'Resume interrupted Astra task', ...saved },
        content: [{ type: 'text', text: 'Resume the interrupted task from the last verified state. Check the outcome of any unfinished operation before acting. Do not replay a wait or repeat a side effect blindly.' }],
      }
      pending.set(agent, { id: message.id, ...saved })
      try { agent.followup(message) }
      catch (error) { pending.delete(agent); throw error }
      return { kind: 'success', text: '已提交恢复请求。' }
    },
  }
}
