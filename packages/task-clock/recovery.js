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

// 0.2 notices lack a model id. Look only inside the interrupted turn they
// reference, since the picker may have changed several times since then.
function previousModel(events, start, notice, config) {
  let closed = false, header
  for (let i = start - 1; i >= 0; i--) {
    const event = events[i]
    if (event.type === 'turn/end') {
      if (closed || event.data.turn !== notice.turn || event.data.reason.kind !== 'interrupted') return
      closed = true
    } else if (event.type === 'turn/start') {
      if (closed && event.data.turn === notice.turn && matchesNotice(config, notice, header)) {
        return header.model
      }
      return
    } else if (closed && !header && event.type === 'request/header') header = event.data.header.config
  }
}

// Reuse the host's durable clock and interrupted-turn closer. An inherited
// prefix or an explicit stop must never become a continuation candidate.
export async function interrupted(session, config) {
  const events = await session.readEvents(session.inheritedEventCount)
  const end = events.findLastIndex(event => event.type === 'turn/end' || event.type === 'turn/start')
  const last = events[end]
  if (last?.type !== 'turn/end' || last.data.reason.kind !== 'interrupted') return
  const start = events.findLastIndex(event => event.type === 'turn/start')
  if (start < 0 || events[start].data.turn !== last.data.turn) return
  const target = session.requestHeader()?.config
  if (!selected(config, target)) return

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
          previousModel(events, start, notice, config) === route.model))) {
      admitted = true
      restored = notice.deadline
      if (Number.isSafeInteger(notice.expiresAt)) expiresAt = notice.expiresAt
    }
    notice = undefined
    deadline = route?.provider === target.provider && route.model === target.model && selected(config, route)
      ? deadlineAt(deadline ?? restored, at, expiresAt)
      : undefined
  }
  for (let i = start + 1; i < end; i++) {
    const event = events[i]
    if (event.type === 'step/start') {
      commitStep()
      if (changed) route = undefined
      changed = false
      at = event.time
      if (!Number.isSafeInteger(at) || at < 0 || !Number.isFinite(new Date(deadlineAt(undefined, at)).getTime())) return
    }
    if (event.type === 'model/selection') changed = true
    if (event.type === 'request/header' && at !== undefined) route = event.data.header.config
    if (event.type === 'user/message' && at !== undefined) {
      const source = event.data.source
      if ((source?.kind === 'user' || source?.kind === 'astra-limit') && expiresAt === undefined &&
          Number.isSafeInteger(source.astraMaxDurationMs) && source.astraMaxDurationMs > 0 &&
          Number.isFinite(new Date(at + source.astraMaxDurationMs).getTime())) {
        expiresAt = at + source.astraMaxDurationMs
      }
      if (source?.kind === 'user' || source?.kind === recovery || source?.kind === queued) route = undefined
      if (source?.kind === recovery && source.sessionId === session.id &&
          source.turn === last.data.turn - 1 && Number.isSafeInteger(source.deadline)) notice = source
      if (source?.kind === 'user') admitted = true
    }
  }
  commitStep()
  if (!admitted || !deadline) return
  return { sessionId: session.id, turn: last.data.turn, deadline, provider: target.provider, model: target.model,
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
      const saved = await interrupted(agent.session, config)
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
