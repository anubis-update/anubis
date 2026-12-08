const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { PassThrough } = require('node:stream')
const { createClientInventory, getManagedInventory, normalizeClientInventory, readMachineGuid, script } = require('../../app/lib/client-inventory')

const record = () => ({
  version: 1,
  status: 'ok',
  collectedAt: null,
  role: 'system',
  security: { status: 'ok', products: ['Microsoft Defender Antivirus'] },
  software: { status: 'ok', scope: 'machine+current-user', truncated: false, items: [{ name: 'Anubis', version: '5.7.44' }] }
})
function child () {
  const instance = new EventEmitter()
  instance.stdout = new PassThrough()
  instance.stderr = new PassThrough()
  instance.kill = () => { instance.killed = true; return true }
  return instance
}

test('client inventory schema bounds software and role and excludes paths, account names and unexpected fields', () => {
  const raw = record()
  raw.secret = 'must-not-survive'
  raw.software.items[0].path = 'C:\\private'
  assert.equal(normalizeClientInventory(raw).secret, undefined)
  assert.deepEqual(normalizeClientInventory(raw).software.items[0], { name: 'Anubis', version: '5.7.44' })
  for (const invalid of [
    { ...record(), role: 'elevated-guessed' },
    { ...record(), collectedAt: -1 },
    { ...record(), security: { status: 'ok', products: ['unsafe\nname'] } },
    { ...record(), software: { ...record().software, items: Array.from({ length: 101 }, () => ({ name: 'A', version: '' })) } }
  ]) assert.throws(() => normalizeClientInventory(invalid))
  assert(!script().includes('Win32_Product'), 'Software inventory must not trigger MSI reconfiguration')
  assert(!script().includes('UninstallString'))
  assert(script().includes('WindowsBuiltInRole'))
  assert(script().includes('SecurityCenter2'))
})

test('client collection is cached, single-flight, bounded, and safely decodes split UTF-8 product names', async () => {
  let time = 10
  let calls = 0
  let launched
  const collector = createClientInventory({
    platform: 'win32',
    now: () => time,
    onError: error => assert.fail(error.message),
    spawn (command, args, options) {
      calls++
      assert(command.endsWith('\\powershell.exe'))
      assert.equal(options.shell, false)
      assert.equal(args[0], '-NoProfile')
      launched = child()
      return launched
    }
  })
  assert.equal(collector.get().status, 'collecting')
  const pending = collector.wait()
  assert.equal(calls, 1)
  const raw = record()
  raw.software.items[0].name = 'Приложение'
  const bytes = Buffer.from('ANUBIS_CLIENT_INVENTORY ' + JSON.stringify(raw) + '\n')
  const split = bytes.indexOf(Buffer.from('Приложение')) + 1
  launched.stdout.write(bytes.subarray(0, split))
  launched.stdout.write(bytes.subarray(split))
  launched.emit('close', 0)
  const result = await pending
  assert.equal(result.software.items[0].name, 'Приложение')
  assert.equal(result.collectedAt, 10)
  collector.get()
  assert.equal(calls, 1)
  time += 15 * 60 * 1000
  collector.get()
  assert.equal(calls, 2)
  launched.stdout.write('ANUBIS_CLIENT_INVENTORY ' + JSON.stringify(raw))
  launched.emit('close', 0)
  await collector.wait()
})

test('collection reports timeout, excessive output and malformed snapshots explicitly without claiming success', async () => {
  for (const mode of ['timeout', 'oversize', 'invalid']) {
    let launched
    const errors = []
    const collector = createClientInventory({
      platform: 'win32',
      timeoutMs: 10,
      onError: error => errors.push(error),
      spawn () {
        launched = child()
        if (mode !== 'timeout') {
          setImmediate(() => {
            launched.stdout.write(mode === 'oversize' ? 'x'.repeat(130 * 1024) : 'ANUBIS_CLIENT_INVENTORY {"version":1}')
            launched.emit('close', 0)
          })
        }
        return launched
      }
    })
    const value = await collector.wait()
    assert.equal(value.status, mode === 'timeout' ? 'timeout' : 'error')
    assert.equal(errors.length, 1)
    if (mode !== 'invalid') assert.equal(launched.killed, true)
  }
  const unsupported = createClientInventory({ platform: 'linux', spawn: () => assert.fail('Unsupported platform must not launch PowerShell') })
  assert.equal((await unsupported.wait()).status, 'unavailable')
})

test('machine guid accepts only a full registry value and ignores failed or partial reads', () => {
  const calls = []
  const guid = 'AABBCCDD-EEFF-0011-2233-445566778899'
  const execFileSync = (file, args, options) => {
    calls.push({ file, args, options })
    return [
      'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography',
      '    MachineGuid    REG_SZ    ' + guid,
      ''
    ].join('\r\n')
  }
  assert.equal(readMachineGuid({ platform: 'linux', execFileSync }), '')
  assert.equal(calls.length, 0)
  assert.equal(readMachineGuid({ platform: 'win32', execFileSync }), guid.toLowerCase())
  assert.deepEqual(calls, [{
    file: 'reg.exe',
    args: ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
    options: { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
  }])
  const rejected = [
    '    MachineGuid    REG_SZ    {' + guid + '}',
    '    MachineGuid    REG_SZ    ' + guid + ' extra',
    '    MachineGuid    REG_SZ    not-a-guid',
    '    Other    REG_SZ    ' + guid,
    '    MachineGuid    REG_SZ    not-a-guid\r\n    Other    REG_SZ    ' + guid
  ]
  for (const output of rejected) {
    assert.equal(readMachineGuid({ platform: 'win32', execFileSync: () => output }), '')
  }
  assert.equal(readMachineGuid({
    platform: 'win32',
    execFileSync: () => '    MachineGuid    REG_EXPAND_SZ    ' + guid + '   '
  }), guid.toLowerCase())
  assert.equal(readMachineGuid({ platform: 'win32', execFileSync: () => { throw new Error('reg missing') } }), '')
  assert.equal(readMachineGuid({ platform: 'win32', execFileSync: () => 12 }), '')
})

test('managed inventory publishes client addresses before routable local ones and stops at 8', () => {
  const hardware = { hostname: 'desk', machineGuid: 'stale' }
  const client = {
    version: 1,
    status: 'ok',
    role: 'user',
    ipv4: ['10.0.0.1', '10.0.0.1', '8.8.8.8', '1.1.1.1', '9.9.9.9', '4.4.4.4', '1.0.0.1', '8.8.4.4']
  }
  const interfaces = {
    Loopback: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
    Ethernet: [
      { family: 'IPv6', internal: false, address: 'fe80::1' },
      { family: 'IPv4', internal: false, address: '127.0.0.2' },
      { family: 'IPv4', internal: false, address: '169.254.10.9' },
      { family: 4, internal: false, address: '10.0.0.1' },
      { family: 'IPv4', internal: false, address: '192.168.1.20' },
      { family: 'IPv4', internal: false, address: 10 },
      { family: 'IPv4', internal: false, address: '192.168.1.21' }
    ],
    Missing: null
  }
  const merged = getManagedInventory({ client, interfaces, hardware, machineGuid: 'guid-1' })
  assert.equal(merged.hostname, 'desk')
  assert.equal(merged.machineGuid, 'guid-1')
  assert.equal(merged.client.status, 'ok')
  assert.equal(merged.client.role, 'user')
  assert.deepEqual(merged.client.ipv4, [
    '10.0.0.1', '8.8.8.8', '1.1.1.1', '9.9.9.9', '4.4.4.4', '1.0.0.1', '8.8.4.4', '192.168.1.20'
  ])
  const withoutClientAddresses = getManagedInventory({
    client: { version: 1, status: 'unavailable', role: null, ipv4: '10.9.9.9' },
    interfaces: { Ethernet: [{ family: 'IPv4', internal: false, address: '10.1.1.1' }] },
    hardware,
    machineGuid: ''
  })
  assert.deepEqual(withoutClientAddresses.client.ipv4, ['10.1.1.1'])
  assert.equal(withoutClientAddresses.machineGuid, '')
  assert.equal(withoutClientAddresses.hostname, 'desk')
  assert.equal(withoutClientAddresses.client.status, 'unavailable')
})
