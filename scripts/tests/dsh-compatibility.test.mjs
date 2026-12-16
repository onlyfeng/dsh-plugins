import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import semver from 'semver'
import { optionalPluginsFor, profileSandbox } from '../profile-sandbox.mjs'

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

test('smoke coverage keeps the session header after 0.3.0 within the 0.3 series', () => {
  for (const version of ['0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.10', '0.3.0']) {
    assert.deepEqual(optionalPluginsFor(version).sort(), [...optional].sort(), version)
  }
  for (const version of ['0.3.1-rc.1', '0.3.1', '0.3.9']) {
    assert.deepEqual(optionalPluginsFor(version), ['session-header'], version)
  }
  for (const version of ['0.2.2-rc.5', '0.3.0-rc.1', '0.4.0-rc.1', '0.4.0']) {
    assert.deepEqual(optionalPluginsFor(version), [], version)
  }
})

// DSH includes prereleases in comparisons, even when the upper bound is stable.
for (const key of [...original, ...optional]) {
  test(`${key} keeps its legacy support and a bounded DSH 0.3 range`, () => {
    const plugin = manifest(key)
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
  for (const version of ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.10', '0.3.0',
    '0.3.1-0', '0.3.1-rc.1', '0.3.1', '0.4.0-rc.1', '0.4.0']) {
    assert.equal(semver.satisfies(version, tools),
      semver.satisfies(version, plugin.engines.dsh, { includePrerelease: true }), version)
  }
})
