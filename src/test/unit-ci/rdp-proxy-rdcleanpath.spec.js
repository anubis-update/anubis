process.env.NODE_ENV = 'development'

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter, once } = require('node:events')
const net = require('node:net')

const {
  parseRDCleanPathRequest,
  parseDestination,
  buildRDCleanPathResponse,
  buildRDCleanPathError,
  handleConnection
} = require('../../app/server/rdp-proxy')

// RDCleanPath PDUs arrive from the browser WASM client as untrusted DER.
// A bad parse can send the proxy at the wrong host, skip the X.224 payload,
// or crash the session before any RDP handshake. These tests pin the
// destination grammar and the request/response encoding the proxy actually
// uses on that first WebSocket message.

const VERSION_1 = 3390
const TAG_SEQUENCE = 0x30
const TAG_INTEGER = 0x02
const TAG_OCTET_STRING = 0x04
const TAG_UTF8STRING = 0x0c

function derLen (length) {
  if (length < 0x80) return Buffer.from([length])
  if (length < 0x100) return Buffer.from([0x81, length])
  return Buffer.from([0x82, (length >> 8) & 0xff, length & 0xff])
}

function derWrap (tag, content) {
  const body = Buffer.isBuffer(content) ? content : Buffer.from(content)
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body])
}

function derInt (value) {
  if (value === 0) return derWrap(TAG_INTEGER, Buffer.from([0]))
  const bytes = []
  let temp = value
  while (temp > 0) {
    bytes.unshift(temp & 0xff)
    temp >>= 8
  }
  if (bytes[0] & 0x80) bytes.unshift(0)
  return derWrap(TAG_INTEGER, Buffer.from(bytes))
}

function derUtf8 (str) {
  return derWrap(TAG_UTF8STRING, Buffer.from(str, 'utf8'))
}

function derOctet (buf) {
  return derWrap(TAG_OCTET_STRING, buf)
}

function derCtx (tagNum, content) {
  return derWrap(0xa0 + tagNum, content)
}

function buildRequest (opts = {}) {
  const {
    destination,
    proxyAuth,
    preconnectionBlob,
    x224,
    extra
  } = opts
  const version = Object.prototype.hasOwnProperty.call(opts, 'version')
    ? opts.version
    : VERSION_1
  const parts = []
  if (version !== undefined) parts.push(derCtx(0, derInt(version)))
  if (destination !== undefined) parts.push(derCtx(2, derUtf8(destination)))
  if (proxyAuth !== undefined) parts.push(derCtx(3, derUtf8(proxyAuth)))
  if (preconnectionBlob !== undefined) parts.push(derCtx(5, derUtf8(preconnectionBlob)))
  if (x224 !== undefined) parts.push(derCtx(6, derOctet(x224)))
  if (extra) parts.push(extra)
  return derWrap(TAG_SEQUENCE, Buffer.concat(parts))
}

function decodeLength (buf, offset) {
  const first = buf[offset]
  if (first < 0x80) return { length: first, bytesRead: 1 }
  const numBytes = first & 0x7f
  let length = 0
  for (let i = 0; i < numBytes; i++) {
    length = (length << 8) | buf[offset + 1 + i]
  }
  return { length, bytesRead: 1 + numBytes }
}

function decodeTlv (buf, offset) {
  const tag = buf[offset]
  const { length, bytesRead } = decodeLength(buf, offset + 1)
  const headerLen = 1 + bytesRead
  return {
    tag,
    value: buf.subarray(offset + headerLen, offset + headerLen + length),
    totalLength: headerLen + length
  }
}

function decodeChildren (buf) {
  const children = []
  let offset = 0
  while (offset < buf.length) {
    const tlv = decodeTlv(buf, offset)
    children.push(tlv)
    offset += tlv.totalLength
  }
  return children
}

function decodeInteger (buf) {
  let val = 0
  for (let i = 0; i < buf.length; i++) val = (val << 8) | buf[i]
  return val
}

function createFakeWs () {
  const ws = new EventEmitter()
  ws.readyState = 1
  ws.bufferedAmount = 0
  ws.sent = []
  ws.closed = false
  ws.send = (data) => {
    ws.sent.push(Buffer.from(data))
  }
  ws.close = () => {
    if (ws.closed) return
    ws.closed = true
    ws.readyState = 3
    ws.emit('close')
  }
  return ws
}

describe('RDP destination parsing', () => {
  test('defaults a bare host to port 3389 and splits host:port', () => {
    assert.deepEqual(parseDestination('rdp.example'), { host: 'rdp.example', port: 3389 })
    assert.deepEqual(parseDestination('rdp.example:3390'), { host: 'rdp.example', port: 3390 })
    assert.deepEqual(parseDestination('127.0.0.1:3389'), { host: '127.0.0.1', port: 3389 })
  })

  test('parses bracketed IPv6 with and without an explicit port', () => {
    assert.deepEqual(parseDestination('[::1]'), { host: '::1', port: 3389 })
    assert.deepEqual(parseDestination('[::1]:3390'), { host: '::1', port: 3390 })
    assert.deepEqual(parseDestination('[2001:db8::1]:3389'), { host: '2001:db8::1', port: 3389 })
  })

  test('rejects an unclosed IPv6 bracket instead of guessing a host', () => {
    assert.throws(() => parseDestination('[::1'), /Invalid IPv6 destination/)
  })

  test('keeps a non-numeric suffix as part of the host and uses the default port', () => {
    assert.deepEqual(parseDestination('host:notaport'), { host: 'host:notaport', port: 3389 })
  })
})

describe('RDCleanPath request parsing', () => {
  test('reads destination, X.224 payload and optional auth fields', () => {
    const x224 = Buffer.from([0x03, 0x00, 0x00, 0x13, 0x0e, 0xe0])
    const pdu = buildRequest({
      destination: 'rdp.example:3390',
      proxyAuth: 'proxy-token',
      preconnectionBlob: 'pcb-value',
      x224
    })
    const parsed = parseRDCleanPathRequest(pdu)
    assert.equal(parsed.destination, 'rdp.example:3390')
    assert.equal(parsed.proxyAuth, 'proxy-token')
    assert.equal(parsed.preconnectionBlob, 'pcb-value')
    assert.deepEqual(parsed.x224ConnectionRequest, x224)
  })

  test('accepts a Uint8Array payload and a destination longer than 127 bytes', () => {
    const destination = `${'a'.repeat(180)}.example:3389`
    const x224 = Buffer.from('x224-long')
    const pdu = buildRequest({ destination, x224 })
    const parsed = parseRDCleanPathRequest(Uint8Array.from(pdu))
    assert.equal(parsed.destination, destination)
    assert.deepEqual(parsed.x224ConnectionRequest, x224)
    assert.equal(parsed.proxyAuth, null)
    assert.equal(parsed.preconnectionBlob, null)
  })

  test('ignores unknown context tags so a future field cannot hide required ones', () => {
    const x224 = Buffer.from([0x11, 0x22])
    const pdu = buildRequest({
      destination: '10.0.0.8:3389',
      x224,
      extra: derCtx(8, derUtf8('ignored'))
    })
    const parsed = parseRDCleanPathRequest(pdu)
    assert.equal(parsed.destination, '10.0.0.8:3389')
    assert.deepEqual(parsed.x224ConnectionRequest, x224)
  })

  test('rejects a non-SEQUENCE outer tag', () => {
    assert.throws(
      () => parseRDCleanPathRequest(Buffer.from([0x31, 0x00])),
      /Expected SEQUENCE/
    )
  })

  test('rejects an unsupported version, including a missing version field', () => {
    const x224 = Buffer.from([0x01])
    assert.throws(
      () => parseRDCleanPathRequest(buildRequest({
        version: 3389,
        destination: 'rdp.example',
        x224
      })),
      /Unsupported RDCleanPath version: 3389/
    )
    assert.throws(
      () => parseRDCleanPathRequest(buildRequest({
        version: undefined,
        destination: 'rdp.example',
        x224
      })),
      /Unsupported RDCleanPath version: null/
    )
  })

  test('rejects a request with no destination or an empty destination', () => {
    const x224 = Buffer.from([0x01])
    assert.throws(
      () => parseRDCleanPathRequest(buildRequest({ x224 })),
      /Missing destination/
    )
    assert.throws(
      () => parseRDCleanPathRequest(buildRequest({ destination: '', x224 })),
      /Missing destination/
    )
  })

  test('rejects a request with no X.224 connection PDU', () => {
    assert.throws(
      () => parseRDCleanPathRequest(buildRequest({ destination: 'rdp.example' })),
      /Missing x224_connection_pdu/
    )
  })

  test('throws on truncated or empty DER instead of returning a partial target', () => {
    assert.throws(() => parseRDCleanPathRequest(Buffer.alloc(0)))
    assert.throws(
      () => parseRDCleanPathRequest(Buffer.from([0x30, 0x00])),
      /Unsupported RDCleanPath version: null/
    )
  })
})

describe('RDCleanPath response encoding', () => {
  test('encodes version, X.224 confirm, certificate chain and server address', () => {
    const x224 = Buffer.from([0x03, 0x00, 0x00, 0x09])
    const certs = [Buffer.from([0xaa, 0xbb]), Buffer.from([0xcc])]
    const pdu = buildRDCleanPathResponse('127.0.0.1:3389', x224, certs)
    const outer = decodeTlv(pdu, 0)
    assert.equal(outer.tag, TAG_SEQUENCE)
    const children = decodeChildren(outer.value)
    const byTag = Object.fromEntries(children.map(child => [child.tag & 0x1f, child]))

    assert.equal(decodeInteger(decodeTlv(byTag[0].value, 0).value), VERSION_1)
    assert.deepEqual(decodeTlv(byTag[6].value, 0).value, x224)
    assert.equal(decodeTlv(byTag[9].value, 0).value.toString('utf8'), '127.0.0.1:3389')

    const certSeq = decodeTlv(byTag[7].value, 0)
    assert.equal(certSeq.tag, TAG_SEQUENCE)
    const certChildren = decodeChildren(certSeq.value)
    assert.equal(certChildren.length, 2)
    assert.deepEqual(certChildren[0].value, certs[0])
    assert.deepEqual(certChildren[1].value, certs[1])
  })

  test('encodes a general error with HTTP 502 and omits status when unset', () => {
    const withStatus = buildRDCleanPathError(1, 502)
    const outer = decodeTlv(withStatus, 0)
    const children = decodeChildren(outer.value)
    const byTag = Object.fromEntries(children.map(child => [child.tag & 0x1f, child]))
    assert.equal(decodeInteger(decodeTlv(byTag[0].value, 0).value), VERSION_1)

    const errSeq = decodeTlv(byTag[1].value, 0)
    const errChildren = decodeChildren(errSeq.value)
    const errByTag = Object.fromEntries(errChildren.map(child => [child.tag & 0x1f, child]))
    assert.equal(decodeInteger(decodeTlv(errByTag[0].value, 0).value), 1)
    assert.equal(decodeInteger(decodeTlv(errByTag[1].value, 0).value), 502)

    const withoutStatus = buildRDCleanPathError(2)
    const errOnly = decodeChildren(decodeTlv(decodeChildren(decodeTlv(withoutStatus, 0).value)[1].value, 0).value)
    assert.equal(errOnly.length, 1)
    assert.equal(decodeInteger(decodeTlv(errOnly[0].value, 0).value), 2)
  })
})

describe('RDCleanPath connection handler', () => {
  test('sends a 502 error PDU and closes when the first message is not a valid request', async () => {
    const ws = createFakeWs()
    const closed = once(ws, 'close')
    handleConnection(ws, {}, [Buffer.from([0x31, 0x00])])
    await closed
    assert.equal(ws.closed, true)
    assert.equal(ws.sent.length, 1)
    assert.deepEqual(ws.sent[0], buildRDCleanPathError(1, 502))
  })

  test('sends a 502 error PDU when the parsed destination refuses TCP', { timeout: 5000 }, async () => {
    const probe = net.createServer()
    await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
    const port = probe.address().port
    await new Promise(resolve => probe.close(resolve))

    const ws = createFakeWs()
    const closed = once(ws, 'close')
    const request = buildRequest({
      destination: `127.0.0.1:${port}`,
      x224: Buffer.from([0x03, 0x00, 0x00, 0x13])
    })
    handleConnection(ws, { readyTimeout: 1000 }, [request])
    await closed
    assert.equal(ws.closed, true)
    assert.equal(ws.sent.length, 1)
    assert.deepEqual(ws.sent[0], buildRDCleanPathError(1, 502))
  })
})
