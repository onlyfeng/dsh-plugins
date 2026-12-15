import { randomUUID } from 'node:crypto'
import { mkdir, realpath, writeFile, lstat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'

export const name = 'tool-image-generate'
export const inject = ['tools']
export const Config = z.object({
  baseURL: z.string(),
  apiKeyEnv: z.string(),
  defaultModel: z.string(),
  defaultSize: z.string().default('auto'),
  defaultQuality: z.string().default('auto'),
  defaultOutputDir: z.string().default('generated-images'),
  maxImages: z.number().step(1).min(1).max(16).default(4),
  timeoutMs: z.number().step(1).min(1).max(2_147_483_647).default(180_000),
})

function endpoint(baseURL) {
  const url = URL.canParse(baseURL) && new URL(baseURL)
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('Image generation requires a plain HTTPS API root')
  }
  const base = url.href.replace(/\/+$/, '')
  return base + (base.endsWith('/v1') ? '' : '/v1') + '/images/generations'
}

async function resolveKey(ctx, reference) {
  let key
  try {
    const hit = await ctx.get('credentials')?.resolve(reference)
    key = hit?.value || process.env[reference]
  } catch {
    throw new Error('Image credential lookup failed')
  }
  if (typeof key !== 'string' || !key.trim()) throw new Error('Image credential is unavailable')
  return key
}

// Output paths are tool inputs. Check each component before creating descendants.
async function outputDirectory(cwd, requested, create) {
  const root = await realpath(cwd)
  const rel = relative(resolve(cwd), resolve(cwd, requested))
  if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) {
    throw new Error('Image output must stay in the session directory')
  }
  let dir = root
  for (const part of rel.split(sep).filter(Boolean)) {
    if (process.platform === 'win32' && /[. ]$|:/.test(part)) throw new Error('Invalid output path')
    dir = join(dir, part)
    if (create) {
      try { await mkdir(dir) } catch (error) { if (error.code !== 'EEXIST') throw error }
    }
    let stat
    try { stat = await lstat(dir) } catch (error) {
      if (!create && error.code === 'ENOENT') return
      throw error
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Image output needs plain directories')
  }
  return dir
}

const responseLimit = 64 * 1024 * 1024
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

async function generate(url, key, request, signal) {
  let response
  try {
    response = await fetch(url, {
      method: 'POST', signal, redirect: 'error',
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      body: JSON.stringify(request),
    })
  } catch {
    signal.throwIfAborted()
    throw new Error('Image request failed')
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new Error('Image service returned HTTP ' + response.status)
  }
  let payload
  try {
    const chunks = []
    let length = 0
    for await (const chunk of response.body) {
      length += chunk.byteLength
      if (length > responseLimit) throw new RangeError()
      chunks.push(chunk)
    }
    payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    signal.throwIfAborted()
    throw new Error('Invalid or oversized image response')
  }
  const items = payload?.data
  if (!Array.isArray(items) || items.length < 1 || items.length > request.n) {
    throw new Error('Unexpected image count')
  }
  return items.map(item => {
    const bytes = typeof item?.b64_json === 'string' && Buffer.from(item.b64_json, 'base64')
    if (!bytes || !bytes.subarray(0, png.length).equals(png)) throw new Error('Expected base64 PNG data')
    return bytes
  })
}

export function apply(ctx, config) {
  const url = endpoint(config.baseURL)
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(config.apiKeyEnv) || !config.defaultModel.trim()) {
    throw new Error('Configure an image model and a credential reference')
  }

  ctx.tools.register(defineTool({
    name: 'image_generate',
    description: 'Generate PNG images from a text prompt and save them in the session workspace.',
    parameters: {
      prompt: { type: 'string', required: true, description: 'Describe the requested image.' },
      model: { type: 'string', description: 'Optional image model.' },
      size: { type: 'string', description: 'Image size, or auto.' },
      quality: { type: 'string', description: 'Rendering quality, or auto.' },
      count: { type: 'integer', description: 'Number of images to request.' },
      outputDir: { type: 'string', description: 'Directory inside the session workspace.' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          model: { type: 'string', required: true }, size: { type: 'string', required: true },
          files: {
            type: 'array', required: true,
            items: {
              type: 'object', additionalProperties: false,
              properties: {
                path: { type: 'string', required: true }, bytes: { type: 'integer', required: true },
              },
            },
          },
        },
      },
      render: (_args, result) => [{ type: 'text', text: result.files.map(file => file.path).join('\n') }],
    },
    async execute(args, exec) {
      const prompt = args.prompt.trim()
      const n = args.count ?? 1
      if (!prompt) throw new Error('An image prompt is required')
      if (!Number.isSafeInteger(n) || n < 1 || n > config.maxImages) throw new Error('Invalid image count')
      const workspace = ctx.get('workingDirectory')
      if (!workspace || !exec.agent) throw new Error('A session workspace is required')
      const cwd = await workspace.ensure(exec.agent, exec.signal)
      const output = args.outputDir ?? config.defaultOutputDir
      await outputDirectory(cwd, output, false)
      const model = args.model ?? config.defaultModel
      const size = args.size ?? config.defaultSize
      const quality = args.quality ?? config.defaultQuality
      const key = await resolveKey(ctx, config.apiKeyEnv)
      const signal = AbortSignal.any([exec.signal, AbortSignal.timeout(config.timeoutMs)])
      signal.throwIfAborted()
      const images = await generate(url, key, { model, prompt, n, size, quality, output_format: 'png' }, signal)
      signal.throwIfAborted()
      const directory = await outputDirectory(cwd, output, true)
      const files = []
      for (const data of images) {
        signal.throwIfAborted()
        const path = join(directory, randomUUID() + '.png')
        await writeFile(path, data, { flag: 'wx', mode: 0o600 })
        files.push({ path, bytes: data.length })
      }
      return { model, size, files }
    },
  }))
}
