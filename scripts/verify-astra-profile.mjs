// Real DSH, synthetic Responses traffic. No profile or credentials from the user's home.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import semver from 'semver'
import { profileSandbox } from './profile-sandbox.mjs'

const install = process.argv[2] ?? process.env.DSH_INSTALL_DIR
if (!install) throw new Error('Pass the installed @deepseek-ai/dsh directory.')
const cli = resolve(install, 'lib/bin.js')
const { name, version } = JSON.parse(readFileSync(resolve(install, 'package.json'), 'utf8'))
assert.equal(name, '@deepseek-ai/dsh')
const source = process.argv[3] ? resolve(process.argv[3]) : fileURLToPath(new URL('../packages/task-clock', import.meta.url))
const clock = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'))
assert.equal(clock.name, '@onlyfeng/dsh-task-clock')
const limits = semver.gte(clock.version, '0.4.0')
const toggle = semver.gte(clock.version, '0.5.0')
const concurrency = semver.gte(clock.version, '0.5.1')
const staleExit = semver.gte(clock.version, '0.5.2')
const quotedEffort = semver.gte(clock.version, '0.5.3')
const http2 = semver.gte(clock.version, '0.5.5')
assert.ok(semver.satisfies(version, clock.engines.dsh, { includePrerelease: true }),
  `Task clock ${clock.version} requires DSH ${clock.engines.dsh}, found ${version}`)
const sandbox = profileSandbox('probe')
const { home: root, profile } = sandbox
const cwd = join(root, 'checkout')
const model = 'gpt-6.3-astra'
const levels = ['low', 'medium', 'high', 'xhigh', 'max']
const sessionId = randomUUID()
const requests = []
const inherited = []
const failedAttempts = []
let throttled, disconnected

const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const list = req.headers['x-astra-fixture'] === 'inherited' ? inherited : requests
  const i = list === inherited ? 100 + list.length : requests.length
  const request = {
    path: req.url, body: JSON.parse(Buffer.concat(chunks).toString()),
    credential: req.headers.authorization === 'Bearer fixture',
    routeHeader: req.headers['x-astra-fixture'],
  }
  // Fail once after the first clock call, then let DSH retry that same step.
  if (concurrency && i === 1 && !throttled) {
    throttled = request
    const error = { code: 'gateway_concurrency_limit', message: 'Too many requests in flight' }
    const failed = { type: 'response.failed', response: { id: 'resp_limit', status: 'failed', error } }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify(failed) + '\n\n')
    return
  }
  // A tool emitted before the stream fails must never run, even on the final attempt.
  if (request.routeHeader === 'retry' || (http2 && i === 2 && !disconnected)) {
    if (request.routeHeader === 'retry') failedAttempts.push(request)
    else disconnected = request
    const tool = { type: 'function_call', id: 'fc_failed', call_id: 'call_failed', name: 'clock_curr_time', arguments: '{}' }
    const frames = [
      { type: 'response.created', response: { id: 'resp_disconnected' } },
      { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_1', summary: [] } },
      { type: 'response.output_item.added', output_index: 1, item: tool },
      { type: 'response.output_item.done', output_index: 1, item: tool },
      { type: 'error', error: { message: 'Upstream HTTP/2 stream failed' } },
    ]
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join(''))
    return
  }
  list.push(request)
  if (i === 16) {
    res.writeHead(400, { 'content-type': 'application/json' })
    const message = quotedEffort ? 'Unsupported reasoning effort: "disabled"' : 'Unsupported reasoning effort: disabled'
    res.end(JSON.stringify({ error: { message } }))
    return
  }
  if (limits && i === 25) {
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '5' })
    res.end(JSON.stringify({ error: { message: 'Rate limit reached', code: 'rate_limit_exceeded' } }))
    return
  }
  const item = [0, 1, 13, 15, 18, 20, 21].includes(i) || (limits && i === 24)
    ? { type: 'function_call', id: 'fc_' + i, call_id: 'call_' + i, name: i ? 'clock_sleep' : 'clock_curr_time',
        arguments: i ? JSON.stringify({ duration_ms: i === 1 || i === 21 ? 10 : 30000 }) : '{}' }
    : { type: 'message', id: 'msg_' + i, role: 'assistant', content: [{ type: 'output_text', text: 'done', annotations: [] }] }
  const id = 'resp_' + i
  const frames = [
    { type: 'response.created', response: { id } },
    { type: 'response.output_item.added', output_index: 0, item },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id, status: 'completed', output: [item],
      usage: { input_tokens: 30, output_tokens: 4, total_tokens: 34 } } },
  ]
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.end(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join(''))
})

async function launch(recover) {
  const endpoint = { api: 'openai-responses', apiKeyEnv: 'DSH_PROBE_KEY', baseURL: 'http://127.0.0.1:' + server.address().port + '/v1',
    headers: { 'x-astra-fixture': 'preserved' } }
  const entry = { id: model, contextWindow: 272000, maxTokens: 128000, reasoningEfforts: Object.fromEntries(levels.map(key => [key, key])) }
  const failing = maxRetries => ({ ...endpoint, headers: { 'x-astra-fixture': 'retry' },
    retryPolicy: { mode: 'normal', maxRetries }, models: [entry] })
  const patch = [
    { id: 'session-title-llm', disabled: true },
    { id: 'llm-pi-ai', ...(recover ? { inject: ['astraClockReady'] } : {}), config: { providers: {
      openai: { apiKeyEnv: endpoint.apiKeyEnv, baseURL: endpoint.baseURL, headers: { 'x-astra-fixture': 'inherited' } },
      example: { ...endpoint, models: [entry, { ...entry, id: 'other' }, { ...entry, id: model + '-fast' }] },
      second: failing(1),
      noRetry: failing(0),
      partial: { ...endpoint, reasoning: 'high', models: [{ ...entry, reasoningEfforts: { low: 'low', high: 'high' } }] },
      incompatible: { ...endpoint, api: 'openai-completions', models: [entry] },
      legacy: { ...endpoint, models: [{ ...entry, reasoningEfforts: { medium: 'disabled' } }], reasoning: 'medium' },
    } } },
    recover
      ? { id: 'task-clock', disabled: false, config: { provider: 'example', model, astraClock: 'local', legacyProvider: 'legacy' } }
      : { id: 'task-clock', disabled: false },
    { insert: [{ id: 'verify-astra', name: './probe.mjs', config: { sessionId, recover, limits, toggle, concurrency, staleExit, http2, exerciseSettings: !recover } }] },
  ]
  writeFileSync(join(profile, 'cordis.patch.yml'), JSON.stringify(patch))
  const env = { ...process.env, DSH_HOME: root, DSH_TELEMETRY_DISABLED: '1' }
  for (const key of Object.keys(env)) {
    if (/TOKEN|SECRET|PASSWORD|API_KEY|PROXY|^DSH_PROBE_KEY$/i.test(key)) delete env[key]
  }
  env.DSH_PROBE_KEY = 'fixture'
  const child = spawn(process.execPath, [cli, '--profile', 'probe', '--no-open', '--host', '127.0.0.1', '--port', '0'], {
    env, cwd, timeout: 60000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  for (const pipe of [child.stdout, child.stderr]) pipe.on('data', chunk => { log += chunk.toString() })
  const [code] = await once(child, 'close')
  if (code !== (recover ? 0 : 74) || (recover && !log.includes('Astra recovery verified'))) {
    throw new Error('Probe exit ' + code + ' after ' + requests.length + ' requests\n' + log.replace(/token=[^\s]+/gi, 'token=redacted'))
  }
  return log.includes('No inherited Astra catalog entry')
}

try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  mkdirSync(cwd)
  sandbox.link(clock.name, source)
  const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@onlyfeng/dsh-task-clock']
  writeFileSync(join(profile, 'package.json'), JSON.stringify({
    name: 'dsh-profile-probe', private: true, dependencies: { '@onlyfeng/dsh-task-clock': 'link:' + source.replaceAll('\\', '/') },
    dsh: { profile: { bundles } },
  }))
  writeFileSync(join(profile, 'cordis.yml'), '[]\n')
  copyFileSync(new URL('./fixtures/dsh-astra-probe.mjs', import.meta.url), join(profile, 'probe.mjs'))
  const skipInherited = await launch(false)
  await launch(true)
  assert.equal(inherited.length, skipInherited ? 0 : 2)
  for (const request of inherited) {
    assert.equal(request.credential, true)
    assert.equal(request.path, '/v1/responses')
    assert.equal(request.body.model, model)
  }
  if (skipInherited) console.log('No inherited Astra catalog entry. Verifying explicit Responses routes only.')
  else {
    const [persistent, ordinary] = inherited.map(request => request.body)
    assert.equal(persistent.reasoning.effort, 'disabled')
    assert.equal(persistent.input.some(item => item.type === 'configuration_update'), false)
    assert.match(JSON.stringify(persistent.input.at(-1)), /<persistent_mode>/)
    assert.doesNotMatch(JSON.stringify(ordinary.input), /<persistent_mode>/)
    assert.equal(ordinary.reasoning.effort, 'medium')
  }
  const expected = ['disabled', 'disabled', 'disabled', ...levels, 'medium', 'medium', 'disabled', 'medium', 'medium',
    ...Array(limits ? 16 : 14).fill('disabled'), ...(toggle ? ['disabled', 'high', 'low', 'low'] : [])]
  assert.deepEqual(requests.map(r => r.body.reasoning?.effort), expected)
  const deadlines = requests.map(({ path, body, credential, routeHeader }, i) => {
    assert.equal(path, '/v1/responses')
    assert.equal(credential, true)
    assert.equal(routeHeader, 'preserved')
    assert.equal(body.model, model)
    const names = body.tools?.map(t => t.name) ?? []
    const active = expected[i] === 'disabled'
    assert.equal(names.includes('clock_curr_time'), active)
    assert.equal(names.includes('clock_sleep'), active && i !== 17)
    assert.equal(JSON.stringify(body.input).split('<persistent_mode>').length - 1, Number(active))
    if (!active) return
    const tail = body.input.at(-1)
    assert.equal(tail.role, 'developer')
    const prefix = JSON.stringify([body.instructions, ...body.input.slice(0, -1)])
    assert.equal((limits ? prefix : tail.content).includes('Use clock_sleep'), i !== 17)
    if (limits) {
      assert.doesNotMatch(tail.content, /clock_sleep|clock_curr_time/)
      assert.equal(tail.content.includes('Fixed limit'), i >= 24 && i <= 27)
    }
    assert.doesNotMatch(JSON.stringify(body), /astraMaxDurationMs|expiresAt/)
    assert.match(tail.content, /<current_time_reminder>/)
    const deadline = /The task deadline is (.+Z)\./.exec(tail.content)?.[1]
    assert.ok(deadline)
    return deadline
  })
  assert.equal(new Set(deadlines.slice(0, 3)).size, 1)
  if (concurrency) {
    assert.equal(throttled.body.reasoning.effort, 'disabled')
    assert.deepEqual(throttled.body.input.at(-1), requests[1].body.input.at(-1))
  }
  if (http2) {
    assert.deepEqual(disconnected, requests[2])
    assert.equal(failedAttempts.length, 4) // Exhaust once, then cancel and disable retries.
    assert.deepEqual(failedAttempts[0], failedAttempts[1])
    assert.ok(failedAttempts.every(r => r.body.reasoning.effort === 'disabled'))
  }
  assert.equal(deadlines[13], deadlines[14])
  assert.notEqual(deadlines[14], deadlines[15])
  assert.equal(new Set(deadlines.slice(20, 23)).size, 1)
  assert.notEqual(deadlines[22], deadlines[23])
  const recovery = toggle ? deadlines.slice(0, -4) : deadlines
  assert.equal(recovery.at(-3), recovery.at(-2))
  assert.notEqual(recovery.at(-1), recovery.at(-2))
  const total = requests.length + inherited.length + failedAttempts.length + Number(!!throttled) + Number(!!disconnected)
  console.log('Astra verified with DSH ' + version + ' across two processes and ' + total + ' local Responses requests.')
} finally {
  server.closeAllConnections()
  server.close()
  sandbox.dispose()
}
