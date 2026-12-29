// Copied into a disposable profile by verify-dsh-profile.mjs. Use the real
// host services with synthetic review receipts and GitLab responses.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { createImportCommand } from './node_modules/@onlyfeng/dsh-ocr-team/host.js'
import { createProjectCommand } from './node_modules/@onlyfeng/dsh-forge-gitlab-project/host.js'

export const name = 'verify-plugins'
export const inject = [
  'tools', 'agents', 'agentPresets', 'agentTeams', 'forgePanel', 'forge', 'subagents',
  'commands', 'web', 'sessions', 'sessionQuery', 'workingDirectory',
]

export function apply(ctx, config) {
  const exit = ctx.get('appExit')
  ctx.effect(() => ctx.get('appReady').onReady(() => {
    verify(ctx, config).then(() => {
      console.log('DSH plugins verified')
      exit(0)
    }, error => {
      console.error(error)
      exit(1)
    })
  }))
}

async function importTwice(ctx, agent, signal) {
  const runId = 'a'.repeat(64)
  const snapshot = {
    instanceId: 'demo', projectId: 5, iid: 8, sourceProjectId: 5, targetProjectId: 5,
    sourceBranch: 'feature', targetBranch: 'main', headSha: '1'.repeat(40), baseSha: '2'.repeat(40),
    startSha: '3'.repeat(40), targetTip: '4'.repeat(40), diffVersionId: 7,
  }
  const findings = [{
    fingerprint: 'b'.repeat(64), body: 'Evidence', path: 'lib/file.js', endLine: 1,
    noteId: 1, discussionId: 'c'.repeat(40),
  }]
  const plan = { runId, snapshot, findings }
  const project = {
    loadPlan: async () => plan, belongs: candidate => candidate === plan,
    readCurrent: async () => ({ ...snapshot, state: 'opened', draft: false }),
  }
  const command = createImportCommand(ctx, async () => project)
  for (const [action, created, reused] of [['preview', 0, 0], ['import', 1, 0], ['import', 0, 1]]) {
    const result = await command.handler({ agent, rawInput: action + ' ' + runId, signal })
    assert.equal(result.kind, 'success', result.text)
    const report = JSON.parse(result.text)
    assert.equal(report.created, created)
    assert.equal(report.reused, reused)
  }
  assert.equal(ctx.agentTeams.listTasks(agent).length, 1)
}

async function listProject(ctx, agent, signal, builtin, track) {
  const hostname = builtin ? 'gitlab.com' : 'forge.example.test'
  const command = createProjectCommand(ctx, () => async (host, path) => {
    assert.equal(host, hostname)
    if (path === 'projects/demo%2Fproject') return { id: 7, path_with_namespace: 'demo/project' }
    if (path === 'projects/demo%2Fproject/merge_requests/7') return { iid: 7, state: 'opened', target_project_id: 7 }
    assert.ok(path.startsWith('projects/demo%2Fproject/merge_requests?'))
    return [{ iid: 7, title: 'sample', state: 'opened', target_project_id: 7 }]
  })
  const rawInput = 'list 1 project https://' + hostname + '/demo/project'
  const result = await command.handler({ agent, rawInput, signal })
  assert.equal(result.kind, 'success', result.text)
  const { items, scope } = JSON.parse(result.text)
  assert.equal(items[0].iid, 7)
  if (!track) return
  const bind = () => command.handler({ agent, rawInput: 'track ' + scope + ' 7', signal })
  const bound = await bind()
  assert.equal(bound.kind, 'success', bound.text)
  assert.deepEqual(JSON.parse(bound.text), { bound: true, alreadyBound: false, webUrl: items[0].webUrl })
  const again = await bind()
  assert.equal(again.kind, 'success', again.text)
  assert.equal(JSON.parse(again.text).alreadyBound, true)
}

async function checkImage(ctx, agent, signal) {
  const modelSelection = { provider: 'fixture', model: 'example' }
  const toolSet = await ctx.tools.resolve?.({ agent, signal, modelSelection })
  const original = globalThis.fetch
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/u9sAAAAASUVORK5CYII=', 'base64')
  let calls = 0
  globalThis.fetch = async (url, init) => {
    calls++
    assert.equal(String(url), 'https://images.example.test/v1/images/generations')
    assert.equal(init.headers.authorization, 'Bearer fixture')
    assert.equal(JSON.parse(init.body).prompt, 'synthetic image')
    return Response.json({ data: [{ b64_json: png.toString('base64') }] })
  }
  try {
    const request = [{ type: 'tool-call', id: randomUUID(), name: 'image_generate', arguments: JSON.stringify({ prompt: 'synthetic image' }) }]
    const batch = await ctx.tools.execute({ agent, toolSet, signal, calls: request })
    assert.equal(batch.results[0].result.isError, false, JSON.stringify(batch.results[0].result))
    const dir = join(process.cwd(), 'generated-images')
    const files = await readdir(dir)
    assert.equal(files.length, 1)
    assert.match(files[0], /\.png$/)
    assert.deepEqual(await readFile(join(dir, files[0])), png)
    assert.equal(calls, 1)
  } finally { globalThis.fetch = original }
}

async function checkPreset(ctx, agent, preset, builtin, signal, checkCandidates) {
  assert.equal(ctx.agentPresets.composedPreset(agent.ctx), preset)
  const modelSelection = { provider: 'fixture', model: 'example' }
  const toolSet = await ctx.tools.resolve?.({ agent, signal, modelSelection })
  const tools = ctx.tools.getAll?.(agent) ?? ctx.tools.definitions(agent, toolSet)
  const names = tools.map(tool => tool.name)
  const lead = preset === 'federated-team'
  for (const name of ['team_cooperate', 'team_allocate', 'team_staffing']) {
    assert.equal(names.includes(name), lead, name + ' in ' + preset)
    assert.equal(!!ctx.tools.get(name, agent, toolSet), lead)
  }
  for (const name of ['team-hosts', 'team-coop', 'team-allocate', 'team-staff', 'gitlab-project', 'ocr-team']) {
    assert.ok(ctx.commands.find(agent, name), name)
  }
  if (lead) {
    await ctx.agentTeams.setEnabled(agent, true)
    for (const line of ['/team-hosts', '/team-staff status', '/team-coop status']) {
      const { result } = await ctx.commands.execute(agent, line, [], signal)
      assert.equal(result.kind, 'success', result.text)
      if (line === '/team-hosts') assert.equal(JSON.parse(result.text).hosts[0].registered, true)
    }
    await importTwice(ctx, agent, signal)
    if (!builtin || checkCandidates) await listProject(ctx, agent, signal, builtin, checkCandidates && !builtin)
    const staffing = ctx.tools.get('team_staffing', agent, toolSet)
    const report = await staffing.execute({ action: 'plan' }, { agent, signal })
    assert.equal(JSON.parse(report).board.ready, 1)
  }
  if (preset === 'federated-observer') {
    assert.equal(names.includes('write'), false)
    const calls = [{ type: 'tool-call', id: randomUUID(), name: 'enter_worktree', arguments: '{}' }]
    const batch = await ctx.tools.execute({ agent, toolSet, signal, calls })
    assert.equal(batch.results[0].result.isError, true)
    assert.match(batch.results[0].result.error.message, /observer reads evidence/)
  }
}

async function checkPtcClock(ctx, agent, modelSelection, signal) {
  const { ToolStep } = createRequire(process.argv[1])('@deepseek-ai/dsh-tools/pipeline')
  const inputs = { agent, session: agent.session, scope: agent, modelSelection, signal }
  async function run(step, code) {
    const toolStep = ToolStep.capture(ctx.tools, agent)
    assert.deepEqual(toolStep.declarations.map(tool => tool.name), ['run_code'])
    const { sections } = await agent.ctx.systemPrompt.assemble({ ...inputs, toolStep })
    assert.ok(!sections.some(section => section.name === 'task-clock' && section.text))
    const sdk = sections.find(section => section.name === 'tools:sdk').text
    const admitted = await agent.ctx.waterfall('agent/pre-step',
      { agent, modelSelection, signal, messages: [], turn: 1, step },
      async () => ({ kind: 'enter', messages: [] }))
    assert.equal(admitted.kind, 'enter')
    assert.ok(!admitted.messages.some(message => message.source?.kind === 'task-clock'))
    const calls = [{ type: 'tool-call', id: randomUUID(), name: 'run_code',
      arguments: JSON.stringify({ code, description: 'Verify task clock bindings' }) }]
    const batch = await ctx.tools.execute({ agent, toolStep, signal, calls })
    const result = batch.results[0].result
    assert.ok(!result.isError, JSON.stringify(result))
    return { sdk, output: JSON.stringify(result.content) }
  }
  const both = await run(1, 'inspect(await tools.task_clock_now({}), await tools.task_clock_sleep({ duration_ms: 1 }))')
  assert.match(both.sdk, /task_clock_now/)
  assert.match(both.sdk, /task_clock_sleep/)
  assert.match(both.output, /deadline/)
  assert.match(both.output, /completed/)
  const lift = agent.ctx.tools.restrict({ allow: ['task_clock_now'] })
  try {
    const read = await run(2, 'inspect(await tools.task_clock_now({}), typeof tools.task_clock_sleep)')
    assert.match(read.sdk, /task_clock_now/)
    assert.doesNotMatch(read.sdk, /task_clock_sleep/)
    assert.match(read.output, /deadline/)
    assert.match(read.output, /undefined/)
  } finally { lift() }
}

async function checkClock(ctx, agent, preset, signal, filteredClockPrompt) {
  const modelSelection = { provider: 'fixture', model: 'long-task' }
  assert.equal(ctx.tools.get('task_clock_now', agent), undefined)
  agent.model.select(modelSelection)
  if (preset === 'ptc') return checkPtcClock(ctx, agent, modelSelection, signal)
  const prompt = async () => {
    const inputs = { agent, session: agent.session, scope: agent, modelSelection, signal }
    const { sections } = await agent.ctx.systemPrompt.assemble(inputs)
    return sections.find(section => section.name === 'task-clock')?.text ?? ''
  }
  const standard = preset === 'standard'
  const instructions = filteredClockPrompt ? await prompt() : ''
  for (const name of ['task_clock_now', 'task_clock_sleep']) {
    assert.equal(!!ctx.tools.get(name, agent), standard, name + ' in ' + preset)
    if (filteredClockPrompt) assert.equal(instructions.includes(name), standard, name + ' prompt in ' + preset)
  }
  // Older installations expose these tools but their prompts predate scoped guidance.
  if (standard && filteredClockPrompt) {
    const lift = agent.ctx.tools.restrict({ allow: ['task_clock_now'] })
    try {
      const text = await prompt()
      assert.match(text, /task_clock_now/)
      assert.doesNotMatch(text, /task_clock_sleep/)
    } finally { lift() }
  }
}

async function verify(ctx, { builtin, enabled = [], webOnlyChat, filteredClockPrompt, ptcClock, checkCandidates }) {
  if (enabled.includes('session-header')) {
    const request = { provider: 'fixture', baseURL: 'https://models.example.test/api', sessionId: 'example' }
    const headers = new Headers()
    assert.equal(ctx.waterfall('llm-pi-ai/request-headers', request, headers, () => headers).get('x-session-id'), 'example')
  }
  const signal = AbortSignal.timeout(30_000)
  const url = 'https://forge.example.test/demo/project/-/merge_requests/7'
  const providers = ctx.web.listProviders().search.map(provider => provider.id)
  assert.ok(providers.includes('gateway-messages') && providers.includes('gateway-responses'))
  assert.equal(!!ctx.forge.changeRequestFromUrl(url), !builtin)
  assert.equal(!!ctx.forge.changeRequestFromUrl(url.replace('forge.example.test', 'gitlab.com')), builtin)
  const presets = ['federated-team', 'federated-worker', 'federated-observer', 'standard']
  if (webOnlyChat) presets.push('chat')
  if (ptcClock) presets.push('ptc')
  for (const preset of presets) {
    const handle = await ctx.agents.create({
      sessionId: randomUUID(),
      meta: { cwd: process.cwd(), agentPreset: preset },
      setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, preset) },
    })
    try {
      if (enabled.includes('task-clock') && ['chat', 'standard', 'ptc'].includes(preset)) {
        await checkClock(ctx, handle.agent, preset, signal, filteredClockPrompt)
      }
      if (preset === 'ptc') continue
      if (preset === 'chat') {
        const { agent } = handle
        assert.equal(ctx.agentPresets.composedPreset(agent.ctx), 'chat')
        const names = ctx.tools.getAll(agent).map(tool => tool.name)
        assert.ok(names.includes('web_fetch'))
        assert.ok(names.every(name => ['web_search', 'web_fetch'].includes(name)), names.join(', '))
        for (const name of ['image_generate', 'team_cooperate', 'team_allocate', 'team_staffing']) {
          assert.equal(ctx.tools.get(name, agent), undefined, name + ' in chat')
        }
        continue
      }
      await checkPreset(ctx, handle.agent, preset, builtin, signal, checkCandidates)
      if (preset === 'standard') {
        if (enabled.includes('image-generate')) {
          assert.ok(ctx.tools.get('image_generate', handle.agent))
          if (checkCandidates) await checkImage(ctx, handle.agent, signal)
        }
      }
    } finally {
      await handle.dispose()
    }
  }
}
