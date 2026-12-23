import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const root = new URL('../', import.meta.url)
const manifest = JSON.parse(readFileSync(new URL('package.json', root)))
let module
const loader = { load(record) { module = record } }
runInNewContext(readFileSync(new URL('client.js', root), 'utf8'), { window: { __ModuleLoader__: loader }, AbortSignal })
const client = module.factory(id => { assert.equal(id, 'react'); return {} })
const { candidates, operations, connect, zh, en } = client.__internals
const id = 'gpt-6.3-astra'
const model = (id, ...efforts) => ({ id, reasoning: { efforts: efforts.map(id => ({ id })) } })
const local = { provider: 'main', model: id, astraClock: 'local' }
const copy = value => JSON.parse(JSON.stringify(value))

test('the published bundle keeps its id and advertises Persistent in both languages', () => {
  assert.equal(manifest.name, '@onlyfeng/dsh-task-clock')
  for (const keyword of ['gpt-6.3-astra', 'gpt-6.3-astra-fast', 'persistent', '持续模式', '任务时钟', '中断恢复']) {
    assert.ok(manifest.keywords.includes(keyword), keyword)
  }
  for (const [language, title] of [['zh', 'Persistent 持续模式与任务时钟'], ['en', 'Persistent Mode and Task Clock']]) {
    const { meta } = JSON.parse(readFileSync(new URL('locale/' + language + '.json', root)))
    assert.equal(meta.title, title)
    assert.ok(meta.description.includes('gpt-6.3-astra'))
    assert.ok(meta.description.includes('Astra Fast'))
    assert.ok(readFileSync(new URL(meta.detail, root), 'utf8').includes(title))
  }
})

test('the packaged client contributes a localized bundle settings page', () => {
  assert.equal(module.id, manifest.name)
  assert.equal(manifest.exports['./client'], './client.js')
  assert.equal(manifest.dsh.client.platform, 'web')
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  let slot
  client.apply({
    effect: fn => fn(),
    configForms: { get: key => { assert.equal(key, 'task-clock'); return {} } },
    locale: { register() {} },
    slots: {
      inject(name, fn) { assert.equal(name, 'plugins.bundle.config'); fn() },
      register(options, view) { slot = options; assert.equal(typeof view, 'function') },
    },
  })
  assert.equal(slot.key, manifest.name)
  assert.equal(slot.name, 'plugins.bundle.config')
})

test('the local picker accepts resolved models and distinguishes registration from compatibility', () => {
  const routes = ['main', 'other', 'chat', 'role', 'wire', 'unknown']
  const catalog = { groups: routes.map(provider => ({
    id: provider, name: provider, models: [
      model('unrelated', 'medium'), model(id, 'medium', ...(provider === 'main' ? ['persistent'] : [])),
    ],
  })) }
  const statuses = ['available', 'available', 'protocol', 'role', 'efforts', 'unknown']
  const checks = routes.map((provider, i) => ({ provider, model: id, status: statuses[i] }))
  const read = target => candidates(catalog, checks, target)
  const rows = read(local)
  assert.deepEqual(copy(rows.map(r => r.status)), ['active', 'available', 'protocol', 'role', 'efforts', 'unknown'])
  assert.equal(read({})[1].status, 'unknown')
  assert.equal(read({ ...local, legacyProvider: 'other', legacyModel: id + '-fast' }).some(r => r.provider === 'other'), false)
  assert.equal(candidates(catalog, [], local).length, 0)
  assert.equal(candidates(catalog, [{ ...checks[0], model: id + '-fast' }], local).length, 0)
})

test('the settings page accepts fixed efforts without medium and skips empty models', () => {
  const group = { id: 'main', models: [] }
  const read = (...efforts) => {
    group.models = [model(id, ...efforts)]
    return candidates({ groups: [group] }, [{ ...local, status: 'available' }], {})[0].status
  }
  assert.equal(read('low', 'high', 'persistent'), 'active')
  assert.equal(read('high'), 'unknown')
  assert.equal(read('persistent'), 'efforts')
  assert.equal(read(), 'efforts')
})

function picker(value, effect = () => {}) {
  const state = { value, revision: 9, status: 'ready', writable: true }
  const writes = []
  const form = { getSnapshot: () => state, mutate(ops, rev) { writes.push([ops, rev]); return true } }
  let render, next
  const fields = [null, { error: true }, '', false]
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useSyncExternalStore: (_, get) => get(), useEffect: effect, useReducer: () => [0, () => {}],
    useState() {
      const index = next++
      return [fields[index], value => { fields[index] = value }]
    },
  }
  module.factory(() => react).apply({
    effect: fn => fn(), configForms: { get: () => form }, locale: { register() {} },
    slots: {
      inject: (_, fn) => fn(),
      register(options, page) { render = () => { next = 0; return page({ ...options.inject(), t: key => key }) } },
    },
  })
  const nodes = tree => tree?.type ? [tree, ...tree.children.flatMap(nodes)] : []
  return { state, writes, elements: () => nodes(render()) }
}

test('incomplete local settings can be repaired without any catalog request', async () => {
  for (const route of [{}, { provider: 'main' }, { model: id }, { provider: ' ', model: id }]) {
    const { state, writes, elements } = picker({ astraClock: 'local', ...route }, run => assert.equal(run(), undefined))
    const repair = () => elements().find(el => el.type === 'button' && el.children.includes('restore')).props
    assert.equal(elements().some(el => el.type === 'select'), false)
    state.writable = false
    assert.equal(repair().disabled, true)
    await repair().onClick()
    assert.equal(writes.length, 0)
    state.writable = true
    assert.equal(repair().disabled, false)
    await repair().onClick()
    assert.deepEqual(copy(writes), [[[{ op: 'set', path: ['astraClock'], value: 'auto' }], 9]])
  }
})

test('a hung catalog or local inspection times out without saving an unchecked model', async t => {
  const timeout = t.mock.method(AbortSignal, 'timeout')
  for (const stalled of ['catalog', 'inspection']) {
    const controller = new AbortController()
    timeout.mock.mockImplementation(ms => { assert.equal(ms, 15_000); return controller.signal })
    const stuck = new Promise(() => {})
    const clock = connect({
      configForms: { get: () => ({ mutate: () => assert.fail('unchecked selection') }) },
      remote: { models: { catalog: async () => stalled === 'catalog' ? stuck : { ok: true, value: { groups: [] } } } },
    }, async signal => {
      assert.equal(signal, controller.signal)
      return stalled === 'inspection' ? stuck : []
    })
    const saving = clock.save({ ...local, provider: 'next' }, { value: local, revision: 1 })
    controller.abort(new Error('timeout'))
    await assert.rejects(saving, /timeout/)
  }
})

test('a failed catalog still permits restoring automatic detection, never saving an unchecked model', async () => {
  const { state, writes, elements } = picker(local)
  const provider = () => elements().find(el => el.type === 'select').props
  const save = () => elements().find(el => el.type === 'button' && el.children.includes('save')).props
  assert.equal(provider().disabled, false)
  provider().onChange({ target: { value: 'missing' } })
  assert.equal(save().disabled, true)
  await save().onClick()
  assert.equal(writes.length, 0)
  provider().onChange({ target: { value: '' } })
  assert.equal(save().disabled, false)
  await save().onClick()
  assert.deepEqual(copy(writes), [[[{ op: 'set', path: ['astraClock'], value: 'auto' }], 9]])
  state.writable = false
  assert.equal(provider().disabled, true)
})

test('time limits are independent of the route and can be cleared from automatic mode', async () => {
  const limit = ms => ({ op: 'set', path: ['astraMaxDurationMs'], value: ms })
  const old = { ...local, useModelDefault: false, legacyProvider: 'old' }
  assert.deepEqual(copy(operations({ ...local, duration: 3600000 }, old)), [limit(3600000)])
  assert.deepEqual(copy(operations({ provider: '', duration: 3600000 }, {})), [limit(3600000)])
  assert.deepEqual(copy(operations({ provider: '', duration: 3600000 }, old)), [
    { op: 'set', path: ['astraClock'], value: 'auto' }, limit(3600000),
  ])
  const { elements, writes, state } = picker({ astraMaxDurationMs: 12345 })
  const select = () => elements().filter(el => el.type === 'select').at(-1).props
  assert.equal(select().value, 12345)
  select().onChange({ target: { value: '0' } })
  const save = () => elements().find(el => el.type === 'button' && el.children.includes('save')).props
  await save().onClick()
  assert.deepEqual(copy(writes), [[[{ op: 'unset', path: ['astraMaxDurationMs'] }], 9]])
  select().onChange({ target: { value: '1800000' } })
  state.revision++
  assert.equal(save().disabled, true)
  await save().onClick()
  assert.equal(writes.length, 1)
})

test('stable prefix configuration is optional and independent of the route and time limit', () => {
  const enable = { op: 'set', path: ['astraConfigurationUpdate'], value: true }
  const disable = { op: 'unset', path: ['astraConfigurationUpdate'] }
  assert.deepEqual(copy(operations({ ...local, configuration: true }, local)), [enable])
  assert.deepEqual(copy(operations({ ...local, configuration: false }, { ...local, astraConfigurationUpdate: true })), [disable])
  assert.deepEqual(copy(operations(local, { ...local, astraConfigurationUpdate: true })), [])
  const { elements } = picker({ ...local, astraConfigurationUpdate: true })
  const selects = elements().filter(el => el.type === 'select')
  assert.equal(selects.at(-2).props.value, 'true')
  assert.equal(selects.at(-1).props.value, 0)
  const disabled = picker({ ...local, astraClock: 'off', legacyProvider: 'old', astraConfigurationUpdate: true })
  assert.ok(disabled.elements().some(el => el.children.includes('configurationPreserved')))
})

test('a failed catalog permits only reverting the experimental protocol on the same pinned route', async () => {
  const { elements, writes, state } = picker({ ...local, astraConfigurationUpdate: true, astraMaxDurationMs: 900000 })
  const controls = () => elements().filter(el => el.type === 'select')
  const save = () => elements().find(el => el.type === 'button' && el.children.includes('save')).props
  controls().at(-2).props.onChange({ target: { value: 'false' } })
  assert.equal(save().disabled, false)
  await save().onClick()
  assert.deepEqual(copy(writes), [[[{ op: 'unset', path: ['astraConfigurationUpdate'] }], 9]])
  controls().at(-2).props.onChange({ target: { value: 'false' } })
  controls()[0].props.onChange({ target: { value: 'missing' } })
  assert.equal(save().disabled, true)
  await save().onClick()
  state.writable = false
  assert.equal(save().disabled, true)
  assert.equal(writes.length, 1)
})

test('one save fences the revision, preserves the legacy model and never rewrites provider profiles', async () => {
  const writes = []
  const form = { mutate(ops, revision) { writes.push([ops, revision]); return Promise.resolve(true) } }
  const next = { provider: 'other', model: id + '-fast' }
  const spec = { ...next, status: 'available' }
  const catalog = { groups: [{ id: next.provider, models: [model(next.model, 'medium')] }] }
  const clock = connect({
    configForms: { get: ns => { assert.equal(ns, 'task-clock'); return form } },
    remote: { models: { catalog: async () => ({ ok: true, value: catalog }) } },
  }, async () => [spec])
  assert.equal((await clock.list(local)).rows[0].status, 'available')
  spec.status = 'efforts'
  assert.equal(await clock.save(next, { value: local, revision: 7 }), false)
  spec.status = 'available'
  catalog.groups[0].models = []
  assert.equal(await clock.save(next, { value: local, revision: 7 }), false)
  assert.equal(writes.length, 0)
  catalog.groups[0].models = [model(next.model, 'medium')]
  assert.ok(await clock.save(next, { value: { ...local, legacyProvider: 'old' }, revision: 7 }))
  assert.deepEqual(copy(writes), [[[
    { op: 'set', path: ['astraClock'], value: 'local' },
    { op: 'set', path: ['provider'], value: next.provider },
    { op: 'set', path: ['model'], value: next.model },
    { op: 'set', path: ['useModelDefault'], value: true },
    { op: 'set', path: ['legacyModel'], value: id },
  ], 7]])
  assert.deepEqual(copy(operations({}, local)), [{ op: 'set', path: ['astraClock'], value: 'auto' }])
})
