// Real DSH, synthetic Responses traffic. No profile or credentials from the user's home.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import semver from 'semver'
import { checkCacheFields, prefixReply, prefixTrials, verifyAcrossTurns, verifyPrefixTrial, verifyRewrite } from './astra-prefix-comparison.mjs'
import { profileSandbox } from './profile-sandbox.mjs'

const install = process.argv[2] ?? process.env.DSH_INSTALL_DIR
if (!install) throw new Error('Pass the installed @deepseek-ai/dsh directory.')
const { name, version } = JSON.parse(readFileSync(resolve(install, 'package.json'), 'utf8'))
const desktop = name === '@deepseek-ai/dsh-desktop-host'
assert.ok(desktop || name === '@deepseek-ai/dsh')
const cli = resolve(install, desktop ? 'lib/cli.js' : 'lib/bin.js')
const source = process.argv[3] ? resolve(process.argv[3]) : fileURLToPath(new URL('../packages/task-clock', import.meta.url))
const clock = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'))
assert.equal(clock.name, '@onlyfeng/dsh-task-clock')
const limits = semver.gte(clock.version, '0.4.0')
const toggle = semver.gte(clock.version, '0.5.0')
const concurrency = semver.gte(clock.version, '0.5.1')
const staleExit = semver.gte(clock.version, '0.5.2')
const quotedEffort = semver.gte(clock.version, '0.5.3')
const http2 = semver.gte(clock.version, '0.5.5')
const stable = process.env.DSH_TEST_ASTRA_CONFIGURATION_UPDATE === '1'
const scopedTools = semver.gte(clock.version, '0.6.1')
const overrides = semver.gte(clock.version, '0.6.2')
const boundaries = semver.gte(clock.version, '0.6.3')
if (stable) assert.ok(semver.gte(clock.version, '0.6.0'), 'Stable prefix verification requires task clock 0.6.0 or newer.')
assert.ok(semver.satisfies(version, clock.engines.dsh, { includePrerelease: true }),
  `Task clock ${clock.version} requires DSH ${clock.engines.dsh}, found ${version}`)
const projection = join(source, 'projection.js')
const projectionExports = existsSync(projection) ? await import(pathToFileURL(projection).href) : {}
const splitBudget = typeof projectionExports.tagProjectedReminder === 'function'
const acrossTurns = Number.isInteger(projectionExports.maxCarriedSessions)
const wireFork = stable && typeof projectionExports.reminderMarker === 'string'
const sandbox = profileSandbox('probe')
const { home: root, profile } = sandbox
const cwd = join(root, 'checkout')
const model = 'gpt-6.3-astra'
const levels = ['low', 'medium', 'high', 'xhigh', 'max']
const sessionId = randomUUID()
const requests = []
const inherited = []
const transitions = new Map()
const failedAttempts = []
let throttled, disconnected
let replyNumber = 0
const switches = new Set(['probe switch', 'probe native switch'])

function replyItem(i, scenario, attempt, id) {
  const invoke = (name, args = {}) => ({
    type: 'function_call', id: 'fc_' + id, call_id: 'call_' + id, name, arguments: JSON.stringify(args),
  })
  if (scenario) {
    if ((switches.has(scenario) || scenario === 'probe restrict' || /^probe (?:native )?carry (?:same|changed) first$/.test(scenario)) && attempt === 1 ||
        (scenario === 'probe hot' || /^probe (?:native )?deferred tool wire$/.test(scenario)) && attempt <= 2 ||
        scenario === 'probe rewrite' && attempt <= 3) return invoke('clock_curr_time')
  } else if (i === 0 || (stable && i === 101)) return invoke('clock_curr_time')
  else if (stable && i === 102) return invoke('clock_sleep', { duration_ms: 1 })
  else if ([1, 13, 15, 18, 20, 21].includes(i) || (limits && i === 24)) {
    return invoke('clock_sleep', { duration_ms: i === 1 || i === 21 ? 10 : 30000 })
  }
  return { type: 'message', id: 'msg_' + id, role: 'assistant', content: [{ type: 'output_text', text: 'done', annotations: [] }] }
}

const server = createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/responses') {
    res.writeHead(404)
    res.end()
    return
  }
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const request = {
    path: req.url, body: JSON.parse(Buffer.concat(chunks).toString()),
    credential: req.headers.authorization === 'Bearer fixture',
    routeHeader: req.headers['x-astra-fixture'],
  }
  const list = request.routeHeader === 'inherited' ? inherited : requests
  const i = request.routeHeader === 'transition' ? undefined : list === inherited ? 100 + list.length : requests.length
  // Route new transition cases by the initiating input, independently of
  // the older version-gated sequence and of the number of tool steps.
  let scenario, attempt
  if (request.routeHeader === 'transition' || ((stable || scopedTools || acrossTurns) && list === inherited)) {
    scenario = request.body.input.filter(item => item.role === 'user').flatMap(item => item.content)
      .findLast(part => part.text?.startsWith('probe '))?.text
  }
  if (scenario) {
    const group = transitions.get(scenario) ?? []
    attempt = group.push(request)
    transitions.set(scenario, group)
    if (scenario === 'probe indexed refusal') {
      const at = request.body.input.findIndex(item => item.type === 'configuration_update')
      assert.ok(at >= 0)
      const detail = { param: `input[${at}].reasoning.effort`, message: "Unsupported value: 'disabled'." }
      // Some gateways relay a structured upstream diagnostic as their message.
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: JSON.stringify({ error: detail }) } }))
      return
    }
    if (scenario === 'probe failed' || scenario === 'probe rejected') {
      res.writeHead(400, { 'content-type': 'application/json' })
      const message = scenario === 'probe failed' ? 'Rejected ordinary' : 'Unsupported reasoning effort: "disabled"'
      res.end(JSON.stringify({ error: { message } }))
      return
    }
  }
  // Fail once after the first clock call, then let DSH retry that same step.
  if ((switches.has(scenario) && attempt === 2) || (concurrency && i === 1 && !throttled)) {
    if (!scenario) throttled = request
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
  if (!scenario) list.push(request)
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
  const id = 'resp_' + ++replyNumber
  const item = prefixReply(scenario, request.body) ?? replyItem(i, scenario, attempt, replyNumber)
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
      transition: { ...endpoint, headers: { 'x-astra-fixture': 'transition' },
        models: [entry, { ...entry, id: 'other' }, { ...entry, id: model + '-fast' }] },
      second: failing(1),
      noRetry: failing(0),
      partial: { ...endpoint, reasoning: 'high', models: [{ ...entry, reasoningEfforts: { low: 'low', high: 'high' } }] },
      incompatible: { ...endpoint, api: 'openai-completions', models: [entry] },
      legacy: { ...endpoint, models: [{ ...entry, reasoningEfforts: { medium: 'disabled' } }], reasoning: 'medium' },
    } } },
    recover
      ? { id: 'task-clock', disabled: false, config: { provider: 'example', model, astraClock: 'local', legacyProvider: 'legacy', astraConfigurationUpdate: stable } }
      : { id: 'task-clock', disabled: false, config: { astraConfigurationUpdate: stable } },
    { insert: [{ id: 'verify-astra', name: './probe.mjs', config: { sessionId, recover, limits, toggle, concurrency, staleExit, http2, stable, scopedTools, overrides, boundaries, prefixTrials, acrossTurns, wireFork, exerciseSettings: !recover } }] },
  ]
  writeFileSync(join(profile, 'cordis.patch.yml'), JSON.stringify(patch))
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|PATHEXT|SystemRoot|WINDIR|ComSpec|TEMP|TMP|TMPDIR|ProgramFiles(?:\(x86\))?|ProgramData|SystemDrive|PROCESSOR_ARCHITECTURE)$/i.test(key)))
  Object.assign(env, { HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
    DSH_HOME: root, DSH_TELEMETRY_DISABLED: '1', DSH_TELEMETRY_MODE: 'DISABLED', DSH_PROBE_KEY: 'fixture' })
  if (desktop) env.ELECTRON_RUN_AS_NODE = '1'
  const child = spawn(process.execPath, [...(desktop ? ['--expose-internals'] : []), cli, '--profile', 'probe', '--no-open', '--host', '127.0.0.1', '--port', '0'], {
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
  assert.equal(inherited.length, skipInherited ? 0 : stable ? 6 : 2)
  for (const request of inherited) {
    assert.equal(request.credential, true)
    assert.equal(request.path, '/v1/responses')
    assert.equal(request.body.model, model)
  }
  if (skipInherited) console.log('No inherited Astra catalog entry. Verifying explicit Responses routes only.')
  else if (stable) {
    const [before, first, activated, continued, auxiliary, ordinary] = inherited.map(request => request.body)
    assert.deepEqual(first.reasoning, before.reasoning)
    assert.deepEqual(first.tools, before.tools)
    assert.deepEqual(first.input.slice(0, before.input.length), before.input)
    const disabled = item => item.type === 'configuration_update' && item.reasoning.effort === 'disabled'
    assert.equal(first.input.filter(disabled).length, 1)
    const at = first.input.findIndex(disabled)
    assert.deepEqual(first.input[at + 1].tools.map(tool => tool.name), ['clock_curr_time'])
    assert.equal(first.input[at + 2].role, 'user')
    for (const body of [activated, continued]) {
      assert.equal(body.reasoning.effort, 'disabled')
      assert.equal(body.input.some(item => item.type === 'configuration_update'), false)
    }
    const declarations = activated.input.flatMap(item => item.type === 'additional_tools' ? item.tools ?? [] : [])
    assert.ok(declarations.some(tool => tool.name === 'clock_sleep'))
    for (const body of [auxiliary, ordinary]) {
      assert.doesNotMatch(JSON.stringify(body.input), /<persistent_mode>/)
      assert.equal(body.input.some(disabled), false)
      assert.equal(body.reasoning.effort, 'medium')
      const offered = [...body.tools ?? [], ...body.input.flatMap(item => item.tools ?? [])]
      assert.equal(offered.some(tool => tool.name.startsWith('clock_')), false)
    }
  } else {
    const [persistent, ordinary] = inherited.map(request => request.body)
    assert.equal(persistent.reasoning.effort, 'disabled')
    assert.equal(persistent.input.some(item => item.type === 'configuration_update'), false)
    assert.match(JSON.stringify([persistent.instructions, ...persistent.input]), /<persistent_mode>/)
    assert.match(JSON.stringify(persistent.input.at(-1)), /<current_time_reminder>/)
    assert.doesNotMatch(JSON.stringify(ordinary.input), /<persistent_mode>/)
    assert.equal(ordinary.reasoning.effort, 'medium')
  }
  const expected = ['disabled', 'disabled', 'disabled', ...levels, 'medium', 'medium', 'disabled', 'medium', 'medium',
    ...Array(limits ? 16 : 14).fill('disabled'), ...(toggle ? ['disabled', 'high', 'low', 'low'] : [])]
  const recovered = expected.length - (toggle ? 4 : 0) - 2
  // The original session has historical clock calls from index 13 onwards.
  const anchoredAt = i => stable && expected[i] === 'disabled' && i !== 10 &&
    (i < 13 || i > 23) && i !== recovered
  const wireExpected = expected.map((effort, i) => anchoredAt(i) ? 'medium' : effort)
  // The low level was selected but never sent. The provider default is high.
  if (stable && toggle) wireExpected[expected.length - 4] = 'high'
  assert.deepEqual(requests.map(r => r.body.reasoning?.effort), wireExpected)
  const deadlines = requests.map(({ path, body, credential, routeHeader }, i) => {
    assert.equal(path, '/v1/responses')
    assert.equal(credential, true)
    assert.equal(routeHeader, 'preserved')
    assert.equal(body.model, model)
    const additional = body.input.filter(item => item.type === 'additional_tools')
    const added = additional.flatMap(item => item.tools ?? [])
    const names = [...(body.tools ?? []), ...added].map(tool => tool.name)
    const active = expected[i] === 'disabled'
    const anchored = anchoredAt(i)
    const configurations = body.input.filter(item => item.type === 'configuration_update')
    assert.equal(configurations.length, Number(anchored))
    assert.equal(additional.length, Number(anchored))
    assert.equal(names.filter(name => name === 'clock_curr_time').length, Number(active))
    assert.equal(names.filter(name => name === 'clock_sleep').length, Number(active && i !== 17))
    const clockText = body.input.flatMap(item => typeof item.content === 'string' ? [item.content] : [])
    // A replacement can be newer than the retained, tagged reminder.
    const latest = clockText.findLast(text => text.includes('The task deadline is '))
    assert.equal(clockText.some(text => text.includes('<persistent_mode>')), active)
    assert.equal(latest !== undefined, active)
    assert.equal(JSON.stringify(body.input).includes('dsh_task_clock_configuration_update'), false)
    if (!active) return
    const instructions = limits ? JSON.stringify([body.instructions, ...body.input]) : latest
    assert.equal(instructions.includes('Use clock_sleep'), i !== 17)
    if (limits) {
      if (!anchored) assert.doesNotMatch(latest, /clock_sleep|clock_curr_time/)
      assert.equal(latest.includes('Fixed limit'), i >= 24 && i <= 27, `request ${i}: fixed limit`)
    }
    if (anchored) {
      assert.equal(configurations[0].reasoning.effort, 'disabled')
      const at = body.input.indexOf(configurations[0])
      assert.equal(body.input[at + 1], additional[0])
      if (splitBudget) {
        assert.equal(body.input[at - 1].role, 'developer')
        assert.match(body.input[at - 1].content, /<developer_instructions>/)
      }
      assert.equal(body.input[at + 2].role, 'user')
      assert.equal(body.input.slice(0, at).some(item =>
        item.type === 'function_call' && item.name?.startsWith('clock_')), false)
      assert.equal((body.tools ?? []).some(tool => tool.name.startsWith('clock_')), false)
    } else {
      // At the same tick, replay can leave a tool result or a steer after the retained reminder.
      const tail = body.input.at(-1)
      assert.ok(tail.role === 'developer' || (acrossTurns && (tail.type === 'function_call_output' || tail.role === 'user')),
        `request ${i}: unexpected tail ${tail.role ?? tail.type}`)
    }
    assert.doesNotMatch(JSON.stringify(body), /astraMaxDurationMs|expiresAt/)
    const tick = clockText.findLast(text => text.includes('<current_time_reminder>'))
    assert.ok(tick, `request ${i}: current time`)
    const deadline = /The task deadline is (.+? UTC|\S+Z)\./.exec(latest)?.[1]
    assert.ok(deadline)
    return deadline
  })
  assert.equal(new Set(deadlines.slice(0, 3)).size, 1)
  if (concurrency) {
    assert.equal(throttled.body.reasoning.effort, wireExpected[1])
    if (stable) assert.deepEqual(throttled.body, requests[1].body)
    else assert.deepEqual(throttled.body.input.at(-1), requests[1].body.input.at(-1))
  }
  if (http2) {
    assert.deepEqual(disconnected, requests[2])
    assert.equal(failedAttempts.length, 4) // Exhaust once, then cancel and disable retries.
    assert.deepEqual(failedAttempts[0], failedAttempts[1])
    for (const attempt of failedAttempts) {
      assert.equal(attempt.path, '/v1/responses')
      assert.equal(attempt.credential, true)
      assert.equal(attempt.routeHeader, 'retry')
      assert.equal(attempt.body.model, model)
      assert.ok(Array.isArray(attempt.body.input) && attempt.body.input.length > 0)
      assert.equal(JSON.stringify(attempt.body.input).includes('dsh_task_clock_configuration_update'), false)
    }
    assert.ok(failedAttempts.every(r => r.body.reasoning.effort === (stable ? 'medium' : 'disabled')))
  }
  if (overrides) {
    const names = ['clock_curr_time', 'clock_sleep']
    for (const prefix of skipInherited ? [''] : ['', 'native ']) for (const name of names) {
      const group = transitions.get('probe ' + prefix + 'override ' + name)
      assert.equal(group?.length, 1)
      const [{ body, credential, routeHeader }] = group
      assert.equal(credential, true)
      assert.equal(routeHeader, prefix ? 'inherited' : 'transition')
      const all = [...body.tools ?? [], ...body.input.flatMap(item => item.tools ?? [])]
      assert.deepEqual(all.map(tool => tool.name).filter(id => names.includes(id)).sort(), names)
      if (name === 'clock_curr_time') assert.equal(all.find(tool => tool.name === name).description, 'External inventory lookup')
      const other = names.find(id => id !== name)
      const text = JSON.stringify(body)
      assert(!text.includes('Use ' + name + ' '))
      assert(text.includes('Use ' + other + ' '))
      const at = body.input.findIndex(item => item.type === 'configuration_update')
      if (stable) {
        assert.ok(at >= 0)
        assert.deepEqual(body.input[at + 1].tools.map(tool => tool.name), [other])
        const original = [...body.tools ?? [], ...body.input.slice(0, at).flatMap(item => item.tools ?? [])]
        assert.ok(original.some(tool => tool.name === name))
      } else assert.equal(at, -1)
    }
  }
  if (scopedTools) {
    for (const native of skipInherited ? [false] : [false, true]) {
      const group = transitions.get(native ? 'probe native summary tools' : 'probe summary tools')
      assert.equal(group?.length, 1)
      const [{ body, credential, path, routeHeader }] = group
      assert.equal(credential, true)
      assert.equal(path, '/v1/responses')
      assert.equal(routeHeader, native ? 'inherited' : 'transition')
      assert.equal(body.model, native ? model : model + '-fast')
      const tools = [...body.tools ?? [], ...body.input.flatMap(item => item.tools ?? [])]
      assert.deepEqual(tools.map(tool => tool.name).sort(), ['clock_curr_time', 'read_file'])
      const external = tools.find(tool => tool.name === 'clock_curr_time')
      if (boundaries) assert.ok(external.parameters.properties.source)
      else assert.equal(external.description, 'external')
      if (native) {
        const activation = body.input.findIndex(item => item.tools?.some(tool => tool.name === 'clock_curr_time'))
        const firstUser = body.input.findIndex(item => item.role === 'user')
        assert.ok(firstUser >= 0 && activation > firstUser && activation < body.input.findLastIndex(item => item.role === 'user'))
      }
    }
  }
  const cases = (name, count, expectedModel = model) => {
    const group = transitions.get('probe ' + name)
    assert.equal(group?.length, count, name)
    return group.map(({ body, credential, path, routeHeader }) => {
      assert.equal(credential, true)
      assert.equal(routeHeader, name.startsWith('native ') ? 'inherited' : 'transition')
      assert.equal(path, '/v1/responses')
      assert.equal(body.model, expectedModel)
      assert.doesNotMatch(JSON.stringify(body), /dsh_task_clock_(?:configuration_update|reminder)/)
      return body
    })
  }
  const carryRoutes = acrossTurns ? (skipInherited ? [''] : ['', 'native ']) : []
  for (const prefix of carryRoutes) verifyAcrossTurns(cases, prefix, stable, splitBudget)
  if (stable) {
    const [failed] = cases('failed', 1)
    const [implicit] = cases('implicit', 1)
    const [implicitSwitch] = cases('implicit switch', 1)
    const [rejected] = cases('rejected', 1)
    const [full, restricted] = cases('restrict', 2)
    const [hot, off, latched] = cases('hot', 3)
    const summaries = scopedTools ? (skipInherited ? 1 : 2) : 0
    const overrideCases = overrides ? (skipInherited ? 2 : 4) : 0
    const middlewareCases = overrides ? 3 : 0
    if (overrides) {
      assert.equal(cases('middleware high', 1)[0].reasoning.effort, 'high')
      assert.equal(cases('middleware attempt', 1)[0].reasoning.effort, 'low')
      const [next] = cases('middleware switch', 1)
      assert.equal(next.reasoning.effort, 'high')
      assert.equal(next.input.filter(item => item.type === 'configuration_update').length, 1)
    }
    const trials = prefixTrials.filter(trial => !trial.native || !skipInherited)
    if (boundaries) {
      for (const trial of trials) verifyPrefixTrial(cases, trial, acrossTurns, splitBudget)
      verifyRewrite(cases)
      cases('indexed refusal', 1)
      const [retried] = cases('stable boundaries', 1)
      assert.deepEqual(retried.input.filter(item => item.type === 'configuration_update').map(item => item.reasoning.effort), ['disabled'])
      const tools = [...retried.tools ?? [], ...retried.input.flatMap(item => item.tools ?? [])]
      assert.deepEqual(tools.filter(tool => tool.name.startsWith('clock_')).map(tool => tool.name), ['clock_curr_time'])
    }
    const deferredRoutes = wireFork ? (skipInherited ? [''] : ['', 'native ']) : []
    for (const prefix of deferredRoutes) {
      const native = prefix !== ''
      const bodies = cases(prefix + 'deferred tool wire', 3)
      assert.deepEqual(bodies.map(body => body.reasoning.effort), ['medium', 'medium', native ? 'medium' : 'disabled'])
      assert.deepEqual(bodies.map(body => body.input.filter(item => item.type === 'configuration_update')
        .map(item => item.reasoning.effort)), [['disabled'], ['disabled'], native ? ['disabled'] : []])
      const external = tool => tool.name === 'fixture_deferred_external'
      assert.deepEqual(bodies.map(body => (body.tools ?? []).some(external)), [!native, false, false])
      const calls = body => body.input.filter(item => item.type === 'function_call')
      const results = body => body.input.filter(item => item.type === 'function_call_output')
      assert.deepEqual(bodies.map(body => calls(body).map(item => item.name)), [[], ['clock_curr_time'], ['clock_curr_time', 'clock_curr_time']])
      for (const body of bodies) assert.deepEqual(results(body).map(item => item.call_id), calls(body).map(item => item.call_id))
      assert.equal(calls(bodies[1])[0].call_id, calls(bodies[2])[0].call_id)
      assert.notEqual(calls(bodies[2])[0].call_id, calls(bodies[2])[1].call_id)
      if (native) {
        const [first, second, third] = bodies
        assert.deepEqual(second.input.slice(0, first.input.length), first.input)
        assert.deepEqual(third.input.slice(0, second.input.length), second.input)
        const user = first.input.findIndex(item => item.role === 'user' && item.content[0]?.text === 'probe native deferred tool wire')
        const activation = first.input.findIndex(item => item.type === 'additional_tools' && item.tools.some(external))
        assert.ok(user >= 0 && activation > user)
        assert.ok(second.input.slice(second.input.indexOf(results(second)[0]) + 1).some(item =>
          item.role === 'developer' && typeof item.content === 'string' && item.content.includes('fixture_deferred_external')))
      }
      console.log(native ? 'native deferred tool wire: removal appended in history; all three requests stayed Stable.' :
        'explicit deferred tool wire: removal changed the wire prefix; third request used Standard without retry.')
    }
    const trialCases = trials.reduce((count, trial) => count + (trial.seed ? 3 : 2), 0)
    assert.equal(transitions.size, (skipInherited ? 9 : 13) + summaries + overrideCases + middlewareCases +
      (boundaries ? 4 + trialCases : 0) + 4 * carryRoutes.length + deferredRoutes.length)
    if (!skipInherited) {
      const [compact] = cases('compaction', 1, 'other')
      const declared = [...compact.tools ?? [], ...compact.input.flatMap(item => item.tools ?? [])]
      assert.deepEqual(declared.filter(tool => tool.name.startsWith('clock_')).map(tool => tool.name), [])
      assert.ok(compact.input.some(item => item.type === 'function_call' && item.name === 'clock_sleep'))
      assert.doesNotMatch(JSON.stringify(compact.input), /<persistent_mode>/)
    }
    assert.equal(failed.reasoning.effort, 'low')
    for (const prefix of skipInherited ? [''] : ['', 'native ']) {
      const [ordinary] = cases(prefix + 'ordinary', 1)
      const [first, next, retry] = cases(prefix + 'switch', 3)
      const [after] = cases(prefix + 'return', 1)
      const disabled = item => item.type === 'configuration_update' && item.reasoning.effort === 'disabled'
      const effort = body => body.input.findLast(item => item.type === 'configuration_update')?.reasoning.effort ??
        body.reasoning?.effort
      assert.equal(effort(ordinary), 'high')
      assert.deepEqual(first.input.slice(0, ordinary.input.length), ordinary.input)
      assert.deepEqual(next.input.slice(0, first.input.length), first.input)
      const cache = checkCacheFields(ordinary, first, next, retry, after)
      assert.deepEqual(retry, next)
      console.log(`${prefix || 'explicit '}switch: identical tool-step retry; ${cache}`)
      for (const body of [first, next]) {
        assert.deepEqual(body.reasoning, ordinary.reasoning)
        assert.deepEqual(body.tools, ordinary.tools)
        assert.equal(body.input.filter(disabled).length, 1)
        const at = body.input.findIndex(disabled)
        assert.ok(at >= ordinary.input.length)
        assert.equal(body.input[at + 1].type, 'additional_tools')
        assert.deepEqual(body.input[at + 1].tools.map(tool => tool.name), ['clock_curr_time', 'clock_sleep'])
        assert.equal(body.input[at + 2].content[0].text, 'probe ' + prefix + 'switch')
      }
      assert.equal(effort(after), prefix ? 'high' : 'max')
      assert.equal(after.input.some(disabled), false)
      assert.doesNotMatch(JSON.stringify(after.input), /<persistent_mode>/)
      const tools = [...after.tools ?? [], ...after.input.flatMap(item => item.tools ?? [])]
      assert.equal(tools.some(tool => tool.name.startsWith('clock_')), false)
      if (!prefix) assert.doesNotMatch(JSON.stringify(after.input), /configuration_update|additional_tools/)
    }
    assert.deepEqual(implicitSwitch.input.slice(0, implicit.input.length), implicit.input)
    assert.deepEqual(implicitSwitch.reasoning, implicit.reasoning)
    assert.deepEqual(implicitSwitch.include, implicit.include)
    assert.equal(implicitSwitch.input.filter(item => item.type === 'configuration_update').length, 1)
    for (const body of [rejected, full]) {
      assert.equal(body.input.filter(item => item.type === 'configuration_update').length, 1)
    }
    assert.equal(restricted.reasoning.effort, 'disabled')
    assert.doesNotMatch(JSON.stringify(restricted.input), /configuration_update|additional_tools|Use clock_sleep/)
    assert.deepEqual(restricted.tools.filter(tool => tool.name.startsWith('clock_')).map(tool => tool.name), ['clock_curr_time'])
    assert.equal(hot.input.filter(item => item.type === 'configuration_update').length, 1)
    for (const body of [off, latched]) {
      assert.equal(body.reasoning.effort, 'disabled')
      assert.doesNotMatch(JSON.stringify(body.input), /configuration_update|additional_tools/)
    }
    const anchors = requests.slice(0, 3).map(({ body }) => body.input.findIndex(item => item.type === 'configuration_update'))
    assert.ok(anchors[0] > 0)
    assert.equal(new Set(anchors).size, 1)
    for (const i of [1, 2]) {
      assert.deepEqual(requests[i].body.input.slice(0, requests[i - 1].body.input.length), requests[i - 1].body.input)
    }
  }
  assert.equal(deadlines[13], deadlines[14])
  assert.equal(new Set(deadlines.slice(20, 23)).size, 1)
  // Rolling deadlines are displayed to whole seconds, so two new tasks can
  // legitimately show the same instant. Require a fresh budget item after the
  // previous request instead of comparing only the rendered timestamps.
  const newTask = i => {
    const before = requests[i - 1].body.input.length
    const added = requests[i].body.input.slice(before)
    const budget = added.find(item => typeof item.content === 'string' && item.content.includes('The task deadline is '))
    assert.ok(budget, `request ${i}: new task did not declare its own budget`)
    assert.ok(Date.parse(deadlines[i]) >= Date.parse(deadlines[i - 1]), `request ${i}: deadline went backwards`)
  }
  const recovery = toggle ? deadlines.slice(0, -4) : deadlines
  assert.equal(recovery.at(-3), recovery.at(-2))
  if (splitBudget) {
    newTask(15)
    newTask(23)
    newTask(recovery.length - 1)
  } else {
    assert.notEqual(deadlines[14], deadlines[15])
    assert.notEqual(deadlines[22], deadlines[23])
    assert.notEqual(recovery.at(-1), recovery.at(-2))
  }
  const total = requests.length + inherited.length + failedAttempts.length + Number(!!throttled) + Number(!!disconnected) +
    [...transitions.values()].reduce((count, group) => count + group.length, 0)
  console.log('Astra ' + (stable ? 'stable prefix' : 'standard protocol') + ' verified with DSH ' + version +
    ' across two processes and ' + total + ' local Responses requests.')
} finally {
  server.closeAllConnections()
  server.close()
  sandbox.dispose()
}
