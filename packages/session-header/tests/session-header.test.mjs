import assert from 'node:assert/strict'
import test from 'node:test'
import { apply, Config } from '../index.js'

const target = { provider: 'fixture', baseURL: 'https://models.example.test/api' }
function setup(targets = [target]) {
  let callback
  apply({ on(event, fn) {
    assert.equal(event, 'llm-pi-ai/request-headers')
    callback = fn
  } }, Config({ targets }))
  return (overrides, out = new Headers()) => {
    let calls = 0
    const result = callback(Object.freeze({ ...target, sessionId: 'S-1', ...overrides }), new Headers(), () => {
      calls++
      return out
    })
    assert.equal(calls, 1)
    assert.equal(result, out)
    return result.get('x-session-id')
  }
}

test('contributes a separate stable value per session, after downstream plugins', () => {
  const call = setup()
  assert.equal(call({}), 'S-1')
  assert.equal(call({ sessionId: 'S-2' }), 'S-2')
  assert.equal(call({ baseURL: target.baseURL + '/' }), 'S-1')
  assert.equal(call({}, new Headers({ 'X-Session-ID': 'earlier' })), 'earlier')
  assert.equal(call({}, new Headers({ 'X-Session-ID': '' })), '')
})

test('requires the exact pair, including the port and API path', () => {
  const other = { provider: 'second', baseURL: 'https://other.example.test/api' }
  const call = setup([target, other])
  assert.equal(call(other), 'S-1')
  assert.equal(call({ provider: other.provider }), null)
  for (const baseURL of [other.baseURL, target.baseURL + '-v2', target.baseURL + '?a=1',
    'https://models.example.test:8443/api', 'http://models.example.test/api', 'bad', undefined]) {
    assert.equal(call({ baseURL }), null)
  }
  assert.equal(setup([])({}), null)
})

test('skips absent, malformed and oversized IDs without failing inference', () => {
  const call = setup()
  for (const sessionId of [undefined, null, '', 123, 'bad\nvalue', 'a'.repeat(257), ' ', '中文']) {
    assert.equal(call({ sessionId }), null)
  }
})

test('rejects invalid targets without including the provided value', () => {
  for (const baseURL of ['not a URL', 'https://user@models.example.test/', target.baseURL + '#test']) {
    assert.throws(() => setup([{ ...target, baseURL }]), /^Error: Each session header target needs/)
  }
})
