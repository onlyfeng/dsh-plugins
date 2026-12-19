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
  return { base, preferred }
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

function rejectsDisabled({ status, message }) {
  if (typeof message !== 'string') return false
  const prefix = /^(?:\S+ )?API error \(400\):\s*/i
  if (status !== 400 && !(status == null && prefix.test(message))) return false
  let body = message.replace(prefix, '').trim()
  if (body.startsWith('{') || body.startsWith('400 "')) {
    try { body = JSON.parse(body.replace(/^400 /, '')) } catch { return false }
  }
  // A string error can be a code or the diagnostic itself. Ignore echoed input.
  const error = body.error
  const param = error?.param ?? body.param
  if (param != null && param !== 'reasoning.effort') return false
  return rejectsDisabledText(error?.message ?? body.message ?? body, param) || rejectsDisabledText(error, param)
}

function rejectsDisabledText(detail, param) {
  if (typeof detail !== 'string') return false
  const text = detail.trim().replaceAll('\\"', '"')
  const rejected = /^unsupported reasoning[. ]effort\b\s*:?\s*(.+)/i.exec(text) ??
    /^invalid value for\s+["']?reasoning[. ]effort["']?\s*:\s*(.+)/i.exec(text) ??
    (param === 'reasoning.effort' && /^unsupported value:\s*(.+)/i.exec(text))
  if (rejected) return /^(["']?)disabled\1(?=[.,;:]?(?:\s|$))/i.test(rejected[1])
  return /^(?:unsupported value:\s*)?(["']?)disabled\1\s+is not supported for\s+["']?reasoning[. ]effort["']?(?=[.,;:]?(?:\s|$))/i.test(text)
}

// Responses can send an error inside a successful HTTP stream. Only classify
// known pi-ai messages and leave retry limits, backoff and cancellation to DSH.
function streamFailureCode(failure) {
  if (failure?.code !== 'PI_AI_ERROR' || failure.status !== undefined || typeof failure.message !== 'string') return
  const text = failure.message.replace(/^(?:Error Code (?:undefined|null|unknown)?:\s*|Error Code |unknown:\s*)/i, '')
  if (/^gateway_concurrency_limit(?:\s*:|$)/i.test(text)) return 'RATE_LIMIT'
  if (/^(?:upstream_http2_stream_failed:\s*)?Upstream HTTP\/2 stream failed$/i.test(text)) return 'TRANSPORT'
}

async function* persistentStream(stream) {
  for await (const chunk of stream) {
    const reason = chunk.type === 'finish' && chunk.reason
    const failure = reason?.kind === 'error' && reason.failure
    const code = streamFailureCode(failure)
    if (code) {
      yield { ...chunk, reason: { ...reason, failure: { ...failure, code } } }
    } else if (failure && rejectsDisabled(failure)) {
      const message = failure.message + '\nAstra Persistent requires a Responses route that accepts reasoning.effort="disabled". Check the route or select a fixed effort.'
      yield { ...chunk, reason: { ...reason, failure: { ...failure, message } } }
    } else yield chunk
  }
}

// pi-ai's protocol has a fixed set of levels. Only the local view maps a level
// to disabled. A mid-conversation developer message must stay at the tail.
function view(base, profile, model, level, wire) {
  const target = {
    ...model,
    thinkingLevelMap: { ...model.thinkingLevelMap, [level]: wire },
    // A catalog model may otherwise move the effort to configuration_update
    // and send a fixed effort at the top level. Keep ordinary calls untouched.
    ...(wire === 'disabled' ? { compat: {
      ...model.compat, supportsMidConvoSystemMessages: true, supportsMidConvoEffort: false,
    } } : {}),
  }
  const piProvider = { ...profile.piProvider, getModels: () => [target] }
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
    const cached = views.get(profile)
    const previous = cached?.get(model)
    if (previous?.legacy === legacy) return previous
    const entry = profile?.piProvider?.getModels?.().find(item => item.id === model)
    if (compatibility(profile, entry, legacy) !== 'available') return
    const efforts = legacy ? { base: 'medium', preferred: 'medium' } : fixedEfforts(profile, entry)
    efforts.available = true
    const pair = {
      legacy, efforts,
      plain: legacy ? view(base, profile, entry, 'medium', 'medium') : base,
      local: view(base, profile, entry, efforts.base, 'disabled'),
    }
    const models = cached ?? new Map()
    models.set(model, pair)
    views.set(profile, models)
    return pair
  }
  function resolved(pair, info) {
    if (!pair || pair.legacy) return info
    const { efforts } = pair
    efforts.available = !!info.reasoning?.efforts?.some(level => level.id === efforts.base)
    if (efforts.available) return withChoice(info, config, efforts.base)
    runtime.prune()
    return info
  }
  function dispatch(plain, local, efforts, request) {
    // A saved scope change must never send a stale local effort to pi-ai.
    if (request.reasoningEffort === persistent && isAstra(request.model) &&
        (!local || !runtime.live || !selected(config, request))) {
      throw new Error('Astra Persistent selection changed. Select an available effort and retry.')
    }
    if (!local && !isAstra(request.model)) return plain.stream(request)
    const planned = runtime.plan(request, efforts)
    if (!planned.persistent) return plain.stream(planned.request)
    // A prepared endpoint stays frozen, but its borrowed level must still exist.
    const current = runtime.choices(request)
    if (!efforts.available || !current?.available || current.base !== efforts.base) {
      throw new Error('Astra Persistent effort changed. Select an available effort and retry.')
    }
    return persistentStream(local.stream({ ...planned.request, reasoningEffort: efforts.base }))
  }

  const proxy = new Proxy(base, {
    get(adapter, key) {
      if (key === 'resolveModel') return async (provider, model, signal) => {
        const pair = lookup(provider, model)
        const info = await adapter.resolveModel(provider, model, signal)
        return pair && pair === lookup(provider, model) ? resolved(pair, info) : info
      }
      if (key === 'prepareCall') return async (provider, model, signal) => {
        const pair = lookup(provider, model)
        if (!pair) {
          const plain = await adapter.prepareCall(provider, model, signal)
          return isAstra(model) ? { ...plain, stream: request => dispatch(plain, undefined, undefined, request) } : plain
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
          stream: request => dispatch(plain, prepared, pair.efforts, request),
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
          if (isAstra(entry.id)) rows.push({ provider, model: entry.id, status: compatibility(profile, entry) })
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
