// DSH 0.3.0-rc.2 validates the picker against adapter metadata before dispatch.
// Keep pi-ai's profile, credential resolution, headers and replay owner intact.
export const persistent = 'persistent'
export const isAstra = id => /^(?:openai\/)?gpt-6\.3-astra(?:-fast)?$/.test(id)

export function selected(config, value) {
  if (value?.model !== config.model) return false
  if (value.provider === config.provider) return value.reasoningEffort === persistent
  return !!config.legacyProvider && value.provider === config.legacyProvider &&
    (value.reasoningEffort === undefined || value.reasoningEffort === 'medium')
}

function withChoice(info) {
  const reasoning = info.reasoning
  if (!reasoning?.efforts?.some(level => level.id === 'medium') ||
      reasoning.efforts.some(level => level.id === persistent)) return info
  return {
    ...info,
    reasoning: {
      ...reasoning,
      defaultEffort: reasoning.defaultEffort ?? 'medium',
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
    ...(wire === 'disabled' ? { compat: { ...model.compat, supportsMidConvoSystemMessages: true } } : {}),
  }
  const piProvider = { ...profile.piProvider, getModels: () => [target] }
  const profiles = new Map([[profile.provider, { ...profile, piProvider }]])
  return new base.constructor({ ...base.config, profiles: () => profiles })
}

export function decorate(base, config, runtime) {
  const target = (provider, model) => model === config.model &&
    (provider === config.provider || (!!config.legacyProvider && provider === config.legacyProvider))
  if (typeof base?.config?.profiles !== 'function' || typeof base.prepareCall !== 'function' ||
      typeof base.resolveModel !== 'function' || typeof base.stream !== 'function') {
    runtime.warn()
    return base
  }

  const views = new Map()
  function lookup(provider, model) {
    if (!runtime.live || !target(provider, model)) return
    const profiles = base.config.profiles()
    const cached = views.get(provider)
    if (cached?.profiles === profiles) return cached
    const profile = profiles.get(provider)
    const entry = profile?.piProvider?.getModels?.().find(item => item.id === model)
    const legacy = provider === config.legacyProvider
    if (profile?.api !== 'openai-responses' || entry?.api !== 'openai-responses' ||
        !entry.reasoning || entry.compat?.supportsDeveloperRole === false ||
        entry.thinkingLevelMap?.medium !== (legacy ? 'disabled' : 'medium') ||
        (legacy && profile.reasoning !== 'medium')) return
    const pair = {
      profiles, legacy,
      plain: legacy ? view(base, profile, entry, 'medium') : base,
      local: view(base, profile, entry, 'disabled'),
    }
    views.set(provider, pair)
    return pair
  }
  runtime.supports = selection => !!lookup(selection.provider, selection.model)

  function dispatch(plain, local, request) {
    const planned = runtime.plan(request)
    if (!planned.persistent) return plain.stream(planned.request)
    return explainRejection(local.stream({ ...planned.request, reasoningEffort: 'medium' }))
  }

  return new Proxy(base, {
    get(adapter, key) {
      if (key === 'resolveModel') return async (provider, model, signal) => {
        const pair = lookup(provider, model)
        const info = await adapter.resolveModel(provider, model, signal)
        return pair && !pair.legacy ? withChoice(info) : info
      }
      if (key === 'prepareCall') return async (provider, model, signal) => {
        const pair = lookup(provider, model)
        if (!pair) return adapter.prepareCall(provider, model, signal)
        // Capture both calls before awaiting either one. A settings reload must
        // not change the endpoint or wire mapping of an already prepared call.
        const [plain, local] = await Promise.all([
          pair.plain.prepareCall(provider, model, signal),
          pair.local.prepareCall(provider, model, signal),
        ])
        return {
          ...plain,
          model: pair.legacy ? plain.model : withChoice(plain.model),
          stream: request => dispatch(plain, local, request),
        }
      }
      if (key === 'stream') return request => {
        const pair = lookup(request.provider, request.model)
        return pair ? dispatch(pair.plain, pair.local, request) : adapter.stream(request)
      }
      const value = Reflect.get(adapter, key, adapter)
      return typeof value === 'function' ? value.bind(adapter) : value
    },
  })
}

export function intercept(ctx, config, runtime) {
  // Limit the service view to the official pi-ai plugin's own registration.
  // A directly mounted Cordis plugin has a runtime name but no loader entry.
  ctx.on('internal/get', (caller, service, _error, next) => {
    const value = next()
    if (service !== 'llm' || typeof value?.registerAdapter !== 'function') return value
    const entry = caller?.fiber?.entry?.options?.name
    if (entry ? entry !== '@deepseek-ai/dsh-llm-pi-ai' : caller?.fiber?.runtime?.name !== 'llm-pi-ai') return value
    return new Proxy(value, {
      get(llm, key, receiver) {
        if (key !== 'registerAdapter') return Reflect.get(llm, key, receiver)
        return (providers, adapter, ...rest) =>
          llm.registerAdapter(providers, decorate(adapter, config, runtime), ...rest)
      },
    })
  }, { global: true })
}
