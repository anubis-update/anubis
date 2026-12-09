'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { installTunnelHook, DEVICE_URL } = require('../../app/lib/browser-auto-enroll')

const MANAGEMENT_ID = '11111111-1111-4111-8111-111111111111'

function FakeSocket (address) {
  EventEmitter.call(this)
  this.address = address
  this.readyState = FakeSocket.OPEN
  this.sent = []
}
require('node:util').inherits(FakeSocket, EventEmitter)
FakeSocket.OPEN = 1
FakeSocket.prototype.send = function (data) {
  this.sent.push(JSON.parse(data))
}

const flush = () => new Promise(resolve => setImmediate(resolve))

function tunnelUrl (id, query) {
  return `wss://control.example/api/agents/${id}/tunnel${query || ''}`
}

test('tunnel enrollment sends only a public browser key and installs the local key once', async () => {
  const ws = require('ws')
  const original = ws.WebSocket
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anubis-tunnel-'))
  const userData = path.join(root, 'profile', 'anubis')
  fs.mkdirSync(userData, { recursive: true })
  const installed = []
  let controlCenter = {
    enrolled: false,
    state: 'offline',
    deviceId: null,
    settings: { url: DEVICE_URL }
  }
  const globalState = {
    get (key) {
      if (key !== 'controlCenter' || !controlCenter) return
      return {
        status: () => controlCenter,
        installIdentity (value) { installed.push(value) }
      }
    }
  }
  ws.WebSocket = FakeSocket
  try {
    installTunnelHook(userData, globalState)
    installTunnelHook(userData, globalState)
    const ignored = new ws.WebSocket('wss://control.example/api/agents/' + MANAGEMENT_ID + '/status')
    const loose = new ws.WebSocket(tunnelUrl('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'))
    const closed = new ws.WebSocket({ href: tunnelUrl(MANAGEMENT_ID, '?session=1') })
    closed.readyState = 0
    const sock = new ws.WebSocket(tunnelUrl(MANAGEMENT_ID))
    ignored.emit('message', Buffer.from(JSON.stringify({ type: 'welcome' })))
    loose.emit('message', Buffer.from(JSON.stringify({ type: 'welcome' })))
    closed.emit('message', Buffer.from(JSON.stringify({ type: 'welcome' })))
    sock.emit('message', Buffer.from('not-json'))
    sock.emit('message', Buffer.from(JSON.stringify({ type: 'welcome', privateKey: 'do-not-forward' })))
    await flush()
    assert.equal(ignored.sent.length, 0)
    assert.equal(loose.sent.length, 0)
    assert.equal(closed.sent.length, 0)
    assert.equal(sock.sent.length, 1)
    const saved = JSON.parse(fs.readFileSync(path.join(root, 'machine-browser.json'), 'utf8'))
    const enroll = sock.sent[0]
    assert.deepEqual(Object.keys(enroll).sort(), ['deviceId', 'deviceName', 'publicKey', 'type'])
    assert.equal(enroll.type, 'browser-enroll')
    assert.equal(enroll.deviceId, 'm' + MANAGEMENT_ID.replace(/-/g, ''))
    assert.equal(enroll.deviceId, saved.deviceId)
    assert.equal(enroll.publicKey, saved.publicKey)
    assert.equal(enroll.deviceName, os.hostname())
    assert.equal(Object.hasOwn(enroll, 'privateKey'), false)
    assert.ok(!JSON.stringify(enroll).includes(saved.privateKey))

    sock.emit('message', Buffer.from(JSON.stringify({
      type: 'browser-enrolled',
      deviceId: 'm-other-device',
      keyId: 'key-other',
      serverPublicKey: 'server-other',
      privateKey: 'forged-private-key'
    })))
    await flush()
    assert.equal(installed.length, 0)
    sock.emit('message', Buffer.from(JSON.stringify({
      type: 'browser-enrolled',
      deviceId: saved.deviceId,
      keyId: 'key-1',
      serverPublicKey: 'server-key',
      privateKey: 'forged-private-key'
    })))
    await flush()
    assert.equal(installed.length, 1)
    assert.equal(installed[0].deviceId, saved.deviceId)
    assert.equal(installed[0].keyId, 'key-1')
    assert.equal(installed[0].publicKey, saved.publicKey)
    assert.equal(installed[0].privateKey, saved.privateKey)
    assert.notEqual(installed[0].privateKey, 'forged-private-key')
    assert.equal(installed[0].serverPublicKey, 'server-key')
    assert.equal(installed[0].url, DEVICE_URL)

    controlCenter = {
      enrolled: true,
      state: 'online',
      deviceId: saved.deviceId,
      settings: { url: DEVICE_URL }
    }
    sock.emit('message', Buffer.from(JSON.stringify({
      type: 'browser-enrolled',
      deviceId: saved.deviceId,
      keyId: 'key-2',
      serverPublicKey: 'server-key-2'
    })))
    await flush()
    assert.equal(installed.length, 1)

    controlCenter = { ...controlCenter, state: 'offline' }
    sock.emit('message', Buffer.from(JSON.stringify({
      type: 'browser-enrolled',
      deviceId: saved.deviceId,
      keyId: 'key-3',
      serverPublicKey: 'server-key-3'
    })))
    await flush()
    assert.equal(installed.length, 2)
    assert.equal(installed[1].keyId, 'key-3')
    assert.equal(installed[1].privateKey, saved.privateKey)

    controlCenter = null
    sock.emit('message', Buffer.from(JSON.stringify({
      type: 'browser-enrolled',
      deviceId: saved.deviceId,
      keyId: 'key-4',
      serverPublicKey: 'server-key-4'
    })))
    await flush()
    assert.equal(installed.length, 2)
  } finally {
    ws.WebSocket = original
    fs.rmSync(root, { recursive: true, force: true })
  }
})
