import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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
