import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import semver from 'semver'

// Keep expected coverage independent of the manifests being tested. A bad
// range must fail verification on a supported host instead of hiding a test.
export function optionalPluginsFor(version) {
  if (!semver.satisfies(version, '>=0.3.0-rc.2 <0.4.0-0', { includePrerelease: true })) return []
  const plugins = ['session-header']
  if (semver.lte(version, '0.3.0')) plugins.push('image-generate', 'task-clock')
  return plugins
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
