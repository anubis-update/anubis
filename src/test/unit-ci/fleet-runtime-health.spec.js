'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createFleetRuntime } = require('../../app/lib/fleet-runtime')

const document = {
  revision: 5,
  directory: [
    'https://devices.anubis.locker/fleet.json',
    'https://raw.githubusercontent.com/anubis-cloud/fleet-config/main/fleet.json'
  ],
  gateways: [
    { id: 'vps1', primary: 'devices-anubis.pw', backup: 'devices-anubis.online', weight: 1 },
    { id: 'vps2', primary: 'devices-anubis.pro', backup: 'devices-anubis.space', weight: 1 }
  ]
}

function listen () {
  let status = 200
  let body = 'ok'
  const requests = []
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url, host: req.headers.host })
    res.writeHead(status)
    res.end(body)
  })
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        port: server.address().port,
        requests,
        set (nextStatus, nextBody) {
          status = nextStatus
          body = nextBody
        }
      })
    })
  })
}

test('fleet health accepts only an exact loopback ok and activation waits for a gateway', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anubis-fleet-health-'))
  const listener = await listen()
  const agents = []
  let failure
  const runtime = createFleetRuntime({
    userData: dir,
    port: listener.port,
    header: 'ab'.repeat(32),
    version: '5.7.58',
    identityImpl: () => ({ id: '11111111-1111-4111-8111-111111111111' }),
    fetchImpl: async () => ({ ok: true, json: async () => document }),
    onStatus (status) { if (status && status.error) failure = status.error },
    createAgent (options) {
      agents.push(options)
      return { id: 'agent', start () {}, async stop () {} }
    }
  })
  try {
    await assert.rejects(runtime.activate('enrollment-key'), /Fleet gateway is not connected/)
    runtime.start()
    runtime.start()
    const deadline = Date.now() + 2000
    while (agents.length < 1 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
    const captured = agents[0]
    assert.ok(captured, failure || 'fleet agent was not started')
    assert.equal(captured.localHost, '127.0.0.1')
    assert.equal(captured.localPort, listener.port)
    assert.deepEqual(captured.localHeaders, { 'x-anubis-managed-transport': 'ab'.repeat(32) })
    assert.equal(await captured.probe(), true)
    assert.deepEqual(listener.requests, [{ url: '/run', host: `127.0.0.1:${listener.port}` }])
    listener.set(200, 'ok\n')
    assert.equal(await captured.probe(), false)
    listener.set(200, 'OK')
    assert.equal(await captured.probe(), false)
    listener.set(200, 'ok-extra')
    assert.equal(await captured.probe(), false)
    listener.set(500, 'ok')
    assert.equal(await captured.probe(), false)
    listener.set(200, 'ok')
    assert.equal(await captured.probe(), true)
    assert.equal(listener.requests.length, 6)
    assert.ok(listener.requests.every(request => request.url === '/run' && request.host === `127.0.0.1:${listener.port}`))
    runtime.start()
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(agents.length, 1)
  } finally {
    await runtime.stop()
    await new Promise(resolve => listener.server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
