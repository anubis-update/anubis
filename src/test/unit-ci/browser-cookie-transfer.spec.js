const { test } = require('node:test')
const assert = require('node:assert/strict')
const { encryptCookies, decryptCookies, createCookieTransfer } = require('../../app/lib/browser-api/cookie-transfer')
const { createBrowserHubController } = require('../../app/lib/browser-api/hub-controller')

const password = 'public-test-passphrase'
const cookies = [{ name: 'fixture', value: 'public-session-fixture', domain: '.example.test', path: '/', httpOnly: true, secure: true, sameSite: 'Lax', expires: -1 }]

test('encrypted cookies: authenticated file roundtrip, fresh nonces and no plaintext', async () => {
  const first = await encryptCookies(cookies, password)
  const second = await encryptCookies(cookies, password)
  assert.notEqual(first.data, second.data)
  assert(!JSON.stringify(first).includes(cookies[0].value))
  assert.deepEqual(await decryptCookies(first, password), cookies)
  await assert.rejects(decryptCookies(first, 'incorrect-test-passphrase'), { code: 'INVALID_REQUEST' })
  await assert.rejects(decryptCookies({ ...first, tag: Buffer.alloc(16).toString('base64') }, password), { code: 'INVALID_REQUEST' })
  await assert.rejects(decryptCookies({ ...first, salt: '*'.repeat(10) }, password), { code: 'INVALID_REQUEST' })
  await assert.rejects(encryptCookies(cookies, 'short'), { code: 'INVALID_REQUEST' })
  await assert.rejects(encryptCookies([{ ...cookies[0], domain: 'https://bad.test/path' }], password), { code: 'INVALID_REQUEST' })
})

function fixture () {
  const audit = []
  const imports = []
  let allowed = true
  const driver = { engine: 'chrome', cookies: async () => cookies, setCookies: async (id, list) => { imports.push(list); return { count: list.length } }, newTab: async (id, params) => ({ tab: params }) }
  const api = {
    hub: { forBrowser: () => driver },
    policy: { evaluate: () => ({ effect: allowed ? 'allow' : 'deny' }) },
    leases: { check () {} },
    audit: { record: item => audit.push(item) }
  }
  return { api, audit, imports, deny: () => { allowed = false } }
}

test('admin cookies: explicit consent, domain selection, policy, no secret audit or plaintext return', async () => {
  const f = fixture()
  const transfer = createCookieTransfer({ api: f.api, actor: { id: 'ui', role: 'admin' } })
  const request = { browserId: 'b_1', confirmed: true, passphrase: password, domains: ['example.test'] }
  await assert.rejects(transfer('export', { ...request, confirmed: false }), { code: 'INVALID_REQUEST' })
  await assert.rejects(transfer('export', { ...request, domains: [] }), { code: 'INVALID_REQUEST' })
  const exported = await transfer('export', request)
  assert.equal(exported.count, 1)
  assert(!JSON.stringify(exported).includes(cookies[0].value))
  assert.equal((await transfer('import', { ...request, artifact: exported.artifact })).count, 1)
  assert.deepEqual(f.imports[0], cookies)
  assert(!JSON.stringify(f.audit).includes(password))
  assert(!JSON.stringify(f.audit).includes(cookies[0].value))
  f.deny()
  await assert.rejects(transfer('export', request), { code: 'POLICY_DENIED' })
})

test('Hub data tools: only encrypted artifacts and native UI, generic secret commands stay blocked', async () => {
  const f = fixture()
  const controller = createBrowserHubController({ api: f.api, tokens: {} })
  const exported = await controller.handle('cookies.exportFile', { browserId: 'b_1', confirmed: true, domains: ['example.test'], passphrase: password })
  assert.equal(exported.ok, true)
  assert.equal(exported.result.artifact.format, 'anubis-cookies-v1')
  const native = await controller.handle('passwords.openNative', { browserId: 'b_1', confirmed: true })
  assert.equal(native.result.tab.url, 'chrome://password-manager/settings')
  assert.equal((await controller.handle('passwords.openNative', { browserId: 'b_1' })).ok, false)
  for (const command of ['cookies.export', 'cookies.import', 'passwords.export', 'passwords.import']) {
    assert.equal((await controller.handle('command.execute', { command })).error.code, 'POLICY_DENIED')
  }
})

test('cookie export accepts only hostnames and does not read the browser when the list is rejected', async () => {
  const seen = []
  const api = {
    hub: {
      forBrowser: () => ({
        engine: 'chrome',
        cookies: async (id, query) => {
          seen.push({ id, domains: query.domains })
          return cookies
        }
      })
    },
    policy: { evaluate: () => ({ effect: 'allow' }) },
    leases: { check () {} },
    audit: { record () {} }
  }
  const transfer = createCookieTransfer({ api, actor: { id: 'ui', role: 'admin' } })
  const request = { browserId: 'b_1', confirmed: true, passphrase: password }
  const rejected = [
    ['https://example.test'],
    ['example.test:443'],
    ['example.test/session'],
    ['*.example.test'],
    ['.example.test'],
    ['example.test', ''],
    ['example test'],
    [1],
    Array.from({ length: 101 }, (_, index) => `h${index}.example.test`)
  ]
  for (const domains of rejected) {
    await assert.rejects(transfer('export', { ...request, domains }), { code: 'INVALID_REQUEST' })
  }
  assert.deepEqual(seen, [])
  const exported = await transfer('export', { ...request, domains: ['Example.TEST'] })
  assert.equal(exported.count, 1)
  assert.deepEqual(seen, [{ id: 'b_1', domains: ['Example.TEST'] }])
  assert.equal(JSON.stringify(exported).includes(cookies[0].value), false)
})

test('imported cookie records keep a partition key, drop unexpected fields, and reject unsafe records', async () => {
  const writes = []
  const api = {
    hub: {
      forBrowser: () => ({
        engine: 'chrome',
        setCookies: async (id, list) => {
          writes.push({ id, list })
          return { count: list.length }
        }
      })
    },
    policy: { evaluate: () => ({ effect: 'allow' }) },
    leases: { check () {} },
    audit: { record () {} }
  }
  const transfer = createCookieTransfer({ api, actor: { id: 'ui', role: 'admin' } })
  const partitioned = {
    ...cookies[0],
    url: 'https://example.test/private',
    sessionToken: 'must-not-be-imported',
    partitionKey: { topLevelSite: 'https://example.test', hasCrossSiteAncestor: false }
  }
  const artifact = await encryptCookies([partitioned], password)
  assert.equal(JSON.stringify(artifact).includes('must-not-be-imported'), false)
  assert.equal(JSON.stringify(artifact).includes('/private'), false)
  const imported = await transfer('import', { browserId: 'b_1', confirmed: true, passphrase: password, artifact })
  assert.equal(imported.count, 1)
  assert.deepEqual(writes, [{
    id: 'b_1',
    list: [{
      name: 'fixture',
      value: 'public-session-fixture',
      domain: '.example.test',
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
      expires: -1,
      partitionKey: { topLevelSite: 'https://example.test', hasCrossSiteAncestor: false }
    }]
  }])
  const base = { ...cookies[0] }
  const unsafe = [
    { ...base, path: 'session' },
    { ...base, sameSite: 'lax' },
    { ...base, expires: Infinity },
    { ...base, httpOnly: 'true' },
    { ...base, name: 'n'.repeat(1025) },
    { ...base, value: 'v'.repeat(32769) },
    { ...base, domain: '' },
    { ...base, partitionKey: { topLevelSite: 'https://example.test/path', hasCrossSiteAncestor: false } },
    { ...base, partitionKey: { topLevelSite: 'https://user:secret@example.test', hasCrossSiteAncestor: false } },
    { ...base, partitionKey: { topLevelSite: 'https://example.test', hasCrossSiteAncestor: false, extra: true } },
    { ...base, partitionKey: { topLevelSite: 'javascript:alert(1)', hasCrossSiteAncestor: false } },
    { ...base, partitionKey: null }
  ]
  for (const record of unsafe) {
    await assert.rejects(encryptCookies([record], password), { code: 'INVALID_REQUEST' })
  }
  await assert.rejects(encryptCookies({ 0: base }, password), { code: 'INVALID_REQUEST' })
  await assert.rejects(encryptCookies(Array.from({ length: 10001 }, () => base), password), { code: 'INVALID_REQUEST' })
  await assert.rejects(encryptCookies(Array.from({ length: 70 }, (_, index) => ({
    name: 'n' + index,
    value: 'v'.repeat(32768),
    domain: 'example.test'
  })), password), { code: 'LIMIT_EXCEEDED' })
  await assert.rejects(transfer('import', {
    browserId: 'b_1',
    confirmed: true,
    passphrase: password,
    artifact: { format: 'anubis-cookies-v1', salt: 'aa', note: 'extra' }
  }), { code: 'INVALID_REQUEST' })
  assert.equal(writes.length, 1)
})

test('cookie imports recheck policy after decryption and serialize transfers', async () => {
  const f = fixture()
  const transfer = createCookieTransfer({ api: f.api, actor: { id: 'ui', role: 'admin' } })
  const request = { browserId: 'b_1', confirmed: true, passphrase: password, artifact: await encryptCookies(cookies, password) }
  const pending = transfer('import', request)
  await assert.rejects(transfer('import', request), { code: 'BUSY' })
  f.deny()
  await assert.rejects(pending, { code: 'POLICY_DENIED' })
  assert.equal(f.imports.length, 0)
})
