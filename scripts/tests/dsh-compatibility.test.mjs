import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import semver from 'semver'
import { candidateRange, profilePluginsFor, profileSandbox, remainingVersions, smokePackagesFor, threeVersions } from '../profile-sandbox.mjs'

test('profile cleanup detaches package junctions even after partial setup', t => {
  const source = mkdtempSync(join(tmpdir(), 'dsh-fixture-'))
  t.after(() => rmSync(source, { recursive: true, force: true }))
  const marker = join(source, 'package.json')
  writeFileSync(marker, '{}')
  const sandbox = profileSandbox('fixture')
  try {
    sandbox.link('@onlyfeng/dsh-example', source)
    assert.throws(() => sandbox.link('@onlyfeng/dsh-example', source), { code: 'EEXIST' })
  } finally {
    sandbox.dispose()
  }
  assert.equal(existsSync(sandbox.home), false)
  assert.equal(readFileSync(marker, 'utf8'), '{}')
})

const original = ['forge-gitlab', 'forge-gitlab-project', 'ocr-team', 'team-coop', 'web-search-gateway']
const optional = ['image-generate', 'session-header', 'task-clock']
const manifest = key => JSON.parse(readFileSync(new URL(`../../packages/${key}/package.json`, import.meta.url)))

const market = JSON.parse(readFileSync(new URL('../../docs/market.json', import.meta.url)))
const { releases } = JSON.parse(readFileSync(new URL('../market-releases.json', import.meta.url)))
const listing = key => market.plugins.find(plugin => plugin.name === `@onlyfeng/dsh-${key}`)

test('legacy smoke keeps all required plugins and the session header after 0.3.0', () => {
  for (const version of ['0.2.2-rc.5', '0.3.0-rc.1']) {
    assert.deepEqual(profilePluginsFor(version), { three: false, required: original, optional: [] }, version)
  }
  for (const version of ['0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.10', '0.3.0']) {
    const plan = profilePluginsFor(version)
    plan.optional.sort()
    assert.deepEqual(plan, { three: false, required: original, optional }, version)
  }
  for (const version of ['0.3.1-rc.1', '0.3.1', '0.3.9']) {
    assert.deepEqual(profilePluginsFor(version), { three: false, required: original, optional: ['session-header'] }, version)
  }
})

test('the full 0.4 profile requires all eight packages without changing the focused default', () => {
  const host = '0.4.0-rc.1'
  const plan = profilePluginsFor(host, false, true)
  assert.deepEqual(plan, { three: false, required: [...Object.keys(remainingVersions), ...Object.keys(threeVersions)], optional: [] })
  assert.throws(() => profilePluginsFor(host, true, true), /Use --all only/)
  for (const supported of ['0.4.0-rc.2', '0.4.0-rc.10', '0.4.0']) {
    assert.deepEqual(profilePluginsFor(supported, false, true), plan)
  }
  for (const other of ['0.3.0-rc.3', '0.4.0-alpha.3', '0.4.1-alpha.1', '0.5.0']) {
    assert.throws(() => profilePluginsFor(other, false, true), /Use --all only/)
  }
  const workspacePackages = new URL('../../packages/', import.meta.url)
  const { plugins } = smokePackagesFor(host, { all: true, workspacePackages: fileURLToPath(workspacePackages) })
  assert.deepEqual(plugins.map(p => p.key), plan.required)
})

test('the focused profile requires all three plugins, never the legacy Forge bundle', () => {
  const expected = { three: true, required: ['web-search-gateway', 'session-header', 'task-clock'], optional: [] }
  assert.deepEqual(profilePluginsFor('0.4.0-rc.1'), expected)
  for (const version of ['0.3.0-rc.2', '0.3.0-rc.5', '0.3.0', '0.4.0-rc.1', '0.4.0-rc.2', '0.4.0']) {
    assert.deepEqual(profilePluginsFor(version, true), expected, version)
  }
  for (const version of ['0.3.0-rc.1', '0.3.1-0', '0.3.1']) {
    assert.throws(() => profilePluginsFor(version, true), /No matching smoke profile/)
  }
  for (const version of ['0.4.0-0', '0.4.0-alpha.3', '0.4.1-alpha.1', '0.4.1', '1.0.0']) {
    for (const three of [false, true]) assert.throws(() => profilePluginsFor(version, three), /No matching smoke profile/)
  }
})

for (const [key, { legacy, candidate }] of Object.entries({ ...threeVersions, ...remainingVersions })) {
  test(`${key} retains its stable latest and publishes a next candidate only within the DSH 0.4.0 release line`, () => {
    const plugin = manifest(key)
    assert.equal(plugin.name, `@onlyfeng/dsh-${key}`)
    assert.equal(plugin.version, candidate)
    assert.notEqual(plugin.private, true)
    assert.equal(plugin.engines.dsh, candidateRange)
    const pin = releases.find(pin => pin.name === plugin.name && pin.version === candidate)
    const entry = listing(key)
    // The GitLab reader also had an older release candidate on the 0.3 line.
    const stable = key === 'forge-gitlab' ? '0.1.5' : legacy
    assert.deepEqual(entry['dist-tags'], { latest: stable, next: candidate })
    assert.ok(entry.versions.some(version => version.version === stable))
    const published = entry.versions.find(version => version.version === candidate)
    assert.equal(published?.source.type, 'git')
    assert.equal(published.source.commit, pin?.commit)
    assert.equal(published.source.path, pin?.path)
    assert.equal(published.engines.dsh, plugin.engines.dsh)
    const compatible = (version, host) => semver.satisfies(host, version.engines.dsh, { includePrerelease: true })
    for (const host of ['0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.5']) {
      const matches = entry.versions.filter(version => compatible(version, host))
      assert.equal(matches[0]?.version, legacy, host)
      assert.equal(matches.find(version => semver.prerelease(version.version) === null)?.version, stable, host)
    }
    // Keep previous pins selectable within their original host ranges.
    const rc1Only = key === 'forge-gitlab' ? '0.2.0-rc.6' :
      key === 'task-clock' ? '0.6.4-dsh04.1' : candidate.replace(/-dsh04\.2$/, '-dsh04.1')
    const supported = key === 'task-clock' ? [candidate, '0.6.4-dsh04.4', '0.6.4-dsh04.3', '0.6.4-dsh04.2'] : [candidate]
    for (const host of ['0.4.0-rc.1', '0.4.0-rc.2', '0.4.0-rc.10', '0.4.0']) {
      assert.deepEqual(entry.versions.filter(version => compatible(version, host)).map(version => version.version),
        host === '0.4.0-rc.1' ? [...supported, rc1Only] : supported, host)
    }
    for (const host of ['0.2.2-rc.5', '0.3.0', '0.3.1', '0.4.0-0', '0.4.0-alpha.3', '0.4.1-alpha.1', '0.4.1', '1.0.0']) {
      assert.equal(compatible(published, host), false, host)
    }
  })
}

test('focused smoke admits only complete installs from the matching host lane', t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-matrix-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const old = '0.3.0-rc.3'
  const candidate = '0.4.0-rc.1'
  assert.throws(() => smokePackagesFor(old, {}), /Pass the installed legacy node_modules/)
  const plan = (host, installedModules = root) => smokePackagesFor(host, { threeOnly: true, installedModules })
  function install(host, edit = (_, pkg) => pkg) {
    for (const [key, { legacy }] of Object.entries(threeVersions)) {
      const current = manifest(key)
      const pinned = listing(key).versions.find(entry => entry.version === legacy)
      const pkg = edit(key, host === candidate ? current : { name: current.name, version: legacy, engines: pinned.engines })
      const dir = join(root, '@onlyfeng', `dsh-${key}`)
      mkdirSync(dir, { recursive: true })
      if (pkg) writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg))
      else rmSync(join(dir, 'package.json'), { force: true })
    }
  }
  for (const [host, lane] of [[old, 'legacy'], [candidate, 'candidate']]) {
    install(host)
    assert.deepEqual(plan(host).plugins.map(plugin => plugin.version), Object.values(threeVersions).map(v => v[lane]))
    assert.throws(() => plan(host === old ? candidate : old), /Expected @onlyfeng\/dsh-web-search-gateway@/)
    for (const key of Object.keys(threeVersions)) {
      install(host, (name, pkg) => name === key ? undefined : pkg)
      assert.throws(() => plan(host), /Missing required smoke package/)
      install(host, (name, pkg) => name === key ? { ...pkg, version: '0.0.0' } : pkg)
      assert.throws(() => plan(host), /Expected @onlyfeng\/dsh-/)
      install(host, (name, pkg) => name === key ? { ...pkg, engines: { dsh: candidate === host ? '>=0.3.0' : candidate } } : pkg)
      assert.throws(() => plan(host), host === candidate ? /must declare DSH/ : /requires DSH/)
      if (host === candidate) {
        install(host, (name, pkg) => name === key ? { ...pkg, private: true } : pkg)
        assert.throws(() => plan(host), /must be a publishable candidate/)
      }
    }
  }
})

// DSH includes prereleases in comparisons, even when the upper bound is stable.
for (const key of [...original, ...optional]) {
  test(`${key} keeps its legacy support and a bounded DSH 0.3 range`, () => {
    const legacy = (threeVersions[key] ?? remainingVersions[key]).legacy
    const plugin = listing(key).versions.find(entry => entry.version === legacy)
    assert.ok(plugin, `Missing legacy release for ${key}`)
    const allows = version => semver.satisfies(version, plugin.engines.dsh, { includePrerelease: true })
    assert.equal(allows('0.2.2-rc.3'), ['forge-gitlab', 'web-search-gateway'].includes(key))
    assert.equal(allows('0.2.2-rc.5'), original.includes(key))
    assert.equal(allows('0.2.2'), key === 'web-search-gateway')
    assert.equal(allows('0.3.0-beta.1'), false)
    assert.equal(allows('0.3.0-rc.1'), original.includes(key))
    for (const version of ['0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.10', '0.3.0']) {
      assert.ok(allows(version), version)
    }
    for (const version of ['0.3.1-rc.1', '0.3.1']) {
      assert.equal(allows(version), !['task-clock', 'image-generate'].includes(key), version)
    }
    for (const version of ['0.4.0-0', '0.4.0-rc.1', '0.4.0', '1.0.0']) {
      assert.equal(allows(version), false, version)
    }
  })
}

test('image generation accepts the same DSH and npm tools peer versions', () => {
  const plugin = manifest('image-generate')
  const tools = plugin.peerDependencies['@deepseek-ai/dsh-tools']
  assert.equal(tools, candidateRange)
  for (const version of ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.10', '0.3.0',
    '0.3.1-0', '0.3.1-rc.1', '0.3.1', '0.4.0-alpha.3', '0.4.0-rc.1', '0.4.0-rc.2', '0.4.0-rc.10', '0.4.0', '0.4.1-alpha.1', '0.4.1']) {
    assert.equal(semver.satisfies(version, tools),
      semver.satisfies(version, plugin.engines.dsh, { includePrerelease: true }), version)
  }
})
