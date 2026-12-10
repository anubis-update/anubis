const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const { createBrowserApi } = require('../../app/lib/browser-api')
const { createV1Server, createTokenStore } = require('../../app/lib/browser-api/v1-api')

function setup () {
  const files = new Map()
  const api = createBrowserApi({
    launchBrowser: async () => { throw new Error('browser launch is not used by this test') },
    resolveSourceDir: () => null,
    auditFs: {
      append: (n, l) => files.set(n, (files.get(n) || '') + l),
      read: (n) => files.get(n) || '',
      list: () => [...files.keys()]
    }
  })
  const tokens = createTokenStore()
  const srv = createV1Server({ api, tokens, allowedOrigins: [] })
  return { api, tokens, srv }
}

function req (port, { method = 'GET', path = '/v1/capabilities', headers = {}, body, rawHost } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({
      host: '127.0.0.1',
      port,
      method,
      path,
      headers: { host: rawHost || `127.0.0.1:${port}`, ...headers }
    }, (res) => {
      let d = ''
      res.on('data', (c) => { d += c })
      res.on('end', () => {
        let json
        try { json = JSON.parse(d) } catch {}
        resolve({ status: res.statusCode, json })
      })
    })
    r.on('error', reject)
    if (body !== undefined) r.write(JSON.stringify(body))
    r.end()
  })
}

test('v1 accepts only the bound loopback host and a Bearer token', async () => {
  const { tokens, srv } = setup()
  const { port } = await srv.start()
  const token = tokens.issue('agent')
  const auth = { authorization: 'Bearer ' + token }
  try {
    assert.equal((await req(port, { headers: auth })).status, 200)
    assert.equal((await req(port, { headers: auth, rawHost: `localhost:${port}` })).status, 200)
    assert.equal((await req(port, { headers: auth, rawHost: `[::1]:${port}` })).status, 200)
    assert.equal((await req(port, { headers: { authorization: 'bearer ' + token } })).status, 401)
    assert.equal((await req(port, { rawHost: `127.0.0.1:${port}` })).status, 401)
    assert.equal((await req(port, { headers: auth, rawHost: 'evil.test' })).status, 403)
    assert.equal((await req(port, { headers: auth, rawHost: `127.0.0.1:${port}.evil.test` })).status, 403)
    assert.equal((await req(port, { headers: auth, rawHost: '127.0.0.1' })).status, 403)
  } finally {
    await srv.stop()
  }
})

test('v1 path command wins over a smuggled body command', async () => {
  const { tokens, srv } = setup()
  const { port } = await srv.start()
  const headers = { authorization: 'Bearer ' + tokens.issue('agent'), 'content-type': 'application/json' }
  try {
    const hidden = await req(port, {
      method: 'POST',
      path: '/v1/commands/api.capabilities',
      headers,
      body: { v: 1, requestId: 'req_smuggle1', command: 'aegis.settings', params: {} }
    })
    assert.equal(hidden.status, 200)
    assert.equal(hidden.json.result.apiVersion, 1)
    const explicit = await req(port, {
      method: 'POST',
      path: '/v1/commands/aegis.settings',
      headers,
      body: { v: 1, requestId: 'req_direct01', command: 'api.capabilities', params: {} }
    })
    assert.equal(explicit.status, 403)
    assert.equal(explicit.json.error.code, 'POLICY_DENIED')
  } finally {
    await srv.stop()
  }
})
