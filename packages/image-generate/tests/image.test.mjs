import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, symlink } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { apply, Config } from '../index.js'

const sample = { baseURL: 'https://images.example.test/api', apiKeyEnv: 'IMAGE_FIXTURE', defaultModel: 'example' }
const png = Buffer.from('89504e470d0a1a0a', 'hex')
const image = { b64_json: png.toString('base64') }

async function fixture(t, config = {}) {
  const root = await mkdtemp(join(tmpdir(), 'images-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const services = {
    workingDirectory: { ensure: async () => root },
    credentials: { resolve: async key => {
      assert.equal(key, sample.apiKeyEnv)
      return { value: 'fixture' }
    } },
  }
  let tool
  apply({ tools: { register(value) { tool = value } }, get: id => services[id] }, Config({ ...sample, ...config }))
  const run = (args, signal = new AbortController().signal) => tool.execute({ prompt: 'private phrase', ...args }, { agent: {}, signal })
  return { root, services, run }
}

test('uses credentials and a versioned endpoint, keeps prompts out of filenames', async t => {
  const { run } = await fixture(t)
  const mock = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, sample.baseURL + '/v1/images/generations')
    assert.equal(init.redirect, 'error')
    assert.equal(init.headers.authorization, 'Bearer fixture')
    assert.deepEqual(JSON.parse(init.body), {
      model: 'example', prompt: 'private phrase', n: 2, size: 'auto', quality: 'auto', output_format: 'png',
    })
    return Response.json({ data: [image, image] })
  })
  const result = await run({ count: 2, outputDir: 'nested/images' })
  assert.equal(mock.mock.callCount(), 1)
  assert.equal(result.files.length, 2)
  assert.notEqual(result.files[0].path, result.files[1].path)
  for (const file of result.files) {
    assert.match(basename(file.path), /^[0-9a-f-]+\.png$/)
    assert.deepEqual(await readFile(file.path), png)
  }
})

test('blocks escapes, invalid counts and empty prompts before transmitting', async t => {
  const { root, run } = await fixture(t)
  const mock = t.mock.method(globalThis, 'fetch', () => { throw Error('Unexpected request') })
  for (const args of [{ prompt: ' ' }, { count: 0 }, { count: 5 }, { outputDir: '../elsewhere' }]) {
    await assert.rejects(run(args))
  }
  const target = await mkdtemp(join(tmpdir(), 'images-outside-'))
  t.after(async () => { await rm(target, { recursive: true, force: true }) })
  await symlink(target, join(root, 'via'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(run({ outputDir: 'via/child' }), /plain directories/)
  assert.deepEqual(await readdir(target), [])
  assert.equal(mock.mock.callCount(), 0)
})

test('rejects credentials in the URL, insecure endpoints and non-reference keys', async t => {
  for (const baseURL of ['http://images.example.test', 'https://user@images.example.test', 'bad', sample.baseURL + '?id=x']) {
    await assert.rejects(fixture(t, { baseURL }), /HTTPS/)
  }
  await assert.rejects(fixture(t, { apiKeyEnv: 'invalid reference' }), /credential reference/)
})

test('does not propagate response text or credential service errors', async t => {
  const { services, run, root } = await fixture(t, { baseURL: sample.baseURL + '/v1/' })
  const responses = [
    new Response('sensitive', { status: 403 }), new Response('sensitive'),
    Response.json({ data: [image, image] }), Response.json({ data: [{ b64_json: 'sensitive' }] }),
  ]
  const mock = t.mock.method(globalThis, 'fetch', url => {
    assert.equal(url, sample.baseURL + '/v1/images/generations')
    return responses.shift()
  })
  for (const expected of [/HTTP 403$/, /oversized image response$/, /image count$/, /base64 PNG/]) {
    await assert.rejects(run(), expected)
  }
  services.credentials.resolve = () => { throw new Error('sensitive') }
  await assert.rejects(run(), /^Error: Image credential lookup failed$/)
  assert.equal(mock.mock.callCount(), 4)
  assert.deepEqual(await readdir(root), [])
})
