// Opt-in integration test. Run with Node and an installed npm DSH CLI.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import semver from 'semver'
import { profileSandbox, smokePackagesFor } from './profile-sandbox.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const { positionals, values } = parseArgs({ allowPositionals: true, options: { three: { type: 'boolean' }, all: { type: 'boolean' } } })
const install = positionals[0] ?? process.env.DSH_INSTALL_DIR
if (!install) throw new Error('Pass the directory of the installed npm @deepseek-ai/dsh package.')
const cli = resolve(install, 'lib/bin.js')
const require = createRequire(cli)
const { name, version } = require('../package.json')
assert.equal(name, '@deepseek-ai/dsh')
const { three, enabled, plugins } = smokePackagesFor(version, {
  threeOnly: values.three, all: values.all,
  installedModules: positionals[1] && resolve(positionals[1]),
  workspacePackages: join(root, 'packages'),
})
const forge = '@deepseek-ai/dsh-experimental-forge-bundle'
const hasBuiltin = !three && readFileSync(join(dirname(require.resolve(forge + '/package.json')), 'cordis.patch.yml'), 'utf8')
  .includes('@deepseek-ai/dsh-forge-gitlab')
const webOnlyChat = semver.gte(version, '0.3.0-rc.3')

async function verify({ home, profile, link }, builtin, gateway) {
  const cwd = join(home, 'checkout')
  for (const dir of [cwd, join(home, 'reports'), join(home, 'glab')]) {
    mkdirSync(dir, { recursive: true })
  }
  const dependencies = {}
  let filteredClockPrompt = false
  let ptcClock = false
  for (const { key, name, version: pluginVersion, from } of plugins) {
    if (key === 'task-clock') {
      filteredClockPrompt = semver.gte(pluginVersion, '0.3.1')
      ptcClock = semver.gte(pluginVersion, '0.3.2')
    }
    link(name, from)
    dependencies[name] = 'link:' + from.replaceAll('\\', '/')
  }
  const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', ...(three ? [] : [forge]), ...Object.keys(dependencies)]
  const manifest = { name: 'dsh-profile-smoke', private: true, dependencies, dsh: { profile: { bundles } } }
  const patch = [
    ...(three ? [{ id: 'session-title-llm', disabled: true }] : [
      ...(!builtin && hasBuiltin ? [{ id: 'forge-gitlab', disabled: true }] : []),
      { id: 'forge-gitlab-reader', config: {
        hosts: ['forge.example.test'],
        // Background polling of a bound fixture must never invoke an installed glab.
        ...(values.all && { glabCommand: join(home, 'no-glab') }),
      } },
      { id: 'ocr-team', config: { projects: [{
        projectKey: 'sample', instanceId: 'test', checkoutRoot: cwd, reportsRoot: join(home, 'reports'),
        gitlab: { host: 'forge.example.test', projectId: 7, projectPath: 'demo/project' },
      }] } },
    ]),
    { id: 'web-search-gateway', disabled: false, config: {
      ...(three ? { baseURLEnv: 'DSH_SEARCH_FIXTURE_URL' } : { baseURL: 'https://gateway.example.test/v1' }),
      apiKeyEnv: 'DSH_SEARCH_FIXTURE_KEY',
    } },
    ...(enabled.includes('session-header') ? [{ id: 'session-header', disabled: false, config: {
      targets: [{ provider: 'fixture', baseURL: 'https://models.example.test/api' }],
    } }] : []),
    ...(enabled.includes('task-clock') ? [{ id: 'task-clock', disabled: false, config: {
      provider: 'fixture', model: 'long-task',
    } }] : []),
    ...(enabled.includes('image-generate') ? [{ id: 'tool-image-generate', disabled: false, config: {
      baseURL: 'https://images.example.test', apiKeyEnv: 'IMAGE_FIXTURE_KEY', defaultModel: 'example',
    } }] : []),
    { insert: [{ id: 'verify-plugins', name: './probe.mjs',
      config: { builtin, enabled, webOnlyChat, filteredClockPrompt, ptcClock, checkCandidates: values.all } }] },
  ]
  writeFileSync(join(profile, 'package.json'), JSON.stringify(manifest))
  writeFileSync(join(profile, 'cordis.yml'), '[]\n')
  writeFileSync(join(profile, 'cordis.patch.yml'), JSON.stringify(patch))
  const probe = three ? 'dsh-three-probe.mjs' : 'dsh-profile-probe.mjs'
  copyFileSync(join(root, 'scripts/fixtures', probe), join(profile, 'probe.mjs'))
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|PATHEXT|SystemRoot|WINDIR|ComSpec|SystemDrive|ProgramFiles|ProgramData|PROCESSOR_ARCHITECTURE)$/i.test(key)))
  Object.assign(env, {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: home, TMP: home, TMPDIR: home,
    DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', DSH_TELEMETRY_MODE: 'DISABLED', GLAB_CONFIG_DIR: join(home, 'glab'),
  })
  if (values.all) env.IMAGE_FIXTURE_KEY = 'fixture'
  if (three) Object.assign(env, {
    DSH_SEARCH_FIXTURE_URL: `http://127.0.0.1:${gateway.address().port}/v1`,
    DSH_SEARCH_FIXTURE_KEY: 'fixture', DSH_WEB_SEARCH_PROVIDER: 'gateway-responses',
  })
  const child = spawn(process.execPath, [cli, '--profile', 'smoke', '--no-open', '--host', '127.0.0.1', '--port', '0'], {
    env, cwd, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000, windowsHide: true,
  })
  let output = ''
  for (const pipe of [child.stdout, child.stderr]) pipe.setEncoding('utf8').on('data', chunk => { output += chunk })
  const [code] = await once(child, 'close')
  if (code !== 0 || !output.includes('DSH plugins verified') || /did not activate|incompatible with dsh/i.test(output)) {
    // The Web app prints a one-use access URL at startup. Keep it out of diagnostics.
    throw new Error('DSH profile verification failed\n' + output.replace(/token=[^\s]+/g, 'token=redacted'))
  }
}

for (const builtin of hasBuiltin ? [false, true] : [false]) {
  const sandbox = profileSandbox('smoke')
  const requests = []
  const gateway = three && createServer(async (req, res) => {
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks))
      const request = {
        method: req.method, url: req.url, authenticated: req.headers.authorization === 'Bearer fixture',
        sessionHeaderAbsent: req.headers['x-session-id'] === undefined,
        queryForwarded: typeof body.input === 'string' && body.input.endsWith('Query: onlyfeng-smoke-query'),
        tools: body.tools,
      }
      requests.push(request)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ output: [{ type: 'web_search_call', status: 'completed' },
        { type: 'message', content: [{ type: 'output_text', text: 'local fixture', annotations: [] }] }] }))
    } catch {
      res.writeHead(400).end()
    }
  })
  try {
    if (three) {
      gateway.listen(0, '127.0.0.1')
      await once(gateway, 'listening')
    }
    await verify(sandbox, builtin, gateway)
    if (three) assert.deepEqual(requests, [{
      method: 'POST', url: '/v1/responses', authenticated: true, sessionHeaderAbsent: true,
      queryForwarded: true, tools: [{ type: 'web_search' }],
    }])
    const mode = three ? 'local search, session headers and clock' : `${builtin ? 'built-in' : 'custom'} GitLab provider`
    console.log(`DSH ${version} verified ${enabled.length} plugins: ${mode}.`)
  } finally {
    if (gateway) {
      gateway.close()
      gateway.closeAllConnections()
    }
    sandbox.dispose()
  }
}
