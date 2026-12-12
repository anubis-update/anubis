const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createStorageDriver, httpOrigin } = require('../../app/lib/cdp-storage')

function mk (url, value) {
  const calls = []
  const tabs = {
    info: () => ({ url }),
    send: async (tabId, method, params) => { calls.push({ method, params }); return method === 'Runtime.evaluate' ? { result: { value } } : {} }
  }
  return { drv: createStorageDriver({ tabs }), calls }
}

test('httpOrigin accepts only http(s)', () => {
  assert.equal(httpOrigin('https://a.test/x?y'), 'https://a.test')
  assert.equal(httpOrigin('https://user:secret@a.test/x'), 'https://a.test')
  assert.equal(httpOrigin('http://a.test:8080/x'), 'http://a.test:8080')
  for (const u of ['file:///c:/x', 'chrome://settings', 'about:blank', 'data:text/html,x', 'chrome-extension://abc/x', 'blob:https://a.test/uuid', 'javascript:alert(1)', 'nonsense']) assert.equal(httpOrigin(u), null)
})

test('get/set refuse non-http pages with CAPABILITY_MISSING', async () => {
  const { drv, calls } = mk('chrome://settings', {})
  await assert.rejects(drv.get('t', { kind: 'localStorage' }), (e) => e.code === 'CAPABILITY_MISSING')
  await assert.rejects(drv.set('t', { kind: 'localStorage', entries: { a: '1' } }), (e) => e.code === 'CAPABILITY_MISSING')
  assert.equal(calls.length, 0)
})

test('get returns bounded string entries marked untrusted', async () => {
  const { drv, calls } = mk('https://a.test/p', { k: 'v', n: 3 })
  const r = await drv.get('t', { kind: 'localStorage', keys: ['k'] })
  assert.deepEqual(r.entries, { k: 'v', n: '3' })
  assert.equal(r.untrusted, true)
  assert.match(calls[0].params.expression, /window\.localStorage/)
  assert.match(calls[0].params.expression, /\["k"\]/)
})

test('get indexedDB.names and unknown kind', async () => {
  const { drv } = mk('http://a.test/', ['db1'])
  assert.deepEqual(JSON.parse((await drv.get('t', { kind: 'indexedDB.names' })).entries.names), ['db1'])
  await assert.rejects(drv.get('t', { kind: 'cookies' }), (e) => e.code === 'INVALID_REQUEST')
})

test('set serialises entries safely and counts', async () => {
  const { drv, calls } = mk('https://a.test/', 2)
  const r = await drv.set('t', { kind: 'sessionStorage', entries: { a: '1', b: '"};alert(1)//' } })
  assert.equal(r.set, 2)
  assert.match(calls[0].params.expression, /window\.sessionStorage/)
  assert.ok(calls[0].params.expression.includes(JSON.stringify({ a: '1', b: '"};alert(1)//' })))
})

test('clear needs a plain http(s) origin and maps types', async () => {
  const { drv, calls } = mk('https://a.test/', null)
  await assert.rejects(drv.clear('t', { origin: 'file:///c:/' }), (e) => e.code === 'INVALID_REQUEST')
  await assert.rejects(drv.clear('t', { origin: 'https://a.test/path' }), (e) => e.code === 'INVALID_REQUEST')
  await drv.clear('t', { origin: 'https://a.test', types: ['cache', 'local_storage'] })
  assert.deepEqual(calls[0], { method: 'Storage.clearDataForOrigin', params: { origin: 'https://a.test', storageTypes: 'cache_storage,local_storage' } })
})

function recording (url, respond) {
  const calls = []
  const tabs = {
    info: () => ({ url }),
    send: async (tabId, method, params) => {
      calls.push({ tabId, method, params })
      return respond(method, params)
    }
  }
  return { drv: createStorageDriver({ tabs }), calls }
}

test('hostile storage kinds never become page script, and page errors stay generic', async () => {
  const hostileKind = 'localStorage});throw new Error("injected")//'
  const blocked = recording('https://a.test/', () => ({ result: { value: {} } }))
  await assert.rejects(blocked.drv.get('t', { kind: hostileKind, keys: ['");alert(1)//'] }), (e) => e.code === 'INVALID_REQUEST')
  await assert.rejects(blocked.drv.set('t', { kind: hostileKind, entries: { a: '1' } }), (e) => e.code === 'INVALID_REQUEST')
  assert.equal(blocked.calls.length, 0)

  const secret = 'page-exception-canary'
  const broken = recording('https://user:secret@a.test/private?token=secret', () => ({
    exceptionDetails: { text: secret, exception: { description: secret } },
    result: { value: { leaked: secret } }
  }))
  await assert.rejects(broken.drv.get('tab-1', { kind: 'localStorage' }), (e) => {
    assert.equal(e.code, 'INVALID_REQUEST')
    assert.equal(e.message.includes(secret), false)
    assert.equal(e.details, undefined)
    return true
  })

  const key = '");alert(1)//'
  const keyed = recording('https://user:secret@a.test/private?token=secret', () => ({ result: { value: { ok: '1' } } }))
  const got = await keyed.drv.get('tab-1', { kind: 'localStorage', keys: [key] })
  const expression = keyed.calls[0].params.expression
  const encoded = JSON.stringify([key])
  assert.equal(got.origin, 'https://a.test')
  assert.equal(JSON.stringify(got).includes('secret'), false)
  assert.equal(keyed.calls[0].tabId, 'tab-1')
  assert.match(expression, /^\(\(\)=>\{const s=window\.localStorage;/)
  assert.equal(expression.includes(encoded), true)
  assert.equal(expression.replace(encoded, '').includes(key), false)
})

test('set stops before 101 entries are evaluated, and get omits an entry past the byte cap', async () => {
  const oversized = recording('https://a.test/', () => ({ result: { value: 101 } }))
  const entries = {}
  for (let i = 0; i < 101; i++) entries['k' + i] = 'v'
  await assert.rejects(oversized.drv.set('t', { kind: 'localStorage', entries }), (e) => e.code === 'LIMIT_EXCEEDED')
  assert.equal(oversized.calls.length, 0)

  const huge = 'x'.repeat(300000)
  const capped = recording('https://a.test/', () => ({ result: { value: { huge, later: 'keep' } } }))
  const got = await capped.drv.get('t', { kind: 'sessionStorage' })
  assert.equal(got.truncated, true)
  assert.deepEqual(got.entries, {})
  assert.equal(got.untrusted, true)
  assert.equal(JSON.stringify(got).includes('xxxxx'), false)
  assert.match(capped.calls[0].params.expression, /window\.sessionStorage/)
})

test('clear rejects non-origin targets and does not forward unknown storage types', async () => {
  const { drv, calls } = recording('https://a.test/page', () => ({}))
  for (const origin of [
    'https://user:secret@a.test',
    'https://a.test?token=secret',
    'https://a.test#secret',
    'https://a.test:443',
    'https://a.test:443/',
    'HTTP://a.test',
    'blob:https://a.test/uuid'
  ]) {
    await assert.rejects(drv.clear('t', { origin, types: ['cookies'] }), (e) => e.code === 'INVALID_REQUEST')
  }
  assert.equal(calls.length, 0)
  await drv.clear('t', { origin: 'https://a.test/', types: ['cookies', 'not-a-type', 'cookies'] })
  await drv.clear('t', { origin: 'http://a.test:8080', types: ['indexeddb', 'bogus'] })
  assert.deepEqual(calls.map((call) => call.params), [
    { origin: 'https://a.test', storageTypes: 'cookies' },
    { origin: 'http://a.test:8080', storageTypes: 'indexeddb' }
  ])
  assert.equal(JSON.stringify(calls).includes('secret'), false)
  assert.equal(JSON.stringify(calls).includes('not-a-type'), false)
  assert.equal(JSON.stringify(calls).includes('bogus'), false)
})
