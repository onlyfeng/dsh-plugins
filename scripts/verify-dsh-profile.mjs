// Opt-in integration test. Run with Node and an installed npm DSH CLI.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import semver from 'semver'
import { optionalPluginsFor, profileSandbox } from './profile-sandbox.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const packages = ['forge-gitlab', 'forge-gitlab-project', 'ocr-team', 'team-coop', 'web-search-gateway']
const install = process.argv[2] ?? process.env.DSH_INSTALL_DIR
if (!install) throw new Error('Pass the directory of the installed npm @deepseek-ai/dsh package.')
const cli = resolve(install, 'lib/bin.js')
const require = createRequire(cli)
const { name, version } = require('../package.json')
assert.equal(name, '@deepseek-ai/dsh')
const forge = '@deepseek-ai/dsh-experimental-forge-bundle'
const forgeDir = dirname(require.resolve(forge + '/package.json'))
const hasBuiltin = readFileSync(join(forgeDir, 'cordis.patch.yml'), 'utf8').includes('@deepseek-ai/dsh-forge-gitlab')
const installedModules = process.argv[3] && resolve(process.argv[3])
const enabled = optionalPluginsFor(version).filter(key =>
  !installedModules || existsSync(join(installedModules, '@onlyfeng/dsh-' + key, 'package.json')))
const webOnlyChat = semver.gte(version, '0.3.0-rc.3')

function verify({ home, profile, link }, builtin) {
  const cwd = join(home, 'checkout')
  for (const dir of [cwd, join(home, 'reports'), join(home, 'glab')]) {
    mkdirSync(dir, { recursive: true })
  }
  const dependencies = {}
  let filteredClockPrompt = false
  let ptcClock = false
  for (const key of [...packages, ...enabled]) {
    const name = '@onlyfeng/dsh-' + key
    const from = installedModules ? join(installedModules, name) : join(root, 'packages', key)
    const manifest = JSON.parse(readFileSync(join(from, 'package.json'), 'utf8'))
    assert.equal(manifest.name, name)
    if (key === 'task-clock') {
      filteredClockPrompt = semver.gte(manifest.version, '0.3.1')
      ptcClock = semver.gte(manifest.version, '0.3.2')
    }
    assert.ok(semver.satisfies(version, manifest.engines.dsh, { includePrerelease: true }),
      `${name}@${manifest.version} requires DSH ${manifest.engines.dsh}, found ${version}`)
    link(name, from)
    dependencies[name] = 'link:' + from.replaceAll('\\', '/')
  }
  const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', forge, ...Object.keys(dependencies)]
  const manifest = { name: 'dsh-profile-smoke', private: true, dependencies, dsh: { profile: { bundles } } }
  const patch = [
    ...(!builtin && hasBuiltin ? [{ id: 'forge-gitlab', disabled: true }] : []),
    { id: 'forge-gitlab-reader', config: { hosts: ['forge.example.test'] } },
    { id: 'web-search-gateway', disabled: false, config: {
      baseURL: 'https://gateway.example.test/v1', apiKeyEnv: 'DSH_SEARCH_FIXTURE_KEY',
    } },
    { id: 'ocr-team', config: { projects: [{
      projectKey: 'sample', instanceId: 'test', checkoutRoot: cwd, reportsRoot: join(home, 'reports'),
      gitlab: { host: 'forge.example.test', projectId: 7, projectPath: 'demo/project' },
    }] } },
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
      config: { builtin, enabled, webOnlyChat, filteredClockPrompt, ptcClock } }] },
  ]
  writeFileSync(join(profile, 'package.json'), JSON.stringify(manifest))
  writeFileSync(join(profile, 'cordis.yml'), '[]\n')
  writeFileSync(join(profile, 'cordis.patch.yml'), JSON.stringify(patch))
  copyFileSync(join(root, 'scripts/fixtures/dsh-profile-probe.mjs'), join(profile, 'probe.mjs'))
  const env = {
    ...process.env, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', GLAB_CONFIG_DIR: join(home, 'glab'),
  }
  for (const key of Object.keys(env)) {
    if (/TOKEN|SECRET|PASSWORD|API_KEY|^DSH_SEARCH_FIXTURE_KEY$|^IMAGE_FIXTURE_KEY$/i.test(key)) delete env[key]
  }
  const child = spawnSync(process.execPath, [cli, '--profile', 'smoke', '--no-open', '--host', '127.0.0.1', '--port', '0'], {
    env, cwd, encoding: 'utf8', timeout: 60_000, windowsHide: true,
  })
  if (child.error) throw child.error
  // The Web app prints a one-use access URL at startup. Keep it out of diagnostics.
  const output = (child.stdout + '\n' + child.stderr).replace(/token=[^\s]+/g, 'token=redacted')
  if (child.status !== 0 || !output.includes('DSH plugins verified') || /did not activate|incompatible with dsh/i.test(output)) {
    throw new Error('DSH profile verification failed\n' + output)
  }
  console.log(`DSH ${version} verified ${packages.length + enabled.length} plugins with the ${builtin ? 'built-in' : 'custom'} GitLab provider.`)
}

for (const builtin of hasBuiltin ? [false, true] : [false]) {
  const sandbox = profileSandbox('smoke')
  try {
    verify(sandbox, builtin)
  } finally {
    sandbox.dispose()
  }
}
