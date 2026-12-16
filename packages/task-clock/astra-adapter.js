// DSH 0.3 validates the picker against adapter metadata before dispatch.
// Keep pi-ai's profile, credential resolution, headers and replay owner intact.
export const persistent = 'persistent'
export const isAstra = id => /^(?:openai\/)?gpt-6\.3-astra(?:-fast)?$/.test(id)

// Read the resolved model so catalog defaults and model overrides have
// exactly the same meaning in the picker and at dispatch.
export function compatibility(profile, entry, legacy = false) {
  if (entry?.api !== 'openai-responses' || (profile.api && profile.api !== entry.api)) return 'protocol'
  if (entry.compat?.supportsDeveloperRole === false) return 'role'
  if (!entry.reasoning || entry.thinkingLevelMap?.medium !== (legacy ? 'disabled' : 'medium') ||
      (legacy && profile.reasoning !== 'medium')) return 'medium'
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

function withChoice(info, config) {
  const reasoning = info.reasoning
  if (!reasoning?.efforts?.some(level => level.id === 'medium') ||
      reasoning.efforts.some(level => level.id === persistent)) return info
  return {
    ...info,
    reasoning: {
      ...reasoning,
      // Keep the 0.2 manual route's fallback. Discovery must leave an
      // omitted effort omitted on otherwise untouched conversations.
      ...(config.astraClock === 'local' && !config.useModelDefault && reasoning.defaultEffort == null
        ? { defaultEffort: 'medium' } : {}),
      efforts: [...reasoning.efforts, { id: persistent, name: 'Persistent' }],
    },
  }
}

async function* explainRejection(stream) {
  for await (const chunk of stream) {
    const reason = chunk.type === 'finish' && chunk.reason
    const failure = reason?.kind === 'error' && reason.failure
    if (failure?.status === 400 && /\bunsupported reasoning effort\s*:?\s*["']?disabled\b/i.test(failure.message)) {
      const message = failure.message + '\nAstra Persistent requires a Responses route that accepts reasoning.effort="disabled". Check the route or select a fixed effort.'
      yield { ...chunk, reason: { ...reason, failure: { ...failure, message } } }
    } else yield chunk
  }
}

// pi-ai's protocol has a fixed set of levels. Only the local view maps medium
// to disabled. A mid-conversation developer message must stay at the tail.
function view(base, profile, model, wire) {
  const target = {
    ...model,
    thinkingLevelMap: { ...model.thinkingLevelMap, medium: wire },
    // A catalog model may otherwise move the effort to configuration_update
    // and send medium at the top level. Keep ordinary calls untouched.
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
    const pair = {
      legacy,
      plain: legacy ? view(base, profile, entry, 'medium') : base,
      local: view(base, profile, entry, 'disabled'),
    }
    const models = cached ?? new Map()
    models.set(model, pair)
    views.set(profile, models)
    return pair
  }
  const supports = selection => !!lookup(selection.provider, selection.model)

  function dispatch(plain, local, request) {
    // A saved scope change must never send a stale local effort to pi-ai.
    if (request.reasoningEffort === persistent && isAstra(request.model) &&
        (!local || !runtime.live || !selected(config, request))) {
      throw new Error('Astra Persistent selection changed. Select an available effort and retry.')
    }
    if (!local && !isAstra(request.model)) return plain.stream(request)
    const planned = runtime.plan(request, !!local)
    if (!planned.persistent) return plain.stream(planned.request)
    return explainRejection(local.stream({ ...planned.request, reasoningEffort: 'medium' }))
  }

  const proxy = new Proxy(base, {
    get(adapter, key) {
      if (key === 'resolveModel') return async (provider, model, signal) => {
        const pair = lookup(provider, model)
        const info = await adapter.resolveModel(provider, model, signal)
        return pair && !pair.legacy ? withChoice(info, config) : info
      }
      if (key === 'prepareCall') return async (provider, model, signal) => {
        const pair = lookup(provider, model)
        if (!pair) {
          const plain = await adapter.prepareCall(provider, model, signal)
          return isAstra(model) ? { ...plain, stream: request => dispatch(plain, undefined, request) } : plain
        }
        // Capture both calls before awaiting either one. A settings reload must
        // not change the endpoint or wire mapping of an already prepared call.
        const [plain, local] = await Promise.all([
          pair.plain.prepareCall(provider, model, signal),
          pair.local.prepareCall(provider, model, signal),
        ])
        return {
          ...plain,
          model: pair.legacy ? plain.model : withChoice(plain.model, config),
          stream: request => dispatch(plain, local, request),
        }
      }
      if (key === 'stream') return request => {
        const pair = lookup(request.provider, request.model)
        return dispatch(pair?.plain ?? adapter, pair?.local, request)
      }
      const value = Reflect.get(adapter, key, adapter)
      return typeof value === 'function' ? value.bind(adapter) : value
    },
  })
  runtime.views.set(proxy, supports)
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
    const supports = selection => {
      const view = registry.get(selection.provider)?.adapter
      return runtime.views.get(view)?.(selection) ?? false
    }
    runtime.supports = supports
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
    // Editing a pi-ai model list can leave the adapter registration unchanged.
    // Let all provider rows apply the edit before checking the original steps.
    child.on('loader/volatile-update', paths => {
      if (!paths.some(([key]) => key === 'providers' || key === 'models')) return
      queueMicrotask(() => { if (!released) runtime.prune() })
    }, { global: true })
    notify = refresh
    inspect = checks
    refresh()
    child.effect(() => () => {
      released = true
      if (notify === refresh) notify = undefined
      if (inspect === checks) inspect = undefined
      if (runtime.supports === supports) {
        runtime.supports = () => false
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
