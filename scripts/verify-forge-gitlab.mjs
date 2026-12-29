// Use the Desktop Electron runtime with ELECTRON_RUN_AS_NODE=1.
// Default mode only exercises local registry calls. --live reads one chosen MR.
import assert from 'node:assert/strict'
import { forgeOperations } from './fixtures/forge-operations.mjs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const require = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))
async function installed(name) {
  const manifest = require.resolve(`${name}/package.json`)
  return import(pathToFileURL(join(dirname(manifest), require(manifest).main)).href)
}

const { Context } = await installed('@deepseek-ai/cordis')
const { ForgeService, changeRequestKey } = await installed('@deepseek-ai/dsh-experimental-forge')
const entry = resolve(process.env.FORGE_SMOKE_PACKAGE ?? 'packages/forge-gitlab', 'index.js')
const plugin = await import(pathToFileURL(entry).href)
const live = process.argv.includes('--live')
const target = live ? process.env.FORGE_SMOKE_MR_URL : 'https://forge.example.test/group/sub/project/-/merge_requests/7'
if (!target) throw new Error('Set FORGE_SMOKE_MR_URL to the MR you may read')
const host = new URL(target).host
// Exercise the actual host dispatch without a CLI, GitLab credentials or network.
async function checkDomains(ctx, ref, signal) {
  const { createGitLabProvider } = await import(pathToFileURL(join(dirname(entry), 'provider.js')).href)
  const head = '1'.repeat(40), base = '2'.repeat(40), start = '3'.repeat(40)
  const mr = {
    iid: ref.number, title: 'Fixture', source_branch: 'topic', target_branch: 'main', sha: head,
    state: 'opened', updated_at: '2026-01-01T00:00:00Z', diff_refs: { head_sha: head, base_sha: base, start_sha: start },
  }
  const provider = createGitLabProvider({
    hosts: [host], changeRequestKey,
    async get(server, path) {
      assert.equal(server, host)
      assert.equal(path, 'projects/group%2Fsub%2Fproject/merge_requests/7')
      return mr
    },
    async readReview(request, hash) {
      assert.deepEqual(request, ref)
      return { headSha: hash, threads: [], truncated: false, viewerCanReview: false }
    },
  })
  const dispose = ctx.forge.register(provider)
  try {
    const snapshot = await ctx.forge.status.fetchChecks(ref, signal)
    assert.equal(snapshot.headSha, head)
    assert.equal(snapshot.baseSha, base)
    const review = await ctx.forge.review.read(ref, head, signal)
    assert.equal(review.headSha, head)
    assert.deepEqual(review.threads, [])
    assert.equal(ctx.forge.code.fileUrl(ref, head, 'sample.js'), `https://${host}/group/sub/project/-/blob/${head}/sample.js`)
    assert.equal((await ctx.forge.code.diff(ref, base, signal)).code, 'stale')
    assert.equal((await ctx.forge.findByHead(ref.repository, 'topic', signal)).code, 'unavailable')
  } finally { await dispose() }
  assert.equal(ctx.forge.changeRequestFromUrl(target), undefined)
  console.log('Forge domains: synthetic snapshot, review, file URL, stale diff and discovery failure passed')
}

const ctx = new Context()
try {
  await ctx.plugin(ForgeService)
  const forge = forgeOperations(ctx.forge)
  const fiber = ctx.plugin(plugin, { hosts: [host] })
  await fiber
  const ref = ctx.forge.changeRequestFromUrl(target)
  assert.ok(ref, 'configured host must recognize the MR')
  assert.equal(ctx.forge.changeRequestUrl(ref), target)
  assert.equal(plugin.changeRequestKey(ref), changeRequestKey(ref))
  const signal = AbortSignal.timeout(60000)
  if (live) {
    const state = await ctx.forge.readiness(ref.repository, signal)
    assert.equal(state.state, 'ready')
    const snapshot = await new Promise((resolve, reject) => {
      const stop = forge.watch(ref, update => {
        cleanup()
        if ('snapshot' in update) resolve(update.snapshot)
        else reject(new Error(`snapshot: ${update.failure?.code ?? 'unavailable'}`))
      })
      function cleanup() { signal.removeEventListener('abort', abort); stop() }
      function abort() { cleanup(); reject(signal.reason) }
      signal.addEventListener('abort', abort, { once: true })
    })
    assert.match(snapshot.headSha, /^[a-f0-9]{40,64}$/i)
    assert.equal(snapshot.mergeMethods.length, 0)
    const complete = await forge.fetchChecks(ref, signal)
    if ('code' in complete) throw new Error(`checks: ${complete.code}`)
    assert.equal(complete.headSha, snapshot.headSha)
    assert.equal(complete.checksTruncated, false)
    console.log(`Overview: +${snapshot.additions}/-${snapshot.deletions}; complete checks: ${complete.checks.length}`)
    const review = await forge.readReview(ref, snapshot.headSha, signal)
    if ('code' in review) throw new Error(`review: ${review.code}`)
    assert.equal(review.headSha, snapshot.headSha)
    assert.equal(review.viewerCanReview, false)
    const patch = await forge.diff(ref, snapshot.headSha, signal)
    if (typeof patch !== 'string') throw new Error(`diff: ${patch.code}`)
    const stale = await forge.readReview(ref, '0'.repeat(snapshot.headSha.length), signal)
    assert.equal(stale.code, 'stale')
    const currentFile = review.threads.find(thread => thread.current && thread.side === 'R')
    if (currentFile) {
      const file = await forge.fileText(ref, snapshot.headSha, currentFile.path, signal)
      if (typeof file !== 'string') throw new Error(`file text: ${file.code}`)
      console.log('Read text for one reviewed file at the selected head')
    }
    // Report aggregates only; the MR and its contents stay on this machine.
    console.log('Live GitLab GET passed: readiness, watched snapshot, head-checked reviews, stale detection and diff')
    console.log(`Inline threads: ${review.threads.length}; partial: ${review.truncated}; diff bytes: ${Buffer.byteLength(patch)}`)
  } else {
    const unsupported = await forge.writeReview(ref, { kind: 'reply', headSha: 'a'.repeat(40), thread: 'example', pending: false, body: 'fixture' }, signal)
    assert.equal(unsupported.ok, false)
    assert.equal(unsupported.code, 'unsupported')
  }
  await fiber.dispose()
  assert.equal(ctx.forge.changeRequestFromUrl(target), undefined)
  if (!live && typeof ctx.forge.watch !== 'function') await checkDomains(ctx, ref, signal)
  console.log('Forge registry: package mount, key, URL recognition and unload passed')
} finally {
  await ctx.fiber.dispose()
}
