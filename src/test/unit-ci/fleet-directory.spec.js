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

async function until (predicate) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (predicate()) return
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.fail('condition was not met')
}

function runtimeWith (dir, { fetchImpl, createAgent, onStatus = () => {} }) {
  return createFleetRuntime({
    userData: dir,
    port: 9,
    header: 'ab'.repeat(32),
    version: '5.7.58',
    identityImpl: () => ({ id: '11111111-1111-4111-8111-111111111111' }),
    fetchImpl,
    onStatus,
    createAgent
  })
}

test('a saved gateway is dialed when the fleet directory cannot be fetched', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anubis-fleet-cached-'))
  const saved = fleet.validate(document)
  const gateway = saved.gateways.find(item => item.id === 'vps2')
  fleet.writeState(fleet.statePath(dir), { fleet: saved, gatewayId: gateway.id })
  const bases = []
  const reports = []
  const runtime = runtimeWith(dir, {
    fetchImpl: async () => { throw new Error('directory down') },
    onStatus (status) { reports.push(status) },
    createAgent ({ baseUrl }) {
      bases.push(baseUrl)
      return { start () {}, async stop () {} }
    }
  })
  runtime.start()
  try {
    await until(() => bases.length >= 1)
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(bases.map(url => new URL(url).hostname), [gateway.primary])
    assert.deepEqual(reports, [])
    const state = fleet.readState(fleet.statePath(dir))
    assert.equal(state.gatewayId, gateway.id)
    assert.equal(state.fleet.gateways.find(item => item.id === gateway.id).primary, gateway.primary)
  } finally {
    await runtime.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('startup dials updated gateway hosts from a newer directory', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anubis-fleet-refresh-'))
  const previous = fleet.validate(document)
  fleet.writeState(fleet.statePath(dir), { fleet: previous, gatewayId: 'vps1' })
  const bases = []
  const runtime = runtimeWith(dir, {
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        ...document,
        revision: 6,
        gateways: [
          { id: 'vps1', primary: 'edge-a.example', backup: 'edge-a-backup.example', weight: 1 },
          { id: 'vps2', primary: 'edge-b.example', backup: 'edge-b-backup.example', weight: 1 }
        ]
      })
    }),
    createAgent ({ baseUrl }) {
      bases.push(baseUrl)
      return { start () {}, async stop () {} }
    }
  })
  runtime.start()
  try {
    await until(() => bases.length >= 1)
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(bases.map(url => new URL(url).hostname), ['edge-a.example'])
    const updated = fleet.readState(fleet.statePath(dir))
    assert.equal(updated.gatewayId, 'vps1')
    assert.equal(updated.fleet.revision, 6)
    assert.equal(updated.fleet.gateways.find(item => item.id === 'vps1').primary, 'edge-a.example')
  } finally {
    await runtime.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('an older fleet directory does not replace the saved gateway hosts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anubis-fleet-stale-'))
  const previous = fleet.validate(document)
  fleet.writeState(fleet.statePath(dir), { fleet: previous, gatewayId: 'vps1' })
  const bases = []
  const runtime = runtimeWith(dir, {
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        ...document,
        revision: 4,
        gateways: [
          { id: 'vps1', primary: 'old-should-not-win.example', backup: 'old-backup.example', weight: 1 },
          { id: 'vps2', primary: 'edge-b.example', backup: 'edge-b-backup.example', weight: 1 }
        ]
      })
    }),
    createAgent ({ baseUrl }) {
      bases.push(baseUrl)
      return { start () {}, async stop () {} }
    }
  })
  runtime.start()
  try {
    await until(() => bases.length >= 1)
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(bases.map(url => new URL(url).hostname), ['devices-anubis.pw'])
    const kept = fleet.readState(fleet.statePath(dir))
    assert.equal(kept.gatewayId, 'vps1')
    assert.equal(kept.fleet.revision, previous.revision)
    assert.equal(kept.fleet.gateways.find(item => item.id === 'vps1').primary, 'devices-anubis.pw')
  } finally {
    await runtime.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
