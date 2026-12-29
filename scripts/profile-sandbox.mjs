import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import semver from 'semver'

export const candidateRange = '>=0.4.0-rc.1 <=0.4.0'
const isCandidateHost = version => semver.satisfies(version, candidateRange, { includePrerelease: true })
export const threeVersions = {
  'web-search-gateway': { legacy: '0.2.4', candidate: '0.2.5-dsh04.2' },
  'session-header': { legacy: '0.1.1', candidate: '0.1.2-dsh04.2' },
  'task-clock': { legacy: '0.6.3', candidate: '0.6.4-dsh04.2' },
}

export const remainingVersions = {
  'forge-gitlab': { legacy: '0.2.0-rc.5', candidate: '0.2.0-rc.7' },
  'forge-gitlab-project': { legacy: '0.1.4', candidate: '0.1.5-dsh04.2' },
  'ocr-team': { legacy: '0.1.4', candidate: '0.1.5-dsh04.2' },
  'team-coop': { legacy: '0.1.4', candidate: '0.1.5-dsh04.2' },
  'image-generate': { legacy: '0.1.1', candidate: '0.1.2-dsh04.2' },
}

// Keep expected coverage independent of the manifests being tested. A bad
// range must fail verification on a supported host instead of hiding a test.
export function profilePluginsFor(version, threeOnly = false, all = false) {
  if (all) {
    if (threeOnly || !isCandidateHost(version)) throw new Error(`Use --all only for DSH ${candidateRange} without --three`)
    return { three: false, required: [...Object.keys(remainingVersions), ...Object.keys(threeVersions)], optional: [] }
  }
  const matches = range => semver.satisfies(version, range, { includePrerelease: true })
  if (isCandidateHost(version) || (threeOnly && matches('>=0.3.0-rc.2 <=0.3.0'))) {
    return { three: true, required: Object.keys(threeVersions), optional: [] }
  }
  if (threeOnly || !matches('0.2.2-rc.5 || >=0.3.0-rc.1 <0.4.0-0')) {
    throw new Error(`No matching smoke profile for DSH ${version}`)
  }
  const required = ['forge-gitlab', 'forge-gitlab-project', 'ocr-team', 'team-coop', 'web-search-gateway']
  const optional = []
  if (semver.gte(version, '0.3.0-rc.2')) {
    optional.push('session-header')
    if (semver.lte(version, '0.3.0')) optional.push('image-generate', 'task-clock')
  }
  return { three: false, required, optional }
}

// Validate all packages before starting a profile or gateway. Required packages
// must not disappear from coverage because an install directory is incomplete.
export function smokePackagesFor(version, { threeOnly, all, installedModules, workspacePackages }) {
  const { three, required, optional } = profilePluginsFor(version, threeOnly, all)
  const candidate = isCandidateHost(version)
  if (!candidate && !installedModules) throw new Error(`Pass the installed legacy node_modules for DSH ${version}`)
  const location = key => installedModules ? join(installedModules, '@onlyfeng', `dsh-${key}`) : join(workspacePackages, key)
  const manifestPath = key => join(location(key), 'package.json')
  const enabled = [...required, ...optional.filter(key => existsSync(manifestPath(key)))]
  const plugins = enabled.map(key => {
    const name = `@onlyfeng/dsh-${key}`
    assert.ok(existsSync(manifestPath(key)), `Missing required smoke package ${name}`)
    const manifest = JSON.parse(readFileSync(manifestPath(key), 'utf8'))
    assert.equal(manifest.name, name, `Incorrect package name in ${key}`)
    if (three || candidate) {
      const versions = threeVersions[key] ?? remainingVersions[key]
      const expected = candidate ? versions.candidate : versions.legacy
      assert.equal(manifest.version, expected, `Expected ${name}@${expected}, found ${manifest.version}`)
      if (candidate) {
        assert.notEqual(manifest.private, true, `${name} must be a publishable candidate`)
        if (key === 'image-generate') assert.equal(manifest.peerDependencies?.['@deepseek-ai/dsh-tools'], candidateRange)
        assert.equal(manifest.engines?.dsh, candidateRange, `${name} must declare DSH ${candidateRange}`)
      }
    }
    const range = manifest.engines?.dsh
    assert.ok(semver.satisfies(version, range, { includePrerelease: true }),
      `${name}@${manifest.version} requires DSH ${range}, found ${version}`)
    return { key, name, version: manifest.version, from: location(key) }
  })
  return { three, enabled, plugins }
}

// Some embedded Node runtimes recurse through Windows junctions when removing
// directories. Detach every package first, including on partial setup failure.
export function profileSandbox(id) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-plugins-'))
  const profile = join(home, 'profiles', id)
  const links = []
  return {
    home, profile,
    link(name, source) {
      const modules = join(profile, 'node_modules')
      mkdirSync(join(modules, '@onlyfeng'), { recursive: true })
      const path = join(modules, name)
      symlinkSync(source, path, 'junction')
      links.push(path)
    },
    dispose() {
      // Fail closed. If a link cannot be detached, leave the sandbox intact.
      for (const path of links) unlinkSync(path)
      rmSync(home, { recursive: true, force: true, maxRetries: 3 })
    },
  }
}
