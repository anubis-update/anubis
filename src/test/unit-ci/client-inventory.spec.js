const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { PassThrough } = require('node:stream')
const { createClientInventory, normalizeClientInventory, script } = require('../../app/lib/client-inventory')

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

const POWERSHELL = folder => 'C:\\Windows\\' + folder + '\\WindowsPowerShell\\v1.0\\powershell.exe'

test('inventory collection launches the real Windows PowerShell, not a relative or 32-bit redirect', () => {
  const seen = []
  const launch = (env, arch) => {
    let started
    const collector = createClientInventory({
      platform: 'win32',
      arch,
      env,
      spawn (command, args, options) {
        seen.push({ command, args, shell: options.shell, stdio: options.stdio })
        started = child()
        return started
      }
    })
    const pending = collector.wait()
    started.stdout.write('ANUBIS_CLIENT_INVENTORY ' + JSON.stringify(record()) + '\n')
    started.emit('close', 0)
    return pending
  }
  const expectations = [
    [{}, 'x64', POWERSHELL('System32')],
    [{ SystemRoot: '' }, 'x64', POWERSHELL('System32')],
    [{ SystemRoot: '..\\evil' }, 'x64', POWERSHELL('System32')],
    [{ SystemRoot: 'C:evil' }, 'x64', POWERSHELL('System32')],
    [{ SystemRoot: 'D:\\Win', PROCESSOR_ARCHITEW6432: 'AMD64' }, 'x64', 'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'],
    [{ SystemRoot: 'D:\\Win', PROCESSOR_ARCHITEW6432: 'AMD64' }, 'ia32', 'D:\\Win\\Sysnative\\WindowsPowerShell\\v1.0\\powershell.exe'],
    [{ SystemRoot: 'D:\\Win' }, 'ia32', 'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe']
  ]
  return Promise.all(expectations.map(([env, arch, command]) => launch(env, arch))).then(() => {
    assert.deepEqual(seen.map(item => item.command), expectations.map(item => item[2]))
    for (const item of seen) {
      assert.equal(item.shell, false)
      assert.deepEqual(item.stdio, ['ignore', 'pipe', 'pipe'])
      assert.equal(item.args[0], '-NoProfile')
      assert.equal(item.args.includes('-Command'), false)
      assert.equal(item.args.includes('-EncodedCommand'), true)
    }
  })
})

test('a failed or flooded collector cannot be reported as a successful inventory', async () => {
  async function collect (emit) {
    let started
    const errors = []
    const collector = createClientInventory({
      platform: 'win32',
      timeoutMs: 20,
      onError: error => errors.push(error),
      spawn () {
        started = child()
        setImmediate(() => emit(started))
        return started
      }
    })
    const value = await collector.wait()
    return { collector, started, errors, value }
  }
  const payload = 'ANUBIS_CLIENT_INVENTORY ' + JSON.stringify(record()) + '\n'
  const failedExit = await collect(started => {
    started.stdout.write(payload)
    started.emit('close', 1)
  })
  assert.equal(failedExit.value.status, 'error')
  assert.equal(failedExit.value.software.items.length, 0)
  assert.equal(failedExit.errors[0].message, 'Client inventory process failed')

  const missing = await collect(started => {
    started.stdout.write('not an inventory\n')
    started.emit('close', 0)
  })
  assert.equal(missing.value.status, 'error')
  assert.equal(missing.errors[0].message, 'Client inventory output missing')

  const flooded = await collect(started => {
    started.stderr.write(Buffer.alloc(100 * 1024))
    started.stdout.write(Buffer.alloc(100 * 1024))
    started.stdout.write(payload)
    started.emit('close', 0)
  })
  assert.equal(flooded.value.status, 'error')
  assert.equal(flooded.errors[0].code, 'OUTPUT_LIMIT')
  assert.equal(flooded.started.killed, true)
  assert.equal(flooded.collector.get().status, 'error')
  assert.equal(flooded.collector.get().software.items.length, 0)

  let started
  const late = createClientInventory({
    platform: 'win32',
    timeoutMs: 15,
    onError () {},
    spawn () {
      started = child()
      return started
    }
  })
  const timedOut = await late.wait()
  assert.equal(timedOut.status, 'timeout')
  assert.equal(started.killed, true)
  started.stdout.write(payload)
  started.emit('close', 0)
  assert.equal(late.get().status, 'timeout')
  assert.equal(late.get().software.items.length, 0)
})

test('healthy inventory waits out its cache window, and a failed collection retries once the short backoff elapses', async () => {
  let time = 1000
  let calls = 0
  let started
  const errors = []
  const collector = createClientInventory({
    platform: 'win32',
    now: () => time,
    timeoutMs: 20,
    onError: error => errors.push(error),
    spawn () {
      calls++
      started = child()
      return started
    }
  })
  const first = collector.wait()
  const second = collector.wait()
  assert.equal(first, second)
  assert.equal(calls, 1)
  started.stdout.write('ANUBIS_CLIENT_INVENTORY ' + JSON.stringify(record()) + '\n')
  started.emit('close', 0)
  const healthy = await first
  assert.equal(healthy.status, 'ok')
  time += 60000
  collector.get()
  assert.equal(calls, 1)
  time += (15 * 60 * 1000) - 60000
  collector.get()
  assert.equal(calls, 2)
  const deadline = Date.now() + 1000
  while (!started.killed && Date.now() < deadline) await new Promise(resolve => setImmediate(resolve))
  assert.equal(started.killed, true)
  assert.equal(errors.at(-1).code, 'TIMEOUT')

  calls = 0
  time = 5000
  const failed = createClientInventory({
    platform: 'win32',
    now: () => time,
    onError () {},
    spawn () {
      calls++
      const instance = child()
      setImmediate(() => instance.emit('close', 1))
      return instance
    }
  })
  assert.equal((await failed.wait()).status, 'error')
  time += 59999
  failed.get()
  assert.equal(calls, 1)
  time += 1
  failed.get()
  assert.equal(calls, 2)
  assert.equal((await failed.wait()).status, 'error')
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
