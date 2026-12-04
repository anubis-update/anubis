'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const fleet = require('../../app/lib/fleet-directory')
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

test('fleet document accepts the published gateway list and rejects secrets in directory URLs', () => {
  const parsed = fleet.validate(document)
  assert.equal(parsed.gateways.length, 2)
  assert.throws(() => fleet.validate({ ...document, directory: ['https://user:secret@devices.anubis.locker/fleet.json'] }))
  assert.equal(fleet.chooseGateway('device-a', parsed.gateways).id, fleet.chooseGateway('device-a', parsed.gateways).id)
  const moved = fleet.chooseGateway('device-a', parsed.gateways, new Set([parsed.gateways[0].id]))
  assert.notEqual(moved.id, parsed.gateways[0].id)
})

test('a newer fleet revision keeps the assigned gateway and updates its domains', () => {
  const previous = { fleet: fleet.validate(document), gatewayId: 'vps1' }
  const fetched = fleet.validate({
    ...document,
    revision: 6,
    gateways: [
      { id: 'vps1', primary: 'edge-a.example', backup: 'edge-a-backup.example', weight: 1 },
      { id: 'vps2', primary: 'edge-b.example', backup: 'edge-b-backup.example', weight: 1 }
    ]
  })
  const resolved = fleet.resolveAssignment({ deviceId: 'device-a', previous, fetched })
  assert.equal(resolved.gatewayId, 'vps1')
  assert.equal(resolved.fleet.gateways[0].primary, 'edge-a.example')
})

test('fleet documents reject credential, query, and fragment URLs and ambiguous gateways', () => {
  const secret = 'directory-token'
  const badDirectories = [
    [`https://user:${secret}@devices.anubis.locker/fleet.json`],
    [`https://devices.anubis.locker/fleet.json?token=${secret}`],
    [`https://devices.anubis.locker/fleet.json#${secret}`],
    ['http://devices.anubis.locker/fleet.json']
  ]
  for (const directory of badDirectories) {
    assert.throws(() => fleet.validate({ ...document, directory }), error => {
      assert.equal(error.message.includes(secret), false)
      return /Invalid fleet/.test(error.message)
    })
  }
  assert.throws(
    () => fleet.validate({ ...document, directory: ['https://devices.anubis.locker/fleet.json', 'not a url'] }),
    error => error instanceof TypeError && error.message === 'Invalid URL'
  )
  const badGateways = [
    [{ id: 'vps1', primary: 'edge.example', backup: 'edge.example', weight: 1 }],
    [{ id: 'VPS', primary: 'edge.example', backup: 'backup.example', weight: 1 }],
    [{ id: 'vps1', primary: 'Edge.Example', backup: 'backup.example', weight: 1 }],
    [{ id: 'vps1', primary: '.edge.example', backup: 'backup.example', weight: 1 }],
    [{ id: 'vps1', primary: 'edge.example.', backup: 'backup.example', weight: 1 }],
    [{ id: 'vps1', primary: 'edge..example', backup: 'backup.example', weight: 1 }],
    [{ id: 'vps1', primary: 'edge.example', backup: 'backup.example', weight: 0 }],
    [{ id: 'vps1', primary: 'edge.example', backup: 'backup.example', weight: 101 }],
    [
      { id: 'vps1', primary: 'a.example', backup: 'b.example', weight: 1 },
      { id: 'vps1', primary: 'c.example', backup: 'd.example', weight: 1 }
    ]
  ]
  for (const gateways of badGateways) {
    assert.throws(() => fleet.validate({ ...document, gateways }), /Invalid fleet gateway|Invalid fleet weight|Duplicate fleet gateway/)
  }
  assert.throws(() => fleet.validate({ ...document, revision: 0 }), /Invalid fleet revision/)
})

test('an older directory cannot replace the saved gateway, and a corrupt assignment is ignored', () => {
  const previous = { fleet: fleet.validate(document), gatewayId: 'vps1' }
  const older = fleet.validate({
    ...document,
    revision: 4,
    gateways: [{ id: 'vps9', primary: 'new.example', backup: 'new-backup.example', weight: 1 }]
  })
  const kept = fleet.resolveAssignment({ deviceId: 'device-a', previous, fetched: older })
  assert.equal(kept.gatewayId, 'vps1')
  assert.equal(kept.fleet.revision, 5)
  assert.equal(kept.fleet.gateways.some(gateway => gateway.id === 'vps9'), false)

  const replaced = fleet.resolveAssignment({
    deviceId: 'device-a',
    previous: { fleet: previous.fleet, gatewayId: 'missing' },
    fetched: null
  })
  assert.notEqual(replaced.gatewayId, 'missing')
  assert.equal(previous.fleet.gateways.some(gateway => gateway.id === replaced.gatewayId), true)

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anubis-fleet-state-'))
  try {
    const file = fleet.statePath(dir)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, '{')
    assert.equal(fleet.readState(file), null)
    fs.writeFileSync(file, JSON.stringify({ fleet: document, gatewayId: 'not-a-gateway' }))
    const saved = fleet.readState(file)
    assert.equal(saved.gatewayId, undefined)
    assert.equal(saved.fleet.revision, document.revision)
    assert.equal(JSON.stringify(saved).includes('not-a-gateway'), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('directory fetch skips a poisoned mirror and refuses redirects', async () => {
  const seen = []
  const poisoned = { ...document, directory: ['https://devices.anubis.locker/fleet.json?token=directory-token'] }
  const fetched = await fleet.fetchFleet(async (url, options) => {
    seen.push({ url, redirect: options.redirect })
    if (url === document.directory[0]) return { ok: true, json: async () => poisoned }
    return { ok: true, json: async () => document }
  }, document.directory)
  assert.equal(fetched.revision, document.revision)
  assert.equal(fetched.directory.some(url => url.includes('directory-token')), false)
  assert.deepEqual(seen.map(item => item.redirect), ['error', 'error'])
  assert.deepEqual(seen.map(item => item.url), document.directory)
  await assert.rejects(
    fleet.fetchFleet(async () => ({ ok: true, json: async () => poisoned }), document.directory),
    error => error.message === 'Invalid fleet directory URL' && !error.message.includes('directory-token')
  )
  await assert.rejects(
    fleet.fetchFleet(async () => ({ ok: false, status: 500 }), [document.directory[0]]),
    /Fleet directory HTTP 500/
  )
})

test('authentication failures stay on the assigned gateway until repeated transport failures', async () => {
  for (const error of [
    'Enrollment rejected: HTTP 408',
    'Enrollment rejected: HTTP 429',
    'Enrollment rejected: HTTP 503',
    'fetch failed',
    'connect ECONNRESET',
    'getaddrinfo ENOTFOUND',
    'ETIMEDOUT',
    'EAI_AGAIN',
    'certificate has expired',
    'tunnel disconnected',
    'tunnel failed',
    'channel connection failed'
  ]) assert.equal(fleet.isTransportFailure({ status: 'offline', error }), true, error)
  for (const error of [
    'Enrollment rejected: HTTP 401',
    'Enrollment rejected: HTTP 403',
    'Enrollment rejected: HTTP 400',
    'policy denied'
  ]) assert.equal(fleet.isTransportFailure({ status: 'offline', error }), false, error)
  assert.equal(fleet.isTransportFailure({ status: 'online', error: 'fetch failed' }), false)
  assert.equal(fleet.isTransportFailure({ status: 'offline' }), false)

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anubis-fleet-auth-'))
  const agents = []
  const runtime = createFleetRuntime({
    userData: dir,
    port: 9,
    header: 'ab'.repeat(32),
    version: '5.7.58',
    identityImpl: () => ({ id: '11111111-1111-4111-8111-111111111111' }),
    fetchImpl: async () => ({ ok: true, json: async () => document }),
    onStatus () {},
    createAgent ({ baseUrl, onStatus }) {
      const agent = { baseUrl, onStatus, start () { agents.push(agent) }, stop () {} }
      return agent
    }
  })
  const stable = async count => {
    for (let attempt = 0; attempt < 5; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10))
      assert.equal(agents.length, count)
    }
  }
  runtime.start()
  try {
    const deadline = Date.now() + 1000
    while (agents.length < 1 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(agents.length, 1)
    const assigned = fleet.readState(fleet.statePath(dir))
    const gateway = assigned.fleet.gateways.find(item => item.id === assigned.gatewayId)
    assert.equal(new URL(agents[0].baseUrl).hostname, gateway.primary)
    agents[0].onStatus({ status: 'offline', error: 'Enrollment rejected: HTTP 401' })
    agents[0].onStatus({ status: 'offline', error: 'Enrollment rejected: HTTP 403' })
    agents[0].onStatus({ status: 'offline', error: 'policy denied' })
    await stable(1)
    agents[0].onStatus({ status: 'offline', error: 'fetch failed' })
    agents[0].onStatus({ status: 'offline', error: 'connect ECONNRESET' })
    await stable(1)
    agents[0].onStatus({ status: 'online' })
    agents[0].onStatus({ status: 'offline', error: 'ETIMEDOUT' })
    agents[0].onStatus({ status: 'offline', error: 'certificate has expired' })
    await stable(1)
    agents[0].onStatus({ status: 'offline', error: 'tunnel disconnected' })
    const moved = Date.now() + 1000
    while (agents.length < 2 && Date.now() < moved) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(agents.length, 2)
    assert.equal(new URL(agents[1].baseUrl).hostname, gateway.backup)
    assert.equal(fleet.readState(fleet.statePath(dir)).gatewayId, assigned.gatewayId)
  } finally {
    await runtime.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('runtime uses the directory, then the backup domain, then the other gateway', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anubis-fleet-'))
  const bases = []
  let fail
  const runtime = createFleetRuntime({
    userData: dir,
    port: 9,
    header: 'ab'.repeat(32),
    version: '5.7.53',
    failuresBeforeSwitch: 1,
    identityImpl: () => ({ id: '11111111-1111-4111-8111-111111111111' }),
    fetchImpl: async () => ({ ok: true, json: async () => document }),
    onStatus (status) { if (status.status === 'offline' && status.error) fail = status.error },
    createAgent ({ baseUrl, onStatus }) {
      bases.push(baseUrl)
      return {
        id: 'agent',
        start () { onStatus({ status: 'offline', error: 'fetch failed' }) },
        stop () {}
      }
    }
  })
  runtime.start()
  try {
    const deadline = Date.now() + 1000
    while (bases.length < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(fail, 'fetch failed')
    assert.ok(bases.length >= 2)
    assert.notEqual(new URL(bases[0]).hostname, new URL(bases[1]).hostname)
  } finally {
    await runtime.stop()
  }
})
