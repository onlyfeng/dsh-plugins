import z from '@deepseek-ai/schemastery'

export const name = 'session-header'
export const Config = z.object({
  targets: z.array(z.object({ provider: z.string(), baseURL: z.string() })),
})

function endpoint(value) {
  if (typeof value !== 'string' || !URL.canParse(value)) return
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return
  return url.href.replace(/\/$/, '')
}

export function apply(ctx, { targets }) {
  const routes = new Map()
  for (const { provider, baseURL } of targets) {
    const address = endpoint(baseURL)
    if (!address || !provider.trim() || provider.trim() !== provider) {
      throw new Error('Each session header target needs a provider and a plain HTTPS base URL')
    }
    if (!routes.has(provider)) routes.set(provider, new Set())
    routes.get(provider).add(address)
  }
  // The host owns one Headers instance per call. Downstream contributors take precedence.
  ctx.on('llm-pi-ai/request-headers', (request, _headers, next) => {
    const out = next()
    const id = request.sessionId
    if (typeof id === 'string' && /^[\x21-\x7e]{1,256}$/.test(id) &&
        !out.has('x-session-id') && routes.get(request.provider)?.has(endpoint(request.baseURL))) {
      out.set('x-session-id', id)
    }
    return out
  })
}
