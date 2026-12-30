import { AsyncLocalStorage } from 'node:async_hooks'
import { applyConfigurationUpdate } from './projection.js'
import { bodyDigest, measureWire } from './astra-wire.js'

const requestProjection = new AsyncLocalStorage()
const updatePositions = new WeakMap()

// DSH 0.3 validates the picker against adapter metadata before dispatch.
// Keep pi-ai's profile, credential resolution, headers and replay owner intact.
export const persistent = 'persistent'
export const isAstra = id => /^(?:openai\/)?gpt-6\.3-astra(?:-fast)?$/.test(id)

// Pick only fixed levels with their ordinary wire meaning. The private
// Persistent view borrows one such level without editing the shared catalog.
function fixedEfforts(profile, entry) {
  const map = entry.thinkingLevelMap
  if (!map || (map.medium != null && map.medium !== 'medium')) return
  const fixed = ['low', 'medium', 'high', 'xhigh', 'max'].filter(id => map[id] === id)
  if (!fixed.length) return
  const base = fixed.includes('medium') ? 'medium' : fixed[0]
  const preferred = fixed.includes(profile.reasoning) ? profile.reasoning : base
  return { base, preferred, fixed }
}

// Read the resolved model so catalog defaults and model overrides have
// exactly the same meaning in the picker and at dispatch.
export function compatibility(profile, entry, legacy = false) {
  if (entry?.api !== 'openai-responses' || (profile.api && profile.api !== entry.api)) return 'protocol'
  if (entry.compat?.supportsDeveloperRole === false) return 'role'
  if (!entry.reasoning) return 'efforts'
  if (legacy) return entry.thinkingLevelMap?.medium === 'disabled' && profile.reasoning === 'medium'
    ? 'available' : 'efforts'
  if (!fixedEfforts(profile, entry)) return 'efforts'
  return 'available'
}

export function targeted(config, provider, model) {
  if (!provider || !isAstra(model)) return false
  if (provider === config.legacyProvider) return model === (config.legacyModel ?? config.model)
  return config.astraClock === 'auto' ||
    (config.astraClock === 'local' && provider === config.provider && model === config.model)
}

export function selected(config, value) {
  if (!targeted(config, value?.provider, value?.model)) return false
  return value.provider === config.legacyProvider
    ? value.reasoningEffort === undefined || value.reasoningEffort === 'medium'
    : value.reasoningEffort === persistent
}

function withChoice(info, config, base) {
  const reasoning = info.reasoning
  if (reasoning.efforts.some(level => level.id === persistent)) return info
  return {
    ...info,
    reasoning: {
      ...reasoning,
      // Keep the 0.2 manual route's fallback. Discovery must leave an
      // omitted effort omitted on otherwise untouched conversations.
      ...(base === 'medium' && config.astraClock === 'local' && !config.useModelDefault && reasoning.defaultEffort == null
        ? { defaultEffort: 'medium' } : {}),
      efforts: [...reasoning.efforts, { id: persistent, name: 'Persistent' }],
    },
  }
}

function rejectsDisabled({ status, message }, projection) {
  if (typeof message !== 'string') return false
  const prefix = /^(?:\S+ )?API error \(400\):\s*/i
  const text = message.trim()
  if (status !== 400 && !(status == null && prefix.test(text))) return false
  let body = text.replace(prefix, '').replace(/^(?:400\s+|Bad Request:\s*)+/i, '').trim()
  if (body.startsWith('{') || body.startsWith('"')) {
    try { body = JSON.parse(body) } catch {
      // A plain rejection can start with the quoted value "disabled".
      if (body.startsWith('{')) return false
    }
  }
  if (typeof body === 'string') return rejectsDisabledText(body)
  // Check every enclosing parameter before accepting the innermost diagnostic.
  // Do not inspect echoed requests, causes or unrelated sibling fields.
  let param, detail
  for (let depth = 0; depth < 4; depth++) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return false
    if (body.param != null && body.param !== '') {
      if (param && body.param !== param) return false
      const at = updatePositions.get(projection)
      if (body.param !== 'reasoning.effort' && (at === undefined || body.param !== `input[${at}].reasoning.effort`)) return false
      param = body.param
    }
    if (body.message != null) detail = body.message
    if (body.error == null || typeof body.error === 'string') {
      // A gateway can relay the upstream error object as its message. Keep
      // the enclosing param and the same depth limit through that wrapper.
      if (typeof detail === 'string' && detail.trimStart().startsWith('{')) {
        try { body = JSON.parse(detail) } catch { return false }
        detail = undefined
        continue
      }
      return rejectsDisabledText(detail, param) || rejectsDisabledText(body.error, param)
    }
    body = body.error
  }
  return false
}

function rejectsDisabledText(detail, param) {
  if (typeof detail !== 'string') return false
  const text = detail.trim().replaceAll('\\"', '"')
  const rejected = /^(?:unsupported|invalid value for)\s+(["']?)reasoning[. ]effort\1(?:\s*:\s*|\s+)(.+)/i.exec(text)?.[2]
  if (rejected) return /^(["']?)disabled\1(?=[.,;:]?(?:\s|$))/i.test(rejected)
  // A bare value or a list of choices can rely on param. When the message
  // names the rejected field, require that field to match as well.
  if (param &&
      /^unsupported value:\s*(["']?)disabled\1[.,;:]?(?:$|\s+(?:supported|allowed) values(?: are)?\s*:\s*\S)/i.test(text)) return true
  return /^(?:unsupported value:\s*)?(["']?)disabled\1\s+is not supported for\s+(["']?)reasoning[. ]effort\2(?=[.,;:]?(?:\s|$))/i.test(text)
}

// Responses can send an error inside a successful HTTP stream. Only classify
// known pi-ai messages and leave retry limits, backoff and cancellation to DSH.
function streamFailureCode(failure) {
  if (failure?.code !== 'PI_AI_ERROR' || failure.status !== undefined || typeof failure.message !== 'string') return
  const text = failure.message.replace(/^(?:Error Code (?:undefined|null|unknown)?:\s*|Error Code |unknown:\s*)/i, '')
  if (/^gateway_concurrency_limit(?:\s*:|$)/i.test(text)) return 'RATE_LIMIT'
  if (/^(?:upstream_http2_stream_failed:\s*)?Upstream HTTP\/2 stream failed$/i.test(text)) return 'TRANSPORT'
}

// A lazy stream can be created but never read, or abandoned mid-attempt.
// Keep the candidate on its original step only after normal completion.
async function* trackOrdinary(stream, onComplete) {
  let completed = false, failed = false
  for await (const chunk of stream) {
    if (chunk.type === 'finish') {
      if (['stop', 'tool-calls', 'max-tokens'].includes(chunk.reason?.kind)) completed = true
      else failed = true
    }
    yield chunk
  }
  if (completed && !failed) onComplete()
}

function bindProjection(start, attempt) {
  // Providers can begin work at construction, iterator creation or first pull.
  const iterator = requestProjection.run(attempt, () => start()[Symbol.asyncIterator]())
  const invoke = (method, args, fallback) => {
    const fn = iterator[method]
    if (!fn) return fallback()
    return requestProjection.run(attempt, () => fn.call(iterator, ...args))
  }
  return {
    [Symbol.asyncIterator]() { return this },
    next(...args) { return invoke('next', args, () => Promise.resolve({ done: true })) },
    return(...args) { return invoke('return', args, () => Promise.resolve({ value: args[0], done: true })) },
    throw(...args) { return invoke('throw', args, () => Promise.reject(args[0])) },
  }
}

async function* persistentStream(begin) {
  const { start, attempt, settle } = begin()
  let terminal = false, ended = false
  try {
    yield* relayPersistent(bindProjection(start, attempt), attempt, () => { terminal = true })
    ended = true
  } catch (error) {
    ended = true
    throw error
  } finally {
    // A valid serialized body can have reached fetch even without a response.
    // Also keep an early consumer close distinct from a known preflight failure.
    settle(attempt.payloadReady || (!ended && !terminal))
  }
}

async function* relayPersistent(stream, { projection, submit }, close) {
  const stable = projection.configurationUpdate
  for await (const chunk of stream) {
    if (chunk.type === 'finish') close()
    const reason = chunk.type === 'finish' && chunk.reason
    const failure = reason?.kind === 'error' && reason.failure
    // pi-ai can emit usage and an error or abort for a failure before fetch.
    const unsuccessful = reason?.kind === 'error' || reason?.kind === 'aborted'
    if (chunk.type !== 'usage' && (!unsuccessful || reason.failure?.status !== undefined ||
        reason.failure?.requestId !== undefined)) submit()
    const code = streamFailureCode(failure)
    if (code) {
      yield { ...chunk, reason: { ...reason, failure: { ...failure, code } } }
    } else if (failure && rejectsDisabled(failure, projection)) {
      const hint = stable
        ? 'Astra Persistent requires a Responses route that accepts reasoning.effort="disabled" in configuration_update, plus additional_tools. Check the route or disable astraConfigurationUpdate.'
        : 'Astra Persistent requires a Responses route that accepts reasoning.effort="disabled". Check the route or select a fixed effort.'
      const message = failure.message + '\n' + hint
      yield { ...chunk, reason: { ...reason, failure: { ...failure, message } } }
    } else if (stable && chunk.type === 'finish' && chunk.replayState?.response?.kind === 'pi-ai' &&
        chunk.replayState.response.providerThinkingLevel === 'disabled') {
      // Native pi-ai records the update it appended at the tail. We moved
      // that switch to a request-only position. Do not replay it a second
      // time, or leak it into a subsequent ordinary turn.
      const { providerThinkingLevel, ...response } = chunk.replayState.response
      yield { ...chunk, replayState: { ...chunk.replayState, response } }
    } else yield chunk
  }
}

// pi-ai's protocol has a fixed set of levels. Only the local view maps a level
// to disabled. Stable mode owns the declarations at the final payload boundary.
function view(base, profile, model, level, wire, stable = false) {
  const target = {
    ...model,
    thinkingLevelMap: { ...model.thinkingLevelMap, [level]: wire },
    ...(wire === 'disabled' ? { compat: {
      ...model.compat, supportsMidConvoSystemMessages: true, supportsMidConvoEffort: false,
    } } : {}),
  }
  const piProvider = { ...profile.piProvider, getModels: () => [target] }
  if (wire === 'disabled' && typeof profile.piProvider.streamSimple === 'function') {
    const streamSimple = profile.piProvider.streamSimple
    const nativeEffort = model.compat?.supportsMidConvoEffort === true
    piProvider.streamSimple = (resolved, context, options) => {
      const attempt = requestProjection.getStore()
      if (!attempt) throw new Error('Astra Persistent lost its prepared projection')
      const { projection, submit } = attempt
      // A 200 response followed by a stream error may have no status or request id on its finish chunk.
      const onResponse = (...args) => { submit(); return options?.onResponse?.(...args) }
      if (!stable) return streamSimple.call(profile.piProvider, resolved, context, { ...options, onResponse,
        async onPayload(body, resolvedModel) {
          const next = await options?.onPayload?.(body, resolvedModel)
          attempt.wire = { body: bodyDigest(next ?? body) }
          attempt.payloadReady = true
          return next
        },
      })
      // On native routes pi-ai owns both the ordinary wire baseline and
      // in-history fixed efforts. Only its final switch is ours to reposition.
      const native = projection.configurationUpdate && nativeEffort
      const target = native ? { ...resolved, compat: { ...resolved.compat, supportsMidConvoEffort: true } } : resolved
      const onPayload = options?.onPayload
      return streamSimple.call(profile.piProvider, target, context, {
        ...options,
        onResponse,
        // Let the same serializer reproduce an omitted ordinary effort,
        // including its summary and encrypted-content defaults.
        ...(projection.configurationUpdate && projection.baseline === undefined ? { reasoning: undefined } : {}),
        async onPayload(body, resolvedModel) {
          const next = await onPayload?.(body, resolvedModel)
          const payload = applyConfigurationUpdate(next ?? body, projection, native)
          if (!projection.configurationUpdate) {
            attempt.wire = { body: bodyDigest(payload) }
            attempt.payloadReady = true
            return payload
          }
          // Native serialization can insert or remove tools and effort changes.
          // Only diagnose a gateway error at our final wire position.
          const measured = measureWire(payload, projection.reminders, attempt.previousWire)
          updatePositions.set(projection, payload.input.findLastIndex(item => item?.type === 'configuration_update'))
          attempt.wire = measured.wire
          attempt.payloadReady = true
          return measured.payload
        },
      })
    }
  }
  const profiles = new Map([[profile.provider, { ...profile, piProvider }]])
  return new base.constructor({ ...base.config, profiles: () => profiles })
}

export function decorate(base, config, runtime) {
  if (typeof base?.config?.profiles !== 'function' || typeof base.prepareCall !== 'function' ||
      typeof base.resolveModel !== 'function' || typeof base.stream !== 'function') {
    runtime.warn()
    return base
  }

  const views = new WeakMap()
  function lookup(provider, model) {
    if (!runtime.live || !targeted(config, provider, model)) return
    const profiles = base.config.profiles()
    const profile = profiles.get(provider)
    if (!profile) return
    const legacy = provider === config.legacyProvider
    const stable = !legacy && config.astraConfigurationUpdate
    const cached = views.get(profile)
    const previous = cached?.get(model)
    const entry = profile?.piProvider?.getModels?.().find(item => item.id === model)
    if (compatibility(profile, entry, legacy) !== 'available') return
    if (stable && typeof profile.piProvider.streamSimple !== 'function') {
      runtime.warn()
      return
    }
    const efforts = legacy ? { base: 'medium', preferred: 'medium' } : fixedEfforts(profile, entry)
    efforts.available = true
    efforts.configurationUpdate = stable
    // An ordinary response can predate enabling stable mode. Keep its wire
    // identity across equivalent profile reloads, but not a gateway change.
    if (!legacy) efforts.route = JSON.stringify([entry.baseUrl ?? profile.baseURL, entry.compat])
    // Providers can edit an endpoint, model or declaration capabilities in place.
    if (previous?.legacy === legacy && previous.configurationUpdate === stable &&
        previous.efforts.route === efforts.route && previous.efforts.preferred === efforts.preferred &&
        previous.fixed?.join() === efforts.fixed?.join() && previous.serializer === profile.piProvider.streamSimple) return previous
    const pair = {
      legacy, efforts, configurationUpdate: stable, fixed: efforts.fixed, serializer: profile.piProvider.streamSimple,
      plain: legacy ? view(base, profile, entry, 'medium', 'medium') : base,
      local: view(base, profile, entry, efforts.base, 'disabled', stable),
    }
    const models = cached ?? new Map()
    models.set(model, pair)
    views.set(profile, models)
    return pair
  }
  function resolved(pair, info) {
    if (!pair || pair.legacy) return info
    const { efforts } = pair
    const offered = new Set(info.reasoning?.efforts?.map(level => level.id))
    efforts.available = offered.has(efforts.base)
    if (pair.configurationUpdate) efforts.fixed = pair.fixed.filter(level => offered.has(level))
    if (efforts.available) return withChoice(info, config, efforts.base)
    runtime.prune()
    return info
  }
  function dispatch(plain, local, efforts, request, preparedStep) {
    // A saved scope change must never send a stale local effort to pi-ai.
    if (request.reasoningEffort === persistent && isAstra(request.model) &&
        (!local || !runtime.live || !selected(config, request))) {
      throw new Error('Astra Persistent selection changed. Select an available effort and retry.')
    }
    if (!local && !isAstra(request.model) && request.purpose !== 'compaction') return plain.stream(request)
    const planned = runtime.plan(request, efforts, preparedStep)
    if (!planned.persistent) {
      const stream = plain.stream(planned.request)
      return planned.onComplete ? trackOrdinary(stream, planned.onComplete) : stream
    }
    function checkEffort() {
      const current = runtime.choices(request)
      if (!efforts.available || !current?.available || current.base !== efforts.base) {
        throw new Error('Astra Persistent effort changed. Select an available effort and retry.')
      }
      return current
    }
    checkEffort()
    return persistentStream(() => {
      // A Standard call keeps its prepared endpoint. Stable also relies on
      // the captured endpoint and capabilities when projecting the prefix.
      const current = checkEffort()
      if (efforts.configurationUpdate && efforts.route !== current.route) {
        throw new Error('Astra Persistent route changed. Prepare a new request.')
      }
      const { request, projection, previousWire, commit, settle } = planned.project()
      const attempt = { projection, previousWire, submit: () => commit(attempt.wire) }
      const start = () => local.stream({ ...request, reasoningEffort: efforts.base })
      return { start, attempt, settle }
    })
  }

  const proxy = new Proxy(base, {
    get(adapter, key) {
      if (key === 'resolveModel') return async (provider, model, signal) => {
        const pair = lookup(provider, model)
        const info = await adapter.resolveModel(provider, model, signal)
        return pair && pair === lookup(provider, model) ? resolved(pair, info) : info
      }
      if (key === 'prepareCall') return async (provider, model, signal) => {
        const preparedStep = runtime.preparedStep(signal)
        const pair = lookup(provider, model)
        if (!pair) {
          const plain = await adapter.prepareCall(provider, model, signal)
          return { ...plain, stream: request => dispatch(plain, undefined, undefined, request) }
        }
        // Capture both calls before awaiting either one. A settings reload must
        // not change the endpoint or wire mapping of an already prepared call.
        const [plain, local] = await Promise.all([
          pair.plain.prepareCall(provider, model, signal),
          pair.local.prepareCall(provider, model, signal),
        ])
        const resolvedModel = resolved(pair, plain.model)
        const prepared = pair.efforts.available ? local : undefined
        return {
          ...plain,
          model: resolvedModel,
          stream: request => dispatch(plain, prepared, pair.efforts, request, preparedStep),
        }
      }
      if (key === 'stream') return request => {
        const pair = lookup(request.provider, request.model)
        return dispatch(pair?.plain ?? adapter, pair?.local, pair?.efforts, request)
      }
      const value = Reflect.get(adapter, key, adapter)
      return typeof value === 'function' ? value.bind(adapter) : value
    },
  })
  runtime.views.set(proxy, selection => lookup(selection.provider, selection.model)?.efforts)
  return proxy
}

// rc.2 has no public adapter middleware for model metadata and prepared
// calls. Bind to the existing registration (including after hot enable).
// The host owns its lifetime and can replace it when providers change.
export function intercept(ctx, config, runtime) {
  let notify, inspect
  // Connection authenticates this read-only route. Only identifiers and
  // a compatibility code cross the boundary, never a provider profile.
  ctx.inject(['connection'], web => {
    web.effect(() => web.connection.fetch.register({
      path: '/api/onlyfeng.task-clock.models', methods: ['GET'], requestBody: 'buffered',
      fetch: async () => Response.json(inspect?.() ?? [], { headers: { 'cache-control': 'no-store' } }),
    }))
  })
  ctx.on('loader/volatile-update', () => {
    if (config.astraClock !== 'off') notify?.()
  })
  ctx.inject(['llm', 'piAiProviders'], child => {
    const registry = child.llm.adapters
    if (!(registry instanceof Map)) return runtime.warn()
    const originals = new WeakMap()
    const proxies = new WeakMap()
    const choices = selection => {
      const view = registry.get(selection.provider)?.adapter
      return runtime.views.get(view)?.(selection)
    }
    runtime.choices = choices
    function checks() {
      const rows = []
      for (const [provider, row] of registry) {
        const base = originals.get(row.adapter)
        if (!base || provider === config.legacyProvider) continue
        const profile = base.config.profiles().get(provider)
        for (const entry of profile?.piProvider?.getModels?.() ?? []) {
          if (!isAstra(entry.id)) continue
          const status = config.astraConfigurationUpdate && typeof profile.piProvider.streamSimple !== 'function'
            ? 'unknown' : compatibility(profile, entry)
          rows.push({ provider, model: entry.id, status })
        }
      }
      return rows
    }
    let released = false
    function bind() {
      if (released) return
      runtime.revision++
      for (const row of registry.values()) {
        const base = row.adapter
        if (originals.has(base) || base?.constructor?.name !== 'PiAiAdapter') continue
        const proxy = proxies.get(base) ?? decorate(base, config, runtime)
        if (base === proxy) continue
        if (!Object.getOwnPropertyDescriptor(row, 'adapter')?.writable) { runtime.warn(); continue }
        proxies.set(base, proxy)
        originals.set(proxy, base)
        row.adapter = proxy
      }
      runtime.prune()
    }
    function refresh() {
      try { child.emit('llm/adapters-updated') } catch { runtime.warn() }
    }
    bind()
    child.on('llm/adapters-updated', bind, { prepend: true })
    child.on('llm/models-updated', () => { runtime.revision++ })
    // Editing a pi-ai model list can leave the adapter registration unchanged.
    // Let all provider rows apply the edit before checking the original steps.
    child.on('loader/volatile-update', paths => {
      if (!paths.some(([key]) => key === 'providers' || key === 'models')) return
      runtime.revision++
      queueMicrotask(() => { if (!released) runtime.prune() })
    }, { global: true })
    notify = refresh
    inspect = checks
    refresh()
    child.effect(() => () => {
      released = true
      if (notify === refresh) notify = undefined
      if (inspect === checks) inspect = undefined
      if (runtime.choices === choices) {
        runtime.choices = () => undefined
        runtime.prune()
      }
      for (const row of registry.values()) {
        const original = originals.get(row.adapter)
        if (original && Object.getOwnPropertyDescriptor(row, 'adapter')?.writable) row.adapter = original
      }
      refresh()
    })
  })
}
